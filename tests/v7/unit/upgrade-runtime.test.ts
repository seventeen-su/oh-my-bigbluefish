import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUpgradeRuntime } from '../../../plugin/v7/upgrade-runtime.js'
import type { DatabaseStatus } from '../../../plugin/v7/database-state.js'
import type { UpgradeAgentActivity } from '../../../plugin/v7/upgrade-activity.js'
import { UpgradeRefused } from '../../../plugin/v7/schema-upgrade.js'

const PENDING: DatabaseStatus = { state: 'pending', initialized: true, orderedPrefix: true, pending: ['031_recall_frontier.sql'] }
const READY: DatabaseStatus = { state: 'ready', pending: [] }
const REPORT = { applied: PENDING.pending, total: 30 }

function fixture(migrate = vi.fn<(signal: AbortSignal) => Promise<typeof REPORT>>().mockResolvedValue(REPORT)) {
  let state: UpgradeAgentActivity = 'idle'
  let changed: (() => void) | undefined
  const unwatch = vi.fn(() => { changed = undefined })
  const settled = vi.fn()
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const runtime = createUpgradeRuntime({ enabled: true, migrate, logger, onSettled: settled,
    activity: { status: () => state, watch: callback => { changed = callback; return unwatch } },
  })
  return { runtime, migrate, unwatch, settled, logger, setActivity(value: UpgradeAgentActivity) { state = value; changed?.() } }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

afterEach(() => { vi.useRealTimers() })

describe('后台结构升级调度', () => {
  it('已就绪时不写，外部在等待期间完成时解除监听，不再执行待迁移事务', async () => {
    const f = fixture()
    f.runtime.observe(READY)
    await flush()
    expect(f.migrate).not.toHaveBeenCalled()
    f.setActivity('busy')
    f.runtime.observe(PENDING)
    expect(f.runtime.status().state).toBe('waiting-agents')
    f.runtime.observe(READY)
    f.setActivity('idle')
    await flush()
    expect(f.migrate).not.toHaveBeenCalled()
    expect(f.unwatch).toHaveBeenCalledTimes(1)
    await f.runtime.dispose()
  })

  it('暂态数据库锁有界重试，忙时不启动下一次，成功后仅通知一次', async () => {
    vi.useFakeTimers()
    const lock = Object.assign(new Error('private server detail'), { code: '55P03' })
    const f = fixture()
    f.migrate.mockRejectedValueOnce(lock).mockRejectedValueOnce(lock)
    f.runtime.observe(PENDING)
    f.runtime.observe(PENDING)
    await flush()
    expect(f.migrate).toHaveBeenCalledTimes(1)
    expect(f.runtime.status().state).toBe('retrying')
    f.setActivity('busy')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.migrate).toHaveBeenCalledTimes(1)
    f.setActivity('idle')
    await flush()
    expect(f.migrate).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.migrate).toHaveBeenCalledTimes(3)
    expect(f.runtime.status().state).toBe('applied')
    expect(f.settled).toHaveBeenCalledTimes(1)
    expect(f.logger.warn).not.toHaveBeenCalled()
    expect(f.unwatch).toHaveBeenCalledTimes(1)
    await f.runtime.dispose()
  })

  it('拒绝后不再次写；等待重试时卸载清掉计时器', async () => {
    vi.useFakeTimers()
    const denied = fixture()
    denied.migrate.mockRejectedValueOnce(new UpgradeRefused('同库核验不通过'))
    denied.runtime.observe(PENDING)
    await flush()
    denied.runtime.observe(PENDING)
    denied.setActivity('idle')
    await flush()
    expect(denied.migrate).toHaveBeenCalledTimes(1)
    expect(denied.runtime.status()).toEqual({ state: 'failed', reason: '同库核验不通过' })
    await denied.runtime.dispose()
    const retry = fixture()
    retry.migrate.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code: '40P01' }))
    retry.runtime.observe(PENDING)
    await flush()
    expect(retry.runtime.status().state).toBe('retrying')
    await retry.runtime.dispose()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(retry.migrate).toHaveBeenCalledTimes(1)
    expect(retry.settled).not.toHaveBeenCalled()
  })
})
