import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DefaultDynamicResolver } from '../../../packages/v7/src/adapters/dynamic/index.js'
import { PostgresMaintenance } from '../../../packages/v7/src/adapters/postgres/maintenance.js'
import { DynamicService } from '../../../packages/v7/src/app/dynamic.js'
import { UpdateService } from '../../../packages/v7/src/app/update.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { attributeValue } from '../../../packages/v7/src/domain/entity-access.js'
import type { EvidenceInput } from '../../../packages/v7/src/domain/evidence.js'
import type { WriteOptions } from '../../../packages/v7/src/ports/store.js'
import {
  handleAttrAlias,
  handleCluePromote,
  handleCluePromoteFor,
  handleConflict,
  handleDedupe,
  handleDedupeFor,
  handleExtract,
  handleExtractArtifact,
  handleForget,
  handleLinkSuggest,
  handleReferenceRot,
  handleRefresh,
} from '../../../packages/v7/src/jobs/consolidate.js'
import type { ConsolidationDeps } from '../../../packages/v7/src/jobs/consolidate.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const PROJECT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

describe('background consolidation', () => {
  beforeAll(async () => {
    await prepareDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  async function deps(): Promise<{ db: ReturnType<typeof store>; deps: ConsolidationDeps }> {
    const db = store()
    return {
      db,
      deps: {
        store: db,
        queries: new PostgresMaintenance(db.db),
        updateService: new UpdateService({ store: db }),
        clock: { now: () => new Date(), iso: () => new Date().toISOString() },
      },
    }
  }

  async function write(
    db: ReturnType<typeof store>,
    input: WriteEntityInput,
    options: WriteOptions & { readonly evidence?: readonly EvidenceInput[] } = {},
  ) {
    return db.write(normalized(input), derived(input), options)
  }

  it('后台 refresh 用实体 projectKey 解析文件动态值', async () => {
    const { db, deps: context } = await deps()
    const entity = await write(db, {
      kind: 'memory',
      category: 'fact',
      scope: { kind: 'project', projectKey: PROJECT },
      attrs: {
        title: '文件动态值',
        note: { $dynamic: { kind: 'file' as const, path: 'tests/fixtures/dynamic.md', extract: { kind: 'text' as const } } },      },
    })
    const dynamic = new DynamicService({
      store: db,
      resolver: new DefaultDynamicResolver(),
      clock: { now: () => new Date(), iso: () => new Date().toISOString() },
      readFile: path => readFile(path, 'utf8'),
    })
    const result = await handleRefresh({ ...context, dynamic })
    expect(result.refreshed).toBeGreaterThan(0)
    const loaded = await db.get(entity.entity.id)
    const note = loaded === undefined ? undefined : attributeValue(loaded, 'note')
    expect(typeof note).toBe('string')
    expect(note).toContain('OMB dynamic fixture')
    await db.close()
  })

  it('从 goal 事件抽取状态机并标记 artifact 已处理', async () => {
    const { db, deps: context } = await deps()
    await db.recordArtifact({
      id: 'art_goal_1',
      kind: 'goal/change',
      content: JSON.stringify({ cwd: PROJECT, goal: { objective: '完成 v7 存储重构' } }),
      metadata: { cwd: PROJECT },
    })
    const result = await handleExtract(context)
    expect(result.written).toBe(1)
    const entities = await db.db.query<{ kind: string; title: string }>('select kind, title from omb.entity_view')
    expect(entities.rows[0]?.kind).toBe('state')
    expect(entities.rows[0]?.title).toContain('完成 v7 存储重构')
    const processed = await db.db.query<{ processed_at: string | null }>('select processed_at from omb.artifact where id = $1', ['art_goal_1'])
    expect(processed.rows[0]?.processed_at).toBeTruthy()
    await db.close()
  })

  it('抽取优先使用事件 metadata 的 git-root projectKey，而不是 payload 子目录 cwd', async () => {
    const { db, deps: context } = await deps()
    const subdir = join(PROJECT, 'packages')
    await db.recordArtifact({
      id: 'art_goal_subdir',
      kind: 'goal/change',
      content: JSON.stringify({ cwd: subdir, goal: { id: 'goal-subdir', objective: '子目录目标' } }),
      metadata: { cwd: subdir, projectKey: PROJECT },
    })
    await handleExtract(context)
    const view = await db.db.query<{ project_key: string }>(
      `select project_key from omb.entity_view where kind = 'state' and title like '%子目录目标%'`,
    )
    expect(view.rows[0]?.project_key).toBe(PROJECT)
    await db.close()
  })

  it('同一 goalId 的后续 artifact 收敛到同一个状态机', async () => {
    const { db, deps: context } = await deps()
    for (const [id, objective] of [['art_goal_a', '目标 A'], ['art_goal_b', '目标 B']] as const) {
      await db.recordArtifact({
        id, kind: 'goal/change',
        content: JSON.stringify({ cwd: PROJECT, goal: { id: 'goal-1', objective } }),
        metadata: { cwd: PROJECT },
      })
      await handleExtract(context)
    }
    const rows = await db.db.query<{ count: string; title: string }>(
      `select count(*)::text as count, max(v.title) as title
       from omb.entity_view v
       join omb.attribute a on a.entity_id = v.entity_id and a.name = 'goalId'
       where v.kind = 'state' and v.archived_at is null`,
    )
    expect(rows.rows[0]?.count).toBe('1')
    expect(rows.rows[0]?.title).toContain('目标 B')
    await db.close()
  })

  it('同一项目的两个首次任务事件均预查为空时，锁内重查收敛到一个状态机', async () => {
    const { db, deps: context } = await deps()
    try {
      const ids = ['art_race_a', 'art_race_b']
      for (const id of ids) await db.recordArtifact({
        id, kind: 'team/task', metadata: { projectKey: PROJECT },
        content: JSON.stringify({ task: { id: 'race-1', subject: id, status: 'in_progress' } }),
      })
      const lookup = db.findByAttribute.bind(db)
      let initial = 2
      db.findByAttribute = async (...args) => args[0] === 'taskId' && initial-- > 0 ? undefined : lookup(...args)
      const results = await Promise.all(ids.map(id => handleExtractArtifact(context, id)))
      expect(results.map(result => result.written)).toEqual([1, 1])
      const rows = await db.db.query(
        `select e.revision::int as revision from omb.entity e join omb.entity_view v on v.entity_id = e.id
          where e.kind = 'state' and v.attrs->>'taskId' = 'race-1'`,
      )
      expect(rows.rows).toEqual([{ revision: 2 }])
      expect(await db.listArtifacts(10)).toHaveLength(0)
    } finally { await db.close() }
  })

  it('相同 taskId 按项目隔离，已提交但未标记 processed 的事件重放不新增历史', async () => {
    const { db, deps: context } = await deps()
    const projects = [PROJECT, join(PROJECT, 'sibling')]
    for (const [index, projectKey] of projects.entries()) {
      const id = `art_task_${index}`
      await db.recordArtifact({
        id, kind: 'team/task', metadata: { projectKey },
        content: JSON.stringify({ task: { id: 'task-1', subject: `子任务 ${index}`, status: 'in_progress' } }),
      })
      expect((await handleExtract(context)).written).toBe(1)
      await db.db.query('update omb.artifact set processed_at = null where id = $1', [id])
      await handleExtract(context)
    }
    const rows = await db.db.query<{ project_key: string; revision: string }>(
      `select v.project_key, e.revision::text from omb.entity e join omb.entity_view v on v.entity_id = e.id
       where e.kind = 'state' and v.attrs->>'taskId' = 'task-1'`,
    )
    expect(rows.rows.map(row => row.project_key).sort()).toEqual(projects.sort())
    expect(rows.rows.map(row => row.revision)).toEqual(['1', '1'])
    await db.close()
  })

  it('extract 写入后对相似实体补 related_to 链接', async () => {
    const { db, deps: context } = await deps()
    await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey: PROJECT },
      attrs: { title: 'v7 存储重构', body: 'PostgreSQL 单库属性化重构' },
    })
    await db.recordArtifact({
      id: 'art_report_link', kind: 'subagent/end',
      content: JSON.stringify({ cwd: PROJECT, lastAssistantMessage: 'v7 存储重构 已完成存储层' }),
      metadata: { cwd: PROJECT },
    })
    await handleExtract(context)
    const links = await db.db.query<{ count: string }>(
      `select count(*)::text as count from omb.link where relation = 'related_to' and source = 'job' and archived_at is null`,
    )
    expect(Number(links.rows[0]?.count ?? 0)).toBeGreaterThan(0)
    await db.close()
  })

  it('抽取候选与至少两个相似记忆自动成组，且重复抽取不重复建组', async () => {
    const { db, deps: context } = await deps()
    const first = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey: PROJECT },
      attrs: { title: 'v7 存储重构进展', body: '已完成存储层与迁移脚本' },
    })
    const second = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'project', projectKey: PROJECT },
      attrs: { title: 'v7 存储重构进展记录', body: '已完成存储层与迁移脚本' },
    })
    await db.recordArtifact({
      id: 'art_report_group', kind: 'subagent/end',
      content: JSON.stringify({ cwd: PROJECT, lastAssistantMessage: 'v7 存储重构进展：已完成存储层与迁移脚本' }),
      metadata: { cwd: PROJECT },
    })

    const firstRun = await handleExtract(context)
    expect(firstRun.written).toBe(1)
    expect(firstRun.grouped).toBe(1)
    const chains = await db.db.query<{ entity_id: string; group_value: string[]; title: string | null; origin: string }>(
      `select v.entity_id, a.value as group_value, v.title, e.origin
       from omb.entity e
       join omb.entity_view v on v.entity_id = e.id
       join omb.attribute a on a.entity_id = e.id and a.name = 'group'
       where e.kind = 'chain' and v.archived_at is null`,
    )
    expect(chains.rows).toHaveLength(1)
    const group = chains.rows[0]?.group_value ?? []
    expect(group).toHaveLength(3)
    expect(group).toEqual(expect.arrayContaining([first.entity.id, second.entity.id]))
    expect(chains.rows[0]?.origin).toBe('job')
    expect(chains.rows[0]?.title).toMatch(/^自动分组：/)
    expect((chains.rows[0]?.title ?? '').length).toBeLessThanOrEqual(120)
    const audit = await db.db.query<{ count: string }>(
      `select count(*)::text as count from omb.audit_log
       where action = 'write' and target_ids @> array[$1]::text[]`,
      [chains.rows[0]?.entity_id],
    )
    expect(Number(audit.rows[0]?.count ?? 0)).toBe(1)

    const secondRun = await handleExtract(context)
    expect(secondRun.grouped).toBe(0)
    const chainCount = await db.db.query<{ count: string }>("select count(*)::text as count from omb.entity where kind = 'chain'")
    expect(chainCount.rows[0]?.count).toBe('1')
    await db.close()
  })

  it('状态机候选更新后与新增相似状态成组，且之后不重复建组', async () => {
    const { db, deps: context } = await deps()
    const artifact = (id: string) => ({
      id, kind: 'goal/change',
      content: JSON.stringify({ cwd: PROJECT, goal: { id: 'goal-auto-group', objective: '完成 v7 存储重构' } }),
      metadata: { cwd: PROJECT },
    })
    await db.recordArtifact(artifact('art_goal_group_a'))
    const first = await handleExtract(context)
    expect(first.written).toBe(1)
    // 只有一个候选状态机，没有相似成员，不建组。
    expect(first.grouped).toBe(0)

    for (const suffix of ['甲', '乙']) {
      await write(db, {
        kind: 'state', scope: { kind: 'project', projectKey: PROJECT },
        title: '目标：完成 v7 存储重构', status: 'in_progress', time: '2026-11-20T00:00:00.000Z',
        attrs: { body: `完成 v7 存储重构（${suffix}）` },
      })
    }
    await db.recordArtifact(artifact('art_goal_group_b'))
    const second = await handleExtract(context)
    expect(second.written).toBe(1)
    expect(second.grouped).toBe(1)
    const state = await db.db.query<{ revision: string }>(
      `select e.revision from omb.entity e
       join omb.attribute a on a.entity_id = e.id and a.name = 'goalId'
       where e.kind = 'state' and a.value = $1::jsonb`,
      [JSON.stringify('goal-auto-group')],
    )
    expect(Number(state.rows[0]?.revision)).toBe(2)
    const chains = await db.db.query<{ group_value: string[] }>(
      `select a.value as group_value from omb.entity e
       join omb.attribute a on a.entity_id = e.id
       where e.kind = 'chain' and a.name = 'group'`,
    )
    expect(chains.rows).toHaveLength(1)
    expect(chains.rows[0]?.group_value).toHaveLength(3)

    await db.recordArtifact(artifact('art_goal_group_c'))
    const third = await handleExtract(context)
    expect(third.written).toBe(1)
    expect(third.grouped).toBe(0)
    const chainCount = await db.db.query<{ count: string }>("select count(*)::text as count from omb.entity where kind = 'chain'")
    expect(chainCount.rows[0]?.count).toBe('1')
    await db.close()
  })

  it('相似记忆只建立一条有依据的无向关系：保留内容、版本和证据，修改后不再沿用', async () => {
    const { db, deps: context } = await deps()
    const first = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: 'Postgres 配置', body: '连接串与迁移说明' },
    })
    // 内容幂等只合并“完全相同”的内容；这里用标点差异制造相似但不同的第二条，
    // 由后台 dedupe 建立重叠提示。
    const second = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: 'Postgres 配置', body: '连接串与迁移说明。' },
    })
    expect(second.entity.id).not.toBe(first.entity.id)
    expect(await handleDedupe(context)).toEqual({ merged: 0, linked: 1 })
    expect(await handleDedupe(context)).toEqual({ merged: 0, linked: 0 })
    const a = first.entity.id
    const b = second.entity.id
    for (const id of [a, b]) expect(await db.get(id)).toMatchObject({ revision: 1, lifecycle: 'active' })
    expect((await db.db.query('select relation, directed from omb.link')).rows).toEqual([{ relation: 'content_overlap', directed: false }])
    expect((await db.db.query("select after from omb.audit_log where action = 'link'")).rows[0]).toMatchObject({
      after: { overlap: { mode: 'dedupe', jaccard: 1, fromRevision: 1, toRevision: 1 } },
    })
    expect((await db.db.query('select * from omb.evidence')).rows).toEqual([])
    const extra = await write(db, { kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title: '另一条' } })
    await db.link({ fromId: b, toId: extra.entity.id, relation: 'related_to', directed: false })
    const expand = async (id: string) => (await db.expand([id], 2, { mode: 'links' })).map(item => item.entityId)
    expect(await expand(a)).toEqual([b])
    expect(await expand(extra.entity.id)).toEqual([b])
    expect((await context.updateService.update({ id: b, expectedRevision: 1, attrs: { body: '不同的主题' } })).ok).toBe(true)
    expect(await expand(a)).toEqual([])
    await db.close()
  })

  it('相似记忆遇到置顶近邻、不同项目或分类时不关联', async () => {
    const { db, deps: context } = await deps()
    const scope = { kind: 'project', projectKey: PROJECT } as const
    const attrs = { title: 'Postgres 配置', body: '连接串与迁移说明' }
    const base = await write(db, { kind: 'memory', category: 'fact', scope, attrs })
    await write(db, { kind: 'memory', category: 'fact', scope, pinned: true, attrs: { ...attrs, body: `${attrs.body}。` } })
    await write(db, { kind: 'memory', category: 'clue', scope, attrs })
    await write(db, { kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs })
    expect(await handleDedupeFor(context, base.entity.id)).toEqual({ merged: 0, linked: 0 })
    await db.close()
  })

  it('冲突检测写双向 possible_conflict，且手工取消后不再标记', async () => {
    const { db, deps: context } = await deps()
    const a = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '部署端口', body: '服务端口是 8080', port: '8080' },
    })
    const b = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '部署端口', body: '服务端口是 9090', port: '9090' },
    })
    const first = await handleConflict(context)
    expect(first.linked).toBeGreaterThan(0)
    const link = await db.db.query<{ id: string }>('select id from omb.link where relation = $1 limit 1', ['possible_conflict'])
    await db.unlink(link.rows[0]?.id as string, 'test')
    const second = await handleConflict(context)
    expect(second.linked).toBe(0)
    expect([a.entity.id, b.entity.id]).toHaveLength(2)
    await db.close()
  })

  it('线索满足证据阈值后转为事实（只认 Evidence 账本，不再数 attributes.evidence 字符串）', async () => {
    const { db, deps: context } = await deps()
    const session = (id: string): EvidenceInput[] => [{
      sourceType: 'session',
      sourceId: `session:${id}`,
      observedAt: '2026-11-29T00:00:00.000Z',
      subjectKey: `session:${id}`,
      confidence: 0.6,
    }]
    const single = await write(db, {
      kind: 'memory', category: 'clue', scope: { kind: 'global' },
      attrs: { title: '单会话线索', body: '同一会话重复三次', evidence: ['session:a', 'session:a', 'session:a'] },
    }, { commandId: 'clue-single', evidence: session('a') })
    expect((await handleCluePromote(context)).promoted).toBe(0)
    expect(attributeValue((await db.get(single.entity.id))!, 'category')).toBe('clue')

    // 同一内容、第二个独立会话：内容幂等复用原实体，证据集 +1，独立来源达到 2 → 晋升。
    const second = await write(db, {
      kind: 'memory', category: 'clue', scope: { kind: 'global' },
      attrs: { title: '单会话线索', body: '同一会话重复三次', evidence: ['session:a', 'session:a', 'session:a'] },
    }, { commandId: 'clue-second', evidence: session('b') })
    expect(second.entity.id).toBe(single.entity.id)
    const result = await handleCluePromote(context)
    expect(result.promoted).toBe(1)
    const loaded = await db.get(single.entity.id)
    expect(attributeValue(loaded!, 'category')).toBe('fact')
    const verification = await db.db.query<{ count: string }>(
      "select count(*)::text as count from omb.evidence where entity_id = $1 and source_type = 'verification'",
      [single.entity.id],
    )
    expect(Number(verification.rows[0]?.count)).toBe(1)
    await db.close()
  })

  it('已核实但动态属性引用缺失的线索，定向和周期入口都拒绝晋升', async () => {
    const { db, deps: context } = await deps()
    const target = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title: '不含引用字段' },
    })
    const clue = await write(db, {
      kind: 'memory', category: 'clue', scope: { kind: 'global' },
      attrs: { title: '坏引用', mirror: { $dynamic: { kind: 'ref', entityId: target.entity.id, attr: 'missing' } } },
    }, { evidence: [{
      sourceType: 'verification', sourceId: 'verify-mirror', verificationStatus: 'verified', observedAt: context.clock.iso(),
    }] })
    expect(await handleCluePromoteFor(context, clue.entity.id)).toEqual({ promoted: 0 })
    expect(await handleCluePromote(context)).toEqual({ promoted: 0 })
    expect(attributeValue((await db.get(clue.entity.id))!, 'category')).toBe('clue')
    await db.close()
  })

  it('低活跃记忆再发现：与同类新内容关联，不归档、不复制证据，也不改状态机和链', async () => {
    const { db, deps: context } = await deps()
    const old = await write(db, {
      kind: 'memory', category: 'event', scope: { kind: 'global' },
      attrs: { title: '很久以前的日志', body: '远程连接重置' },
    })
    await db.db.query("update omb.entity set updated_at = now() - interval '365 days' where id = $1", [old.entity.id])
    await db.db.query("update omb.entity_view set updated_at = now() - interval '365 days' where entity_id = $1", [old.entity.id])
    const state = await write(db, {
      kind: 'state', scope: { kind: 'global' }, title: '进行中的状态', status: 'in_progress',
      time: '2026-01-01T00:00:00.000Z', attrs: { body: '不能被后台自动归档' },
    })
    const chain = await write(db, {
      kind: 'chain', scope: { kind: 'global' }, title: '组', group: [old.entity.id],
    })
    for (const id of [state.entity.id, chain.entity.id]) {
      await db.db.query("update omb.entity set updated_at = now() - interval '365 days' where id = $1", [id])
      await db.db.query("update omb.entity_view set updated_at = now() - interval '365 days' where entity_id = $1", [id])
    }
    const recent = await write(db, {
      kind: 'memory', category: 'event', scope: { kind: 'global' },
      attrs: { title: '很久以前的日志', body: '远程连接重置。' },
    }, { evidence: [{ sourceType: 'session', sourceId: 'session:new', observedAt: context.clock.iso() }] })
    expect(await handleForget(context)).toEqual({ archived: 0, scanned: 1, linked: 1, skipped: 0 })
    expect(await handleForget(context)).toEqual({ archived: 0, scanned: 1, linked: 0, skipped: 0 })
    expect((await db.db.query("select actor from omb.audit_log where action = 'link'")).rows).toEqual([{ actor: 'job:rediscover' }])
    expect((await db.db.query('select entity_id from omb.evidence')).rows).toEqual([{ entity_id: recent.entity.id }])
    expect(await db.get(old.entity.id)).toMatchObject({ revision: 1, lifecycle: 'active' })
    expect(await db.get(state.entity.id)).toBeDefined()
    expect(await db.get(chain.entity.id)).toBeDefined()
    await db.close()
  })

  it('画像链成员（含嵌套）不占再发现窗口，普通低活跃条目继续保留', async () => {
    const { db, deps: context } = await deps()
    const ordinary = await write(db, {
      kind: 'memory', category: 'event', scope: { kind: 'global' },
      attrs: { title: '普通旧日志', body: '没有匹配也要保留' },
    })
    const profileMember = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '用户常用 Shell', body: 'PowerShell' },
    })
    const nestedMember = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '用户常用编辑器', body: 'VS Code' },
    })
    const nested = await write(db, {
      kind: 'chain', scope: { kind: 'global' }, title: '工具链子画像', group: [nestedMember.entity.id],
    })
    await write(db, {
      kind: 'chain', scope: { kind: 'global' }, title: '用户画像',
      group: [profileMember.entity.id, nested.entity.id],
      attrs: { chainRole: 'profile', profileOwner: 'user', profileKey: 'default' },
    })
    for (const id of [ordinary.entity.id, profileMember.entity.id, nestedMember.entity.id]) {
      await db.db.query("update omb.entity set updated_at = now() - interval '365 days' where id = $1", [id])
      await db.db.query("update omb.entity_view set updated_at = now() - interval '365 days' where entity_id = $1", [id])
    }

    const result = await handleForget(context)
    expect(result).toEqual({ archived: 0, scanned: 1, linked: 0, skipped: 0 })
    expect(await db.get(ordinary.entity.id)).toBeDefined()
    expect(await db.get(profileMember.entity.id)).toBeDefined()
    expect(await db.get(nestedMember.entity.id)).toBeDefined()
    await db.close()
  })

  it('归档目标的引用不被标记为腐化；只有属性不存在才标记', async () => {
    const { db, deps: context } = await deps()
    const target = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title: '目标' },
    })
    const source = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '引用者', mirror: { $dynamic: { kind: 'ref', entityId: target.entity.id, attr: 'title' } } },
    })
    await db.archive(target.entity.id, 'test', 'test')
    expect((await handleReferenceRot(context)).marked).toBe(0)
    const loaded = await db.get(source.entity.id, { includeArchived: true })
    const mirror = loaded?.attributes.find(item => item.name === 'mirror')
    expect(mirror?.value.kind).toBe('dynamic')
    if (mirror?.value.kind === 'dynamic') expect(mirror.value.lastError).toBeUndefined()

    const missing = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '缺属性引用', mirror: { $dynamic: { kind: 'ref', entityId: target.entity.id, attr: 'missing' } } },
    })
    const result = await handleReferenceRot(context)
    expect(result.marked).toBeGreaterThan(0)
    const broken = await db.get(missing.entity.id, { includeArchived: true })
    const brokenMirror = broken?.attributes.find(item => item.name === 'mirror')
    expect(brokenMirror?.value.kind).toBe('dynamic')
    if (brokenMirror?.value.kind === 'dynamic') expect(brokenMirror.value.lastError).toContain('reference-rot')
    await db.close()
  })

  it('同会话重复共同召回不建边，独立会话的稳定三元投递相对对照富集才成组且不重复', async () => {
    const { db, deps: context } = await deps()
    const ids: string[] = []
    for (const title of ['共同一', '共同二', '共同三']) {
      const entity = await write(db, {
        kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title },
      })
      ids.push(entity.entity.id)
    }
    for (const trace of ['trc_co_1', 'trc_co_2']) {
      await db.recordRecall(ids.map((entityId, index) => ({
        traceId: trace, sessionId: 'session-co', entityId, channel: 'fulltext', rank: index + 1, injected: true,
      })))
      await db.recordAdoptionReceipt({ traceId: trace, sessionId: 'session-co', kind: 't1', injected: true, keptIds: ids })
    }
    expect(await handleLinkSuggest(context)).toEqual({ linked: 0, grouped: 0 })
    const controls = []
    for (let i = 0; i < 8; i++) {
      const entity = await write(db, {
        kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title: `对照 ${i}` },
      })
      controls.push(entity.entity.id)
    }
    for (let i = 0; i < 8; i++) {
      const keptIds = [...controls, ...controls].slice(i, i + 3)
      await db.recordAdoptionReceipt({ traceId: `c${i}`, sessionId: `c${i}`, kind: 't1', injected: true, keptIds })
      if (i > 0) await db.recordAdoptionReceipt({ traceId: `p${i}`, sessionId: `p${i}`, kind: 't1', injected: true, keptIds: ids })
    }
    const first = await handleLinkSuggest(context)
    expect(first).toEqual({ linked: 3, grouped: 1 })
    const chain = await db.db.query<{ group_value: string[] }>(
      `select a.value as group_value from omb.entity e join omb.attribute a on a.entity_id = e.id
       where e.kind = 'chain' and a.name = 'group'`,
    )
    expect(chain.rows[0]?.group_value).toHaveLength(3)
    expect((await handleLinkSuggest(context)).grouped).toBe(0)
    await db.close()
  })

  it('共同召回包含思维链时不把链写入成员组或链间链接', async () => {
    const { db, deps: context } = await deps()
    const ids: string[] = []
    for (const title of ['链外记忆一', '链外记忆二']) {
      const entity = await write(db, {
        kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title },
      })
      ids.push(entity.entity.id)
    }
    const chain = await write(db, {
      kind: 'chain', scope: { kind: 'global' }, title: '共同召回容器', group: ids,
    })
    const recalled = [chain.entity.id, ...ids]
    for (const trace of ['trc_chain_co_1', 'trc_chain_co_2']) {
      await db.recordRecall(recalled.map((entityId, index) => ({
        traceId: trace, sessionId: 'session-chain-co', entityId, channel: 'fulltext', rank: index + 1, injected: true,
      })))
      await db.recordAdoptionReceipt({ traceId: trace, sessionId: 'session-chain-co', kind: 't2', injected: true, keptIds: recalled })
    }

    const result = await handleLinkSuggest(context)
    expect(result.grouped).toBe(0)
    const chainMembers = await db.db.query<{ count: string }>(
      `select count(*)::text as count from omb.chain_member cm
       join omb.entity e on e.id = cm.member_id where e.kind = 'chain'`,
    )
    expect(Number(chainMembers.rows[0]?.count)).toBe(0)
    const chainLinks = await db.db.query<{ count: string }>(
      `select count(*)::text as count from omb.link
       where from_id = $1 or to_id = $1`,
      [chain.entity.id],
    )
    expect(Number(chainLinks.rows[0]?.count)).toBe(0)
    await db.close()
  })

  it('statusRule 动态值刷新后自动推进状态并按新状态归档', async () => {
    const { db, deps: base } = await deps()
    const dynamic = new DynamicService({
      store: db,
      resolver: new DefaultDynamicResolver(),
      clock: base.clock,
    })
    const context: ConsolidationDeps = { ...base, dynamic }
    const state = await write(db, {
      kind: 'state', scope: { kind: 'global' }, title: '动态状态', status: 'in_progress',
      time: '2026-11-22T00:00:00.000Z',
      attrs: {
        body: '由 statusRule 自动推进',
        statusRule: { $dynamic: { kind: 'regex', source: 'completed', input: { kind: 'literal', value: 'completed' } } },
      },
    })
    const result = await handleRefresh(context)
    expect(result.statusUpdated).toBe(1)
    const loaded = await db.get(state.entity.id, { includeArchived: true })
    expect(attributeValue(loaded!, 'status')).toBe('completed')
    expect(loaded?.archivedAt).toBeDefined()
    await db.close()
  })

  it('attr-alias 审计可回滚到合并前的属性行', async () => {
    const { db, deps: context } = await deps()
    const entity = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '可回滚归并', topic: 'alpha', topics: 'beta' },
    })
    const candidate = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '单独改名', topic: 'gamma' },
    })
    const key = async () => (await db.db.query<{ content_key: string }>(
      'select content_key from omb.entity where id = $1', [candidate.entity.id],
    )).rows[0]?.content_key
    const originalKey = await key()
    await db.db.query("update omb.attr_registry set aliases = array['topic'] where name = 'topics'")
    expect(await context.queries.renameAttribute('topic', 'topics')).toEqual([candidate.entity.id])
    expect(await key()).not.toEqual(originalKey)
    const skipped = await db.get(entity.entity.id)
    expect(skipped?.revision).toBe(entity.entity.revision)
    expect(attributeValue(skipped!, 'topic')).toBe('alpha')
    expect(attributeValue(skipped!, 'topics')).toBe('beta')
    const renamed = await db.get(candidate.entity.id)
    expect(attributeValue(renamed!, 'topics')).toBe('gamma')
    expect(attributeValue(renamed!, 'topic')).toBeUndefined()
    const audit = await db.db.query<{ id: string }>(
      "select id::text from omb.audit_log where action = 'attr-alias' order by id desc limit 1",
    )
    await db.rollback(Number(audit.rows[0]?.id), 'test')
    const restored = await db.get(candidate.entity.id)
    expect(await key()).toEqual(originalKey)
    expect((await db.db.query("select aliases from omb.attr_registry where name = 'topics'")).rows).toEqual([{ aliases: ['topic'] }])
    expect(attributeValue(restored!, 'topic')).toBe('gamma')
    expect(attributeValue(restored!, 'topics')).toBeUndefined()
    const loaded = await db.get(entity.entity.id)
    expect(attributeValue(loaded!, 'topic')).toBe('alpha')
    expect(attributeValue(loaded!, 'topics')).toBe('beta')
    await db.close()
  })

  it('必填属性名不能被 attr-alias 归并', async () => {
    const db = store()
    const entity = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '必填属性保护', topic: 'alpha' },
    })
    await expect(new PostgresMaintenance(db.db).renameAttribute('title', 'titel')).resolves.toEqual([])
    const names = await db.db.query<{ name: string }>(
      'select name from omb.attribute where entity_id = $1 order by name',
      [entity.entity.id],
    )
    expect(names.rows.map(row => row.name)).toContain('title')
    expect(names.rows.map(row => row.name)).not.toContain('titel')
    await db.close()
  })

  it('属性名归并后重建视图', async () => {
    const { db, deps: context } = await deps()
    const entity = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '属性归并', topic: 'alpha' },
    })
    const other = await write(db, {
      kind: 'memory', category: 'fact', scope: { kind: 'global' },
      attrs: { title: '属性归并二', topics: 'beta' },
    })
    const result = await handleAttrAlias(context)
    expect(result.renamed).toBeGreaterThan(0)
    const view = await db.db.query<{ attrs: Record<string, unknown> }>('select attrs from omb.entity_view where entity_id = $1', [entity.entity.id])
    expect(view.rows[0]?.attrs).toHaveProperty('topics')
    const audit = await db.db.query<{ count: string }>(
      "select count(*)::text as count from omb.audit_log where action = 'attr-alias'",
    )
    expect(Number(audit.rows[0]?.count ?? 0)).toBeGreaterThan(0)
    expect([entity.entity.id, other.entity.id]).toHaveLength(2)
    await db.close()
  })
})

