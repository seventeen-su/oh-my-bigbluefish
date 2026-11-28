import { describe, expect, it } from 'vitest'
import type { ChannelHit } from '../../../../packages/v7/src/ports/search.js'
import type { RecallEngine } from '../../../../packages/v7/src/retrieval/engine.js'
import { compileRetrievalPlan, parseRetrievalPlan } from '../../../../packages/v7/src/retrieval/compiler.js'
import { createStageOneProviders, runProviderSet } from '../../../../packages/v7/src/retrieval/providers/index.js'
import type { RecallHit, RecallRequest } from '../../../../packages/v7/src/retrieval/types.js'
import type { RecallResult } from '../../../../packages/v7/src/retrieval/types.js'
import { buildEventRecallText } from '../../../../packages/v7/src/recall/resident.js'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../../packages/v7/src/retrieval/config.js'
import { FakeEmbedder, FakeStore, FIXED_NOW } from './fake.js'

const ANCHOR = Date.parse(FIXED_NOW)
const COMPILE = { config: DEFAULT_RETRIEVAL_CONFIG, now: FIXED_NOW, executionAnchorMs: ANCHOR }

class QueryEmbedder extends FakeEmbedder {
  readonly queryCalls: string[][] = []

  async embedQuery(texts: readonly string[]): Promise<number[][]> {
    this.queryCalls.push([...texts])
    return this.embed(texts)
  }
}

function stateHit(): RecallHit {
  return {
    entityId: 'st_0123456789abcdef0123456789abcdef',
    kind: 'state',
    title: '状态标题',
    snippet: '进行中',
    scope: { kind: 'project', projectKey: '/workspace' },
    updatedAt: FIXED_NOW,
    score: 1,
    fusedScore: 0.02,
    why: ['test'],
    channels: ['state_board'],
    rawScores: { state_board: 1 },
    chainSiblings: [],
    historyCount: 0,
    lifecycle: 'active',
  }
}

const FOCUS = {
  intent: '帮我修复部署回滚的连接池错误',
  error: 'ECONNRESET at /src/pool.ts 连接被重置',
  tool: 'read_file /src/pool.ts',
  context: '上一轮我们聊到测试偏好',
}

describe('聚焦查询（T1 request 结构）', () => {
  it('给定 focus 当编译则全文吃 error/tool/intent、向量只吃 intent/context', () => {
    const plan = compileRetrievalPlan({ query: 'legacy blob', focus: FOCUS }, COMPILE)

    expect(plan.queries.fulltext).toContain(FOCUS.error)
    expect(plan.queries.fulltext).toContain(FOCUS.tool)
    expect(plan.queries.fulltext).toContain(FOCUS.intent)
    expect(plan.queries.fulltext).not.toContain(FOCUS.context)
    expect(plan.queries.vector).toContain(FOCUS.intent)
    expect(plan.queries.vector).toContain(FOCUS.context)
    expect(plan.queries.vector).not.toContain('ECONNRESET')
    expect(plan.queries.singleChar).toBe(FOCUS.intent)
    expect(plan.queries.trigger).toBe(plan.queries.fulltext)
    // 精确信号从所有聚焦片段合并，而不是只从旧 query。
    expect(plan.signals.paths).toContain('/src/pool.ts')
    expect(plan.signals.errorCodes).toContain('ECONNRESET')
  })

  it('给定 focus 里的意图含相对时间当编译则时间窗按意图解析而不是旧 query', () => {
    const legacy = compileRetrievalPlan({ query: '昨天的构建错误' }, COMPILE)
    const focused = compileRetrievalPlan({
      query: 'blob 没有时间词',
      focus: { intent: '昨天的构建错误', error: 'TS2304 报错' },
    }, COMPILE)

    expect(focused.time.lookback).toEqual(legacy.time.lookback)
  })

  it('给定 focus 当计划 JSON 往返则聚焦查询与信号不丢', () => {
    const plan = compileRetrievalPlan({ query: 'legacy blob', focus: FOCUS }, COMPILE)
    const parsed = parseRetrievalPlan(JSON.parse(JSON.stringify(plan)))

    expect(parsed.queries).toEqual(plan.queries)
    expect(parsed.signals).toEqual(plan.signals)
    expect(parsed.hash).toBe(plan.hash)
  })

  it('给定 focus 当执行阶段一 provider 则 fulltext 用全文聚焦、vector 走 embedQuery', async () => {
    const store = new FakeStore()
    store.channelHits.fulltext = []
    const embedder = new QueryEmbedder()
    const plan = compileRetrievalPlan({ query: 'legacy blob', focus: FOCUS }, COMPILE)
    const providers = createStageOneProviders().filter(provider => provider.channel === 'fulltext' || provider.channel === 'vector')

    const outcomes = await runProviderSet(providers, plan, { store, embedder }, { nowMs: ANCHOR })

    expect(store.calls.fulltext[0]?.query).toBe(plan.queries.fulltext)
    expect(embedder.queryCalls).toEqual([[plan.queries.vector]])
    expect(outcomes.map(outcome => outcome.status)).toEqual(['empty', 'empty'])
  })

  it('给定旧 fake 没有 embedQuery 当执行 vector provider 则回退 embed（兼容）', async () => {
    const store = new FakeStore()
    const embedder = new FakeEmbedder()
    const plan = compileRetrievalPlan({ query: '向量查询', focus: FOCUS }, COMPILE)
    const providers = createStageOneProviders().filter(provider => provider.channel === 'vector')

    await runProviderSet(providers, plan, { store, embedder }, { nowMs: ANCHOR })

    expect(embedder.embedCalls).toEqual([[plan.queries.vector]])
  })

  it('给定 focus 的 intent 很短而 error 很长当 single_char 执行则只按 intent 回退', async () => {
    const store = new FakeStore()
    store.channelHits.single_char = [{ entityId: 'mem_cat', rank: 1, rawScore: 1, channel: 'single_char' } as ChannelHit]
    const plan = compileRetrievalPlan({
      query: 'legacy blob',
      focus: { intent: '猫', error: 'ECONNRESET 连接池被打满 /src/pool.ts' },
    }, COMPILE)
    const providers = createStageOneProviders().filter(provider => provider.channel === 'single_char')

    const outcomes = await runProviderSet(providers, plan, { store, embedder: new FakeEmbedder() }, {
      nowMs: ANCHOR,
      previous: new Map(),
    })

    expect(outcomes[0]?.status).toBe('ok')
    expect(store.calls.single_char[0]?.query).toBe('猫')
  })

  it('给定 T1 组装器收到 focus 当调用引擎则 request 带 focus，空 query 用意图兜底', async () => {
    const requests: RecallRequest[] = []
    const engine = {
      async recall(request: RecallRequest): Promise<RecallResult> {
        requests.push(request)
        return {
          traceId: 'trc_focus',
          configVersion: 'test',
          scenario: 'tool-error',
          query: request.query,
          hits: [stateHit()],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 1, expanded: 0, chains: 0 },
          warnings: [],
        }
      },
    } as unknown as RecallEngine

    const text = await buildEventRecallText(
      engine,
      { sessionId: 'session-focus', cwd: '/workspace', projectKey: '/workspace' },
      '',
      'tool-error',
      400,
      undefined,
      undefined,
      { intent: '修复连接池报错', error: 'ECONNRESET' },
    )

    expect(requests).toHaveLength(1)
    expect(requests[0]?.focus).toEqual({ intent: '修复连接池报错', error: 'ECONNRESET' })
    expect(requests[0]?.query).toBe('修复连接池报错')
    expect(text).toContain('[OMB 事件召回]')
    expect(text).toContain('状态标题')
  })
})
