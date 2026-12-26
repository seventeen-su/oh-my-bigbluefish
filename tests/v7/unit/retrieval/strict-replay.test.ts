import { describe, expect, it } from 'vitest'
import { searchText } from '../../../../packages/v7/src/domain/text.js'
import type { EntitySummary } from '../../../../packages/v7/src/ports/search.js'
import { buildEventRecallText, type RecallNotice } from '../../../../packages/v7/src/recall/resident.js'
import type { RecallQueryFocus } from '../../../../packages/v7/src/retrieval/types.js'
import { buildT1QueryPlan } from '../../../../plugin/v7/t1.js'
import { FakeStore, entity, expansion, hit, makeEngine, summary } from './fake.js'

// 脱敏重构的查询和近邻。固定阶段一候选、干扰项排在前面，测的是门控而非数据库召回率。
const projectKey = '/repo/atlas'
const context = { sessionId: 'replay', projectKey, cwd: projectKey }
const doc = (id: string, title: string, extra: Partial<EntitySummary> = {}): EntitySummary =>
  summary({ id, title, searchText: searchText(title), ...extra })

function replayStore(docs: readonly EntitySummary[]): FakeStore {
  const store = new FakeStore()
  store.channelHits.fulltext = docs.map(({ id }, i) => hit(id, i + 1, 0.5, 'fulltext'))
  for (const item of docs) store.summariesById.set(item.id, item)
  return store
}

interface Replay {
  readonly name: string
  readonly focus: RecallQueryFocus
  readonly rejected: readonly EntitySummary[]
  readonly expected: readonly EntitySummary[]
}

const cases: Replay[] = [
  {
    name: '旧版归属不能被上一步工具的引号、ID 和词袋改写',
    focus: { intent: '上次旧版默认工作区归属怎么处理的？', context: '“记忆提醒” mem_12ab34cd 十一条 标准' },
    rejected: [doc('noise', '记忆提醒十一条标准 mem_12ab34cd'), doc('near', '旧版默认主题颜色')],
    expected: [doc('old', '旧版默认工作区的归属与迁移')],
  },
  {
    name: '项目泛问加上工具日志不能自己构造召回意图',
    focus: { intent: 'atlas 项目进度怎么样', context: 'EACCES 权限 拒绝' },
    rejected: [doc('noise', 'atlas EACCES 权限拒绝')], expected: [],
  },
  {
    name: '全项目性能查询不把后台目标镜像、自动分组当独立事实',
    focus: { intent: '上次 atlas 项目 性能基准 冷启动 内存峰值' },
    rejected: [
      doc('goal', '目标：atlas 性能基准 冷启动 内存峰值', { origin: 'job', kind: 'state', taskId: 'task-57' }),
      doc('group', '自动分组：atlas 性能基准 冷启动 内存峰值', { origin: 'job', kind: 'chain' }),
      doc('near', 'atlas 性能基准 冷启动耗时'),
    ],
    expected: [doc('bench', '冷启动性能基准与内存峰值验收')],
  },
  {
    name: '分号分隔的独立任务可分别命中，不跨任务拼接',
    focus: { intent: '上次 连接池 灰度 回滚 排障；另外 缓存淘汰 租户隔离 容量规划 内存峰值' },
    rejected: [doc('woven', '连接池 灰度 租户隔离 容量规划'), doc('near', '连接池 排障')],
    expected: [doc('pool', '连接池 灰度 回滚 排障'), doc('cache', '缓存淘汰 租户隔离 容量规划 内存峰值')],
  },
  {
    name: '错误签名不能被前缀或参数里的另一个错误码冒充',
    focus: { error: 'ECONNRESET', tool: 'grep EACCES' },
    rejected: [doc('prefix', 'ECONNRESET2'), doc('arg', 'EACCES 权限')],
    expected: [doc('reset', '发生ECONNRESET时暂停重试'), doc('retry', '重试前先检查 ECONNRESET')],
  },
  {
    name: '一个锚点加一个具体对象时，同码异因不足',
    focus: { intent: 'ECONNRESET 连接池' },
    rejected: [doc('near', '反向代理 ECONNRESET')], expected: [doc('pool', '连接池 ECONNRESET')],
  },
  {
    name: '错误码相异的三项相似描述不足以覆盖明确诊断',
    focus: { intent: 'ECONNRESET 连接池 泄漏 重试' },
    rejected: [doc('near', 'ETIMEDOUT 连接池 泄漏 重试')], expected: [doc('pool', 'ECONNRESET 连接池 泄漏 重试')],
  },
  {
    name: '相似版本号或散落数字不等于版本锚点',
    focus: { intent: '上次 v2.3.4' },
    rejected: [doc('prefix', '发布 v2.3.40'), doc('bag', 'v2 测试分 3 组共 4 例')],
    expected: [doc('release', '版本v2.3.4发布')],
  },
  {
    name: '带引号的项目名加泛词仍非证据',
    focus: { intent: '之前说的 “atlas 项目” `测试`' },
    rejected: [doc('project', 'atlas 项目 测试')], expected: [],
  },
  {
    name: '显式历史短语保留，散落词袋不算引用',
    focus: { intent: '上次“分片重平衡”' },
    rejected: [doc('bag', '分片 片重 重平 平衡')], expected: [doc('quote', '分片重平衡的回滚条件')],
  },
  {
    name: '路径不匹配相似文件，正文后部的连续路径仍可用',
    focus: { intent: 'src/cache/index.ts' },
    rejected: [doc('prefix', 'src/cache/index.tsx'), doc('bag', 'src/index.ts 和 cache')],
    expected: [doc('file', '缓存入口', { searchText: 'src cache index ts' })],
  },
  {
    name: 'UUID 末段不可拆为独立 commit 或只取首段',
    focus: { intent: '上次 mem_0123abcd-4567-4123-8123-123456abcdef' },
    rejected: [doc('near', 'mem_0123abcd-4567-4123-8123-123456abcdee')],
    expected: [doc('exact', '引用 mem_0123abcd-4567-4123-8123-123456abcdef')],
  },
]

