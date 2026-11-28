import { describe, expect, it } from 'vitest'
import type { EntitySummary } from '../../../packages/v7/src/ports/search.js'
import { buildResident, type ResidentBoardsReader } from '../../../packages/v7/src/recall/resident.js'
import type { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import type { RecallHit, RecallResult } from '../../../packages/v7/src/retrieval/types.js'

const NOW = '2026-11-29T00:00:00.000Z'

function stateHit(overrides: Partial<RecallHit> & { entityId: string }): RecallHit {
  return {
    kind: 'state',
    title: overrides.entityId,
    snippet: '进行中',
    scope: { kind: 'project', projectKey: '/workspace' },
    updatedAt: NOW,
    score: 1,
    fusedScore: 0.02,
    why: ['test'],
    channels: ['state_board'],
    rawScores: { state_board: 1 },
    chainSiblings: [],
    historyCount: 0,
    lifecycle: 'active',
    ...overrides,
  }
}

function engineWith(hits: readonly RecallHit[]): RecallEngine {
  return {
    async recall(): Promise<RecallResult> {
      return {
        traceId: 'trc_t0_focus',
        configVersion: 'test',
        scenario: 'session-start',
        query: '当前项目 进行中 阻塞中 等待中',
        hits,
        channelErrors: [],
        channels: [],
        expansion: { seeds: hits.length, expanded: 0, chains: 0 },
        warnings: [],
      }
    },
  } as unknown as RecallEngine
}

function preference(index: number): EntitySummary {
  return {
    id: `mem_pref_${String(index).padStart(2, '0')}`,
    kind: 'memory',
    title: `偏好 ${index}`,
    category: 'fact',
    scope: { kind: 'global' },
    snippet: '',
    archived: false,
    isCurrent: true,
    lifecycle: 'active',
    updatedAt: NOW,
    historyCount: 0,
  }
}

const CONTEXT = { sessionId: 'session-t0-focus', cwd: '/workspace', projectKey: '/workspace' }

describe('T0 任务感知与动态条数', () => {
  it('给定显式当前任务当构建常驻则只注入同任务状态、排除其它任务', async () => {
    const engine = engineWith([
      stateHit({ entityId: 'st_a1', taskId: 'task-a', status: 'in_progress', eventTime: NOW }),
      stateHit({ entityId: 'st_b1', taskId: 'task-b', status: 'in_progress', eventTime: '2026-11-28T23:00:00.000Z' }),
      stateHit({ entityId: 'st_a2', taskId: 'task-a', status: 'blocked', eventTime: '2026-11-28T22:00:00.000Z' }),
    ])

    const built = await buildResident(
      engine,
      CONTEXT,
      600,
      undefined,
      undefined,
      async () => [],
      undefined,
      { taskId: 'task-a' },
    )

    expect(built.text).toContain('st_a1')
    expect(built.text).toContain('st_a2')
    expect(built.text).not.toContain('st_b1')
    // 逐实体 receipt 与文本同源：只记录真正被注入的两个状态。
    expect(built.receipt.entities?.filter(entity => entity.section === 'states').map(entity => entity.entityId))
      .toEqual(['st_a1', 'st_a2'])
    const stateSection = built.trace.sections.find(section => section.name === 'states')
    expect(stateSection?.entityIds).toEqual(['st_a1', 'st_a2'])
  })

  it('给定没有显式任务当构建常驻则用最近活跃状态的任务作为当前任务', async () => {
    const engine = engineWith([
      stateHit({ entityId: 'st_old_task', taskId: 'task-old', status: 'in_progress', eventTime: '2026-11-20T00:00:00.000Z' }),
      stateHit({ entityId: 'st_new_task', taskId: 'task-new', status: 'in_progress', eventTime: NOW }),
    ])

    const built = await buildResident(engine, CONTEXT, 600, undefined, undefined, async () => [])

    expect(built.text).toContain('st_new_task')
    expect(built.text).not.toContain('st_old_task')
  })

  it('给定没有任何任务键当构建常驻则按最近状态窗口排除旧状态', async () => {
    const engine = engineWith([
      stateHit({ entityId: 'st_recent', status: 'in_progress', eventTime: NOW }),
      stateHit({ entityId: 'st_ancient', status: 'waiting', eventTime: '2026-10-01T00:00:00.000Z' }),
    ])

    const built = await buildResident(engine, CONTEXT, 600, undefined, undefined, async () => [])

    expect(built.text).toContain('st_recent')
    expect(built.text).not.toContain('st_ancient')
  })

  it('给定预算 600 当构建常驻则偏好条数按预算推导为 10（不再固定 5）', async () => {
    let requestedLimit: number | undefined
    const engine = engineWith([])
    const items = Array.from({ length: 12 }, (_, index) => preference(index + 1))

    const built = await buildResident(
      engine,
      CONTEXT,
      600,
      undefined,
      undefined,
      async limit => {
        requestedLimit = limit
        return items
      },
    )

    expect(requestedLimit).toBe(10)
    expect(built.preferenceHits).toHaveLength(10)
    expect(built.text).toContain('偏好 1')
    expect(built.text).toContain('偏好 10')
    expect(built.text).not.toContain('偏好 11')
  })

  it('给定预算 200 当构建常驻则偏好条数下界为 3 且仍真实注入', async () => {
    const engine = engineWith([])
    const items = Array.from({ length: 12 }, (_, index) => preference(index + 1))

    const built = await buildResident(engine, CONTEXT, 200, undefined, undefined, async () => items)

    expect(built.preferenceHits).toHaveLength(3)
    expect(built.text).toContain('[OMB 常驻]')
  })

  it('给定没有偏好与状态当构建常驻则返回空文本且不声称注入 header', async () => {
    const engine = engineWith([])

    const built = await buildResident(
      engine,
      CONTEXT,
      600,
      async () => ({
        memory: 3,
        state: 0,
        chain: 0,
        archived: 0,
        attrNames: ['title'],
        recentStates: [],
      }),
      undefined,
      async () => [],
    )

    expect(built.text).toBe('')
    expect(built.trace.text).toBe('')
    expect(built.receipt.injected).toBe(false)
    expect(built.trace.sections.find(section => section.name === 'header')?.kept).toBe(false)
    expect(built.trace.droppedSections).toContain('header')
    expect(built.preferenceHits).toEqual([])
    expect(built.stateHits).toEqual([])
  })

  it('给定读模型行带任务键当构建常驻则同样只保留当前任务状态', async () => {
    const reader: ResidentBoardsReader = {
      async readResidentBoards(): Promise<{
        preference: []
        state: { entityId: string; title: string; status: 'in_progress'; updatedAt: string; taskId: string }[]
      }> {
        return {
          preference: [],
          state: [
            { entityId: 'st_board_a', title: '任务 A 状态', status: 'in_progress', updatedAt: NOW, taskId: 'task-a' },
            { entityId: 'st_board_b', title: '任务 B 状态', status: 'in_progress', updatedAt: NOW, taskId: 'task-b' },
          ],
        }
      },
    }

    const built = await buildResident(
      engineWith([]),
      CONTEXT,
      600,
      undefined,
      undefined,
      async () => [],
      { reader },
      { taskId: 'task-a' },
    )

    expect(built.stateHits.map(hit => hit.id)).toEqual(['st_board_a'])
    expect(built.text).toContain('任务 A 状态')
    expect(built.text).not.toContain('任务 B 状态')
  })
})
