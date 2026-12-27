import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTransferRoutes } from '../../../plugin/v7/transfer-routes.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { exportPortableSnapshot } from '../../../packages/v7/src/transfer/export.js'
import { importPortableSnapshot, previewPortableImport } from '../../../packages/v7/src/transfer/import.js'
import { previewLegacyPage, queueLegacySelection, upgradedFromLegacy } from '../../../packages/v7/src/transfer/legacy-review.js'
import { matchProject } from '../../../packages/v7/src/transfer/projects.js'
import { assignWaitingBatch, listWaitingProjects, setWaitingDestination } from '../../../packages/v7/src/transfer/waiting.js'
import { PostgresMaintenance } from '../../../packages/v7/src/adapters/postgres/maintenance.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const REMOTE = 'git-remote:example.com/omb/project'
const FALLBACK = 'workspace:fallback'
const PROJECT = { kind: 'project', projectKey: REMOTE } as const
const GLOBAL = { kind: 'global' } as const
const REBUILT = { workspaceId: 'workspace:rebuilt', projectId: REMOTE, repositoryId: REMOTE, rootHint: 'project' }
const CLONE = { ...REBUILT, workspaceId: 'workspace:another' }
const DEFAULT = { workspaceId: FALLBACK, projectId: FALLBACK, rootHint: 'project' }
const TERM = 'OBM_TRANSFER_ANCHOR_73'

function memory(title: string, scope: WriteEntityInput['scope'] = PROJECT, attrs: Record<string, unknown> = {}): WriteEntityInput {
  return { kind: 'memory', category: 'fact', scope, attrs: { title, ...attrs } }
}

let db: ReturnType<typeof store>
function write(input: WriteEntityInput) {
  return db.write(normalized(input), derived(input)).then(result => result.entity)
}

async function recordSource(): Promise<void> {
  await db.recordProjectIdentity({
    workspaceId: 'workspace:source', projectId: REMOTE, repositoryId: REMOTE,
    projectRoot: '/source/example/project', workspaceRoot: '/source/example/project',
    legacyProjectKeys: ['/source/example/project'], source: 'git-remote',
  })
}

