import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { tokenize } from '../../../packages/v7/src/domain/text.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import type { Embedder } from '../../../packages/v7/src/ports/embedding.js'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../packages/v7/src/retrieval/config.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

/**
 * 真实 PostgreSQL 上的全文绝对相关性校准。
 *
 * 语料与查询就是选阈值时实测的那一份（2026-11-29）：14 条真实记忆 + 11 条查询
 * （相关 / 同词诱饵 / 完全无关）。阈值不是编的：先跑这里记录的 raw，再写进 config。
 */
const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }

class NoVectorEmbedder implements Embedder {
  readonly model = 'no-vector'
  readonly dims = 512

  async available(): Promise<boolean> {
    return false
  }

  async embed(): Promise<number[][]> {
    throw new Error('向量不可用时不应调用 embed')
  }
}

interface Doc {
  readonly key: string
  readonly title: string
  readonly body?: string
}

const DOCS: readonly Doc[] = [
  {
    key: 'deploy',
    title: '生产部署回滚与连接池排障记录',
    body: '上一次生产部署回滚时数据库连接池被占满，日志里出现 ECONNRESET，根因是连接泄漏；处理方式是重启连接池、增加重试并延长超时。',
  },
  { key: 'approval', title: '季度部署审批流程', body: '部署申请需要两名负责人审批，回滚窗口另行通知，审批通过后由值班同学执行发布。' },
  { key: 'pool', title: '连接池参数笔记', body: '连接池最大连接数与空闲连接回收时间，线上连接池建议保留百分之二十余量。' },
  { key: 'testing', title: '测试偏好：先写会红的断言', body: '不要为覆盖率写空断言；修 bug 先写复现，测试只测行为，时间与随机必须可播种。' },
  { key: 'sandbox', title: 'Windows 沙箱 ACL 修复', body: 'workspace 写入被拒绝时先检查祖先目录 ACL，命令在沙箱内运行，权限拒绝不要重试别的路径。' },
  { key: 'bge', title: 'BGE 向量检索模型', body: 'bge-small-zh-v1.5 文档侧不加前缀，查询侧要加检索指令前缀，余弦下限需要按真实语料校准。' },
  { key: 'cat', title: '猫狗日常观察', body: '猫喜欢在窗台晒太阳，狗喜欢追球，周末带它们去公园。' },
  { key: 'recipe', title: '菜谱：番茄炒蛋', body: '番茄炒蛋需要先炒蛋再炒番茄，最后加少量糖和盐。' },
  { key: 'pool-faq', title: '常见问题：部署窗口', body: '部署窗口固定在周二和周四晚间，紧急回滚不受窗口限制。' },
  { key: 'memory', title: 'OMB 记忆协议摘要', body: '用户长期偏好、已确认决定、项目事实必须写入记忆；状态机更新要带 expectedRevision，时间提醒不属于 OMB。' },
  { key: 'deploy-cheatsheet', title: '部署命令速查', body: '部署命令、回滚命令、查看日志命令的速查表，发布前先跑检查脚本。' },
  { key: 'pool-swim', title: '游泳池维护记录', body: '游泳池每周换水一次，池边地面保持干燥，救生员持证上岗。' },
  { key: 'test-env', title: '测试环境地址与账号', body: '测试环境地址、账号申请流程和权限审批人。' },
  { key: 'weather-note', title: '出门准备清单', body: '出门前看天气，带伞和外套，散步记得穿舒适的鞋。' },
]

const QUERIES: readonly {
  readonly text: string
  readonly relevant: readonly string[]
  readonly kind: 'strong' | 'boundary' | 'decoy' | 'unrelated'
}[] = [
  {
    text: '帮我回忆上次生产部署回滚的时候，数据库连接池被打满、日志出现 ECONNRESET 报错，我们当时怎么处理连接泄漏、重试和超时的？',
    relevant: ['deploy'],
    kind: 'strong',
  },
  { text: '部署审批需要几个负责人？回滚窗口怎么通知？', relevant: ['approval'], kind: 'strong' },
  { text: '向量检索模型为什么召回不准，查询侧需要加什么前缀？', relevant: ['bge'], kind: 'strong' },
  { text: '修 bug 的测试流程是什么？', relevant: ['testing', 'test-env'], kind: 'boundary' },
  { text: '今天天气怎么样，适合出门散步吗？', relevant: ['weather-note'], kind: 'boundary' },
  { text: '量子计算机的退相干时间怎么测量？', relevant: [], kind: 'unrelated' },
  { text: '连接池满了怎么回滚部署？', relevant: ['deploy'], kind: 'strong' },
  { text: '游泳池的水多久换一次？', relevant: ['pool-swim'], kind: 'strong' },
  { text: '测试环境地址和账号在哪里申请？', relevant: ['test-env'], kind: 'strong' },
  { text: '如何做番茄炒蛋？', relevant: ['recipe'], kind: 'strong' },
  { text: 'windows sandbox file access denied', relevant: ['sandbox'], kind: 'strong' },
]

