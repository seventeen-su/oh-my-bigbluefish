import { describe, expect, it } from 'vitest'
import { RecallService } from '../../../../packages/v7/src/app/recall.js'
import type { RecallEngine } from '../../../../packages/v7/src/retrieval/engine.js'
import type { RecallRequest, RecallResult } from '../../../../packages/v7/src/retrieval/types.js'
import { buildEventRecallText } from '../../../../packages/v7/src/recall/resident.js'
import { FakeStore, FIXED_NOW, hit, makeEngine, summary } from './fake.js'

const PROJECT = 'D:/Program/xxx'
const CONTEXT = { sessionId: 'session-strict', cwd: PROJECT, projectKey: PROJECT }

interface Doc {
  readonly title: string
  readonly snippet: string
}

/** 所有候选都用同一份“过了原始分/绝对门控”的全文命中：差异只在切面。 */
function storeWith(docs: Record<string, Doc>): FakeStore {
  const store = new FakeStore()
  const ids = Object.keys(docs)
  store.channelHits.fulltext = ids.map((id, index) => hit(id, index + 1, 0.5, 'fulltext'))
  for (const id of ids) {
    const doc = docs[id] as Doc
    store.summariesById.set(id, summary({
      id,
      title: doc.title,
      snippet: doc.snippet,
      scope: { kind: 'project', projectKey: PROJECT },
    }))
  }
  return store
}

const DEPLOY: Doc = {
  title: '生产部署回滚与连接池排障记录',
  snippet: '上一次生产部署回滚时数据库连接池被打满，日志出现 ECONNRESET，根因是连接泄漏。',
}
const POSTMORTEM: Doc = {
  title: 'ECONNRESET 连接泄漏复盘',
  snippet: '连接池被打满后重启，记录排障步骤与重试。',
}
const DECOY: Doc = {
  title: '部署命令速查',
  snippet: '部署命令、回滚命令、查看日志命令的速查表。',
}
const POOL: Doc = {
  title: '连接池参数笔记',
  snippet: '连接池最大连接数与空闲连接回收时间。',
}
const T1: Doc = {
  title: '自动召回触发频率',
  snippet: '工具成功不重复召回，单步最多一次，空结果不注入。',
}

