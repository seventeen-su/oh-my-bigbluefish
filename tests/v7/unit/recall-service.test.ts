import { describe, expect, it } from 'vitest'
import { RecallService, formatRecall, recallScenarioForQuery } from '../../../packages/v7/src/app/recall.js'
import type { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { FakeStore, hit, makeEngine, summary } from './retrieval/fake.js'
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
