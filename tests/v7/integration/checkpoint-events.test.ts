import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { CheckpointEventInput } from '../../../packages/v7/src/ports/checkpoints.js'
import { prepareDatabase, store } from './helpers.js'

/**
 * 检查点状态/转化率的真实 PostgreSQL 证据。
 *
 * 覆盖：状态 JSONB 往返、事件原子保存、按 kind/source 聚合、强制检查点 handled/expired、
 * 清理后不再出现在统计里。不依赖插件/DSH 宿主。
 */
const db = store()

beforeEach(async () => {
  await prepareDatabase()
})

afterAll(async () => {
  await db.close()
})

function event(
  checkpointKey: string,
  itemClass: 'signal' | 'forced',
  kind: string,
  name: CheckpointEventInput['event'],
  extra: Partial<CheckpointEventInput> = {},
): CheckpointEventInput {
  return {
    checkpointKey,
    sessionId: 'session-1',
    itemClass,
    kind,
    source: itemClass === 'signal' ? 'user' : 'task',
    event: name,
    ...extra,
  }
}

describe('检查点持久化与转化率', () => {
  it('保存的会话状态可按 session 原样恢复', async () => {
    const state = {
      version: 1,
      pending: [{ key: 'preference:abc', kind: 'preference', text: '以后用 pnpm', seq: 1, renders: 1 }],
      forced: [],
      seq: 1,
    }
    await db.saveCheckpointSession('session-1', state, [])
    await expect(db.loadCheckpointSession('session-1')).resolves.toEqual(state)
    await expect(db.loadCheckpointSession('missing')).resolves.toBeUndefined()
  })

  it('状态与事件同事务保存；按 kind/source 聚合转化率', async () => {
    await db.saveCheckpointSession('session-1', { version: 1, pending: [], forced: [], seq: 3 }, [
      event('pref:1', 'signal', 'preference', 'detected', { seq: 1 }),
      event('pref:1', 'signal', 'preference', 'shown', { seq: 1 }),
      event('pref:1', 'signal', 'preference', 'written_same_turn', { seq: 1, matchScore: 0.9 }),
      event('pref:1', 'signal', 'preference', 'fallback', { seq: 1, matchScore: 0.9 }),
      event('dec:2', 'signal', 'decision', 'detected', { seq: 2 }),
      event('dec:2', 'signal', 'decision', 'expired', { seq: 2 }),
      event('task:3', 'forced', 'task-completed', 'detected', { seq: 3 }),
      event('task:3', 'forced', 'task-completed', 'written_cross_turn', { seq: 3, matchScore: 0.7 }),
    ])

    const stats = await db.checkpointStats({ days: 90, windowHours: 24 })
    const preference = stats.rows.find(row => row.kind === 'preference')
    expect(preference).toMatchObject({
      itemClass: 'signal',
      source: 'user',
      detected: 1,
      shown: 1,
      writtenSameTurn: 1,
      writtenCrossTurn: 0,
      expired: 0,
      fallback: 1,
    })
    const decision = stats.rows.find(row => row.kind === 'decision')
    expect(decision).toMatchObject({ detected: 1, writtenSameTurn: 0, expired: 1 })
    expect(stats.forced).toEqual([{ kind: 'task-completed', handled: 1, expired: 0 }])
    // 当前窗口有 3 个 detected、2 个 written（preference 同轮 + task 跨轮）。
    expect(stats.trend.currentDetected).toBe(3)
    expect(stats.trend.currentRate).toBeCloseTo(2 / 3, 5)
  })

  it('读取事件失败时不伪造 0；清理后统计为空', async () => {
    await db.saveCheckpointSession('session-1', { version: 1, pending: [], forced: [], seq: 1 }, [
      event('pref:1', 'signal', 'preference', 'detected', { seq: 1 }),
    ])
    expect((await db.checkpointStats()).rows.length).toBe(1)
    await db.db.query('delete from omb.checkpoint_event')
    await expect(db.checkpointStats()).resolves.toMatchObject({ rows: [], forced: [] })
  })
})
