import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { type PostgresDb } from '../../packages/v7/src/adapters/postgres/db.js'
import type { Logger } from '../../packages/v7/src/ports/jobs.js'
import type { HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'
import { createProjectIdentityResolver } from '../../packages/v7/src/adapters/git/identity.js'
import { exactPathKeys, pathLike, projectHint } from '../../packages/v7/src/transfer/projects.js'
import type { TargetProject } from '../../packages/v7/src/transfer/types.js'
import { assignWaitingBatch, waitingCount } from '../../packages/v7/src/transfer/waiting.js'
import { readDshAgentActivity, readDshWorkspaceInventory, watchDshMigrationEvents, type DshWorkspace } from './dsh-compat.js'
import { messageOf } from './messages.js'
import type { TransferChange } from './transfer-events.js'

const SETTLE_MS = 350
const MORE_DELAY_MS = 750
const MAX_RETRIES = 4
const WORKSPACE_LIMIT = 5_000

export interface IdleMigrationQueueOptions {
  readonly idle: () => boolean
  readonly run: (checkIdle: () => boolean) => Promise<{ more: boolean; retry?: boolean }>
  readonly onError: (error: unknown) => void
  readonly delayMs?: number
}

/** 单飞、按事件请求；没可处理工作时不轮询。活跃或工作区变化时，未提交的批次会重试。 */
export function createIdleMigrationQueue(options: IdleMigrationQueueOptions) {
  let closed = false
  let requested = false
  let epoch = 0
  let retries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined

  const schedule = (delay: number, alreadyIdle = false): void => {
    if (closed || !requested || timer !== undefined || running !== undefined || (!alreadyIdle && !options.idle())) return
    timer = setTimeout(() => {
      timer = undefined
      if (closed || !requested || !options.idle()) return
      requested = false
      const activeEpoch = epoch
      const canWrite = (): boolean => !closed && activeEpoch === epoch && options.idle()
      const retry = (): void => {
        if (activeEpoch !== epoch || retries >= MAX_RETRIES) return
        retries += 1
        requested = true
      }
      running = Promise.resolve().then(() => options.run(canWrite)).then(result => {
        if (result.retry) retry()
        else retries = 0
        requested ||= result.more || !canWrite()
      }).catch(error => {
        retry()
        options.onError(error)
      }).finally(() => {
        running = undefined
        schedule((options.delayMs ?? MORE_DELAY_MS) * 2 ** retries)
      })
    }, delay)
    timer.unref?.()
  }

  return {
    request() {
      retries = 0
      requested = true
      epoch += 1
      schedule(options.delayMs ?? SETTLE_MS)
    },
    activityChanged(idle = options.idle()) {
      if (!idle) {
        epoch += 1
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        return
      }
      schedule(options.delayMs ?? SETTLE_MS, true)
    },
    async stop() {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      await running
    },
  }
}

function inventorySignature(workspaces: readonly DshWorkspace[]): string {
  return JSON.stringify(workspaces.map(row => [row.id, row.path]).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')))
}

/** 不创建/改写宿主工作区；注册表中尚未打开过的现存目录也可成为匹配目标。 */
export async function resolveMigrationTargets(
  workspaces: readonly DshWorkspace[],
  canContinue: () => boolean = () => true,
): Promise<TargetProject[]> {
  if (workspaces.length > WORKSPACE_LIMIT) return []
  const resolver = createProjectIdentityResolver()
  const targets = new Map<string, TargetProject>()
  for (let index = 0; index < workspaces.length; index += 4) {
    if (!canContinue()) return []
    const rows = await Promise.all(workspaces.slice(index, index + 4).map(async workspace => {
      if (!isAbsolute(workspace.path)) return undefined
      const info = await stat(workspace.path).catch(() => undefined)
      if (info?.isDirectory() !== true || !canContinue()) return undefined
      const identity = await resolver.resolve(workspace.path, `transfer:${workspace.id}`)
      if (identity === undefined) return undefined
      const paths = [...identity.legacyProjectKeys, workspace.path]
      return {
        workspaceId: identity.workspaceId,
        projectId: identity.projectId,
        ...(identity.repositoryId === undefined ? {} : { repositoryId: identity.repositoryId }),
        ...(identity.branchId === undefined ? {} : { branchId: identity.branchId }),
        rootHint: projectHint(workspace.path),
        title: workspace.title.trim().slice(0, 120),
        legacyKeys: paths.filter(key => !pathLike(key)),
        legacyPathIds: exactPathKeys(identity.projectRoot, identity.projectId, paths),
      }
    }))
    for (const row of rows) {
      if (row === undefined || targets.has(row.workspaceId)) continue
      targets.set(row.workspaceId, row)
    }
  }
  return canContinue() ? [...targets.values()] : []
}

export function createMigrationRuntime(ctx: HostContextLike, options: {
  readonly db: PostgresDb
  readonly logger: Logger
  readonly enabled: boolean
  readonly ready: () => Promise<boolean>
  readonly notify?: (change: TransferChange) => void
  readonly watching?: () => boolean
}) {
  let closed = false
  let cursor: string | undefined
  let inventoryCheck: NodeJS.Immediate | undefined
  const status = () => options.enabled ? readDshAgentActivity(ctx) : 'disabled'
  let lastActivity: ReturnType<typeof status> | undefined
  const queue = createIdleMigrationQueue({
    idle: () => {
      const current = status()
      lastActivity ??= current
      return current === 'idle'
    },
    run: async canWrite => {
      const workspaces = readDshWorkspaceInventory(ctx)
      if (!canWrite() || workspaces === undefined || workspaces.length === 0 || !await options.ready()) return { more: false }
      if (!canWrite() || await waitingCount(options.db) === 0) return { more: false }
      const paths = new Map(workspaces.map(workspace => [workspace.id, workspace.path]))
      const valid = (): boolean => {
        if (!canWrite()) return false
        const current = readDshWorkspaceInventory(ctx)
        return current !== undefined && current.length === paths.size
          && current.every(workspace => paths.get(workspace.id) === workspace.path)
      }
      const targets = await resolveMigrationTargets(workspaces, canWrite)
      if (!valid()) return { more: false, retry: true }
      const result = await assignWaitingBatch(options.db, targets, valid, cursor)
      if (result.moved > 0) options.notify?.('waiting')
      if (canWrite() && !result.retry) cursor = result.cursor
      return result
    },
    onError: error => options.logger.warn('等待区分配未完成；有限退避后等待下一次事件', { reason: messageOf(error) }),
  })
  const request = (): void => {
    if (closed || !options.enabled) return
    cursor = undefined
    queue.request()
  }
  const workspaceChanged = (): void => {
    request()
    if (closed || inventoryCheck !== undefined || !options.watching?.()) return
    // domain/changed 先于宿主更新内存快照。当前写链完成后再核对，一轮只安排一次。
    inventoryCheck = setImmediate(() => {
      inventoryCheck = undefined
      if (!closed && options.watching?.()) options.notify?.('targets')
    })
    inventoryCheck.unref()
  }
  const agentChanged = (): void => {
    if (closed) return
    // 与调度器共用本次读取，不从事件携带的单个 Agent 推断全局状态。
    const current = status()
    queue.activityChanged(current === 'idle')
    if (current === lastActivity) return
    lastActivity = current
    if (options.watching?.()) options.notify?.(`activity:${current}`)
  }
  const off = watchDshMigrationEvents(ctx, { workspaceChanged, agentChanged: options.enabled ? agentChanged : undefined })
  request()
  return {
    request,
    workspaceChanged,
    agentChanged,
    targets: async (canContinue?: () => boolean) => resolveMigrationTargets(readDshWorkspaceInventory(ctx) ?? [], canContinue),
    targetsSignature: (display = false) => {
      const workspaces = readDshWorkspaceInventory(ctx)
      // 列表还要感知顺序和标题；无关的会话挂接不需要重新解析目录和 Git 身份。
      if (display) return JSON.stringify(workspaces ?? null)
      return workspaces === undefined ? 'unavailable' : inventorySignature(workspaces)
    },
    status,
    async stop() {
      closed = true
      if (inventoryCheck !== undefined) clearImmediate(inventoryCheck)
      off()
      await queue.stop()
    },
  }
}
