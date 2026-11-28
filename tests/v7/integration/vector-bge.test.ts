import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { OnnxEmbedder } from '../../../packages/v7/src/adapters/embedding/onnx.js'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { deriveSearchText, normalizeWrite } from '../../../packages/v7/src/domain/validation.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import type { Embedder } from '../../../packages/v7/src/ports/embedding.js'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../packages/v7/src/retrieval/config.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { derived, prepareDatabase, resetDatabase, store } from './helpers.js'

/**
 * 真实 BGE-small-zh-v1.5 向量召回测试（不再用 NoVectorEmbedder 代替质量验证）。
 *
 * 覆盖三件事：
 * 1. 查询侧走 `embedQuery()`（带推荐指令前缀），文档侧仍走 `embed()`；
 * 2. vector 通道下限（0.45）与绝对下限（0.52）是真实 cosine 校准值；
 * 3. 只看 vector 通道时，相关查询能召回、无关/同词诱饵不会被绝对门控放行。
 *
 * 模型目录来自仓库内 `models/bge-small-zh-v1.5/`；缺失即失败（不是 skip）。
 */
const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }
const MODEL_DIR = join(process.cwd(), 'models', 'bge-small-zh-v1.5')

class CountingEmbedder implements Embedder {
  readonly model: string
  readonly dims: number
  readonly queryCalls: string[][] = []
  readonly embedCalls: string[][] = []
  private readonly inner: Embedder

  constructor(inner: Embedder) {
    this.inner = inner
    this.model = inner.model
    this.dims = inner.dims
  }

  async available(): Promise<boolean> {
    return this.inner.available()
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.embedCalls.push([...texts])
    return this.inner.embed(texts)
  }

  async embedQuery(texts: readonly string[]): Promise<number[][]> {
    this.queryCalls.push([...texts])
    if (this.inner.embedQuery === undefined) return this.inner.embed(texts)
    return this.inner.embedQuery(texts)
  }
}

/** 只让 vector 通道出结果：其它通道返回空，避免 fulltext 掩盖向量质量问题。 */
function vectorOnlyStore(base: PostgresStore): PostgresStore {
  const blocked = new Set(['fulltext', 'triggers', 'singleChar', 'time', 'stateBoard'])
  return new Proxy(base, {
    get(target, property, receiver) {
      if (blocked.has(String(property))) return async (): Promise<unknown[]> => []
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? (value as (...params: unknown[]) => unknown).bind(target) : value
    },
  }) as PostgresStore
}

function cosine(left: readonly number[], right: readonly number[]): number {
  let dot = 0
  for (let index = 0; index < left.length; index += 1) dot += (left[index] ?? 0) * (right[index] ?? 0)
  return dot
}

interface Doc {
  readonly key: string
  readonly title: string
  readonly body: string
}

const DOCS: readonly Doc[] = [
  { key: 'deploy', title: '生产部署回滚与连接池排障记录', body: '上一次生产部署回滚时数据库连接池被占满，日志里出现 ECONNRESET，根因是连接泄漏；处理方式是重启连接池、增加重试并延长超时。' },
  { key: 'testing', title: '测试偏好：先写会红的断言', body: '不要为覆盖率写空断言；修 bug 先写复现，测试只测行为。' },
  { key: 'test-env', title: '测试环境地址与账号', body: '测试环境地址、账号申请流程和权限审批人。' },
  { key: 'bge', title: 'BGE 向量检索模型', body: 'bge-small-zh-v1.5 文档侧不加前缀，查询侧要加检索指令前缀。' },
  { key: 'pool-swim', title: '游泳池维护记录', body: '游泳池每周换水一次，池边地面保持干燥。' },
  { key: 'cat', title: '猫狗日常观察', body: '猫喜欢在窗台晒太阳，狗喜欢追球。' },
]

const QUERIES = {
  deploy: '生产部署回滚时连接池被打满，ECONNRESET 怎么处理？',
  testing: '修 bug 的测试流程是什么？',
  testEnv: '测试环境地址和账号在哪里申请？',
  pool: '游泳池的水多久换一次？',
  unrelated: '量子计算机的退相干时间怎么测量？',
} as const

