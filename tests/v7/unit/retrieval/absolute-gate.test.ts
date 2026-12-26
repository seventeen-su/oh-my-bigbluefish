import { describe, expect, it } from 'vitest'
import { DEFAULT_RETRIEVAL_CONFIG, createRetrievalConfig } from '../../../../packages/v7/src/retrieval/config.js'
import { collectSeeds } from '../../../../packages/v7/src/retrieval/expand.js'
import { applyExpansions, fuseStageOne } from '../../../../packages/v7/src/retrieval/fuse.js'
import { gateCandidates } from '../../../../packages/v7/src/retrieval/gate.js'
import type { StageOneChannel } from '../../../../packages/v7/src/retrieval/types.js'
import type { ChannelHit } from '../../../../packages/v7/src/ports/search.js'
import { FakeStore, FIXED_NOW, entity, expansion, hit, makeEngine, summary } from './fake.js'

const WEIGHTS = DEFAULT_RETRIEVAL_CONFIG.scenarios.manual.weights

function fuse(...entries: readonly (readonly [StageOneChannel, readonly ChannelHit[]])[]) {
  return [...fuseStageOne(new Map(entries), WEIGHTS, DEFAULT_RETRIEVAL_CONFIG.rrfK).values()]
}

function seed(store: FakeStore, ids: readonly string[]): void {
  for (const id of ids) store.summariesById.set(id, summary({ id, title: id }))
}

