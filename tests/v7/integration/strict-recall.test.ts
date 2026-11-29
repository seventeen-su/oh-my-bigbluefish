import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OnnxEmbedder } from '../../../packages/v7/src/adapters/embedding/onnx.js'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { deriveSearchText } from '../../../packages/v7/src/domain/validation.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import type { RecallResult } from '../../../packages/v7/src/retrieval/types.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

/**
 * 严格自动召回的真实 PG + 真实 BGE 对抗语料。
 *
 * 语料模拟「项目 xxx」：一半记忆共享项目名，但只有少数和当前查询的具体任务相关。
 * 对照组用同一个引擎的宽松模式（T2 manual 语义）：项目名/语义相近就能召回——这正是
 * 用户反馈的 90% 不必要召回；严格模式（T1 注入）必须只保留多切面命中的候选。
 *
 * 不能用合成 embedder 代替：这里的误召回主要来自真实 BGE 向量与项目名的语义相近，
 * 假向量会让对抗语料失去意义。模型缺失直接失败（与 vector-bge.test.ts 同口径）。
 */
const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }
const MODEL_DIR = join(process.cwd(), 'models', 'bge-small-zh-v1.5')
const PROJECT = 'D:/Program/xxx'

interface Doc {
  readonly key: string
  readonly title: string
  readonly body: string
}

const DOCS: readonly Doc[] = [
  {
    key: 'deploy',
    title: 'xxx 项目生产部署回滚与连接池排障记录',
    body: '上一次生产部署回滚时数据库连接池被打满，日志里出现 ECONNRESET，根因是连接泄漏；处理方式是重启连接池、增加重试并延长超时。',
  },
  {
    key: 'postmortem',
    title: 'xxx 项目 ECONNRESET 连接泄漏复盘',
    body: '连接池被打满后重启，记录排障步骤与回滚窗口。',
  },
  {
    key: 'pool',
    title: 'xxx 项目连接池参数笔记',
    body: '连接池最大连接数与空闲连接回收时间，线上建议保留百分之二十余量。',
  },
  {
    key: 't1',
    title: 'xxx 项目 T1 自动召回触发频率',
    body: '工具成功不重复召回，单步最多一次，空结果不注入；按错误与路径触发。',
  },
  {
    key: 'testing',
    title: 'xxx 项目测试偏好：先写会红的断言',
    body: '不要为覆盖率写空断言；修 bug 先写复现，测试只测行为。',
  },
  {
    key: 'path',
    title: 'xxx 项目召回引擎接线位置',
    body: '严格召回在 packages/v7/src/retrieval/engine.ts 与 packages/v7/src/retrieval/strict.ts 里实现。',
  },
  {
    key: 'global-memory',
    title: 'OMB 记忆协议摘要',
    body: '用户长期偏好、已确认决定、项目事实必须写入记忆；状态机更新要带 expectedRevision。',
  },
]