describe('严格自动召回（T1 多切面）', () => {
  it('自动投递无可达切面时零查询；多意图有一个可达就继续检索', async () => {
    const store = storeWith({ mem_deploy: DEPLOY, mem_post: POSTMORTEM })
    const engine = makeEngine(store)
    expect(await buildEventRecallText(engine, CONTEXT, 'xxx 项目', 'session-start')).toBe('')
    expect(Object.values(store.calls).flat()).toHaveLength(0)
    expect(store.expandCalls).toHaveLength(0)
    expect(store.summaryCalls).toHaveLength(0)
    const text = await buildEventRecallText(engine, CONTEXT, 'xxx 项目；ECONNRESET', 'session-start')
    expect(store.calls.fulltext).toHaveLength(1)
    expect(text).toContain('ECONNRESET')
  })

  it('给定只提项目名当严格召回则空，且原因是 insufficient-aspect-coverage', async () => {
    const store = storeWith({ mem_deploy: DEPLOY, mem_t1: T1 })

    const result = await makeEngine(store).recall({
      query: 'xxx 项目',
      focus: { intent: 'xxx 项目' },
      projectKey: PROJECT,
      strict: true,
      now: FIXED_NOW,
    })

    expect(result.hits).toEqual([])
    expect(result.emptyReason?.code).toBe('insufficient-aspect-coverage')
    expect(result.emptyReason?.details).toMatchObject({ required: 0, facets: 0, rejected: 2 })
    expect(result.emptyReason?.message).toContain('严格自动召回')
    expect(result.emptyReason?.message).toContain('whyNot：insufficient-aspect-coverage entity=')
    expect(result.warnings.some(message => message.includes('没有可用切面'))).toBe(true)
  })

  it('给定项目名加"其它工作"当严格召回则空，而同一请求宽松检索会返回候选（噪声对照）', async () => {
    const store = storeWith({ mem_deploy: DEPLOY, mem_t1: T1 })
    const query = 'xxx 项目其它工作怎么样了'
    const focus = { intent: query }

    const strict = await makeEngine(store).recall({ query, focus, projectKey: PROJECT, strict: true, now: FIXED_NOW })
    const loose = await makeEngine(store).recall({ query, focus, projectKey: PROJECT, now: FIXED_NOW })

    expect(strict.hits).toEqual([])
    expect(strict.emptyReason?.code).toBe('insufficient-aspect-coverage')
    // 宽松模式（T2 手动检索）语义不变：项目内候选仍可召回。
    expect(loose.hits.length).toBeGreaterThan(0)
    expect(loose.hits.every(entry => entry.aspects === undefined)).toBe(true)
  })

  it('给定项目名加 5 个具体切面且 3 个命中当严格召回则返回，且允许多条通过', async () => {
    const store = storeWith({ mem_deploy: DEPLOY, mem_postmortem: POSTMORTEM, mem_decoy: DECOY, mem_pool: POOL })
    const query = 'xxx 项目 连接池 排障 ECONNRESET 连接泄漏 部署回滚'

    const result = await makeEngine(store).recall({
      query,
      focus: { intent: query },
      projectKey: PROJECT,
      strict: true,
      now: FIXED_NOW,
    })

    const ids = result.hits.map(entry => entry.entityId)
    expect(ids).toHaveLength(2)
    expect(ids).toEqual(expect.arrayContaining(['mem_deploy', 'mem_postmortem']))
    expect(ids).not.toContain('mem_decoy')
    expect(ids).not.toContain('mem_pool')
    // 每条命中都带切面证据：命中 5/5 与 4/5，门槛 3。
    const deploy = result.hits.find(entry => entry.entityId === 'mem_deploy')
    expect(deploy?.aspects?.required).toBe(3)
    expect(deploy?.aspects?.hit).toHaveLength(5)
    expect(deploy?.aspects?.missing).toEqual([])
    const postmortem = result.hits.find(entry => entry.entityId === 'mem_postmortem')
    expect(postmortem?.aspects?.hit).toHaveLength(4)
    expect(postmortem?.why.some(line => line.startsWith('aspect:4/5 required=3'))).toBe(true)
    expect(result.warnings.some(message => message.includes('严格自动召回按切面淘汰 2 条候选'))).toBe(true)
  })

  it('给定 5 个切面只命中 2 个当严格召回则空，whyNot 带命中/缺失数量', async () => {
    const store = storeWith({ mem_deploy: DEPLOY })
    const query = 'xxx 项目 连接池 排障 限流 熔断 灰度'

    const result = await makeEngine(store).recall({
      query,
      focus: { intent: query },
      projectKey: PROJECT,
      strict: true,
      now: FIXED_NOW,
    })

    expect(result.hits).toEqual([])
    expect(result.emptyReason?.code).toBe('insufficient-aspect-coverage')
    expect(result.emptyReason?.details).toMatchObject({ required: 3, facets: 5, rejected: 1, bestHits: 2 })
    expect(result.emptyReason?.message).toContain('hits=2 required=3 reason=below-coverage')
    expect(result.emptyReason?.message).toContain('missing=[content:content:')
  })

  it('给定路径锚点命中当严格召回则返回（路径强命中不受 3 切面门槛限制）', async () => {
    const store = storeWith({
      mem_path: { title: '召回引擎接线', snippet: '严格召回在 packages/v7/src/retrieval/engine.ts 里接线。' },
      mem_other: { title: '发布流程', snippet: '发布前跑 typecheck、lint、test。' },
    })
    const query = 'packages/v7/src/retrieval/engine.ts'

    const result = await makeEngine(store).recall({
      query,
      focus: { intent: query },
      projectKey: PROJECT,
      strict: true,
      now: FIXED_NOW,
    })

    expect(result.hits.map(entry => entry.entityId)).toEqual(['mem_path'])
    expect(result.hits[0]?.aspects?.hit).toEqual(['anchor:path:packages/v7/src/retrieval/engine.ts'])
  })

  it('给定显式 channels 的结构查询当请求带 strict 则计划不套语义严格门（T0）', async () => {
    const store = new FakeStore()
    store.channelHits.state_board = [hit('st_current', 1, 0.9, 'state_board')]
    store.summariesById.set('st_current', summary({
      id: 'st_current',
      kind: 'state',
      title: '当前任务状态',
      snippet: '进行中',
      status: 'in_progress',
      scope: { kind: 'project', projectKey: PROJECT },
    }))
    const engine = makeEngine(store)
    const request: RecallRequest = {
      query: '当前项目 进行中',
      focus: { intent: '当前项目 进行中' },
      scenario: 'session-start',
      scope: 'project',
      projectKey: PROJECT,
      kind: 'state',
      status: ['in_progress'],
      channels: ['state_board'],
      strict: true,
      now: FIXED_NOW,
    }

    const plan = engine.compilePlan(request)
    const result = await engine.recall(request)

    expect(plan.strict).toMatchObject({ enabled: false, reason: 'structural-channels', required: 1 })
    expect(result.hits.map(entry => entry.entityId)).toEqual(['st_current'])
    // 结构查询不产生切面证据，也不因切面被淘汰。
    expect(result.hits[0]?.aspects).toBeUndefined()
  })

  it('给定严格召回无候选通过当 T1 装配则返回空串，不注入 header/空壳', async () => {
    const store = storeWith({ mem_deploy: DEPLOY })
    const engine = makeEngine(store)

    const text = await buildEventRecallText(
      engine,
      CONTEXT,
      'xxx 项目',
      'manual',
      400,
      undefined,
      undefined,
      { intent: 'xxx 项目' },
    )

    expect(text).toBe('')
  })

  it('给定 T1 装配当调用引擎则请求显式 strict=true', async () => {
    const requests: RecallRequest[] = []
    const captured: RecallResult = {
      traceId: 'trc_capture',
      configVersion: 'test',
      scenario: 'manual',
      query: '连接池 ECONNRESET',
      hits: [],
      channelErrors: [],
      channels: [],
      expansion: { seeds: 0, expanded: 0, chains: 0 },
      warnings: [],
    }
    const engine = {
      async recall(request: RecallRequest) {
        requests.push(request)
        return captured
      },
    } as unknown as RecallEngine

    await buildEventRecallText(engine, CONTEXT, '连接池 ECONNRESET', 'manual', 400, undefined, undefined, {
      intent: '连接池 ECONNRESET',
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.strict).toBe(true)
    expect(requests[0]?.focus).toEqual({ intent: '连接池 ECONNRESET' })
  })

  it('给定 T2 omb_recall 当调用引擎则请求显式 strict=false（手动检索保持宽松）', async () => {
    const requests: RecallRequest[] = []
    const engine = {
      async recall(request: RecallRequest) {
        requests.push(request)
        return {
          traceId: 'trc_t2',
          configVersion: 'test',
          scenario: 'manual',
          query: request.query,
          hits: [],
          channelErrors: [],
          channels: [],
          expansion: { seeds: 0, expanded: 0, chains: 0 },
          warnings: [],
        } satisfies RecallResult
      },
    } as unknown as RecallEngine

    const result = await new RecallService(engine).recall(
      { query: 'xxx 项目其它工作' },
      { sessionId: 'session-t2', projectKey: PROJECT },
    )

    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.strict).toBe(false)
  })
})
