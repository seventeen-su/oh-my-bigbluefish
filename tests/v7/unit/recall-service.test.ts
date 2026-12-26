import { describe, expect, it } from 'vitest'
import { RecallService, formatRecall, recallScenarioForQuery } from '../../../packages/v7/src/app/recall.js'
import type { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { FakeStore, entity, expansion, hit, makeEngine, summary } from './retrieval/fake.js'
import { createRetrievalConfig } from '../../../packages/v7/src/retrieval/config.js'
import type { RecallHit, RecallRequest, RecallResult } from '../../../packages/v7/src/retrieval/types.js'

function engineWithCapture(): { engine: RecallEngine; requests: RecallRequest[] } {
  const requests: RecallRequest[] = []
  const engine = {
    async recall(request: RecallRequest): Promise<RecallResult> {
      requests.push(request)
      return {
        traceId: 'trc_test',
        configVersion: 'test',
        scenario: request.scenario ?? 'manual',
        query: request.query,
        hits: [],
        channelErrors: [],
        channels: [],
        expansion: { seeds: 0, expanded: 0, chains: 0 },
        warnings: [],
      }
    },
  } as unknown as RecallEngine
  return { engine, requests }
}

const context = { sessionId: 'session-t2-chain', cwd: '/workspace' }
const memberId = 'mem_econnreset'
const chainId = 'chain_network'
const memberTitle = 'ECONNRESET 根因与恢复步骤'
const chainTitle = '网络故障目录'

function networkChain(): FakeStore {
  const store = new FakeStore()
  store.summariesById.set(memberId, summary({ id: memberId, title: memberTitle, snippet: '连接泄漏，先重建连接池。' }))
  store.entitiesById.set(memberId, entity({ id: memberId, title: memberTitle, pinned: true }))
  store.entitiesById.set(chainId, entity({ id: chainId, kind: 'chain', title: chainTitle, group: [memberId] }))
  store.summariesById.set(chainId, summary({ id: chainId, kind: 'chain', title: chainTitle, childCount: 1 }))
  return store
}

describe('T2 按实际投递折叠链成员', () => {
  it('默认 compact 字符预算未展示弱父链时保留强独立成员和所属链', async () => {
    const store = networkChain()
    const noise = Array.from({ length: 22 }, (_, i) => `mem_${String(i).padStart(36, '0')}`)
    const ordered = [memberId, ...noise.slice(0, 8), chainId, ...noise.slice(8)]
    store.channelHits.fulltext = ordered.map((id, index) => hit(id, index + 1, 0.8, 'fulltext'))
    store.channelHits.time = ordered.map((id, index) => hit(id, index + 1, 0.8, 'time'))
    for (const id of noise) store.summariesById.set(id, summary({
      id, title: `ECONNRESET ${'复核引用'.repeat(30)}`, snippet: `ECONNRESET ${'历史案例待排查'.repeat(80)}`,
    }))
    store.summariesById.set(chainId, summary({ id: chainId, kind: 'chain', title: chainTitle, childCount: 1,
      snippet: `ECONNRESET ${'目录聚合背景'.repeat(70)}` }))
    const delivered: string[][] = []
    const service = new RecallService(makeEngine(store), undefined, injection => delivered.push(injection.hits.map(item => item.id)))
    const none = await service.recall({ query: 'ECONNRESET', expand: 'none' }, context)
    const result = await service.recall({ query: 'ECONNRESET' }, context)
    expect(none).toMatchObject({ ok: true, value: expect.stringContaining(memberTitle) })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toContain(`1. [memory] ${memberTitle}（${memberId}）`)
    expect(result.value).toContain(`所属链：${chainTitle}（${chainId}）`)
    expect(result.value).not.toContain(`[chain] ${chainTitle}`)
    expect(result.value.length).toBeLessThanOrEqual(4096)
    expect(delivered[1]?.[0]).toBe(memberId)
    expect(delivered[1]).not.toContain(chainId)
    expect(delivered[1]?.length).toBeLessThanOrEqual(10)
  })

  it('可见父链折叠直接成员并给下一候选补位，limit=1 时不让低位链吞成员', async () => {
    const store = networkChain()
    const other = 'mem_unrelated_chain'
    store.summariesById.set(other, summary({ id: other, title: '独立的第二条证据' }))
    store.channelHits.fulltext = [memberId, chainId, other].map((id, i) => hit(id, i + 1, 0.8, 'fulltext'))
    const delivered: string[][] = []
    const service = new RecallService(makeEngine(store), undefined, injection => delivered.push(injection.hits.map(item => item.id)))
    const single = await service.recall({ query: 'ECONNRESET', limit: 1 }, context)
    expect(single).toMatchObject({ ok: true, value: expect.stringContaining(memberTitle) })
    const two = await service.recall({ query: 'ECONNRESET', limit: 2 }, context)
    expect(two).toMatchObject({ ok: true, value: expect.stringContaining('直接成员：1') })
    expect(delivered).toEqual([[memberId], [chainId, other]])
    expect(store.recallEvents.map(event => event.entityId)).toEqual([memberId, chainId, other])
  })

  it('隔离父链且不泄露危险归属标题，独立成员仍投递和计账', async () => {
    const store = networkChain()
    const poison = 'password=fixture-secret'
    store.entitiesById.set(memberId, entity({ id: memberId, title: memberTitle }))
    store.channelHits.fulltext = [chainId, memberId].map((id, i) => hit(id, i + 1, 0.8, 'fulltext'))
    store.summariesById.set(chainId, summary({ id: chainId, kind: 'chain', title: poison }))
    store.entitiesById.set(chainId, entity({ id: chainId, kind: 'chain', title: poison, group: [memberId] }))
    const delivered: { hits: readonly { id: string }[]; quarantinedIds?: readonly string[] }[] = []
    const service = new RecallService(makeEngine(store), undefined, injection => delivered.push(injection))
    const result = await service.recall({ query: 'ECONNRESET', limit: 1, explain: true }, context)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toContain(memberTitle)
    expect(result.value).toContain(`所属链：${chainId}`)
    expect(result.value).toContain('已隔离 1 条')
    expect(result.value).not.toContain(poison)
    expect(delivered[0]).toMatchObject({ hits: [{ id: memberId }], quarantinedIds: [chainId] })
    expect(store.recallEvents.map(event => event.entityId)).toEqual([memberId])
  })

  it('候选父链只依赖其直接成员时，不能折叠掉自己的可见来源', async () => {
    const store = networkChain()
    store.channelHits.fulltext = [hit(memberId, 1, 0.8, 'fulltext')]
    store.expansions = [expansion({ entityId: chainId, fromId: memberId, chainId })]
    // 图扩展必须足够高分进入最终候选，否则此测试不会经过折叠逻辑。
    const config = createRetrievalConfig({ scenarios: { manual: { weights: { links: 2 } } } })
    const delivered: string[][] = []
    const engine = makeEngine(store, config)
    const service = new RecallService(engine, undefined, injection => delivered.push(injection.hits.map(item => item.id)))
    const result = await service.recall({ query: 'ECONNRESET', expand: 'chain' }, context)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toContain(memberTitle)
    expect(result.value).toContain(`所属链：${chainTitle}`)
    expect(result.value).not.toContain('[chain]')
    expect(delivered).toEqual([[memberId]])
  })

  it('实际可见的独立父链折叠种子后，弱邻居不借其它强命中续命', async () => {
    const store = networkChain()
    const independent = 'mem_independent'
    const neighbor = 'mem_neighbor'
    store.channelHits.fulltext = [memberId, chainId, independent].map((id, index) => hit(id, index + 1, 0.8, 'fulltext'))
    store.summariesById.set(independent, summary({ id: independent, title: '另外的独立证据' }))
    store.summariesById.set(neighbor, summary({ id: neighbor, title: '不具备直接证据的链接邻居' }))
    store.expansions = [expansion({ entityId: neighbor, fromId: memberId })]
    const engine = makeEngine(store, createRetrievalConfig({ scenarios: { manual: { weights: { links: 2 } } } }))
    const delivered: string[][] = []
    const service = new RecallService(engine, undefined, injection => delivered.push(injection.hits.map(item => item.id)))
    // 没有链折叠时，这条邻居确实能过门且与真实来源同时展示。
    await service.recall({ query: 'ECONNRESET', expand: 'links' }, context)
    const result = await service.recall({ query: 'ECONNRESET' }, context)
    expect(delivered[0]).toContain(neighbor)
    expect(delivered[1]).toEqual([chainId, independent])
    expect(result).toMatchObject({ ok: true, value: expect.not.stringContaining('不具备直接证据的链接邻居') })
  })

  it('嵌套环保留一个排名靠前的代表；多父成员被可见父链折叠一次', async () => {
    const store = networkChain()
    const cycle = 'chain_cycle'
    const secondParent = 'chain_secondary'
    store.entitiesById.set(chainId, entity({ id: chainId, kind: 'chain', title: chainTitle, group: [cycle, memberId] }))
    store.entitiesById.set(cycle, entity({ id: cycle, kind: 'chain', title: '环形目录', group: [chainId, memberId] }))
    store.entitiesById.set(secondParent, entity({ id: secondParent, kind: 'chain', title: '同一个成员的另一个归属', group: [memberId] }))
    for (const id of [cycle, secondParent]) store.summariesById.set(id, summary({ id, kind: 'chain', title: id }))
    store.channelHits.fulltext = [chainId, cycle, memberId, secondParent].map((id, i) => hit(id, i + 1, 0.8, 'fulltext'))
    const delivered: string[][] = []
    const service = new RecallService(makeEngine(store), undefined, injection => delivered.push(injection.hits.map(item => item.id)))
    const result = await service.recall({ query: 'ECONNRESET' }, context)
    expect(result).toMatchObject({ ok: true, value: expect.stringContaining('命中 2 条') })
    expect(delivered[0]).toEqual([chainId, secondParent])
    expect(store.recallEvents.map(event => event.entityId)).toEqual([chainId, secondParent])
  })
})

describe('RecallService 场景选择', () => {
  it('真实引擎在 limit 和审计之前过滤弱向量与隐式结构证据，只扩展强种子', async () => {
    const store = new FakeStore()
    store.channelHits.vector = [hit('mem_weak', 1, 0.55, 'vector'), hit('mem_strong', 2, 0.61, 'vector')]
    store.channelHits.time = [hit('mem_weak', 1, 0.95, 'time')]
    for (const id of ['mem_weak', 'mem_strong']) store.summariesById.set(id, summary({ id, title: id }))
    const result = await new RecallService(makeEngine(store)).recall(
      { query: '上次之前的部署状态', limit: 1 }, { sessionId: 'session-1', cwd: '/workspace' },
    )
    expect(result).toMatchObject({ ok: true, value: expect.stringContaining('mem_strong') })
    expect(store.expandCalls[0]?.seeds).toEqual(['mem_strong'])
    expect(store.recallEvents.map(event => event.entityId)).toEqual(['mem_strong'])
  })

  it('显式状态或时间范围可单独作为结构证据，无参数时只有弱证据返回空', async () => {
    const store = new FakeStore()
    const context = { sessionId: 'session-1', cwd: '/workspace' }
    const service = new RecallService(makeEngine(store))
    store.channelHits.state_board = [hit('st_board', 1, 0.9, 'state_board')]
    store.channelHits.time = [hit('st_time', 1, 0.8, 'time')]
    for (const id of ['st_board', 'st_time']) {
      store.summariesById.set(id, summary({ id, kind: 'state', title: id, status: 'waiting' }))
    }
    const query = '昨天的状态'
    expect(await service.recall({ query }, context)).toMatchObject({ value: expect.stringContaining('无强相关记忆') })
    expect(store.recallEvents).toEqual([])
    expect(await service.recall({ query, status: ['waiting'] }, context)).toMatchObject({ value: expect.stringContaining('st_board') })
    expect(await service.recall({ query, timeFrom: '2026-11-01T00:00:00Z' }, context)).toMatchObject({ value: expect.stringContaining('st_time') })
    expect(store.recallEvents.map(event => event.entityId)).toEqual(['st_board', 'st_time'])
  })

  it('用户提到上次/之前时使用 last-time 场景', async () => {
    const { engine, requests } = engineWithCapture()
    const result = await new RecallService(engine).recall(
      { query: '上次那个决定是什么' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(result.ok).toBe(true)
    expect(requests[0]?.scenario).toBe('last-time')
  })

  it('普通查询保持 manual 场景', async () => {
    const { engine, requests } = engineWithCapture()
    await new RecallService(engine).recall(
      { query: '当前项目状态' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(requests[0]?.scenario).toBe('manual')
  })

  it('场景检测覆盖中文与英文触发词', () => {
    expect(recallScenarioForQuery('之前讨论的方案')).toBe('last-time')
    expect(recallScenarioForQuery('what did we decide previously')).toBe('last-time')
    expect(recallScenarioForQuery('实现当前接口')).toBe('manual')
  })

  it('T2 输出全部 limit 命中而不是固定截断到 8 条', () => {
    const hits: RecallHit[] = Array.from({ length: 12 }, (_, index) => ({
      entityId: `mem_${String(index).padStart(4, '0')}`,
      kind: 'memory',
      title: `命中 ${index + 1}`,
      snippet: 'snippet',
      category: 'fact',
      scope: { kind: 'global' },
      updatedAt: '2026-11-23T00:00:00.000Z',
      score: 1,
      fusedScore: 0.02,
      why: ['test'],
      channels: ['fulltext'],
      rawScores: { fulltext: 0.1 },
      chainSiblings: [],
      historyCount: 0,
      lifecycle: 'active',
    }))
    const text = formatRecall({
      traceId: 'trc_test',
      configVersion: 'test',
      scenario: 'manual',
      query: 'query',
      hits,
      channelErrors: [],
      channels: [],
      expansion: { seeds: 0, expanded: 0, chains: 0 },
      warnings: [],
    })
    expect(text).toContain('12. [fact] 命中 12')
  })

  it('手动检索按最低相关度过滤低分命中，不拿不相干条目凑满 limit', async () => {
    const hit = (index: number, score: number): RecallHit => ({
      entityId: `mem_${String(index).padStart(4, '0')}`,
      kind: 'memory',
      title: `命中 ${index}`,
      snippet: 'snippet',
      category: 'fact',
      scope: { kind: 'global' },
      updatedAt: '2026-11-23T00:00:00.000Z',
      score,
      fusedScore: score / 10,
      why: ['test'],
      channels: ['fulltext'],
      rawScores: { fulltext: score / 10 },
      chainSiblings: [],
      historyCount: 0,
      lifecycle: 'active',
    })
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        return {
          traceId: 'trc_test',
          configVersion: 'test',
          scenario: request.scenario ?? 'manual',
          query: request.query,
          hits: [hit(1, 1), hit(2, 0.7), hit(3, 0.3), hit(4, 0.1)],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 0, expanded: 0, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine
    const result = await new RecallService(engine, undefined, undefined, { manualScoreFloor: 0.55 }).recall(
      { query: '当前项目状态' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain('命中 2 条')
    expect(result.value).toContain('过滤掉 2 条低相关命中')
    expect(result.value).toContain('缺少绝对证据')
    expect(result.value).toContain('低于 0.55×最高分')
    expect(result.value).not.toContain('命中 3. ')
  })

  it('最高分很低且没有绝对证据时返回无强相关记忆，而不是保留弱命中', async () => {
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        return {
          traceId: 'trc_test',
          configVersion: 'test',
          scenario: request.scenario ?? 'manual',
          query: request.query,
          hits: [{
            entityId: 'mem_0001',
            kind: 'memory',
            title: '弱命中',
            snippet: 'snippet',
            category: 'fact',
            scope: { kind: 'global' },
            updatedAt: '2026-11-23T00:00:00.000Z',
            score: 0.01,
            fusedScore: 0.001,
            why: ['test'],
            channels: ['vector'],
            rawScores: { vector: 0.3 },
            chainSiblings: [],
            historyCount: 0,
            lifecycle: 'active',
          }],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 0, expanded: 0, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine
    const result = await new RecallService(engine, undefined, undefined, { manualScoreFloor: 0.55 }).recall(
      { query: '当前项目状态' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain('无强相关记忆')
    expect(result.value).toContain('空结果不等于库里没有')
    expect(result.value).not.toContain('弱命中')
  })

  it('nonsense query 只有 0.52–0.57 向量和图扩展/结构通道时返回空反馈', async () => {
    const hit = (entityId: string, vector: number, channels: RecallHit['channels'], raw: RecallHit['rawScores']): RecallHit => ({
      entityId,
      kind: 'memory',
      title: entityId,
      snippet: 'snippet',
      category: 'fact',
      scope: { kind: 'global' },
      updatedAt: '2026-11-23T00:00:00.000Z',
      score: 0.02,
      fusedScore: 0.002,
      why: ['test'],
      channels,
      rawScores: { vector, ...raw },
      chainSiblings: [],
      historyCount: 0,
      lifecycle: 'active',
    })
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        return {
          traceId: 'trc_nonsense',
          configVersion: 'test',
          scenario: request.scenario ?? 'manual',
          query: request.query,
          hits: [
            hit('mem_a', 0.521, ['vector', 'time', 'state_board'], { time: 0.81, state_board: 0.98 }),
            hit('mem_b', 0.556, ['vector', 'links'], { links: 0.28 }),
            hit('mem_c', 0.572, ['vector'], {}),
          ],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 3, expanded: 2, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine
    const result = await new RecallService(engine, undefined, undefined, {
      manualScoreFloor: 0.55,
      manualVectorStrongFloor: 0.6,
      manualVectorConsensusFloor: 0.52,
    }).recall(
      { query: 'xyzzy_nonexistent_topic_7f3a9' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain('无强相关记忆')
    expect(result.value).not.toContain('mem_a')
    expect(result.value).not.toContain('mem_c')
  })

  it('只有显式 status 参数能保留 state_board 结构命中，泛词不算证据', async () => {
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        return {
          traceId: 'trc_state_query',
          configVersion: 'test',
          scenario: request.scenario ?? 'manual',
          query: request.query,
          hits: [{
            entityId: 'st_current',
            kind: 'state',
            title: '当前项目状态',
            snippet: '进行中',
            status: 'in_progress',
            scope: { kind: 'project', projectKey: '/workspace' },
            updatedAt: '2026-11-23T00:00:00.000Z',
            score: 0.02,
            fusedScore: 0.002,
            why: ['test'],
            channels: ['state_board'],
            rawScores: { state_board: 0.98 },
            chainSiblings: [],
            historyCount: 0,
            lifecycle: 'active',
          }],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 1, expanded: 0, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine
    const service = new RecallService(engine)
    const context = { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' }
    const implicit = await service.recall({ query: '当前项目状态' }, context)
    expect(implicit).toMatchObject({ ok: true, value: expect.stringContaining('无强相关记忆') })
    const result = await service.recall({ query: '当前项目状态', status: ['in_progress'] }, context)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain('当前项目状态')
  })

  it('单独的强向量仍可作为手动召回证据', async () => {
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        return {
          traceId: 'trc_strong_vector',
          configVersion: 'test',
          scenario: request.scenario ?? 'manual',
          query: request.query,
          hits: [{
            entityId: 'mem_strong',
            kind: 'memory',
            title: '强向量命中',
            snippet: 'snippet',
            category: 'fact',
            scope: { kind: 'global' },
            updatedAt: '2026-11-23T00:00:00.000Z',
            score: 0.03,
            fusedScore: 0.002,
            why: ['test'],
            channels: ['vector'],
            rawScores: { vector: 0.61 },
            chainSiblings: [],
            historyCount: 0,
            lifecycle: 'active',
          }],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 1, expanded: 0, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine
    const result = await new RecallService(engine).recall(
      { query: '强向量查询' },
      { sessionId: 'session-1', cwd: '/workspace', projectKey: '/workspace' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain('强向量命中')
  })
})
