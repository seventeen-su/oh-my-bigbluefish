import type { MigrationReport } from '../../packages/v7/src/adapters/postgres/migrate.js'
import type { Logger } from '../../packages/v7/src/ports/jobs.js'
import { databaseErrorCode, type DatabaseStatus } from './database-state.js'
import { AUTO_UPGRADE_MINIMUM, AUTO_UPGRADE_MINIMUM_REASON, UpgradeRefused } from './schema-upgrade.js'
import type { UpgradeActivity, UpgradeAgentActivity } from './upgrade-activity.js'

export interface UpgradeStatus {
  readonly state: 'disabled' | 'armed' | 'not-configured' | 'waiting-agents' | 'waiting-host' | 'retrying' | 'running' | 'applied' | 'failed'
  readonly reason?: string
}

interface UpgradeOptions {
  readonly enabled: boolean
  readonly activity: UpgradeActivity
  readonly migrate?: (signal: AbortSignal, assertIdle: () => void) => Promise<MigrationReport>
  readonly onSettled: () => void
  readonly onChange?: (state: UpgradeStatus['state']) => void
  readonly logger: Logger
}

const RETRY_DELAYS = [500, 2_000] as const
const RETRYABLE = new Set(['（55P03）', '（40001）', '（40P01）', '（57P03）', '（ECONNREFUSED）', '（ECONNRESET）'])
const RUNNING: UpgradeStatus = { state: 'running', reason: '数据库正在后台升级；Agent 不会等待，记忆操作将在复核后自动恢复' }

function waiting(state: Exclude<UpgradeAgentActivity, 'idle'>): UpgradeStatus {
  return state === 'busy'
    ? { state: 'waiting-agents', reason: '等待当前宿主中运行或即将执行的 Agent 自然空闲，记忆数据库将在后台升级' }
    : { state: 'waiting-host', reason: '暂不能确认当前宿主的 Agent 均已空闲；未开始迁移' }
}

class AgentBecameActive extends Error {}

/** 数据库核验与迁移分别单飞，Agent 通知只触发调度或取消，从不等待 SQL。 */
export function createUpgradeRuntime(options: UpgradeOptions) {
  const migrate = options.migrate
  let status: UpgradeStatus = !options.enabled ? { state: 'disabled' }
    : migrate === undefined ? { state: 'not-configured', reason: '宿主未配置独立的 OMB_INSTALL_DATABASE_URL；不能以运行角色升级数据库' }
      : { state: 'armed' }
  let eligible = false
  let terminal = false
  let closed = false
  let queued = false
  let off: (() => void) | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  let attempt: { readonly controller: AbortController; readonly done: Promise<void> } | undefined

  const update = (next: UpgradeStatus): void => {
    if (status.state === next.state && status.reason === next.reason) return
    status = next
    options.onChange?.(next.state)
  }

  const clear = (): void => {
    eligible = false
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
    const unsubscribe = off
    off = undefined
    unsubscribe?.()
  }

  function schedule(): void {
    if (closed || !eligible || migrate === undefined) return
    const state = options.activity.status()
    if (state !== 'idle') {
      attempt?.controller.abort(new AgentBecameActive())
      update(waiting(state))
      return
    }
    if (attempt !== undefined || queued) return
    if (retryTimer !== undefined) {
      update({ state: 'retrying', reason: '数据库暂时忙，稍后将在 Agent 空闲时自动重试' })
      return
    }
    queued = true
    queueMicrotask(() => {
      queued = false
      if (closed || !eligible) return
      const latest = options.activity.status()
      if (latest !== 'idle') {
        update(waiting(latest))
        return
      }
      const controller = new AbortController()
      const assertIdle = (): void => {
        const activity = options.activity.status()
        if (activity !== 'idle') {
          update(waiting(activity))
          controller.abort(new AgentBecameActive())
        }
        controller.signal.throwIfAborted()
      }
      update(RUNNING)
      const done = Promise.resolve().then(async () => {
        let settled = false
        try {
          assertIdle()
          const report = await migrate(controller.signal, assertIdle)
          if (closed) return
          // 已发送的 COMMIT 可能先于 Agent 的唤醒完成，已确认成功不当作取消。
          update({ state: 'applied' })
          terminal = settled = true
          clear()
          options.logger.info(`OMB 后台数据库升级完成，应用 ${report.applied.length} 项迁移`)
        } catch (error) {
          if (closed) return
          if (controller.signal.reason instanceof AgentBecameActive) return
          const code = databaseErrorCode(error)
          const delay = error instanceof UpgradeRefused || !RETRYABLE.has(code) ? undefined : RETRY_DELAYS[retries]
          if (delay !== undefined) {
            retries += 1
            retryTimer = setTimeout(() => { retryTimer = undefined; schedule() }, delay)
            retryTimer.unref()
            return
          }
          const reason = error instanceof UpgradeRefused ? error.message : `数据库自动升级未完成${code}；请核对结构、权限或锁占用`
          update({ state: 'failed', reason })
          terminal = settled = true
          clear()
          options.logger.warn(reason)
        } finally {
          attempt = undefined
          if (!closed) {
            if (settled) options.onSettled()
            else schedule()
          }
        }
      })
      attempt = { controller, done }
    })
  }

  return {
    status: () => status,
    /** 已知不兼容期间，只让后台调度持有迁移事务；前台从不上这条链路。 */
    inProgress: () => eligible,
    observe(schema: DatabaseStatus): void {
      if (closed || terminal || !options.enabled || migrate === undefined) return
      if (schema.state === 'unavailable' || attempt !== undefined) return
      if (schema.state === 'ready') {
        clear()
        update({ state: 'armed' })
        return
      }
      const reason = schema.state === 'conflict' ? schema.reason ?? '数据库结构与已发布迁移不一致'
        : schema.initialized !== true ? '首次初始化不在自动升级范围内'
          : schema.orderedPrefix !== true ? '迁移账本不是已发布迁移的有序前缀'
            : schema.pending.includes(AUTO_UPGRADE_MINIMUM) ? AUTO_UPGRADE_MINIMUM_REASON : undefined
      if (reason !== undefined) {
        clear()
        update({ state: 'failed', reason })
        return
      }
      eligible = true
      off ??= options.activity.watch(schedule)
      schedule()
    },
    async dispose(): Promise<void> {
      closed = true
      clear()
      const current = attempt
      current?.controller.abort(new Error('插件卸载，取消未提交的数据库升级'))
      await current?.done
    },
  }
}