describe('绝对相关性门控（相对/共识不能单独放行）', () => {
  it('给定全文 0.021 通过原始分/相对/共识但当绝对下限 0.025 则返回 no-absolute-evidence', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = [hit('mem_weak', 1, 0.021, 'fulltext')]
    seed(store, ['mem_weak'])

    const result = await makeEngine(store).recall({ query: 'needle', now: FIXED_NOW })

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason?.code).toBe('no-absolute-evidence')
    expect(result.emptyReason?.details).toEqual({ belowAbsolute: 1, belowRaw: 0, belowFused: 0 })
    expect(result.emptyReason?.message).toContain(
      'whyNot：no-absolute entity=mem_weak channel=fulltext raw=0.0210 floor=0.0250',
    )
  })

  it('给定全文 0.026 达到校准下限则作为命中返回', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = [hit('mem_strong', 1, 0.026, 'fulltext')]
    seed(store, ['mem_strong'])

    const result = await makeEngine(store).recall({ query: 'needle', now: FIXED_NOW })

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_strong'])
    expect(result.emptyReason).toBeUndefined()
  })

  it('给定向量 0.50 低于绝对下限而 0.53 高于则分别空/命中', async () => {
    const weak = new FakeStore()
    weak.channelHits.vector = [hit('mem_weak', 1, 0.5, 'vector')]
    seed(weak, ['mem_weak'])
    const weakResult = await makeEngine(weak).recall({ query: 'needle', now: FIXED_NOW })

    const strong = new FakeStore()
    strong.channelHits.vector = [hit('mem_strong', 1, 0.53, 'vector')]
    seed(strong, ['mem_strong'])
    const strongResult = await makeEngine(strong).recall({ query: 'needle', now: FIXED_NOW })

    expect(weakResult.hits).toHaveLength(0)
    expect(weakResult.emptyReason?.code).toBe('no-absolute-evidence')
    expect(strongResult.hits.map(entry => entry.entityId)).toEqual(['mem_strong'])
  })

  it('给定 trigger 原始分 0.8 未达绝对下限而当 1.0 达到则分别空/命中', async () => {
    const weak = new FakeStore()
    weak.channelHits.trigger = [hit('mem_weak', 1, 0.8, 'trigger')]
    seed(weak, ['mem_weak'])

    const strong = new FakeStore()
    strong.channelHits.trigger = [hit('mem_strong', 1, 1, 'trigger')]
    seed(strong, ['mem_strong'])

    const weakResult = await makeEngine(weak).recall({ query: 'needle', now: FIXED_NOW })
    const strongResult = await makeEngine(strong).recall({ query: 'needle', now: FIXED_NOW })

    expect(weakResult.hits).toHaveLength(0)
    expect(weakResult.emptyReason?.code).toBe('no-absolute-evidence')
    expect(strongResult.hits.map(entry => entry.entityId)).toEqual(['mem_strong'])
  })

  it('给定显式关闭 absoluteGate 当同一弱候选则退回旧的相对/共识行为', () => {
    const config = createRetrievalConfig({ absoluteGate: null })
    const outcome = gateCandidates(fuse(['fulltext', [hit('mem_weak', 1, 0.021, 'fulltext')]]), config)

    expect(outcome.passed.map(candidate => candidate.entityId)).toEqual(['mem_weak'])
    expect(outcome.belowAbsolute).toBe(0)
    expect(outcome.floors.absolute).toBeNull()
  })

  it('给定结构查询当门控则跳过绝对相关性（T0 状态看板只按状态谓词）', () => {
    const candidates = fuse(['state_board', [hit('st_a', 1, 0.9, 'state_board')]])

    const semantic = gateCandidates(candidates, DEFAULT_RETRIEVAL_CONFIG)
    const structural = gateCandidates(candidates, DEFAULT_RETRIEVAL_CONFIG, { structural: true })

    expect(semantic.passed).toHaveLength(0)
    expect(semantic.belowAbsolute).toBe(1)
    expect(structural.passed.map(candidate => candidate.entityId)).toEqual(['st_a'])
    expect(structural.floors.structural).toBe(true)
  })

  it('给定查询含相对时间词当门控则 time 通道可作为纯时间查询的结构绝对证据', async () => {
    const timed = new FakeStore()
    timed.channelHits.time = [hit('st_yesterday', 1, 0.9, 'time')]
    seed(timed, ['st_yesterday'])
    const timedResult = await makeEngine(timed).recall({ query: '昨天', now: FIXED_NOW })

    const semantic = new FakeStore()
    semantic.channelHits.time = [hit('st_any', 1, 0.9, 'time')]
    seed(semantic, ['st_any'])
    const semanticResult = await makeEngine(semantic).recall({ query: 'needle', now: FIXED_NOW })

    expect(timedResult.hits.map(entry => entry.entityId)).toEqual(['st_yesterday'])
    expect(semanticResult.hits).toHaveLength(0)
    expect(semanticResult.emptyReason?.code).toBe('no-absolute-evidence')
  })

  it('给定图扩展来源种子有绝对证据当扩展候选无直接通道则按种子证据放行', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = [hit('mem_seed', 1, 0.5, 'fulltext')]
    store.expansions = [expansion({ entityId: 'mem_hop', fromId: 'mem_seed', hop: 1, score: 0.5 })]
    seed(store, ['mem_seed', 'mem_hop'])

    const result = await makeEngine(store).recall({ query: 'needle', now: FIXED_NOW })

    expect(result.hits.map(entry => entry.entityId)).toContain('mem_hop')
    const hop = result.hits.find(entry => entry.entityId === 'mem_hop')
    expect(hop?.expanded).toBe(true)
    expect(hop?.why.some(line => line.startsWith('link:hop1'))).toBe(true)
  })

  it('两个互为成员的链同时通过门控时保留排名更高的一条，避免相互折叠成空', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = [hit('ch_a', 1, 0.5, 'fulltext'), hit('ch_b', 2, 0.5, 'fulltext')]
    for (const [id, other] of [['ch_a', 'ch_b'], ['ch_b', 'ch_a']] as const) {
      store.entitiesById.set(id, entity({ id, kind: 'chain', group: [other] }))
      store.summariesById.set(id, summary({ id, kind: 'chain', title: id }))
    }
    const result = await makeEngine(store).recall({ query: 'needle', now: FIXED_NOW })
    expect(result.hits.map(item => item.entityId)).toEqual(['ch_a'])
    expect(store.getCalls.length).toBeLessThanOrEqual(4)
  })

  it('弱全文种子不能把背景时间分拿来当作全文分放行邻居', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = [hit('mem_seed', 1, 0.021, 'fulltext')]
    store.channelHits.time = [hit('mem_seed', 2, 0.95, 'time')]
    store.expansions = [expansion({ entityId: 'mem_hop', fromId: 'mem_seed', hop: 1 })]
    seed(store, ['mem_seed', 'mem_hop'])
    const result = await makeEngine(store).recall({ query: 'needle', now: FIXED_NOW })
    expect(result.hits).toEqual([])
    expect(result.emptyReason?.code).toBe('no-absolute-evidence')
  })

  it('给定图扩展种子只有弱全文分当扩展候选则既无共识也无绝对证据、不返回', () => {
    const stageOne = new Map<StageOneChannel, readonly ChannelHit[]>([
      ['fulltext', [hit('mem_seed', 1, 0.021, 'fulltext')]],
    ])
    const candidates = fuseStageOne(stageOne, WEIGHTS, DEFAULT_RETRIEVAL_CONFIG.rrfK)
    applyExpansions(
      candidates,
      [expansion({ entityId: 'mem_hop', fromId: 'mem_seed', hop: 1 })],
      collectSeeds(stageOne, DEFAULT_RETRIEVAL_CONFIG),
      new Map(),
      WEIGHTS,
      DEFAULT_RETRIEVAL_CONFIG,
    )

    const outcome = gateCandidates([...candidates.values()], DEFAULT_RETRIEVAL_CONFIG)

    expect(outcome.passed).toHaveLength(0)
    // 种子先被绝对门控淘汰；2 跳候选的 links 原始分（0.021×0.5）连通道下限都不到。
    expect(outcome.belowAbsolute).toBe(1)
    expect(outcome.rejected.some(rejection => rejection.entityId === 'mem_hop' && rejection.code === 'below-raw')).toBe(true)
  })
})
