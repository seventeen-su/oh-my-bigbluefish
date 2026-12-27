/**
 * 插件页的只读数据库结构检查与导出/导入路由。
 *
 * 为什么用同源 HTTP 而不是 Remote 命名空间：导入/导出是显式的用户动作，需要浏览器
 * 下载文件、上传文件与本地备份路径；DSH 的 webServer 已负责认证/同源/CSRF 边界。
 * 路由要求同源且只准入已认证的 owner。新宿主从 `auth: 'required'` 路由传入 Peer，
 * 旧宿主使用 Connection 的逐请求准入。受信任的反向代理和异地访问由宿主认证策略决定。
 *
 * 路由只允许精确路径、GET/POST，且导入永远先做 dry-run 预览、再在事务内执行；
 * 任何失败都整笔回滚，不修改既有行。
 */
import type { ServerResponse as RouteResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { readService, methodOf, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'
import type { Logger } from '../../packages/v7/src/ports/jobs.js'
import type { PostgresDb } from '../../packages/v7/src/adapters/postgres/db.js'
import { exportPortableSnapshot } from '../../packages/v7/src/transfer/export.js'
import {
  TransferError,
  importPortableSnapshot,
  previewPortableImport,
} from '../../packages/v7/src/transfer/import.js'
import { assertLegacySelection, previewLegacyPage, queueLegacySelection, upgradedFromLegacy } from '../../packages/v7/src/transfer/legacy-review.js'
import { listWaitingProjects, setWaitingDestination } from '../../packages/v7/src/transfer/waiting.js'
import { MAX_PORTABLE_SNAPSHOT_BYTES, type ImportOptions, type PortableSnapshot, type TargetProject } from '../../packages/v7/src/transfer/types.js'
import { OMB_VERSION } from '../../packages/v7/src/version.js'
import type { DatabaseStatus } from './database-state.js'
import type { BootHandle } from './boot.js'
import type { UpgradeStatus } from './upgrade-runtime.js'
import { createTransferEvents, type TransferChange } from './transfer-events.js'
import { admitTransfer, transferRouteDenial } from './web-transfer.js'

const PREFIX = '/omb/transfer'
const DATABASE_PATH = `${PREFIX}/database`
const EVENTS_PATH = `${PREFIX}/events`
const EXPORT_PATH = `${PREFIX}/export`
const IMPORT_PATH = `${PREFIX}/import`
const WAITING_PATH = `${PREFIX}/waiting`
const MAX_TRANSFER_BYTES = MAX_PORTABLE_SNAPSHOT_BYTES + 4 * 1024 * 1024
const MAX_READERS = 32
const BACKUP_PREFIX = 'omb-backup'

interface RouteRequest extends AsyncIterable<Uint8Array> {
  readonly method?: string
  readonly url?: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly socket?: { readonly remoteAddress?: string }
  resume?(): void
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required' | 'deny'
    handler: (req: RouteRequest, res: RouteResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

export interface TransferRoutesHandle {
  readonly available: boolean
  readonly reason?: string
  readonly watching?: boolean
  notify?(change: TransferChange): void
  dispose(): void
  drain?(): Promise<void>
}

const UNAVAILABLE: TransferRoutesHandle = { available: false, reason: '宿主没有可用的 webServer', dispose: () => {} }

/** 只合并尚未完成的显示读取。失效后旧请求可以收尾，但不能清掉新一代读取。 */
function sharedRead<T>(load: () => Promise<T>) {
  let current: Promise<T> | undefined
  return {
    get pending() { return current !== undefined },
    read() {
      if (current === undefined) {
        const operation = load().finally(() => { if (current === operation) current = undefined })
        current = operation
      }
      return current
    },
    invalidate() { current = undefined },
  }
}

function displayTarget({ workspaceId, projectId, rootHint, title }: TargetProject) {
  return { workspaceId, projectId, rootHint, title }
}

function headerValue(req: RouteRequest, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function sendJson(res: RouteResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(text)
}

function fail(res: RouteResponse, status: number, code: string, detail: string): void {
  sendJson(res, status, { ok: false, code, error: detail })
}

function statusForTransferError(code: string): number {
  if (code === 'schema-mismatch' || code === 'concurrent-conflict' || code === 'profile-conflict' || code === 'waiting-group-absent' || code === 'preview-changed') return 409
  if (code === 'snapshot-too-large' || code === 'backup-too-large' || code === 'export-too-large') return 413
  if (code === 'internal') return 500
  return 400
}

async function readJsonBody(req: RouteRequest, maxBytes = MAX_TRANSFER_BYTES): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  const contentType = headerValue(req, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') return { ok: false, reason: '请求体必须是 application/json' }
  const length = headerValue(req, 'content-length')
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) {
    req.resume?.()
    return { ok: false, reason: '请求体长度非法或超过上限' }
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req) {
      size += chunk.byteLength
      if (size > maxBytes) {
        req.resume?.()
        return { ok: false, reason: '请求体超过上限' }
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    }
  } catch {
    return { ok: false, reason: '请求体读取失败' }
  }
  try {
    const text = Buffer.concat(chunks, size).toString('utf8')
    chunks.length = 0
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, reason: '请求体不是合法 JSON' }
  }
}

function asSnapshot(value: unknown): PortableSnapshot {
  if (typeof value !== 'object' || value === null) throw new TransferError('invalid-snapshot', '缺少 snapshot')
  return value as PortableSnapshot
}

function mappingOf(value: unknown): Record<string, string | null> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TransferError('invalid-mapping', 'mapping 必须是对象')
  }
  const mapping: Record<string, string | null> = Object.create(null) as Record<string, string | null>
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item !== 'string') throw new TransferError('invalid-mapping', `mapping.${key} 必须是 workspaceId 或 null`)
    mapping[key] = item
  }
  return mapping
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/gu, '-').replace('T', '-').slice(0, 19)
}