describe('全文绝对相关性校准（真实 PostgreSQL）', () => {
  let db: PostgresStore
  const ids = new Map<string, string>()

  beforeAll(async () => {
    await prepareDatabase()
    db = store()
    for (const doc of DOCS) {
      const input: WriteEntityInput = {
        kind: 'memory',
        category: 'fact',
        scope: { kind: 'global' },
        attrs: { title: doc.title, ...(doc.body === undefined ? {} : { body: doc.body }) },
      }
      const written = await db.write(normalized(input), derived(input))
      ids.set(doc.key, written.entity.id)
    }
  })

  afterAll(async () => {
    await db?.close()
    await resetDatabase()
  })

  function keyOf(entityId: string): string {
    for (const [key, id] of ids) if (id === entityId) return key
    return entityId
  }

  it('给定校准语料当全文检索则各查询 top1 落在记录的区间，绝对下限 0.025 可区分强相关与诱饵/无关', async () => {
    const absolute = DEFAULT_RETRIEVAL_CONFIG.absoluteGate
    expect(absolute).not.toBeNull()
    // 阈值必须与校准记录一致；改阈值必须重跑本用例并更新注释/数据。
    expect(absolute?.fulltext).toBe(0.025)
    expect(DEFAULT_RETRIEVAL_CONFIG.channelFloors.fulltext).toBe(0.02)

    const rows: { key: string; top1: number; relevant: readonly string[]; kind: string }[] = []
    for (const query of QUERIES) {
      const hits = await db.fulltext({ query: query.text, tokens: tokenize(query.text), limit: 5 })
      rows.push({
        key: query.text,
        top1: hits[0]?.rawScore ?? 0,
        relevant: query.relevant,
        kind: query.kind,
      })
      if (query.kind === 'strong') {
        expect(hits[0] === undefined ? '' : keyOf(hits[0].entityId)).toBe(query.relevant[0])
        expect(hits[0]?.rawScore ?? 0).toBeGreaterThanOrEqual(0.025)
      }
      if (query.kind === 'unrelated') {
        // 完全无关查询：最高 raw 连通道原始分下限 0.02 都不到。
        expect(hits[0]?.rawScore ?? 0).toBeLessThan(0.02)
      }
      if (query.kind === 'boundary') {
        // 边界相关：过了 raw 下限（0.02）但没到绝对下限（0.025），必须由 vector 绝对证据兜住。
        expect(hits[0]?.rawScore ?? 0).toBeGreaterThan(0.02)
        expect(hits[0]?.rawScore ?? 0).toBeLessThan(0.025)
      }
    }

    const boundary = rows.find(row => row.key === '修 bug 的测试流程是什么？')
    expect(boundary?.top1 ?? 0).toBeGreaterThan(0.02)
    expect(boundary?.top1 ?? 0).toBeLessThan(0.025)

    const decoy = rows.find(row => row.key === '连接池满了怎么回滚部署？')
    expect(decoy?.top1 ?? 0).toBeGreaterThan(0.025)
  })

  it('给定同词诱饵"部署命令速查"当查询连接池故障则诱饵 raw 低于绝对下限', async () => {
    const hits = await db.fulltext({
      query: '连接池满了怎么回滚部署？',
      tokens: tokenize('连接池满了怎么回滚部署？'),
      limit: 10,
    })
    const cheatsheet = hits.find(hit => keyOf(hit.entityId) === 'deploy-cheatsheet')
    expect(cheatsheet).toBeDefined()
    expect(cheatsheet?.rawScore ?? 1).toBeLessThan(0.025)
  })

  it('给定边界查询当引擎召回（无向量）则返回 no-absolute-evidence 而不是 below-threshold', async () => {
    const engine = new RecallEngine({ store: db, embedder: new NoVectorEmbedder(), clock })

    const result = await engine.recall({ query: '修 bug 的测试流程是什么？', now: FIXED_NOW })

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason?.code).toBe('no-absolute-evidence')
    expect(result.emptyReason?.details).toMatchObject({ belowAbsolute: expect.any(Number) })
    expect(result.emptyReason?.message).toContain('no-absolute')
    expect(result.emptyReason?.message).not.toContain('below-threshold')
  })

  it('给定强相关查询当引擎召回则只返回达到绝对证据的实体', async () => {
    const engine = new RecallEngine({ store: db, embedder: new NoVectorEmbedder(), clock })

    const result = await engine.recall({ query: '部署审批需要几个负责人？回滚窗口怎么通知？', now: FIXED_NOW })

    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.map(hit => keyOf(hit.entityId))).toContain('approval')
    // 同词诱饵/弱重叠候选（raw < 0.025）没有绝对证据，不进结果。
    for (const hit of result.hits) {
      expect((hit.rawScores.fulltext ?? 0) >= 0.025 || (hit.rawScores.trigger ?? 0) >= 0.9).toBe(true)
    }
  })

  it('给定完全无关查询当引擎召回则空结果且原因可解释', async () => {
    const engine = new RecallEngine({ store: db, embedder: new NoVectorEmbedder(), clock })

    const result = await engine.recall({ query: '量子计算机的退相干时间怎么测量？', now: FIXED_NOW })

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason).toBeDefined()
    expect(['below-threshold', 'no-absolute-evidence', 'no-stage-one-hits']).toContain(result.emptyReason?.code)
  })
})
