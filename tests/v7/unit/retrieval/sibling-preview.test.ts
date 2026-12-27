import { describe, expect, it, vi } from 'vitest'
import type { Store } from '../../../../packages/v7/src/ports/store.js'
import { FakeStore, hit, makeEngine, summary } from './fake.js'

const query = '性能基准 冷启动 内存峰值'
const scope = { kind: 'project', projectKey: 'project-a' } as const
const request = { query, scope: scope.kind, projectKey: scope.projectKey }

function directory(ids = ['mem_b', 'mem_a']) {
  const store = Object.assign(new FakeStore(), {
    async routeChains() {
      return [{ chainId: 'ch_main', members: ids.map(id => ({ id, depth: 1 })), truncated: false }]
    },
    markAccessed: vi.fn<NonNullable<Store['markAccessed']>>().mockResolvedValue(undefined),
  })
  store.channelHits.fulltext = [hit('ch_main', 1, 0.9, 'fulltext')]
  store.summariesById.set('ch_main', summary({ id: 'ch_main', kind: 'chain', title: query, scope }))
  return store
}

describe('思维链同组标题预览', () => {
  it('只用剩余预算批量补读缺失标题，不重取摘要、增加命中或记访问', async () => {
    const siblingTitles = vi.fn<NonNullable<Store['siblingTitles']>>().mockResolvedValue([
      { id: 'mem_b', title: '乙' }, { id: 'mem_a', title: '甲' },
    ])
    const store = Object.assign(directory(), { siblingTitles })
    const result = await makeEngine(store, undefined, undefined, { totalBudgetMs: 900 }).recall(request)

    expect(store.summaryCalls).toEqual([['ch_main']])
    expect(siblingTitles).toHaveBeenCalledTimes(1)
    expect(siblingTitles).toHaveBeenCalledWith(['mem_a', 'mem_b'], expect.any(Number), expect.objectContaining({
      scope: 'project', projectKey: 'project-a',
    }))
    const budget = siblingTitles.mock.calls[0]?.[1]
    expect(budget).toBeGreaterThan(0)
    expect(budget).toBeLessThan(900)
    expect(result.hits.map(hit => hit.entityId)).toEqual(['ch_main'])
    expect(result.hits[0]?.chainSiblings).toEqual(['甲', '乙'])
    expect(store.recallEvents.map(event => event.entityId)).toEqual(['ch_main'])
    expect(store.markAccessed.mock.calls[0]?.[0]).toEqual(['ch_main'])
  })

  it('旧适配器批量回退一次，仅展示当前有效、未归档、作用域内的标题', async () => {
    const rows = [
      summary({ id: 'a', title: '有效', scope }),
      summary({ id: 'b', title: '历史', scope, isCurrent: false }),
      summary({ id: 'c', title: '已归档', scope, archived: true }),
      summary({ id: 'd', title: '失效', scope, lifecycle: 'retracted' }),
      summary({ id: 'e', title: '全局' }),
      summary({ id: 'f', title: '其它项目', scope: { kind: 'project', projectKey: 'project-b' } }),
    ]
    const ids = rows.map(row => row.id)
    const store = directory(ids)
    for (const row of rows) store.summariesById.set(row.id, row)
    const result = await makeEngine(store).recall({ ...request, includeArchived: true, includeHistory: true, includeSuperseded: true })
    expect(store.summaryCalls).toEqual([['ch_main'], ids])
    expect(result.hits[0]?.chainSiblings).toEqual(['有效'])
  })

  it('标题投影失败只告警，保留原命中且不重试完整摘要', async () => {
    const siblingTitles = vi.fn().mockRejectedValue(new Error('preview unavailable'))
    const store = Object.assign(directory(), { siblingTitles })
    const result = await makeEngine(store).recall(request)
    expect(result.hits.map(hit => hit.entityId)).toEqual(['ch_main'])
    expect(result.warnings.join()).toContain('preview unavailable')
    expect(store.summaryCalls).toEqual([['ch_main']])
    expect(siblingTitles).toHaveBeenCalledTimes(1)
  })

  it('严格门和关闭解释的手动投递都不补读标题', async () => {
    const store = Object.assign(directory(), { siblingTitles: vi.fn() })
    const engine = makeEngine(store)
    const strict = await engine.recall({ ...request, strict: true })
    const manual = await engine.recall({ ...request, manualGate: {
      relativeFloor: 0.55, vectorStrong: 0.6, vectorConsensus: 0.52, status: false, time: false,
    } }, { includeSiblingTitles: false, select: ({ candidates }) => [...candidates] })
    expect(strict.hits[0]?.chainSiblings).toEqual([])
    expect(manual.hits[0]?.chainSiblings).toEqual([])
    expect(store.siblingTitles).not.toHaveBeenCalled()
    expect(store.summaryCalls).toEqual([['ch_main'], ['ch_main']])
  })
})
