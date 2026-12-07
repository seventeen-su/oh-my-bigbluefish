/**
 * 插件页“导出/导入”的宿主路由。
 *
 * 为什么用同源 HTTP 而不是 Remote 命名空间：导入/导出是显式的用户动作，需要浏览器
 * 下载文件、上传文件与本地备份路径；DSH 的 webServer 已负责认证/同源/CSRF 边界。
 * 路由要求同源（`auth: 'required'`）但不锁 loopback，以支持动态 IP/反向代理和异地
 * 已认证 owner；跨站来源仍被拒绝。
 *
 * 路由只允许精确路径、GET/POST，且导入永远先做 dry-run 预览、再在事务内执行；
 * 任何失败都整笔回滚，不修改既有行。
 */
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
import type { PortableSnapshot } from '../../packages/v7/src/transfer/types.js'

const PREFIX = '/omb/transfer'
const EXPORT_PATH = `${PREFIX}/export`
const IMPORT_PATH = `${PREFIX}/import`
const MAX_TRANSFER_BYTES = 64 * 1024 * 1024
const BACKUP_PREFIX = 'omb-backup'

interface RouteRequest extends AsyncIterable<Uint8Array> {
  readonly method?: string
  readonly url?: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly socket?: { readonly remoteAddress?: string }
  resume?(): void
}

interface RouteResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body?: string | Uint8Array): void
  headersSent?: boolean
  destroy?(): void
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required' | 'deny'
    handler: (req: RouteRequest, res: RouteResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

interface PeerLike {
  readonly principal?: { readonly kind?: string }
}

function isOwnerPeer(peer: unknown): boolean {
  return typeof peer === 'object'
    && peer !== null
    && (peer as PeerLike).principal?.kind === 'owner'
}

export interface TransferRoutesHandle {
  readonly available: boolean
  readonly reason?: string
  dispose(): void
}

const UNAVAILABLE: TransferRoutesHandle = { available: false, reason: '宿主没有可用的 webServer', dispose: () => {} }

function headerValue(req: RouteRequest, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function sameOrigin(req: RouteRequest, origin: string | undefined): boolean {
  if (headerValue(req, 'sec-fetch-site') === 'cross-site') return false
  const requestOrigin = headerValue(req, 'origin')
  if (requestOrigin === undefined || requestOrigin === '') return true
  const host = headerValue(req, 'host')
  if (host !== undefined && (requestOrigin === `http://${host}` || requestOrigin === `https://${host}`)) return true
  if (origin !== undefined) {
    try {
      return requestOrigin === new URL(origin).origin
    } catch {
      return false
    }
  }
  return false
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
  if (code === 'schema-mismatch' || code === 'concurrent-conflict') return 409
  if (code === 'snapshot-too-large' || code === 'backup-too-large' || code === 'export-too-large') return 413
  if (code === 'internal') return 500
  return 400
}

async function readJsonBody(req: RouteRequest): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  const contentType = headerValue(req, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') return { ok: false, reason: '请求体必须是 application/json' }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of req) {
      size += chunk.byteLength
      if (size > MAX_TRANSFER_BYTES) {
        req.resume?.()
        return { ok: false, reason: '快照超过 64 MiB 上限' }
      }
      chunks.push(chunk)
    }
  } catch {
    return { ok: false, reason: '请求体读取失败' }
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')) }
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
  const mapping: Record<string, string | null> = {}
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
  if (Buffer.byteLength(text, 'utf8') > MAX_TRANSFER_BYTES) {
    throw new TransferError('backup-too-large', '备份快照超过 64 MiB，已中止导入')
  }
  await writeFile(path, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return path
}

/**
 * 注册两条精确路由。失败只降级为日志；插件页按钮会看到 404 并显示原因。
 */
export function createTransferRoutes(
  ctx: HostContextLike | undefined,
  options: { db: PostgresDb; logger: Logger },
): TransferRoutesHandle {
  const raw = readService(ctx, 'webServer')
  const register = methodOf(raw, 'register') as WebServerLike['register'] | undefined
  if (register === undefined) return UNAVAILABLE
  const server = raw as WebServerLike
  const origin = (() => {
    try {
      const value = (raw as { readonly getOrigin?: unknown }).getOrigin
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  })()

  const guard = (handler: (req: RouteRequest, res: RouteResponse) => Promise<void>) => async (req: RouteRequest, res: RouteResponse, peer?: unknown): Promise<void> => {
    if (!isOwnerPeer(peer)) {
      fail(res, 403, 'owner-required', '导出/导入只允许已认证的 owner')
      return
    }
    if (!sameOrigin(req, origin)) {
      fail(res, 403, 'origin-mismatch', '请求来源与当前实例不一致')
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      const code = error instanceof TransferError ? error.code : 'internal'
      const message = error instanceof Error ? error.message : String(error)
      options.logger.warn('导出/导入失败', { code, message })
      if (!res.headersSent) {
        fail(res, statusForTransferError(code), code, code === 'internal' ? '导出/导入失败，请查看 OMB 日志' : message)
      } else {
        res.destroy?.()
      }
    }
  }

  const disposers: Array<() => void> = []
  try {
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
        if (Buffer.byteLength(text, 'utf8') > MAX_TRANSFER_BYTES) {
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
        if (dryRun) {
          const preview = await previewPortableImport(options.db, snapshot, { ...(mapping === undefined ? {} : { mapping }) })
          sendJson(res, 200, preview)
          return
        }
        // 先完成格式/schema/项目匹配校验，再写全库备份；非法快照不产生备份文件。
        await previewPortableImport(options.db, snapshot, { ...(mapping === undefined ? {} : { mapping }) })
        const backupPath = await writeBackup(options.db)
        const result = await importPortableSnapshot(options.db, snapshot, { ...(mapping === undefined ? {} : { mapping }) })
        sendJson(res, 200, { ...result, backupPath })
      }),
    }))
  } catch (error) {
    for (const dispose of disposers) dispose()
    const reason = error instanceof Error ? error.message : String(error)
    options.logger.warn('导出/导入路由注册失败', { reason })
    return { available: false, reason, dispose: () => {} }
  }

  return {
    available: true,
    dispose: () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 路由注销失败不阻断插件卸载。
        }
      }
    },
  }
}