describe('真实 BGE 向量召回与绝对下限（真实 PostgreSQL）', () => {
  let db: PostgresStore
  let embedder: OnnxEmbedder
  let counting: CountingEmbedder
  let storeProxy: PostgresStore
  const ids = new Map<string, string>()
  const docVectors = new Map<string, number[]>()

  beforeAll(async () => {
    // 模型缺失直接失败：真实向量测试不能用替身代替。
    expect(existsSync(MODEL_DIR), `缺少本地 BGE 模型：${MODEL_DIR}`).toBe(true)
    embedder = new OnnxEmbedder({ modelDir: MODEL_DIR })
    const available = await embedder.available()
    expect(available, embedder.unavailableReason() ?? 'BGE 模型不可用').toBe(true)
    counting = new CountingEmbedder(embedder)

    await prepareDatabase()
    db = store()
    storeProxy = vectorOnlyStore(db)
    for (const doc of DOCS) {
      const input: WriteEntityInput = {
        kind: 'memory',
        category: 'fact',
        scope: { kind: 'global' },
        attrs: { title: doc.title, body: doc.body },
      }
      const normalizedInput = normalizeWrite(input)
      if (!normalizedInput.ok) throw new Error(JSON.stringify(normalizedInput.errors))
      const written = await db.write(normalizedInput.value, derived(input))
      ids.set(doc.key, written.entity.id)
      const [vector] = await embedder.embed([deriveSearchText(normalizedInput.value.attributes)])
      if (vector === undefined) throw new Error('BGE 文档向量缺失')
      docVectors.set(doc.key, vector)
      await db.upsertEmbedding(written.entity.id, embedder.model, embedder.dims, vector)
    }
  })

  beforeEach(() => {
    counting.queryCalls.length = 0
    counting.embedCalls.length = 0
  })

  afterAll(async () => {
    await db?.close()
    await resetDatabase()
    await embedder?.close()
  })

  function engine(): RecallEngine {
    return new RecallEngine({ store: storeProxy, embedder: counting, clock })
  }

  function idOf(key: string): string {
    const id = ids.get(key)
    if (id === undefined) throw new Error(`缺少文档 ${key}`)
    return id
  }

  it('给定校准向量当配置则 vector 通道下限与绝对下限是实测值', () => {
    expect(DEFAULT_RETRIEVAL_CONFIG.channelFloors.vector).toBe(0.45)
    expect(DEFAULT_RETRIEVAL_CONFIG.absoluteGate?.vector).toBe(0.52)
  })

  it('给定相关查询当召回则查询侧走 embedQuery、文档侧未重新 embed，并命中目标', async () => {
    const result = await engine().recall({ query: QUERIES.deploy, now: FIXED_NOW, limit: 5 })

    expect(result.hits.map(hit => hit.entityId)).toContain(idOf('deploy'))
    // 查询侧有 prefix，文档侧只有在 beforeAll 里 embed 过；本次召回不能重新 embed 文档。
    expect(counting.queryCalls).toHaveLength(1)
    expect(counting.queryCalls[0]).toEqual([QUERIES.deploy])
    expect(counting.embedCalls).toHaveLength(0)
    const hit = result.hits.find(entry => entry.entityId === idOf('deploy'))
    expect(hit?.rawScores.vector ?? 0).toBeGreaterThanOrEqual(0.52)
    expect(result.hits.map(entry => entry.entityId)).not.toContain(idOf('cat'))
  })

  it('给定边界全文查询当只看 vector 则靠向量绝对证据召回 testing', async () => {
    const result = await engine().recall({ query: QUERIES.testing, now: FIXED_NOW, limit: 5 })

    expect(result.hits.map(hit => hit.entityId)).toContain(idOf('testing'))
    expect(result.hits.find(hit => hit.entityId === idOf('testing'))?.rawScores.vector ?? 0)
      .toBeGreaterThanOrEqual(0.52)
  })

  it('给定"测试环境地址"当只看 vector 则同词诱饵"测试偏好"分数低于绝对下限、不被放行', async () => {
    const result = await engine().recall({ query: QUERIES.testEnv, now: FIXED_NOW, limit: 5 })

    expect(result.hits.map(hit => hit.entityId)).toContain(idOf('test-env'))
    expect(result.hits.map(hit => hit.entityId)).not.toContain(idOf('testing'))
    // 用同一份真实向量复核诱饵分数确实低于绝对下限（不是碰巧被其它通道挡掉）。
    const [queryVector] = await embedder.embedQuery([QUERIES.testEnv])
    const decoy = docVectors.get('testing')
    if (queryVector === undefined || decoy === undefined) throw new Error('向量缺失')
    expect(cosine(queryVector, decoy)).toBeLessThan(0.52)
  })

  it('给定泳池查询当只看 vector 则命中 pool-swim 而不是部署记忆（共享“池”字不够）', async () => {
    const result = await engine().recall({ query: QUERIES.pool, now: FIXED_NOW, limit: 5 })

    expect(result.hits.map(hit => hit.entityId)).toContain(idOf('pool-swim'))
    expect(result.hits.map(hit => hit.entityId)).not.toContain(idOf('deploy'))
  })

  it('给定完全无关查询当只看 vector 则空结果，最高 cosine 低于通道下限', async () => {
    const result = await engine().recall({ query: QUERIES.unrelated, now: FIXED_NOW, limit: 5 })

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason).toBeDefined()
    const [queryVector] = await embedder.embedQuery([QUERIES.unrelated])
    if (queryVector === undefined) throw new Error('查询向量缺失')
    const top = Math.max(...[...docVectors.values()].map(vector => cosine(queryVector, vector)))
    expect(top).toBeLessThan(0.52)
  })
})
