import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PostgresMaintenance } from '../../../packages/v7/src/adapters/postgres/maintenance.js'
import { associationPlans, MAX_RECEIPT_ROWS, RECEIPT_WINDOW } from '../../../packages/v7/src/jobs/association.js'
import { handleLinkSuggest } from '../../../packages/v7/src/jobs/consolidate.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const none = { linked: 0, grouped: 0 }

describe('共同召回建议：独立检索机会、锁内复核与有界读写', () => {
  let db: ReturnType<typeof store>
  let queries: PostgresMaintenance
  beforeAll(async () => {
    await prepareDatabase()
    db = store()
    queries = new PostgresMaintenance(db.db)
  })
  beforeEach(async () => { await resetDatabase() })
  afterAll(async () => { await db.close() })

  async function memory(title: string, projectKey = 'p'): Promise<string> {
    const input = { kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey }, attrs: { title } } as const
    return (await db.write(normalized(input), derived(input))).entity.id
  }

  async function inject(traceId: string, keptIds: string[], sessionId = traceId) {
    await db.recordAdoptionReceipt({ traceId, kind: 't2', injected: true, sessionId, keptIds })
  }

  /** 8 次完整重复，另 8 次等宽轮换，每个对照对至多出现 2 次。 */
  async function seed(width = 2) {
    const ids: string[] = []
    const controls: string[] = []
    for (let i = 0; i < width; i++) ids.push(await memory(`关联 ${i}`))
    for (let i = 0; i < 8; i++) controls.push(await memory(`对照 ${i}`))
    for (let i = 0; i < 8; i++) {
      await inject(`positive-${i}`, ids)
      await inject(`control-${i}`, [...controls, ...controls].slice(i, i + width))
    }
    return ids.sort()
  }

  it('并发任务只能写一个同项目三元组，保留原文版本、汇总依据和四条可独立回滚的审计', async () => {
    const ids = await seed(3)
    const results = await Promise.all([handleLinkSuggest({ queries }), handleLinkSuggest({ queries })])
    expect(results).toEqual(expect.arrayContaining([none, { linked: 3, grouped: 1 }]))
    expect(await handleLinkSuggest({ queries })).toEqual(none)
    const group = await db.db.query(`select v.scope, v.project_key, a.value as members
                                      from omb.available_entity_view v join omb.attribute a on a.entity_id = v.entity_id
                                     where v.kind = 'chain' and a.name = 'group'`)
    expect(group.rows).toEqual([{ scope: 'project', project_key: 'p', members: ids }])
    const audits = await db.db.query(`select action, after->'association' as basis, correlation_id, inverse
                                       from omb.audit_log where actor = 'job:link-suggest'`)
    expect(audits.rows).toHaveLength(4)
    expect(new Set(audits.rows.map(row => row.correlation_id)).size).toBe(1)
    for (const row of audits.rows) {
      expect(row.inverse).toBeTruthy()
      if (row.action === 'link') expect(row.basis).toMatchObject({
        opportunities: 16, count: 8, left: 8, right: 8, tests: 55, fromRevision: 1, toRevision: 1,
      })
    }
    expect(JSON.stringify(audits.rows)).not.toContain('positive-')
    expect((await db.db.query('select id from omb.entity where id = any($1) and revision = 1 and archived_at is null', [ids])).rows).toHaveLength(3)
  })

  it('共现边只传递到第一跳、携带实际收缩强度，端点修订后不再参与扩展', async () => {
    const ids = await seed()
    const a = ids[0]!
    const b = ids[1]!
    expect(await handleLinkSuggest({ queries })).toEqual({ linked: 1, grouped: 0 })
    const c = await memory('额外邻居')
    await db.link({ fromId: b, toId: c, relation: 'co_recalled', directed: true })
    const neighbors = await db.expand([a], 2, { mode: 'links' })
    expect(neighbors.map(item => item.entityId)).toEqual([b])
    expect(neighbors[0]?.associationStrength).toBeCloseTo(8 / 12, 6)
    const next = { id: b, kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey: 'p' }, attrs: { title: '独立结论' } } as const
    await db.patch(normalized(next), { id: b, expectedRevision: 1, attrs: next.attrs }, derived(next))
    expect(await db.expand([a], 2, { mode: 'links' })).toEqual([])
    const manual = await db.expand([b], 2, { mode: 'links' })
    expect(manual.map(item => item.entityId)).toEqual([c])
    expect(manual[0]).not.toHaveProperty('associationStrength')
  })

  it('人工取消、撤销取消和审计回滚不触发自动重建或动态依赖', async () => {
    await seed()
    expect(await handleLinkSuggest({ queries })).toEqual({ linked: 1, grouped: 0 })
    const edge = (await db.db.query(`select id, source from omb.link where relation = 'co_recalled'`)).rows[0]!
    expect(edge.source).toBe('job:co-recall:1:1')
    const dependencies = () => db.db.query('select * from omb.dynamic_dependency')
    expect((await dependencies()).rowCount).toBe(0)
    await db.unlink(edge.id, 'test')
    expect((await dependencies()).rowCount).toBe(0)
    expect(await handleLinkSuggest({ queries })).toEqual(none)
    const unlink = (await db.db.query(`select id from omb.audit_log where action = 'unlink'`)).rows[0]!
    await db.rollback(Number(unlink.id), 'test')
    expect((await dependencies()).rowCount).toBe(0)
    const link = (await db.db.query(`select id from omb.audit_log where action = 'link'`)).rows[0]!
    await db.rollback(Number(link.id), 'test')
    expect((await dependencies()).rowCount).toBe(0)
    expect(await handleLinkSuggest({ queries })).toEqual(none)
    expect((await db.db.query('select id from omb.link where archived_at is null')).rowCount).toBe(0)
  })

  it.each(['refutation', 'conflict', 'manual-group', 'pending', 'archive', 'revision'])('已取样后出现 %s，写事务必须重新检查', async reason => {
    const ids = await seed()
    const plans = associationPlans(await queries.coRecallWindow(), 50)
    expect(plans).toHaveLength(1)
    const a = ids[0]!
    if (reason === 'refutation') {
      const exposure = { entityId: a, sessionId: 'positive-1', taskId: 'task', traceId: 'positive-1' }
      await db.recordExposure(exposure)
      await db.recordUsage('refutation', { ...exposure, source: 'user-message', kind: 'user-refutation' })
    } else if (reason === 'conflict') {
      await db.link({ fromId: ids[1]!, toId: a, relation: 'possible_conflict', directed: false })
    } else if (reason === 'manual-group') {
      const input = { kind: 'chain', scope: { kind: 'project', projectKey: 'p' }, title: '人工组', group: ids } as const
      await db.write(normalized(input), derived(input))
    } else if (reason === 'pending') {
      await db.db.query("insert into omb.transfer_group(id, source_project) values ('association-pending', '{}')")
      await db.db.query("insert into omb.transfer_binding(entity_id, source_key, group_id) values ($1, $1, 'association-pending')", [a])
    } else if (reason === 'archive') {
      await db.archive(a, 'test', 'test')
    } else {
      const input = { id: a, kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey: 'p' }, attrs: { title: '修订' } } as const
      await db.patch(normalized(input), { id: a, expectedRevision: 1, attrs: input.attrs }, derived(input))
    }
    expect(await queries.applyAssociation(plans)).toEqual(none)
    expect(await handleLinkSuggest({ queries })).toEqual(none)
    expect((await db.db.query(`select id from omb.link where relation = 'co_recalled'`)).rowCount).toBe(0)
  })

  it('实际摘要时钟与 T1/T2 逐条回执对齐；访问计数不改变版本，既有边只阻止候选不抹机会', async () => {
    const ids = [await memory('甲'), await memory('乙')]
    const hits = (await db.summaries(ids)).map(item => ({ entityId: item.id, updatedAt: item.updatedAt }))
    for (const kind of ['t1', 't2'] as const) {
      await db.recordAdoptionReceipt({ traceId: kind, sessionId: kind, kind, injected: true, keptIds: ids, hits })
    }
    await db.recordAdoptionReceipt({ traceId: 'stale', sessionId: 'stale', kind: 't2', injected: true, keptIds: ids,
      hits: hits.map(hit => ({ ...hit, updatedAt: new Date(0).toISOString() })) })
    await db.markAccessed(ids)
    expect(await queries.coRecallWindow()).toHaveLength(2)
    await db.link({ fromId: ids[1]!, toId: ids[0]!, relation: 'co_recalled', directed: false })
    const sample = await queries.coRecallWindow()
    expect(sample).toHaveLength(2)
    expect(sample.every(b => b.members.every(m => m.occupied))).toBe(true)
  })

  it('跨项目、同会话不同 trace 和超宽列表不能拼接；无身份、T0、不投递和隔离均不算', async () => {
    const a = await memory('甲')
    const b = await memory('乙')
    await inject('mixed', [a, b, await memory('丙', 'q')])
    await inject('split-1', [a], 'same')
    await inject('split-2', [b], 'same')
    await inject('anonymous', [a, b], ' ')
    const wide = [a, b]
    while (wide.length <= MAX_RECEIPT_ROWS) wide.push(await memory(`宽列表 ${wide.length}`))
    await inject('wide', wide)
    await db.recordAdoptionReceipt({ traceId: 't0', sessionId: 't0', kind: 't0', injected: true, keptIds: [a, b] })
    await db.recordAdoptionReceipt({ traceId: 'no', sessionId: 'no', kind: 't1', injected: false, keptIds: [a, b] })
    await db.recordAdoptionReceipt({ traceId: 'q', sessionId: 'q', kind: 't1', injected: true, keptIds: [a, b], quarantinedIds: [b] })
    expect(await queries.coRecallWindow()).toEqual([])
  })

  it('超过窗口的历史回执只取最新 2048 条，同会话洪峰只贡献一次，不开启写事务', async () => {
    const ids = [await memory('甲'), await memory('乙')]
    // 批量制作合成回执，旧会话在窗口外；不依赖 wall clock 或调度时序。
    await db.db.query(`with seeded as (
      insert into omb.adoption_receipt(trace_id, session_id, kind, injected, created_at)
      select 'tr-' || n, case when n <= $1 then 's-' || n else 'burst' end, 't1', true,
             now() + n * interval '1 millisecond' from generate_series(1, $1::int * 2) n returning trace_id)
      insert into omb.adoption_receipt_hit(trace_id, entity_id, disposition)
      select trace_id, id, 'kept' from seeded cross join unnest($2::text[]) id`, [RECEIPT_WINDOW, ids])
    expect(await queries.coRecallWindow()).toHaveLength(1)
    const query = vi.spyOn(db.db, 'query')
    const transaction = vi.spyOn(db.db, 'transaction')
    try {
      expect(await handleLinkSuggest({ queries })).toEqual(none)
      expect(query).toHaveBeenCalledOnce()
      expect(transaction).not.toHaveBeenCalled()
      expect(query.mock.calls[0]?.[1]).toEqual([RECEIPT_WINDOW, MAX_RECEIPT_ROWS + 1])
    } finally {
      query.mockRestore()
      transaction.mockRestore()
    }
  })
})
