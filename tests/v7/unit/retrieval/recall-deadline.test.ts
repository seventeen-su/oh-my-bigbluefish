import { describe, expect, it } from 'vitest'
import type { RecallEventInput } from '../../../../packages/v7/src/ports/observability.js'
import type { EntityPriorFeatures, EntitySummary } from '../../../../packages/v7/src/ports/search.js'
import type { ChannelHit } from '../../../../packages/v7/src/ports/search.js'
import { FakeStore, FIXED_NOW, entity, hit, makeEngine, summary } from './fake.js'

function seed(store: FakeStore, ids: readonly string[]): void {
  for (const id of ids) store.summariesById.set(id, summary({ id, title: id }))
}

/** 摘要读取永不返回：只有总 deadline 能结束等待（不依赖真实耗时/定时器抖动）。 */
class SlowSummariesStore extends FakeStore {
  override async summaries(): Promise<EntitySummary[]> {
    return new Promise<EntitySummary[]>(() => {})
  }
}

/** 精排富化永不返回：命中仍应返回（用初排分数），只是少一个先验证据。 */
class SlowFeaturesStore extends FakeStore {
  override async priorFeatures(): Promise<EntityPriorFeatures[]> {
    return new Promise<EntityPriorFeatures[]>(() => {})
  }
}

/** 事件写入永不返回：捕获调用参数，证明超时前只提交一个完整的批量，不会写第二次。 */
class HangingRecallStore extends FakeStore {
  readonly recallCalls: RecallEventInput[] = []
  readonly timeouts: (number | undefined)[] = []
  invocationCount = 0

  override async recordRecall(events: readonly RecallEventInput[], timeoutMs?: number): Promise<void> {
    this.invocationCount += 1
    this.recallCalls.push(...events)
    this.timeouts.push(timeoutMs)
    return new Promise<void>(() => {})
  }
}

/** 访问计数永不返回：命中必须先返回，不能被访问计数拖住。 */
class HangingAccessStore extends FakeStore {
  readonly accessed: string[][] = []

  async markAccessed(ids: readonly string[]): Promise<void> {
    this.accessed.push([...ids])
    return new Promise<void>(() => {})
  }
}

function elapsedOf(startedAt: number): number {
  return performance.now() - startedAt
}

describe('召回管线总 deadline（后处理也受同一预算约束）', () => {
  it('给定摘要读取永不返回当总预算 150ms 则召回在预算附近返回 deadline 空结果', async () => {
    const store = new SlowSummariesStore()
    store.channelHits.fulltext = [hit('mem_a', 1, 0.5, 'fulltext')]
    seed(store, ['mem_a'])
    const engine = makeEngine(store, undefined, undefined, { totalBudgetMs: 150 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: 'needle', now: FIXED_NOW })
    const elapsed = elapsedOf(startedAt)

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason?.code).toBe('deadline')
    expect(result.emptyReason?.message).toContain('实体摘要读取')
    expect(result.emptyReason?.message).toContain('总预算')
    expect(result.warnings.some(warning => warning.includes('总预算') && warning.includes('实体摘要读取'))).toBe(true)
    // 不再等 summaries：总预算 150ms，留出 250ms 给 CI 抖动，但不能退回“无限等待”。
    expect(elapsed).toBeLessThan(800)
  })

  it('给定精排富化永不返回当总预算 150ms 则命中仍返回、只用初排分数并留 warning', async () => {
    const store = new SlowFeaturesStore()
    store.channelHits.fulltext = [hit('mem_a', 1, 0.5, 'fulltext')]
    seed(store, ['mem_a'])
    store.entitiesById.set('mem_a', entity({
      id: 'mem_a',
      pinned: true,
      confidence: 1,
      adoptionCount: 5,
      utilityConfidence: 0.9,
    }))
    const engine = makeEngine(store, undefined, undefined, { totalBudgetMs: 150 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: 'needle', now: FIXED_NOW })
    const elapsed = elapsedOf(startedAt)

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_a'])
    // 富化被跳过：pinned 乘数不参与打分（其它中性先验仍可有），命中保留。
    expect(result.hits[0]?.why.some(line => line.startsWith('prior:pinned='))).toBe(false)
    expect(result.warnings.some(warning => warning.includes('批量富化') && warning.includes('总预算'))).toBe(true)
    expect(elapsed).toBeLessThan(800)
  })

  it('给定 recall_event 永不返回当总预算 200ms 则只提交一个完整批量且结果按预算返回', async () => {
    const store = new HangingRecallStore()
    store.channelHits.fulltext = [hit('mem_a', 1, 0.5, 'fulltext')]
    store.channelHits.vector = [hit('mem_a', 1, 0.8, 'vector')]
    seed(store, ['mem_a'])
    const engine = makeEngine(store, undefined, undefined, { totalBudgetMs: 200 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: 'needle', now: FIXED_NOW })
    const elapsed = elapsedOf(startedAt)

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_a'])
    expect(store.invocationCount).toBe(1)
    // 一次调用就是一个完整批量（两个通道各一行），超时不会拆成两次半写。
    expect(store.recallCalls.map(event => event.channel)).toEqual(['fulltext', 'vector'])
    expect(store.timeouts[0]).toBeGreaterThan(0)
    expect(store.timeouts[0]).toBeLessThanOrEqual(200)
    expect(result.warnings.some(warning => warning.includes('recall_event') && warning.includes('总预算'))).toBe(true)
    expect(elapsed).toBeLessThan(800)
  })

  it('给定访问计数永不返回当总预算 150ms 则命中先返回并留可解释 warning', async () => {
    const store = new HangingAccessStore()
    store.channelHits.fulltext = [hit('mem_a', 1, 0.5, 'fulltext')]
    seed(store, ['mem_a'])
    const engine = makeEngine(store, undefined, undefined, { totalBudgetMs: 150 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: 'needle', now: FIXED_NOW })
    const elapsed = elapsedOf(startedAt)

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_a'])
    expect(store.accessed).toEqual([['mem_a']])
    expect(result.warnings.some(warning => warning.includes('访问计数更新') && warning.includes('不影响召回结果'))).toBe(true)
    expect(elapsed).toBeLessThan(800)
  })

  it('给定每一步都很快当总预算 1500ms 则正常返回且没有 deadline warning', async () => {
    const store = new FakeStore()
    const hits: ChannelHit[] = [hit('mem_a', 1, 0.5, 'fulltext')]
    store.channelHits.fulltext = hits
    seed(store, ['mem_a'])
    const engine = makeEngine(store)

    const result = await engine.recall({ query: 'needle', now: FIXED_NOW })

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_a'])
    expect(result.emptyReason).toBeUndefined()
    expect(result.warnings.some(warning => warning.includes('总预算'))).toBe(false)
    expect(result.timings?.postMs ?? 0).toBeGreaterThanOrEqual(0)
  })
})