describe('T1 脱敏近邻回放', () => {
  it('自动链不能挤掉直接命中的成员，也不经属链旁路注入；冷却时保持全空', async () => {
    const query = '上次 性能基准 冷启动 内存峰值'
    const title = '自动分组：性能基准 冷启动 内存峰值'
    const store = replayStore([
      doc('ch_auto', title, { origin: 'job:extract', kind: 'chain' }),
      doc('mem_bench', '冷启动性能基准与内存峰值验收'),
    ])
    store.entitiesById.set('ch_auto', entity({ id: 'ch_auto', kind: 'chain', title, group: ['mem_bench', 'mem_unrelated'] }))
    store.expansions = [expansion({ entityId: 'mem_bench', fromId: 'ch_auto', chainId: 'ch_auto', relation: 'chain' })]
    const engine = makeEngine(store)
    const notices: RecallNotice[] = []
    const inject = (exclude: Set<string>) => buildEventRecallText(
      engine, context, query, 'last-time', 350, notice => notices.push(notice), exclude, { intent: query },
    )
    const text = await inject(new Set())
    expect(text).toContain('mem_bench')
    expect(text).not.toContain('自动分组')
    expect(notices[0]?.receipt?.keptIds).toEqual(['mem_bench'])
    expect(await inject(new Set(['mem_bench']))).toBe('')
    expect(notices).toHaveLength(1)
    const direct = await engine.recall({ query, strict: true })
    expect(direct.hits[0]?.chainSiblings).toEqual([])
    expect(direct.hits[0]?.chainMemberships).toBeUndefined()
    // 同一张图上的手动检索仍展示链（不会误将后台任务物理删除或全局静音）。
    expect((await engine.recall({ query })).hits.map(item => item.entityId)).toContain('ch_auto')
  })

  it('失败工具的附加 reason 不遮蔽短错误签名；成功结果和参数不替对方作证', async () => {
    const engine = makeEngine(replayStore([doc('code', 'ENOENT 工具失败的处理方式'), doc('arg', 'EACCES 权限')]))
    for (const focus of [
      { error: 'ENOENT 工具失败 工具报错召回记忆\nError ENOENT missing-file', tool: 'grep EACCES' },
      { context: 'ENOENT', tool: 'grep EACCES' },
    ]) {
      const plan = engine.compilePlan({ query: 'EACCES ENOENT', focus, strict: true })
      expect(plan.queries.fulltext).not.toContain('EACCES')
      expect(plan.signals.errorCodes).not.toContain('EACCES')
      const result = await engine.recallFromPlan(plan)
      expect(result.hits.map(item => item.entityId)).toEqual(['code'])
    }
  })

  it('请求参考已有记忆只用于触发，检索和覆盖判断只看实际问题', async () => {
    const query = '1.根据现有数据和记忆继续优化自动召回和记忆提醒的逻辑和准确性'
    const engine = makeEngine(replayStore([doc('generic', '根据现有数据生成自动提醒'), doc('relevant', '自动召回和记忆提醒的逻辑与准确性')]))
    const plan = engine.compilePlan({ query, focus: { intent: query }, strict: true })
    expect(plan.queries.fulltext).not.toContain('现有数据')
    expect((await engine.recallFromPlan(plan)).hits.map(item => item.entityId)).toEqual(['relevant'])
  })

  it('长查询在原词预算内给后一个独立意图保留词位，只运行一次全文查询', async () => {
    const modules = Array.from({ length: 65 }, (_, i) => `component${i}`).join(' ')
    const query = `上次 ${modules} 连接池 灰度 部署 日志 重试 回滚 限流 熔断；另外 租户隔离 缓存淘汰 容量规划`
    const store = replayStore([doc('second', '缓存淘汰、租户隔离与容量规划')])
    const engine = makeEngine(store)
    const plan = engine.compilePlan({ query, focus: { intent: query }, strict: true })
    expect(plan.strict.alternatives).toHaveLength(1)
    const result = await engine.recallFromPlan(JSON.parse(JSON.stringify(plan)))
    expect(store.calls.fulltext).toHaveLength(1)
    const tokens = store.calls.fulltext[0]?.tokens ?? []
    expect(tokens).toHaveLength(plan.budget.terms)
    expect(new Set(tokens).size).toBe(tokens.length)
    expect(tokens).toEqual(expect.arrayContaining(['component0', '租户', '缓存', '容量']))
    expect(result.hits.map(item => item.entityId)).toEqual(['second'])
    expect(result.hits[0]?.why).toContain('aspect:3/3 required=2')
    expect(engine.compilePlan({ query }).terms.map(item => item.term)).not.toContain('租户')
  })

  it('HTTP 状态码必须带自己的上下文，无关数字不能作证', async () => {
    const engine = makeEngine(replayStore([doc('count', '共 503 条记录'), doc('code', '响应码503，稍后重试')]))
    const result = await engine.recall({ query: 'HTTP 503', strict: true })
    expect(result.hits.map(item => item.entityId)).toEqual(['code'])
  })

  it('后台状态有明确任务 ID 时仍可匹配，近似 ID 不可替代', async () => {
    const engine = makeEngine(replayStore([
      doc('old', '目标：旧任务', { kind: 'state', origin: 'job', taskId: 'task-570' }),
      doc('named', '目标：指定任务', { kind: 'state', origin: 'job', taskId: 'task-57' }),
    ]))
    const result = await engine.recall({ query: 'task-57', strict: true })
    expect(result.hits.map(item => item.entityId)).toEqual(['named'])
  })

  it.each(cases)('$name', async ({ focus, expected, rejected }) => {
    const docs = [...rejected, ...expected]
    const engine = makeEngine(replayStore(docs))
    const { query } = buildT1QueryPlan({
      userText: focus.intent ?? '', toolArguments: focus.tool ?? '',
      toolResult: focus.error ?? focus.context ?? '', failedTool: focus.error !== undefined,
    })
    const plan = engine.compilePlan({ query, focus, projectKey, strict: true })
    const result = await engine.recallFromPlan(JSON.parse(JSON.stringify(plan)))
    expect(result.hits.map(item => item.entityId).sort(), JSON.stringify(plan.strict.facets)).toEqual(expected.map(item => item.id).sort())
    for (const item of result.hits) {
      expect(item.aspects?.hit.length).toBeGreaterThanOrEqual(item.aspects?.required ?? Infinity)
    }
  })
})
