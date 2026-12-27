import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { HashEmbedder } from '../../../packages/v7/src/adapters/embedding/hash.js'
import { backfillFragments } from '../../../packages/v7/src/adapters/postgres/fragments.js'
import { migrateDatabase } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { buildEventRecallText } from '../../../packages/v7/src/recall/resident.js'
import { TEST_DATABASE_URL, derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const clock = { now: () => new Date(), iso: () => new Date().toISOString() }
const db = store()
const engine = new RecallEngine({ store: db, embedder: new HashEmbedder(), clock })
const query = 'ZX47812 超时 连接池 断开'
const tail = `装配流程 ${query}：增加保活探针。`
const filler = '甲乙丙丁。'.repeat(4500)
function memory(body: string, title = '运维记录'): WriteEntityInput {
  return { kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title, body } }
}
async function write(input: WriteEntityInput) {
  return (await db.write(normalized(input), derived(input))).entity.id
}
async function counts() {
  const { rows } = await db.db.query('select (select count(*)::int from omb.fragment_pending) pending, (select count(*)::int from omb.recall_fragment) fragments')
  return rows[0]
}

beforeAll(prepareDatabase)
beforeEach(resetDatabase)
afterAll(async () => { await db.close() })

describe('证据定位、目录与轨迹层', () => {
  it('自动提示选择密集日志后段的共现对象和结论', async () => {
    const body = 'ECONNRESET '.repeat(8) + '甲'.repeat(150) + ' ECONNRESET 连接池 最终结论'
    const id = await write(memory(body))
    const text = await buildEventRecallText(engine, { sessionId: 'dense-log' }, 'ECONNRESET 连接池', 'session-start')
    expect(text).toContain(id)
    expect(text).toContain('ECONNRESET 连接池 最终结论')
  })

  it('真实双字索引可产生近邻，但不能让乱序或同一段前缀凑足三个切面', async () => {
    const prefix = '甲乙'.repeat(100)
    const missing = await write(memory(prefix + ' 接池……连接 灰度 回滚'))
    const shared = await write(memory(prefix + ' 连接池'))
    const q = '连接池 灰度 回滚'
    const repeated = '连接池扩容 连接池超时 连接池泄漏'
    const raw = await db.fulltext({ query: q, tokens: ['连接', '接池', '灰度', '回滚'], limit: 10 })
    expect(raw.map(item => item.entityId)).toContain(missing)
    expect((await engine.recall({ query: repeated, strict: true })).hits.map(row => row.entityId)).not.toContain(shared)
    const real = await write(memory(prefix + ' 连接池 灰度 回滚'))
    const result = await engine.recall({ query: q, strict: true })
    expect(result.hits.map(row => row.entityId)).toEqual([real])
    const prompt = await buildEventRecallText(engine, { sessionId: 'strict-projection' }, q, 'session-start')
    expect(prompt).toContain(real)
    expect(prompt).not.toContain(missing)
  })

  it('长文尾部能进入严格召回和提示，跨窗口的同一原件不重复投票，远距拼接不通过', async () => {
    const id = await write(memory(`${filler}🌿${tail}${tail}`))
    const unrelated = await write(memory(`ZX47812。${'春风。'.repeat(220)}超时。${'秋月。'.repeat(220)}连接池 断开`, '周报'))
    const result = await engine.recall({ query, strict: true })
    expect(result.channelErrors).toEqual([])
    expect(result.warnings).toEqual([expect.stringContaining('按切面淘汰 1 条候选')])
    expect(result.hits.map(hit => hit.entityId)).toEqual([id])
    expect(result.hits[0]?.passageOffset).toBeGreaterThan(20_000)
    expect(result.hits[0]?.snippet).toContain('增加保活探针')
    expect(result.hits[0]?.why.join(' ')).toContain('body@')
    const prompt = await buildEventRecallText(engine, { sessionId: 'test-fabric' }, query, 'session-start')
    expect(prompt).toContain('ZX47812')
    expect(prompt).not.toContain(unrelated)
    expect(prompt.split(id)).toHaveLength(2)
    const local = await db.fulltext({ query, tokens: ['zx47812'], limit: 10, scope: 'project', projectKey: 'elsewhere' })
    expect(local).toEqual([])
  })

  it('前四段高覆盖内容没有错误码，保留尾部独立满足严格门的锚点窗口', async () => {
    const crowded = ('超时 连接池 断开 ' + '丙丁。'.repeat(100)).repeat(12)
    const id = await write(memory(crowded + 'ECONNRESET 超时：启用备用探针。'))
    const result = await engine.recall({ query: 'ECONNRESET 超时 连接池', strict: true })
    expect(result.channelErrors).toEqual([])
    expect(result.hits[0]?.entityId).toBe(id)
    expect(result.hits[0]?.snippet).toContain('ECONNRESET')
  })

  it('兼容字符展开和表情不改变原文引文起点', async () => {
    const body = '🌿ﬃ'.repeat(115) + ' ＺＸ４７８１２ 结束'
    const id = await write(memory(body))
    const hit = (await engine.recall({ query: 'ZX47812' })).hits.find(row => row.entityId === id)
    expect(hit?.snippet).toContain('ＺＸ４７８１２')
    expect(hit?.passageOffset).toBeGreaterThan(100)
    expect(hit?.snippet).toBe('…' + Array.from(body).slice(hit?.passageOffset).join(''))
  })

  it('长文修改、事务回滚和短文替换同步失效，旧词不残留', async () => {
    const id = await write(memory(filler + tail))
    const before = await counts()
    expect(before?.['fragments']).toBeGreaterThan(80)
    await expect(db.db.transaction(async client => {
      await client.query(`update omb.attribute set value = '"short"' where name = 'body'`)
      expect((await client.query('select * from omb.recall_fragment')).rowCount).toBe(0)
      throw new Error('cancel')
    })).rejects.toThrow('cancel')
    expect(await counts()).toEqual(before)
    const body = '简短更新'
    const next = { ...memory(body), id }
    await db.patch(normalized(next), { id, expectedRevision: 1, attrs: { body } }, derived(next))
    expect(await counts()).toEqual({ pending: 0, fragments: 0 })
    expect((await db.fulltext({ query, tokens: ['zx47812'], limit: 10 }))).toHaveLength(0)
  })

  it('已发布结构升级、部分回填后重启、重复运行均保持原件、证据、图谱与审计逐行相等', async () => {
    const original = memory(filler + tail)
    const source = await db.write(normalized(original), derived(original), {
      evidence: [{ sourceType: 'session', sourceId: 'session:legacy', observedAt: clock.iso() }],
    })
    const archived = await write(memory(`旧文${filler} NZ78881`))
    const state: WriteEntityInput = { kind: 'state', title: '旧进度', time: clock.iso(), status: 'blocked', scope: { kind: 'global' } }
    const id = await write(state)
    const next = { ...state, id, status: 'in_progress' as const }
    await db.patch(normalized(next), { id, expectedRevision: 1, status: next.status }, derived(next))
    const group = [source.entity.id, archived, id]
    await write({ kind: 'chain', title: '旧手册', group, scope: { kind: 'global' } })
    await db.link({ fromId: source.entity.id, toId: id, relation: 'explains' })
    await db.archive(archived, '历史归档', 'test')
    const snapshot = async () => {
      const data = []
      for (const table of ['entity', 'attribute', 'entity_view', 'evidence', 'chain_member', 'link', 'audit_log', 'outbox']) {
        const { rows } = await db.db.query(`select to_jsonb(r) j from omb.${table} r order by to_jsonb(r)::text`)
        expect(rows.length, table).toBeGreaterThan(0)
        data.push(rows)
      }
      return data
    }
    const before = await snapshot()
    // 只在受 prepareDatabase + truncateAll 保护的独占测试库还原 029 和 028；业务对象不动。
    const fragments = await counts()
    await db.db.transaction(async client => {
      await client.query(`drop index omb.adoption_receipt_association_window, omb.link_co_recalled_history, omb.entity_view_recall_frontier;
        delete from omb.schema_migrations where name in ('030_association_window.sql','031_recall_frontier.sql')`)
    })
    expect((await migrateDatabase(TEST_DATABASE_URL)).applied).toEqual(['030_association_window.sql', '031_recall_frontier.sql'])
    expect(await counts()).toEqual(fragments)
    expect(await snapshot()).toEqual(before)
    await db.db.transaction(async client => {
      await client.query(`drop function omb.invalidate_fragment() cascade;
        drop view omb.recall_arc; drop index omb.entity_trajectory;
        drop table omb.fragment_pending, omb.recall_fragment;
        delete from omb.schema_migrations where name = '029_recall_fabric.sql'`)
    })
    expect((await migrateDatabase(TEST_DATABASE_URL)).applied).toEqual(['029_recall_fabric.sql'])
    expect(await counts()).toEqual({ pending: 2, fragments: 0 })
    expect((await db.get(group[0]!))?.revision).toBe(1)
    expect(await db.fulltext({ query, tokens: ['zx47812'], limit: 10 })).toEqual([])
    expect(await backfillFragments(db.db, 1)).toBe(1)
    expect((await migrateDatabase(TEST_DATABASE_URL)).applied).toEqual([])
    const restart = store()
    try {
      expect(await backfillFragments(restart.db)).toBe(1)
      expect(await backfillFragments(restart.db)).toBe(0)
    } finally { await restart.close() }
    expect((await db.fulltext({ query, tokens: ['zx47812'], limit: 10 })).map(hit => hit.entityId)).toEqual([group[0]])
    expect(await snapshot()).toEqual(before)
    expect((await db.history(id, 10)).map(row => row.status)).toEqual(['blocked'])
    const hidden = { query: 'NZ78881', tokens: ['nz78881'], limit: 10 }
    expect(await db.fulltext(hidden)).toEqual([])
    expect((await db.fulltext({ ...hidden, includeArchived: true })).map(row => row.entityId)).toEqual([archived])
  })

  it('独立命中向最近的共同目录汇聚，重叠路径只计最短距离，目录不携带正文', async () => {
    const a = await write(memory('工作记录甲'))
    const b = await write(memory('工作记录乙'))
    const directory = (title: string, group: string[]) => write({ kind: 'chain', title, group, scope: { kind: 'global' } })
    const left = await directory('甲目录', [a])
    const shared = await directory('双端目录', [a, b])
    const top = await directory('总目录', [left, shared])
    const ranked = await db.routeChains([a, a, b], 1, 500, {})
    expect(ranked.map(row => row.chainId)).toEqual([shared])
    const roots = await db.routeChains([a, top], 3, 500, { scope: 'global' })
    expect(roots[0]?.chainId).toBe(top)
    expect(roots[0]?.members.filter(item => item.id === a)).toEqual([{ id: a, depth: 2 }])
    expect(JSON.stringify(roots)).not.toContain('工作记录')
    expect(await db.routeChains([a], 10, 500, { scope: 'project', projectKey: 'elsewhere' })).toEqual([])
  })

  it('状态沿版本回溯、目录沿成员计数，版本不是当前事实', async () => {
    const input: WriteEntityInput = { kind: 'state', title: '审阅手册', time: clock.iso(), status: 'blocked', scope: { kind: 'global' } }
    const id = await write(input)
    const next = { ...input, id, status: 'in_progress' as const }
    await db.patch(normalized(next), { id, expectedRevision: 1, status: next.status }, derived(next))
    const chain = await write({ kind: 'chain', title: '索引', group: [id], scope: { kind: 'global' } })
    const summaries = await db.summaries([id, chain])
    expect(summaries.find(row => row.id === id)).toMatchObject({ status: 'in_progress', previousStatus: 'blocked', historyCount: 1 })
    expect(summaries.find(row => row.id === chain)).toMatchObject({ childCount: 1, historyCount: 0 })
    const versions = await db.history(id, 10)
    expect(versions.map(row => row.status)).toEqual(['blocked'])
    expect((await db.expand([chain], 2)).map(row => row.entityId)).toEqual([id])
  })
})