async function writeBackup(db: PostgresDb): Promise<string> {
  const dir = process.env.OMB_BACKUP_DIR?.trim() || join(homedir(), '.dsh', 'omb-backups')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${BACKUP_PREFIX}-${timestamp()}-${randomUUID().slice(0, 8)}.json`)
  const snapshot = await exportPortableSnapshot(db)
  const text = JSON.stringify(snapshot)
  if (Buffer.byteLength(text, 'utf8') > MAX_PORTABLE_SNAPSHOT_BYTES) {
    throw new TransferError('backup-too-large', '备份快照超过 64 MiB，已中止导入')
  }
  await writeFile(path, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return path
}

/**
 * 注册仅 owner 可用的迁移路由；宿主缺少所需能力时不放宽授权。
 */
export function createTransferRoutes(
  ctx: HostContextLike | undefined,
  options: {
    db: PostgresDb
    logger: Logger
    ready?: () => Promise<boolean>
    databaseStatus?: () => Promise<DatabaseStatus>
    upgradeStatus?: () => UpgradeStatus
    runtimePermissions?: BootHandle['runtimePermissions']
    targets?: (canContinue?: () => boolean) => Promise<readonly TargetProject[]>
    targetsSignature?: (display?: boolean) => string
    requestAssignment?: () => void
    activity?: () => string
  },
): TransferRoutesHandle {
  const raw = readService(ctx, 'webServer')
  const register = methodOf(raw, 'register') as WebServerLike['register'] | undefined
  if (register === undefined) return UNAVAILABLE
  const server = raw as WebServerLike

  let closed = false
  const pending = new Set<Promise<void>>()
  const reads = new Set<Promise<void>>()
  let inventory: string | undefined
  const events = createTransferEvents(() => { inventory = undefined })
  const database = options.databaseStatus === undefined ? undefined : sharedRead(options.databaseStatus)
  const waiting = sharedRead(async () => {
    const groups = await listWaitingProjects(options.db)
    const legacyReview = !closed && await upgradedFromLegacy(options.db).catch(() => false)
    return { groups, ...(legacyReview ? { legacyReview } : {}) }
  })
  const targetRead = sharedRead(async () => (await options.targets?.(() => !closed) ?? []).map(displayTarget))
  const notify = (change: TransferChange): void => {
    if (closed) return
    if (change === 'database') database?.invalidate()
    if (change === 'waiting') waiting.invalidate()
    if (change === 'targets') {
      const current = events.active ? options.targetsSignature?.(true) : undefined
      if (current !== undefined && current === inventory) return
      inventory = current
      targetRead.invalidate()
    }
    events.send(change)
  }
  const unregister = (): void => {
    closed = true
    events.close()
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* 单条路由注销失败不能妨碍其他路由释放。 */ }
    }
  }
  const guard = (
    handler: (req: RouteRequest, res: RouteResponse) => Promise<void>,
    kind: 'transfer' | 'waiting' | 'database-status' = 'transfer',
  ) => async (req: RouteRequest, res: RouteResponse, peer?: unknown): Promise<void> => {
    const denial = transferRouteDenial(ctx, raw, req, peer)
    if (denial !== undefined) {
      fail(res, denial.status, denial.code, denial.message)
      return
    }
    // 并发页面读取共享工作，不占用唯一的快照/写操作名额。写入依据始终独立复核。
    const read = kind === 'database-status' || (kind === 'waiting' && req.method === 'GET')
    const operations = read ? reads : pending
    if (closed || operations.size >= (read ? MAX_READERS : 1)) {
      req.resume?.()
      return kind === 'database-status'
        ? fail(res, closed ? 503 : 429, 'database-status-unavailable', '暂无法检查数据库结构')
        : fail(res, closed ? 503 : 429, 'transfer-busy', '迁移服务忙，请稍后再试')
    }
    const operation = Promise.resolve().then(async () => {
      try {
        if (closed) return fail(res, 503, 'closing', '迁移服务正在关闭')
        if (kind !== 'database-status' && options.ready !== undefined && !await options.ready()) {
          fail(res, 503, 'database-not-ready', 'OMB 数据库尚未就绪；请查看 omb_status')
          return
        }
        if (closed) return fail(res, 503, 'closing', '迁移服务正在关闭')
        await handler(req, res)
      } catch (error) {
        if (kind === 'database-status') {
          // Unexpected errors can include connection metadata; neither the client nor the log receives it.
          options.logger.warn('数据库结构检查失败')
          if (!res.headersSent) fail(res, 503, 'database-status-unavailable', '无法检查数据库结构')
          else res.destroy?.()
          return
        }
        const code = error instanceof TransferError ? error.code : 'internal'
        const message = error instanceof Error ? error.message : String(error)
        options.logger.warn('导出/导入失败', { code, message })
        if (!res.headersSent) {
          fail(res, statusForTransferError(code), code, code === 'internal' ? '导出/导入失败，请查看 OMB 日志' : message)
        } else {
          res.destroy?.()
        }
      }
    })
    operations.add(operation)
    try { await operation } finally { operations.delete(operation) }
  }

  const disposers: Array<() => void> = []
  try {
    disposers.push(server.register({
      kind: 'exact', path: EVENTS_PATH, auth: 'required',
      handler(req, res, peer) {
        const admission = admitTransfer(ctx, raw, req, peer)
        if ('status' in admission) return fail(res, admission.status, admission.code, admission.message)
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET')
          req.resume?.()
          return fail(res, 405, 'method-not-allowed', '变更订阅只接受 GET')
        }
        if (closed || admission.signal === undefined) return fail(res, 503, 'events-unavailable', '变更订阅暂不可用')
        const first = !events.active
        if (!events.open(res, admission.signal)) return fail(res, 429, 'events-busy', '订阅数量已达上限')
        if (first && events.active) {
          // 可能仍有订阅中断前的读取；不能让重连快照复用这次未受事件保护的目标清单。
          targetRead.invalidate()
          inventory = options.targetsSignature?.(true)
        }
      },
    }))
    if (database !== undefined) {
      disposers.push(server.register({
        kind: 'exact', path: DATABASE_PATH, auth: 'required',
        handler: guard(async (req, res) => {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET')
            req.resume?.()
            return fail(res, 405, 'method-not-allowed', '数据库结构检查只接受 GET')
          }
          const { state, pending, reason } = await database.read()
          if (closed) return fail(res, 503, 'closing', '数据库结构检查正在关闭')
          const upgrade = options.upgradeStatus?.().state
          const permissions = options.runtimePermissions?.()
          sendJson(res, 200, { ok: true, version: OMB_VERSION, state, pending,
            ...(upgrade === undefined ? {} : { upgrade }), ...(permissions === undefined ? {} : { permissions }),
            ...(reason === undefined ? {} : { reason }),
          })
        }, 'database-status'),
      }))
    }
    disposers.push(server.register({
      kind: 'exact',
      path: EXPORT_PATH,
      auth: 'required',
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') {
          fail(res, 405, 'method-not-allowed', '导出只接受 GET')
          return
        }
        const snapshot = await exportPortableSnapshot(options.db)
        const text = JSON.stringify(snapshot)
        if (Buffer.byteLength(text, 'utf8') > MAX_PORTABLE_SNAPSHOT_BYTES) {
          fail(res, 413, 'export-too-large', '快照超过 64 MiB')
          return
        }
        res.statusCode = 200
        res.setHeader('cache-control', 'no-store')
        res.setHeader('x-content-type-options', 'nosniff')
        res.setHeader('referrer-policy', 'no-referrer')
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('content-disposition', `attachment; filename="omb-portable-${timestamp()}.json"`)
        res.end(text)
      }),
    }))
    disposers.push(server.register({
      kind: 'exact',
      path: IMPORT_PATH,
      auth: 'required',
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') {
          fail(res, 405, 'method-not-allowed', '导入只接受 POST')
          return
        }
        const body = await readJsonBody(req)
        if (!body.ok) {
          fail(res, 400, 'body-invalid', body.reason)
          return
        }
        if (typeof body.value !== 'object' || body.value === null || Array.isArray(body.value)) {
          fail(res, 400, 'body-invalid', '请求体必须是对象')
          return
        }
        const record = body.value as Record<string, unknown>
        const snapshot = asSnapshot(record['snapshot'])
        const dryRun = record['dryRun'] !== false
        const mapping = mappingOf(record['mapping'])
        const recoverFromWorkspaceId = record['recoverFromWorkspaceId']
        if (recoverFromWorkspaceId !== undefined && (typeof recoverFromWorkspaceId !== 'string'
          || recoverFromWorkspaceId.length === 0 || recoverFromWorkspaceId.length > 512)) {
          throw new TransferError('invalid-mapping', '旧落点必须是工作区 ID')
        }
        const expectedPlanToken = record['expectedPlanToken']
        if (!dryRun && (typeof expectedPlanToken !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedPlanToken))) {
          throw new TransferError('preview-changed', '请重新预览后确认此次迁移')
        }
        const signature = options.targetsSignature?.()
        const targetsCurrent = (): boolean => !closed && signature === options.targetsSignature?.()
        const targetProjectRows = await options.targets?.()
        if (!targetsCurrent()) throw new TransferError('preview-changed', '工作区发生变化，请重新预览')
        const importOptions: ImportOptions = {
          ...(mapping === undefined ? {} : { mapping }), ...(targetProjectRows === undefined ? {} : { targetProjectRows }),
          ...(recoverFromWorkspaceId === undefined ? {} : { recoverFromWorkspaceId }),
          ...(typeof expectedPlanToken === 'string' ? { expectedPlanToken } : {}), targetsCurrent,
        }
        if (dryRun) {
          const preview = await previewPortableImport(options.db, snapshot, importOptions)
          sendJson(res, 200, { ...preview, targetProjects: preview.targetProjects.map(displayTarget) })
          return
        }
        // 先完成格式/schema/项目匹配校验，再写全库备份；非法快照不产生备份文件。
        const reviewed = await previewPortableImport(options.db, snapshot, importOptions)
        if (reviewed.planToken !== expectedPlanToken) throw new TransferError('preview-changed', '待处理的记录发生变化，请重新预览')
        const backupPath = await writeBackup(options.db)
        const result = await importPortableSnapshot(options.db, snapshot, importOptions)
        if (result.counts.queuedEntities > 0) notify('waiting')
        options.requestAssignment?.()
        sendJson(res, 200, { ...result, backupPath })
      }),
    }))
    disposers.push(server.register({
      kind: 'exact', path: WAITING_PATH, auth: 'required',
      handler: guard(async (req, res) => {
        if (req.method === 'GET') {
          const targets = new URL(req.url ?? WAITING_PATH, 'http://omb.invalid').searchParams.get('targets')
          if (targets === 'only') {
            // 仅恢复快照预览时，等待区仍收起，不查询或传输等待组和旧库资格。
            const targetProjects = await targetRead.read()
            if (closed) return fail(res, 503, 'closing', '迁移服务正在关闭')
            return sendJson(res, 200, { ok: true, targetProjects })
          }
          const omit = targets === '0'
          // 即使其中一项失败，也等另一项收尾再释放读配额；卸载可由 drain 等到全部读者。
          const [list, projects] = await Promise.allSettled([waiting.read(), omit ? undefined : targetRead.read()])
          if (closed) return fail(res, 503, 'closing', '迁移服务正在关闭')
          if (list.status === 'rejected') throw list.reason
          if (projects.status === 'rejected') throw projects.reason
          const activity = options.activity?.()
          sendJson(res, 200, { ok: true, ...list.value,
            ...(omit ? { targetsOmitted: true } : { targetProjects: projects.value }),
            ...(activity === undefined ? {} : { activity }) })
          return
        }
        if (req.method !== 'POST') {
          fail(res, 405, 'method-not-allowed', '等待区只接受 GET/POST')
          return
        }
        const body = await readJsonBody(req, 4_096)
        const value = body.ok && typeof body.value === 'object' && body.value !== null && !Array.isArray(body.value)
          ? body.value as Record<string, unknown> : undefined
        const groupId = value?.['groupId']
        const workspaceId = value?.['workspaceId']
        if (value?.['action'] === 'legacy-preview' || value?.['action'] === 'legacy-queue') {
          const after = value['after']
          if (typeof after !== 'string' || after.length > 64 || after.includes('\0') || typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId.length > 512) {
            return fail(res, 400, 'body-invalid', '旧导入核对需要明确的原工作区和分页位置')
          }
          const signature = options.targetsSignature?.()
          const current = (): boolean => !closed && signature === options.targetsSignature?.()
          const targets = await options.targets?.() ?? []
          const source = targets.find(item => item.workspaceId === workspaceId)
          if (!current() || !source || targets.filter(item => item.workspaceId === workspaceId || item.projectId === source.projectId).length !== 1) {
            throw new TransferError('invalid-mapping', '原工作区缺失或项目身份有歧义')
          }
          const page = await previewLegacyPage(options.db, source, after)
          if (!current()) throw new TransferError('preview-changed', '工作区已变化，请重新核对')
          if (value['action'] === 'legacy-preview') return sendJson(res, 200, { ok: true, page })
          const token = value['token']
          const ids: unknown = value['ids']
          if (typeof token !== 'string' || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
            return fail(res, 400, 'body-invalid', '必须确认预览中的记录')
          }
          const review = { after, token, ids: ids as string[] }
          assertLegacySelection(page, review)
          const backupPath = await writeBackup(options.db)
          const queued = await queueLegacySelection(options.db, source, review, current)
          notify('waiting')
          return sendJson(res, 200, { ok: true, groupId: queued, backupPath })
        }
        if (value?.['action'] !== undefined) return fail(res, 400, 'body-invalid', '未知等待区操作')
        if (typeof groupId !== 'string' || !/^[0-9a-f]{40}$/u.test(groupId)
          || (workspaceId !== null && (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 512))) {
          fail(res, 400, 'body-invalid', '等待区分配需要项目 ID 与工作区 ID')
          return
        }
        const expected = value?.['expected'] as { destination?: unknown; entities?: unknown } | undefined
        if (expected === null || expected === undefined || typeof expected !== 'object'
          || (expected.destination !== null && typeof expected.destination !== 'string')
          || typeof expected.entities !== 'number' || !Number.isSafeInteger(expected.entities) || expected.entities < 1) {
          fail(res, 409, 'waiting-group-absent', '请等待列表更新后再保存目标')
          return
        }
        const signature = options.targetsSignature?.()
        const targets = await options.targets?.() ?? []
        if (closed || signature !== options.targetsSignature?.()) throw new TransferError('invalid-mapping', '工作区清单已变化')
        await setWaitingDestination(options.db, groupId, workspaceId, targets, {
          destination: expected.destination, entities: expected.entities,
        })
        notify('waiting')
        options.requestAssignment?.()
        sendJson(res, 200, { ok: true })
      }, 'waiting'),
    }))
  } catch (error) {
    unregister()
    const reason = error instanceof Error ? error.message : String(error)
    options.logger.warn('导出/导入路由注册失败', { reason })
    return { available: false, reason, dispose: () => {} }
  }

  return {
    available: true,
    get watching() { return events.active || targetRead.pending },
    notify,
    dispose: unregister,
    drain: async () => { await Promise.allSettled([...pending, ...reads]) },
  }
}