describe('迁移等待区（真实 PostgreSQL）', () => {
  beforeAll(prepareDatabase)
  beforeEach(async () => {
    await resetDatabase()
    db = store()
  })
  afterEach(async () => db.close())

  function testRoutes() {
    type Handler = (request: AsyncIterable<Buffer> & { method: string; headers: Record<string, string> }, response: {
      statusCode: number; setHeader(): void; end(body: string): void
    }, peer: unknown) => Promise<void>
    const routes = new Map<string, Handler>()
    const webServer = { register: ({ path, handler }: { path: string; handler: Handler }) => {
      routes.set(path, handler)
      return () => routes.delete(path)
    } }
    const noop = (): void => {}
    const runtime = createTransferRoutes({ get: service => service === 'webServer' ? webServer : undefined }, {
      db: db.db, logger: { debug: noop, info: noop, warn: noop, error: noop },
      targets: async () => [{ ...DEFAULT, legacyKeys: ['internal-only'] }], activity: () => 'busy',
    })
    async function call(path: string, method: string, value?: unknown, principal = 'owner') {
      let payload: unknown
      const response = { statusCode: 0, setHeader: noop, end: (body: string) => { payload = JSON.parse(body) } }
      const handler = routes.get(`/omb/transfer/${path}`)
      if (handler === undefined) throw new Error('迁移路由未挂载')
      await handler({
        method, headers: { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() { if (value !== undefined) yield Buffer.from(JSON.stringify(value)) },
      }, response, { principal: { kind: principal } })
      return { status: response.statusCode, payload }
    }
    async function subscribe() {
      const messages: string[] = []
      const response = Object.assign(new EventEmitter(), {
        statusCode: 0, setHeader: noop, flushHeaders: noop, end: noop,
        write(text: string) { if (text.startsWith('data:')) messages.push(text); return true },
      })
      await routes.get('/omb/transfer/events')?.({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin' },
        async *[Symbol.asyncIterator]() {} }, response, { principal: { kind: 'owner' }, signal: new AbortController().signal })
      expect(response.statusCode).toBe(200)
      return messages
    }
    return { call, runtime, routes, subscribe }
  }

  it('即使工作区 ID 不变，显式指定的目标换了仓库也不能沿用预览', async () => {
    await recordSource()
    await write(memory('目标仓库切换'))
    const fixture = await exportPortableSnapshot(db.db)
    await resetDatabase()
    const mapping = { [fixture.projects[0]!.ref]: REBUILT.workspaceId }
    const preview = await previewPortableImport(db.db, fixture, { mapping, targetProjectRows: [REBUILT] })
    const replaced = { ...REBUILT, projectId: 'workspace:other', repositoryId: 'git-remote:other' }
    await expect(importPortableSnapshot(db.db, fixture, {
      mapping, targetProjectRows: [replaced], expectedPlanToken: preview.planToken,
    })).rejects.toMatchObject({ code: 'preview-changed' })
    expect((await db.db.query('select id from omb.entity')).rowCount).toBe(0)
  })

  it('目录名不能证明归属；完整图谱、状态和源项目可往返，等明确工作区再见', async () => {
    await recordSource()
    const pending = await write(memory('等待区偏好记录', PROJECT, { body: TERM, tags: ['偏好'] }))
    const visible = await write(memory('可见图起点', GLOBAL))
    const second = await write(memory('可见图终点', GLOBAL))
    await db.link({ fromId: visible.id, toId: pending.id, relation: 'related_to' })
    await db.link({ fromId: pending.id, toId: second.id, relation: 'related_to' })
    const chain = await write({ kind: 'chain', scope: PROJECT, title: '迁移测试链', group: [pending.id, visible.id] })
    const state = await write({ kind: 'state', scope: PROJECT, title: '待分配状态', status: 'in_progress', time: '2026-12-07T00:00:00.000Z' })
    const snapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()

    const options = { targetProjectRows: [DEFAULT] }
    const preview = await previewPortableImport(db.db, snapshot, options)
    expect(preview.counts).toMatchObject({ entities: 5, queuedEntities: 3, stateBoard: 0, skippedEntities: 0 })
    expect(preview.projects[0]?.matchedWorkspaceId).toBeUndefined()
    await expect(listWaitingProjects(db.db)).resolves.toEqual([])
    await expect(importPortableSnapshot(db.db, snapshot, options)).resolves.toMatchObject({ counts: { links: 2, chainMembers: 2, queuedEntities: 3 } })
    await expect(db.get(pending.id, { includeArchived: true })).resolves.toBeUndefined()
    await expect(db.summaries([pending.id, chain.id, state.id])).resolves.toEqual([])
    await expect(db.siblingTitles([pending.id, chain.id, state.id], 1000, {})).resolves.toEqual([])
    await expect(db.residentPreferences(10)).resolves.toEqual([])
    await expect(db.expand([visible.id], 2, { includeArchived: true })).resolves.toEqual([])
    await expect(new PostgresMaintenance(db.db).recent(20)).resolves.not.toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.id })]))
    await expect(db.db.query('select entity_id from omb.state_board')).resolves.toMatchObject({ rowCount: 0 })
    await expect(db.db.query('select entity_id from omb.entity_view where entity_id = $1', [pending.id])).resolves.toMatchObject({ rowCount: 1 })
    const waiting = await listWaitingProjects(db.db)
    expect(waiting).toEqual([expect.objectContaining({ projectId: REMOTE, entities: 3 })])
    const again = await exportPortableSnapshot(db.db)
    const projectRef = again.entities.find(item => item.id === pending.id)?.projectRef
    expect(again.projects.find(project => project.ref === projectRef)?.projectId).toBe(REMOTE)
    expect(again.links).toHaveLength(2)
    expect(again.chainMembers).toHaveLength(2)
    expect(JSON.stringify(again)).not.toContain('omb-transfer-pending:')
    await expect(importPortableSnapshot(db.db, again, options)).resolves.toMatchObject({
      counts: { entities: 0, queuedEntities: 0, reusedEntities: 5 },
    })

    await expect(assignWaitingBatch(db.db, [DEFAULT], () => true)).resolves.toEqual({ moved: 0, more: false })
    await expect(assignWaitingBatch(db.db, [REBUILT, CLONE], () => true)).resolves.toEqual({ moved: 0, more: false })
    await setWaitingDestination(db.db, waiting[0]!.id, CLONE.workspaceId, [REBUILT, CLONE])
    await expect(assignWaitingBatch(db.db, [REBUILT, CLONE], () => false)).resolves.toEqual({ moved: 0, more: false })
    await expect(assignWaitingBatch(db.db, [REBUILT, CLONE], () => true)).resolves.toEqual({ moved: 3, more: false })
    await expect(listWaitingProjects(db.db)).resolves.toEqual([])
    await expect(db.get(pending.id)).resolves.toMatchObject({ id: pending.id, lifecycle: 'active' })
    await expect(db.residentPreferences(10)).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.id, scope: PROJECT })]))
    const expanded = await db.expand([visible.id], 2)
    expect(expanded.map(hit => hit.entityId)).toEqual(expect.arrayContaining([pending.id, second.id]))
    await expect(db.db.query('select project_key from omb.state_board where entity_id = $1', [state.id])).resolves.toMatchObject({ rows: [{ project_key: REMOTE }] })
    await expect(importPortableSnapshot(db.db, snapshot, options)).resolves.toMatchObject({ counts: { entities: 0, reusedEntities: 5, queuedEntities: 0 } })
    await expect(db.db.query('select workspace_id from omb.transfer_binding where entity_id = $1', [pending.id])).resolves.toMatchObject({ rows: [{ workspace_id: CLONE.workspaceId }] })
  })

  it('Web 路由验证 owner、预览令牌、备份、等待名单及选择结果', async () => {
    await recordSource()
    await write(memory('Web 等待迁移'))
    const fixture = await exportPortableSnapshot(db.db)
    await resetDatabase()
    const folder = await mkdtemp(join(tmpdir(), 'omb-transfer-test-'))
    const backup = process.env.OMB_BACKUP_DIR
    process.env.OMB_BACKUP_DIR = folder
    const { call, runtime, routes, subscribe } = testRoutes()
    try {
      const changes = await subscribe()
      expect(await call('waiting', 'GET', undefined, 'guest')).toMatchObject({ status: 403 })
      expect(await call('import', 'POST', { snapshot: fixture, dryRun: false })).toMatchObject({ status: 409 })
      expect(await readdir(folder)).toEqual([])
      const preview = await call('import', 'POST', { snapshot: fixture, dryRun: true })
      expect(preview).toMatchObject({ status: 200, payload: { counts: { queuedEntities: 1 } } })
      expect((preview.payload as { targetProjects: unknown }).targetProjects).toEqual([DEFAULT])
      expect(changes).toEqual([])
      const token = (preview.payload as { planToken: string }).planToken
      const confirmation = await call('import', 'POST', { snapshot: fixture, dryRun: false, expectedPlanToken: token })
      expect(confirmation).toMatchObject({ status: 200, payload: { counts: { queuedEntities: 1 } } })
      expect(changes).toEqual(['data: waiting\n\n'])
      expect(await readdir(folder)).toHaveLength(1)
      expect(await call('import', 'POST', { snapshot: fixture, dryRun: false, expectedPlanToken: token })).toMatchObject({ status: 409 })
      expect(await readdir(folder)).toHaveLength(1)
      expect(changes).toHaveLength(1)
      const [waiting, other] = await Promise.all([call('waiting', 'GET'), call('waiting', 'GET')])
      expect(other).toEqual(waiting)
      expect((waiting.payload as { targetProjects: unknown }).targetProjects).toEqual([DEFAULT])
      expect(waiting).toMatchObject({ status: 200, payload: { activity: 'busy', groups: [{ projectId: REMOTE, entities: 1 }] } })
      const group = (waiting.payload as { groups: Array<{ id: string }> }).groups[0]
      const expected = { destination: null, entities: 1 }
      expect(await call('waiting', 'POST', { groupId: group?.id, workspaceId: DEFAULT.workspaceId, expected })).toMatchObject({ status: 200 })
      expect(await call('waiting', 'POST', { groupId: group?.id, workspaceId: null, expected })).toMatchObject({ status: 409 })
      expect(changes).toEqual(['data: waiting\n\n', 'data: waiting\n\n'])
      expect(await call('waiting', 'GET')).toMatchObject({ payload: { groups: [{ requestedWorkspaceId: DEFAULT.workspaceId }] } })
      const inFlight = call('waiting', 'GET')
      runtime.dispose()
      await runtime.drain?.()
      expect(await inFlight).toMatchObject({ status: 503 })
      expect(routes.size).toBe(0)
    } finally {
      runtime.dispose()
      if (backup === undefined) delete process.env.OMB_BACKUP_DIR
      else process.env.OMB_BACKUP_DIR = backup
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('同组后续导入不能悄悄覆盖既有等待项的目标', async () => {
    await recordSource()
    const first = await write(memory('已经选择过目的地'))
    const firstSnapshot = await exportPortableSnapshot(db.db)
    const next = await write(memory('后来进入等待区'))
    const nextSnapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()
    await importPortableSnapshot(db.db, firstSnapshot)
    const [group] = await listWaitingProjects(db.db)
    await setWaitingDestination(db.db, group!.id, REBUILT.workspaceId, [REBUILT, CLONE])
    const [project] = nextSnapshot.projects
    const options = { targetProjectRows: [CLONE], mapping: { [project!.ref]: CLONE.workspaceId } }
    await expect(importPortableSnapshot(db.db, nextSnapshot, options)).resolves.toMatchObject({ counts: { entities: 1, queuedEntities: 0 } })
    await expect(listWaitingProjects(db.db)).resolves.toEqual([expect.objectContaining({ entities: 1, requestedWorkspaceId: REBUILT.workspaceId })])
    await expect(assignWaitingBatch(db.db, [REBUILT, CLONE], () => true)).resolves.toMatchObject({ moved: 1 })
    await expect(db.db.query('select workspace_id from omb.transfer_binding where entity_id = $1', [first.id])).resolves.toMatchObject({ rows: [{ workspace_id: REBUILT.workspaceId }] })
    await expect(db.db.query('select workspace_id from omb.transfer_binding where entity_id = $1', [next.id])).resolves.toMatchObject({ rows: [{ workspace_id: CLONE.workspaceId }] })
  })

  it('目标或恢复候选在预览后变化时拒绝提交，不把已确认的导入改成等待项', async () => {
    await recordSource()
    const source = await write(memory('预览绑定检测'))
    const snapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()
    const preview = await previewPortableImport(db.db, snapshot, { targetProjectRows: [REBUILT] })
    const requested = { expectedPlanToken: preview.planToken }
    await expect(importPortableSnapshot(db.db, snapshot, { ...requested, targetProjectRows: [] }))
      .rejects.toMatchObject({ code: 'preview-changed' })
    await expect(importPortableSnapshot(db.db, snapshot, { ...requested, targetProjectRows: [REBUILT], targetsCurrent: () => false }))
      .rejects.toMatchObject({ code: 'preview-changed' })
    expect((await db.db.query('select id from omb.entity')).rowCount).toBe(0)
    await expect(importPortableSnapshot(db.db, snapshot, { ...requested, targetProjectRows: [REBUILT] }))
      .resolves.toMatchObject({ counts: { entities: 1, queuedEntities: 0 } })
    expect(await db.get(source.id)).toBeDefined()
  })

  it('迁移锁冲突提示重试，单组超出批次后从原组继续且不重复分配', async () => {
    await recordSource()
    for (let i = 0; i < 25; i++) await write(memory(`等待分批 ${i}`))
    const snapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()
    await importPortableSnapshot(db.db, snapshot, { targetProjectRows: [DEFAULT] })
    const assign = (cursor?: string) => assignWaitingBatch(db.db, [REBUILT], () => true, cursor)
    await db.db.transaction(async client => {
      await client.query("select pg_advisory_xact_lock(hashtext('omb:portable-import'))")
      expect(await assign()).toEqual({ moved: 0, more: false, retry: true })
    })
    const first = await assign()
    expect(first).toEqual({ moved: 24, more: true, cursor: '' })
    expect(await assign(first.cursor)).toEqual({ moved: 1, more: false })
    expect(await listWaitingProjects(db.db)).toEqual([])
  })

  it('检测到中途繁忙则整个短批次回滚；重新空闲后只分配一次', async () => {
    await recordSource()
    const a = await write(memory('等待甲'))
    const b = await write(memory('等待乙'))
    const snapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()
    await importPortableSnapshot(db.db, snapshot)
    let checks = 0
    await expect(assignWaitingBatch(db.db, [REBUILT], () => ++checks < 6)).resolves.toEqual({ moved: 0, more: false })
    await expect(db.get(a.id)).resolves.toBeUndefined()
    await expect(db.get(b.id)).resolves.toBeUndefined()
    await expect(assignWaitingBatch(db.db, [REBUILT], () => true)).resolves.toMatchObject({ moved: 2 })
    await expect(assignWaitingBatch(db.db, [REBUILT], () => true)).resolves.toMatchObject({ moved: 0 })
    await expect(db.db.query("select count(*)::int as n from omb.audit_log where action = 'transfer-assigned'")).resolves.toMatchObject({ rows: [{ n: 1 }] })
  })

  it('无快照时只有升级库的旧导入证据可供逐页确认；核对、事务回滚与重复提交均不丢行', async () => {
    await recordSource()
    for (let i = 0; i < 27; i++) await write(memory(`旧版记录 ${i}`))
    const fixture = await exportPortableSnapshot(db.db)
    await resetDatabase()
    // 模拟旧导入器：证据脱敏并降级，未留来源绑定。保留测试库实际迁移时间，结束时精确恢复。
    const snapshot = { ...fixture, evidence: fixture.entities.map((row, i) => ({
      id: `ev_${i}`, entityId: row.id, sourceType: 'tool' as const, sourceKeyHash: 'a'.repeat(24), subjectKeyHash: '',
      observedAt: row.createdAt, contentHash: 'a'.repeat(64), confidence: 0.5, verificationStatus: 'unverified' as const,
    })) }
    await importPortableSnapshot(db.db, snapshot, { mapping: { [fixture.projects[0]!.ref]: FALLBACK }, targetProjectRows: [DEFAULT] })
    await db.db.query('delete from omb.transfer_binding')
    const local = await write(memory('旧版记录 0', { kind: 'project', projectKey: FALLBACK }, { body: 'native' }))
    const [modified, forged] = fixture.entities
    await db.db.query('update omb.entity set content_key = null where id = $1', [modified!.id])
    await db.db.query("update omb.evidence set subject_key = 'other' where entity_id = $1", [forged!.id])
    const boundary = '028_transfer_waiting.sql'
    const saved = (await db.db.query<{ stamp: string }>('select applied_at::text as stamp from omb.schema_migrations where name = $1', [boundary])).rows[0]!.stamp
    try {
      await db.db.query('update omb.schema_migrations set applied_at = (select min(applied_at) from omb.schema_migrations) where name = $1', [boundary])
      expect(await upgradedFromLegacy(db.db)).toBe(false)
      expect((await previewLegacyPage(db.db, DEFAULT, '')).items).toHaveLength(0)
      await db.db.query('update omb.schema_migrations set applied_at = clock_timestamp() where name = $1', [boundary])
      expect(await upgradedFromLegacy(db.db)).toBe(true)
      expect((await previewLegacyPage(db.db, REBUILT, '')).items).toEqual([])
      const page = await previewLegacyPage(db.db, DEFAULT, '')
      expect(page.items).toHaveLength(24)
      expect(page.more).toBe(true)
      const next = await previewLegacyPage(db.db, DEFAULT, page.items.at(-1)!.id)
      expect(next.items).toHaveLength(1)
      expect(next.more).toBe(false)
      const id = page.items[0]!.id
      const review = { token: page.token, after: '', ids: [id] }
      const queue = (ids: string[], ready = true) => queueLegacySelection(db.db, DEFAULT, { ...review, ids }, () => ready)
      for (const ids of [[id, id], [local.id], [next.items[0]!.id], [modified!.id], [forged!.id]]) {
        await expect(queue(ids)).rejects.toMatchObject({ code: 'preview-changed' })
      }
      await expect(queue([id], false)).rejects.toMatchObject({ code: 'preview-changed' })
      expect(await listWaitingProjects(db.db)).toEqual([])
      expect(await db.get(id)).toBeDefined()
      const folder = await mkdtemp(join(tmpdir(), 'omb-legacy-review-'))
      const backup = process.env.OMB_BACKUP_DIR
      process.env.OMB_BACKUP_DIR = folder
      const { call, runtime, subscribe } = testRoutes()
      let group: string
      try {
        const changes = await subscribe()
        const request = { action: 'legacy-preview', workspaceId: FALLBACK, after: '' }
        expect(await call('waiting', 'GET')).toMatchObject({ payload: { legacyReview: true } })
        expect(await call('waiting', 'POST', request, 'guest')).toMatchObject({ status: 403 })
        expect(await call('waiting', 'POST', request)).toMatchObject({ status: 200, payload: { page } })
        const confirm = { ...request, ...review, action: 'legacy-queue' }
        expect(await call('waiting', 'POST', { ...confirm, token: 'stale' })).toMatchObject({ status: 409 })
        expect(changes).toEqual([])
        expect(await readdir(folder)).toEqual([])
        const applied = await call('waiting', 'POST', confirm)
        expect(applied).toMatchObject({ status: 200, payload: { backupPath: expect.stringContaining(folder) } })
        group = (applied.payload as { groupId: string }).groupId
        expect(await call('waiting', 'POST', confirm)).toMatchObject({ status: 409 })
        expect(changes).toEqual(['data: waiting\n\n'])
        expect(await readdir(folder)).toHaveLength(1)
      } finally {
        runtime.dispose()
        if (backup === undefined) delete process.env.OMB_BACKUP_DIR
        else process.env.OMB_BACKUP_DIR = backup
        await rm(folder, { recursive: true, force: true })
      }
      const pending = (await exportPortableSnapshot(db.db)).projects.find(row => row.identityKind === 'orphan' && row.projectId.startsWith('unknown:'))
      expect(pending?.rootHint).toMatch(/^legacy-/u)
      expect(matchProject({ ...pending!, repositoryId: REBUILT.repositoryId }, [REBUILT])).toBeUndefined()
      await expect(queue([id])).rejects.toMatchObject({ code: 'preview-changed' })
      expect(await db.get(id)).toBeUndefined()
      expect(await db.get(local.id)).toBeDefined()
      expect(await db.get(page.items[1]!.id)).toBeDefined()
      expect((await assignWaitingBatch(db.db, [DEFAULT, REBUILT], () => true)).moved).toBe(0)
      await setWaitingDestination(db.db, group, REBUILT.workspaceId, [REBUILT])
      expect((await assignWaitingBatch(db.db, [REBUILT], () => true)).moved).toBe(1)
      expect(await db.get(id)).toBeDefined()
      expect((await db.db.query(`select value from omb.attribute where name = 'scope' and entity_id = $1`, [id])).rows[0]?.value).toEqual(PROJECT)
      expect((await previewLegacyPage(db.db, DEFAULT, '')).more).toBe(false)
    } finally {
      await db.db.query('update omb.schema_migrations set applied_at = $2 where name = $1', [boundary, saved])
    }
  })

  it('恢复旧落点需要原始快照中同 ID 未改的证据；不改动同名本地记忆或后来修改的条目', async () => {
    await recordSource()
    const legacy = await write(memory('旧落点同名记录', PROJECT, { body: TERM, script: { $dynamic: { kind: 'code', source: "return 'old-host'" } } }))
    const revised = await write(memory('旧落点已修改'))
    const state = await write({ kind: 'state', scope: PROJECT, title: '旧落点状态', status: 'waiting', time: '2026-12-07T00:00:00.000Z' })
    await db.link({ fromId: legacy.id, toId: state.id, relation: 'related_to' })
    const snapshot = await exportPortableSnapshot(db.db)
    const unrelated = await write(memory('旧落点同名记录', { kind: 'project', projectKey: FALLBACK }, { body: TERM }))
    // 旧版只落目标 scope，没有来源账本；用真实行模拟之前误落默认项目的结果。
    const oldIds = [legacy.id, revised.id, state.id]
    await db.db.query(`update omb.attribute set value = jsonb_build_object('kind', 'project', 'projectKey', $2::text)
      where entity_id = any($1::text[]) and name = 'scope'`, [oldIds, FALLBACK])
    await db.db.query('update omb.entity_view set project_key = $2 where entity_id = any($1::text[])', [oldIds, FALLBACK])
    await db.db.query('update omb.state_board set project_key = $2 where entity_id = $1', [state.id, FALLBACK])
    await db.db.query('update omb.entity set revision = revision + 1 where id = $1', [revised.id])
    const options = { targetProjectRows: [DEFAULT], recoverFromWorkspaceId: FALLBACK }
    const preview = await previewPortableImport(db.db, snapshot, options)
    expect(preview.counts).toMatchObject({ entities: 0, recoveredEntities: 2, queuedEntities: 2, skippedEntities: 1 })
    expect(await db.get(legacy.id)).toBeDefined()
    await expect(importPortableSnapshot(db.db, snapshot, options)).resolves.toMatchObject({ counts: { recoveredEntities: 2 } })
    expect(await db.get(legacy.id, { includeArchived: true })).toBeUndefined()
    expect(await db.get(unrelated.id)).toBeDefined()
    expect(await db.get(revised.id)).toBeDefined()
    await expect(db.db.query("select expr from omb.attribute where entity_id = $1 and name = 'script'", [legacy.id])).resolves.toMatchObject({
      rows: [{ expr: { kind: 'migrated', reason: 'host-bound', original: { expr: { source: "return 'old-host'" } } } }],
    })
    await expect(assignWaitingBatch(db.db, [REBUILT], () => true)).resolves.toMatchObject({ moved: 2 })
    expect((await db.get(legacy.id))?.revision).toBe(legacy.revision + 2)
    expect((await db.get(legacy.id))?.createdAt).toBe(legacy.createdAt)
    await expect(db.db.query('select project_key from omb.state_board where entity_id = $1', [state.id])).resolves.toMatchObject({ rows: [{ project_key: REMOTE }] })
    expect((await db.expand([legacy.id], 1)).map(hit => hit.entityId)).toContain(state.id)
    await expect(importPortableSnapshot(db.db, snapshot, options)).resolves.toMatchObject({ counts: { recoveredEntities: 0 } })
  })
})