describe('严格自动召回对抗语料（真实 PostgreSQL + 真实 BGE）', () => {
  let db: PostgresStore
  let embedder: OnnxEmbedder
  let engine: RecallEngine
  const ids = new Map<string, string>()

  beforeAll(async () => {
    expect(existsSync(MODEL_DIR), `缺少本地 BGE 模型：${MODEL_DIR}`).toBe(true)
    embedder = new OnnxEmbedder({ modelDir: MODEL_DIR })
    expect(await embedder.available(), embedder.unavailableReason() ?? 'BGE 模型不可用').toBe(true)

    await prepareDatabase()
    db = store()
    engine = new RecallEngine({ store: db, embedder, clock })
    for (const doc of DOCS) {
      const input: WriteEntityInput = {
        kind: 'memory',
        category: 'fact',
        scope: { kind: 'project', projectKey: PROJECT },
        attrs: { title: doc.title, body: doc.body },
      }
      const value = normalized(input)
      const written = await db.write(value, derived(input))
      ids.set(doc.key, written.entity.id)
      const [vector] = await embedder.embed([deriveSearchText(value.attributes)])
      if (vector === undefined) throw new Error(`BGE 文档向量缺失：${doc.key}`)
      await db.upsertEmbedding(written.entity.id, embedder.model, embedder.dims, vector)
    }
  })

  afterAll(async () => {
    await db?.close()
    await resetDatabase()
    await embedder?.close()
  })

  function keyOf(entityId: string): string {
    for (const [key, id] of ids) if (id === entityId) return key
    return entityId
  }

  function recall(query: string, strict: boolean): Promise<RecallResult> {
    return engine.recall({
      query,
      focus: { intent: query },
      projectKey: PROJECT,
      strict,
      limit: 10,
      now: FIXED_NOW,
    })
  }

  it('给定只提项目名当严格召回则空，而宽松模式会召回同项目记忆（不必要召回对照）', async () => {
    const query = 'xxx 项目'
    const strict = await recall(query, true)
    const loose = await recall(query, false)

    expect(strict.hits).toHaveLength(0)
    expect(strict.emptyReason?.code).toBe('insufficient-aspect-coverage')
    expect(strict.emptyReason?.details).toMatchObject({ facets: 0 })
    // 同一请求在 T2 manual 语义下仍能召回：修复的是自动注入精度，不是把检索关掉。
    expect(loose.hits.length).toBeGreaterThan(0)
  })

  it('给定项目名加"其它工作"当严格召回则空（项目名不构成相关性证据）', async () => {
    const query = 'xxx 项目其它工作怎么样了'
    const strict = await recall(query, true)

    expect(strict.hits).toHaveLength(0)
    // 「其它工作」把语义拉散：这条查询可能连绝对门控都过不了（no-absolute-evidence），
    // 也可能过了门控被切面门淘汰（insufficient-aspect-coverage）；两种都是诚实空结果，
    // 关键是不能因为项目名召回项目里的其它记忆。
    expect(['insufficient-aspect-coverage', 'no-absolute-evidence', 'below-threshold']).toContain(strict.emptyReason?.code)
  })

  it('给定项目名加 5 个具体切面且命中 3 个以上当严格召回则返回，且允许多条', async () => {
    const query = 'xxx 项目 连接池 排障 ECONNRESET 连接泄漏 部署回滚'
    const result = await recall(query, true)
    const loose = await recall(query, false)

    const keys = result.hits.map(hit => keyOf(hit.entityId))
    expect(keys.length).toBeGreaterThanOrEqual(2)
    expect(keys).toEqual(expect.arrayContaining(['deploy', 'postmortem']))
    expect(keys).not.toContain('pool')
    expect(keys).not.toContain('t1')
    expect(keys).not.toContain('global-memory')
    for (const hit of result.hits) {
      expect(hit.aspects).toBeDefined()
      expect(hit.aspects?.hit.length ?? 0).toBeGreaterThanOrEqual(3)
      expect(hit.aspects?.required).toBe(3)
    }
    expect(result.emptyReason).toBeUndefined()
    // T2 manual 仍能召回模糊相关：同一个查询在宽松模式下会带出只共享「连接池」的
    // pool 记忆；严格模式把它挡掉。修复的是自动注入精度，不是把手动检索关掉。
    expect(loose.hits.map(hit => keyOf(hit.entityId))).toContain('pool')
  })

  it('给定 5 个切面只命中 2 个当严格召回则空，且 whyNot 报出命中/缺失切面', async () => {
    const query = 'xxx 项目 连接池 排障 限流 熔断 灰度'
    const result = await recall(query, true)

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason?.code).toBe('insufficient-aspect-coverage')
    expect(result.emptyReason?.details).toMatchObject({ required: 3, facets: 5, bestHits: 2 })
    expect(result.emptyReason?.message).toContain('hits=2 required=3')
  })

  it('给定只提错误码当严格召回则按锚点返回，不需要凑满 3 个切面', async () => {
    const result = await recall('ECONNRESET', true)

    const keys = result.hits.map(hit => keyOf(hit.entityId))
    expect(keys).toContain('deploy')
    expect(keys).toContain('postmortem')
    for (const hit of result.hits) {
      expect(hit.aspects?.hit).toContain('anchor:error-code:ECONNRESET')
      expect(hit.aspects?.required).toBe(1)
    }
  })

  it('给定只提仓库内路径当严格召回则按路径锚点返回引擎接线记忆', async () => {
    const result = await recall('packages/v7/src/retrieval/strict.ts', true)

    const keys = result.hits.map(hit => keyOf(hit.entityId))
    expect(keys).toContain('path')
    const hit = result.hits.find(entry => keyOf(entry.entityId) === 'path')
    expect(hit?.aspects?.hit).toContain('anchor:path:packages/v7/src/retrieval/strict.ts')
  })

  it('给定项目名加 6 个内容切面且全部命中当严格召回则返回（不需要锚点，2 个以上内容切面即可）', async () => {
    const query = 'xxx 项目 自动召回 触发频率 工具成功 重复召回 单步 注入'
    const result = await recall(query, true)

    expect(result.hits.map(hit => keyOf(hit.entityId))).toContain('t1')
    const hit = result.hits.find(entry => keyOf(entry.entityId) === 't1')
    expect(hit?.aspects?.hit.length).toBe(6)
    expect(hit?.aspects?.hit.every(label => label.startsWith('content:'))).toBe(true)
  })
})
