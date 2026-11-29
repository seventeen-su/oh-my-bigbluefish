import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { migrateDatabase, truncateAll } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import {
  auditChainHash,
  type AuditChainEntry,
} from '../../../packages/v7/src/adapters/postgres/writer-audit.js'
import type { HostToolDefinition, ToolContext } from '../../../packages/v7/src/adapters/dsh/host.js'
import { createToolDefinitions } from '../../../packages/v7/src/adapters/dsh/tools.js'
import { RememberService } from '../../../packages/v7/src/app/remember.js'
import { UpdateService } from '../../../packages/v7/src/app/update.js'
import type { RecallService } from '../../../packages/v7/src/app/recall.js'
import { auditTenantOf } from '../../../packages/v7/src/domain/audit.js'
import type { Attribute, Entity } from '../../../packages/v7/src/domain/entity.js'
import { OmbFailure } from '../../../packages/v7/src/domain/errors.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import { createToolRuntime } from '../../../plugin/v7/tool-runtime.js'
import { TEST_DATABASE_URL } from './helpers.js'

/**
 * 项目边界权限矩阵的真实 PostgreSQL 证据（OMB 7.4.0）。
 *
 * 用户确认的边界（与 7.2.4 的差异）：
 * - global 实体是共享知识，**不**受项目边界限制：任何项目都能修改；
 * - 项目实体只能被同项目修改（update/archive/unarchive/supersede 的被取代端/
 *   retract/rollback/replay 等），跨项目一律 forbidden，缺租户时 fail-closed；
 * - 读取、引用与链接（history/link/unlink/evidence/reference）允许跨项目：链接本身
 *   写 `omb.link`，但不改端点实体的属性/生命周期，所以按引用语义放行。
 *
 * 用例全部走**真实工具运行时 + 真实 Store/AttributeWriter**（无 mock 写路径），
 * 断言同时覆盖「操作结果」「实体数据是否被改」「denied 审计事实」「hash chain 完整」。
 */

const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }

const PROJECT_A = 'project-a'
const PROJECT_B = 'project-b'
const SESSION_A = 'session-a'
const SESSION_B = 'session-b'
/** 没有项目身份的会话：租户无法证明，只能碰 global（写项目实体 fail-closed）。 */
const SESSION_NONE = 'session-none'

function projectContext(
  sessionId: string,
  projectId: string,
  workspaceId: string,
  legacyProjectKeys: string[],
): ToolContext {
  return {
    sessionId,
    projectKey: projectId,
    projectIdentity: {
      projectId,
      workspaceId,
      source: 'workspace',
      projectRoot: `D:/${workspaceId}`,
      workspaceRoot: `D:/${workspaceId}`,
      legacyProjectKeys,
    },
  }
}

const CONTEXTS = new Map<string, ToolContext>([
  [SESSION_A, projectContext(SESSION_A, PROJECT_A, 'ws-a', ['D:/ws-a-old'])],
  [SESSION_B, projectContext(SESSION_B, PROJECT_B, 'ws-b', [])],
  // 只有 sessionId：宿主没有解析出项目身份 → tenant 为 undefined。
  [SESSION_NONE, { sessionId: SESSION_NONE }],
])

function execFor(session: string): unknown {
  return { agent: { session: { id: session } }, callId: `call-${randomUUID()}` }
}

interface ChainRow {
  id: string
  actor: string
  action: string
  target_ids: string[]
  before: unknown
  after: unknown
  inverse: unknown
  job_id: string | null
  command_id: string | null
  stream_id: string | null
  stream_version: string | null
  event_type: string | null
  revision: string | null
  correlation_id: string | null
  causation_id: string | null
  actor_kind: string | null
  source: string | null
  prev_hash: string | null
  hash: string | null
}

interface DeniedPayload {
  operation?: string
  reason?: string
  tenantProjectKey?: string
}

function entryOf(row: ChainRow): AuditChainEntry {
  return {
    actor: row.actor,
    action: row.action,
    targetIds: row.target_ids,
    jobId: row.job_id,
    commandId: row.command_id,
    streamId: row.stream_id,
    streamVersion: row.stream_version === null ? null : Number(row.stream_version),
    eventType: row.event_type,
    revision: row.revision === null ? null : Number(row.revision),
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    actorKind: row.actor_kind,
    ...(row.before === null ? {} : { before: row.before as AuditChainEntry['before'] }),
    ...(row.after === null ? {} : { after: row.after as AuditChainEntry['after'] }),
    ...(row.inverse === null ? {} : { inverse: row.inverse as AuditChainEntry['inverse'] }),
  }
}

function verifyChain(rows: readonly ChainRow[]): string | undefined {
  let previous: string | null = null
  for (const row of rows) {
    if (row.hash === null) return `missing-hash:${row.id}`
    if (row.prev_hash !== previous) return `prev-hash:${row.id}`
    if (auditChainHash(previous, entryOf(row)) !== row.hash) return `hash:${row.id}`
    previous = row.hash
  }
  return undefined
}

function deniedPayload(row: ChainRow): DeniedPayload {
  return typeof row.after === 'object' && row.after !== null ? row.after as DeniedPayload : {}
}

const tools = new Map<string, HostToolDefinition>()

function tool(name: string): HostToolDefinition {
  const definition = tools.get(name)
  if (definition === undefined) throw new Error(`缺少工具：${name}`)
  return definition
}

async function call(name: string, args: unknown, session: string): Promise<{ ok: boolean; text: string }> {
  return tool(name).execute(args, execFor(session))
}

async function okText(name: string, args: unknown, session: string): Promise<string> {
  const result = await call(name, args, session)
  if (!result.ok) throw new Error(`${name} 应成功，实际：${result.text}`)
  return result.text
}

function entityIdOf(text: string): string {
  const match = /(?:mem|st|ch)_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/u.exec(text)
  if (match === null) throw new Error(`工具结果里没有实体 id：${text}`)
  return match[0]
}

describe('项目边界权限矩阵（真实 PostgreSQL + 工具运行时）', () => {
  let store: PostgresStore

  beforeAll(async () => {
    await migrateDatabase(TEST_DATABASE_URL)
    store = new PostgresStore(TEST_DATABASE_URL)
    const runtime = createToolRuntime({
      requireReady: async () => undefined,
      rememberService: new RememberService({ store, clock }),
      updateService: new UpdateService({ store, clock }),
      // recall 与本组权限用例无关；用最小替身避免拉起检索/动态依赖。
      recallService: {
        recall: async () => ({ ok: true as const, value: 'recall-stub' }),
      } as unknown as RecallService,
      store,
      clock,
      status: async () => ({ ok: true as const, value: 'status-stub' }),
      resolveContext: async exec => {
        const session = (exec as { agent?: { session?: { id?: string } } }).agent?.session?.id
        return session === undefined ? undefined : CONTEXTS.get(session) ?? undefined
      },
    })
    for (const definition of createToolDefinitions(runtime)) tools.set(definition.name, definition)
  })

  beforeEach(async () => {
    await truncateAll(TEST_DATABASE_URL)
  })

  afterAll(async () => {
    await truncateAll(TEST_DATABASE_URL).catch(() => {})
    await store.close()
  })

  async function chainRows(): Promise<ChainRow[]> {
    const rows = await store.db.query<ChainRow>(
      `select id, actor, action, target_ids, before, after, inverse, job_id,
              command_id, stream_id, stream_version::text, event_type, revision::text,
              correlation_id, causation_id, actor_kind, source, prev_hash, hash
         from omb.audit_log order by id asc`,
    )
    return rows.rows.map(row => ({ ...row, id: String(row.id) }))
  }

  async function auditRowsWhere(action: string): Promise<ChainRow[]> {
    return (await chainRows()).filter(row => row.action === action)
  }

  async function deniedRows(): Promise<ChainRow[]> {
    return auditRowsWhere('denied')
  }

  async function entityOf(id: string): Promise<Entity | undefined> {
    return store.get(id, { includeArchived: true })
  }

  async function revisionOf(id: string): Promise<number | undefined> {
    return (await entityOf(id))?.revision
  }

  async function titleOf(id: string): Promise<string | undefined> {
    const attribute: Attribute | undefined = (await entityOf(id))?.attributes.find(item => item.name === 'title')
    const value = attribute?.value
    return value?.kind === 'static' && typeof value.value === 'string' ? value.value : undefined
  }

  async function remember(session: string, scope: 'project' | 'global', title: string): Promise<string> {
    const text = await okText('omb_remember', {
      kind: 'memory',
      category: 'fact',
      scope,
      attrs: { title, body: `正文-${title}` },
    }, session)
    return entityIdOf(text)
  }

  async function rememberProject(session: string, title: string): Promise<string> {
    return remember(session, 'project', title)
  }

  async function rememberGlobal(session: string, title: string): Promise<string> {
    return remember(session, 'global', title)
  }

  it('A 改 B 拒绝：update/archive/unarchive/retract/supersede 全部 forbidden，B 数据不变且每次拒绝都进链式审计', async () => {
    const target = await rememberProject(SESSION_B, 'B 项目受保护记忆')
    expect(await revisionOf(target)).toBe(1)

    const update = await call('omb_update', {
      id: target,
      expectedRevision: 1,
      attrs: { title: 'A 越权覆盖' },
    }, SESSION_A)
    expect(update.ok).toBe(false)
    expect(update.text).toContain('forbidden')
    expect(update.text).toContain('越权操作被拒绝')

    const archive = await call('omb_admin', { action: 'archive', targetId: target, reason: 'A 越权归档' }, SESSION_A)
    expect(archive.ok).toBe(false)
    expect(archive.text).toContain('forbidden')
    expect((await entityOf(target))?.archivedAt).toBeUndefined()

    // unarchive：B 先归档自己的实体，A 不得取消归档。
    const archivedTarget = await rememberProject(SESSION_B, 'B 项目已归档记忆')
    await okText('omb_admin', { action: 'archive', targetId: archivedTarget, reason: 'B 自己归档' }, SESSION_B)
    const unarchive = await call('omb_admin', {
      action: 'unarchive',
      targetId: archivedTarget,
      reason: 'A 越权恢复',
    }, SESSION_A)
    expect(unarchive.ok).toBe(false)
    expect(unarchive.text).toContain('forbidden')
    expect((await entityOf(archivedTarget))?.archivedAt).toBeDefined()

    const retract = await call('omb_admin', { action: 'retract', targetId: target, reason: 'A 越权证伪' }, SESSION_A)
    expect(retract.ok).toBe(false)
    expect(retract.text).toContain('forbidden')
    expect((await entityOf(target))?.lifecycle).toBe('active')

    // supersede 的「被取代端」在 B：这才是被修改的实体，A 不能碰。
    const replacement = await rememberProject(SESSION_A, 'A 项目替代者')
    const supersede = await call('omb_admin', {
      action: 'supersede',
      targetId: target,
      newId: replacement,
      reason: 'A 越权取代',
    }, SESSION_A)
    expect(supersede.ok).toBe(false)
    expect(supersede.text).toContain('forbidden')
    expect((await entityOf(target))?.lifecycle).toBe('active')

    // B 的数据没有被任何一次越权尝试改动。
    expect(await titleOf(target)).toBe('B 项目受保护记忆')
    expect(await revisionOf(target)).toBe(1)
    expect((await entityOf(target))?.archivedAt).toBeUndefined()

    const denied = await deniedRows()
    expect(denied.map(row => deniedPayload(row).operation))
      .toEqual(expect.arrayContaining(['update', 'archive', 'unarchive', 'retract', 'supersede']))
    expect(denied).toHaveLength(5)
    expect(denied.every(row => row.actor === 'assistant:session-a')).toBe(true)
    expect(denied.every(row => row.actor_kind === 'assistant')).toBe(true)
    expect(denied.every(row => deniedPayload(row).reason === 'cross-project')).toBe(true)
    expect(denied.every(row => deniedPayload(row).tenantProjectKey === PROJECT_A)).toBe(true)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('A 链 B 允许：跨项目 link/unlink 成功、只写 link 与 link 审计、不产生 denied，B 实体不被修改', async () => {
    const fromA = await rememberProject(SESSION_A, 'A 项目链接起点')
    const toB = await rememberProject(SESSION_B, 'B 项目链接终点')
    const revisionBefore = await revisionOf(toB)

    const linked = await call('omb_link', { from: fromA, to: toB, relation: 'references' }, SESSION_A)
    expect(linked.ok, linked.text).toBe(true)
    expect(linked.text).toContain('已建立链接')

    const linkRows = await store.db.query<{ id: string }>(
      `select id from omb.link where from_id = $1 and to_id = $2 and relation = 'references'`,
      [fromA, toB],
    )
    const linkRow = linkRows.rows[0]
    if (linkRow === undefined) throw new Error('跨项目链接没有写入 omb.link')
    const linkId = linkRow.id

    // 链接审计由宿主派生身份写，target 覆盖两端（跨项目链接同样是链式审计事实）。
    const linkAudits = await auditRowsWhere('link')
    expect(linkAudits).toHaveLength(1)
    expect(linkAudits[0]).toMatchObject({
      actor: 'assistant:session-a',
      actor_kind: 'assistant',
      source: 'tool:omb_link',
    })
    expect(linkAudits[0]?.target_ids).toEqual(expect.arrayContaining([fromA, toB]))

    // 另一侧会话也能取消这条跨项目链接（unlink 只软归档 link 行，不改端点实体）。
    const unlinked = await call('omb_link', { unlinkId: linkId }, SESSION_B)
    expect(unlinked.ok, unlinked.text).toBe(true)
    expect(unlinked.text).toContain('已归档链接')
    const archived = await store.db.query<{ archived_at: Date | null }>(
      'select archived_at from omb.link where id = $1',
      [linkId],
    )
    expect(archived.rows[0]?.archived_at).not.toBeNull()

    // 引用语义不改端点：B 实体版本与生命周期都不变。
    expect(await revisionOf(toB)).toBe(revisionBefore)
    expect((await entityOf(toB))?.lifecycle).toBe('active')

    // 引用放宽不等于“可以引用不存在的实体”：目标不存在仍是 not-found，且不记 denied。
    const missing = await call('omb_link', {
      from: fromA,
      to: `mem_${randomUUID()}`,
      relation: 'references',
    }, SESSION_A)
    expect(missing.ok).toBe(false)
    expect(missing.text).toContain('not-found')
    expect(await deniedRows()).toHaveLength(0)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('跨项目 link 审计可见性矩阵：发起方只看自己发起行且外项目 id 脱敏，另一项目看不到发起方 actor', async () => {
    const fromA = await rememberProject(SESSION_A, 'A 跨项目链接起点')
    const toB = await rememberProject(SESSION_B, 'B 跨项目链接终点')
    const linkedByA = await call('omb_link', { from: fromA, to: toB, relation: 'references' }, SESSION_A)
    expect(linkedByA.ok, linkedByA.text).toBe(true)

    // A 的 audit 列表：能看到自己发起的跨项目 link，但只保留 A 侧 target，外项目 id 脱敏。
    const listA = await okText('omb_admin', { action: 'audit', limit: 50 }, SESSION_A)
    const aLinkLine = listA.split('\n').find(line => line.includes(' link ') && line.includes('by=assistant:session-a'))
    expect(aLinkLine).toBeDefined()
    expect(aLinkLine).toContain(`targets=[${fromA}]`)
    expect(aLinkLine).toContain('外项目目标已脱敏')
    expect(aLinkLine).not.toContain(toB)
    expect(listA).not.toContain('by=assistant:session-b')

    // B 的 audit 列表：同一行由 A 发起，actor 不是 B；B 不应看到 A 的 actor，也不应看到 A 的跨项目行。
    const listB = await okText('omb_admin', { action: 'audit', limit: 50 }, SESSION_B)
    expect(listB).not.toContain('by=assistant:session-a')
    expect(listB).not.toContain(' link ')

    // 反向矩阵：B 发起 B↔A，B 能看到自己的行（只保留 B 侧 target），A 看不到 B 的 actor/实体。
    const fromB = await rememberProject(SESSION_B, 'B 跨项目链接起点')
    const toA = await rememberProject(SESSION_A, 'A 跨项目链接终点')
    const linkedByB = await call('omb_link', { from: fromB, to: toA, relation: 'references' }, SESSION_B)
    expect(linkedByB.ok, linkedByB.text).toBe(true)

    const listBAfter = await okText('omb_admin', { action: 'audit', limit: 50 }, SESSION_B)
    const bLinkLine = listBAfter.split('\n')
      .find(line => line.includes(' link ') && line.includes('by=assistant:session-b'))
    expect(bLinkLine).toBeDefined()
    expect(bLinkLine).toContain(`targets=[${fromB}]`)
    expect(bLinkLine).toContain('外项目目标已脱敏')
    expect(bLinkLine).not.toContain(toA)
    expect(listBAfter).not.toContain('by=assistant:session-a')

    const listAAfter = await okText('omb_admin', { action: 'audit', limit: 50 }, SESSION_A)
    expect(listAAfter).not.toContain('by=assistant:session-b')
    expect(listAAfter).not.toContain(fromB)
    expect(listAAfter).not.toContain(toB)
    // A 自己发起的那一行仍在，且从未泄露 B 的实体 id。
    expect(listAAfter).toContain(`targets=[${fromA}]`)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('A 读 B 允许：history 跨项目可读（含无项目会话），读取不写 denied、不存在的实体仍是 not-found', async () => {
    const target = await rememberProject(SESSION_B, 'B 项目可读记忆')

    const fromA = await call('omb_history', { id: target }, SESSION_A)
    expect(fromA.ok, fromA.text).toBe(true)
    expect(fromA.text).toContain('生命周期')

    // 读取不需要租户：没有项目身份的会话也能读（reference 意图没有边界可判）。
    const fromNone = await call('omb_history', { id: target }, SESSION_NONE)
    expect(fromNone.ok, fromNone.text).toBe(true)
    expect(fromNone.text).toContain('生命周期')

    const missing = await call('omb_history', { id: `mem_${randomUUID()}` }, SESSION_A)
    expect(missing.ok).toBe(false)
    expect(missing.text).toContain('not-found')

    expect(await deniedRows()).toHaveLength(0)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('全局跨项目改允许：global 实体可被任一会话 update/archive/unarchive（含无项目会话），审计 actor 仍派生', async () => {
    const globalId = await rememberGlobal(SESSION_A, '全局共享偏好')
    const scopeAttribute = (await entityOf(globalId))?.attributes.find(item => item.name === 'scope')
    expect(scopeAttribute).toMatchObject({ value: { kind: 'static', value: { kind: 'global' } } })
    expect(await revisionOf(globalId)).toBe(1)

    // B 项目改 global：允许，版本前进。
    const updatedByB = await call('omb_update', {
      id: globalId,
      expectedRevision: 1,
      attrs: { title: 'B 项目更新全局' },
    }, SESSION_B)
    expect(updatedByB.ok, updatedByB.text).toBe(true)
    expect(await revisionOf(globalId)).toBe(2)
    expect(await titleOf(globalId)).toBe('B 项目更新全局')

    // A 归档、B 取消归档同一 global：项目边界不适用。
    const revisionBeforeArchive = await revisionOf(globalId)
    expect(revisionBeforeArchive).toBe(2)
    const archivedByA = await call('omb_admin', { action: 'archive', targetId: globalId, reason: 'A 归档全局' }, SESSION_A)
    expect(archivedByA.ok, archivedByA.text).toBe(true)
    expect((await entityOf(globalId))?.archivedAt).toBeDefined()
    const unarchivedByB = await call('omb_admin', {
      action: 'unarchive',
      targetId: globalId,
      reason: 'B 恢复全局',
    }, SESSION_B)
    expect(unarchivedByB.ok, unarchivedByB.text).toBe(true)
    expect((await entityOf(globalId))?.archivedAt).toBeUndefined()

    // 无项目会话也能改 global（global 不属于任何项目），但 actor/source 仍是派生的。
    const revisionBeforeNone = await revisionOf(globalId)
    const updatedByNone = await call('omb_update', {
      id: globalId,
      expectedRevision: revisionBeforeNone,
      attrs: { title: '无项目会话更新全局' },
    }, SESSION_NONE)
    expect(updatedByNone.ok, updatedByNone.text).toBe(true)
    expect(await revisionOf(globalId)).toBe((revisionBeforeNone ?? 0) + 1)
    expect(await titleOf(globalId)).toBe('无项目会话更新全局')

    const patches = await auditRowsWhere('patch')
    expect(patches).toHaveLength(2)
    expect(patches[0]).toMatchObject({
      actor: 'assistant:session-b',
      actor_kind: 'assistant',
      source: 'tool:omb_update',
    })
    expect(patches[1]).toMatchObject({
      actor: 'assistant:session-none',
      actor_kind: 'assistant',
      source: 'tool:omb_update',
    })
    // 归档/取消归档也各有一条审计；global 的跨项目修改全部成功，没有 denied。
    expect(await auditRowsWhere('archive')).toHaveLength(1)
    expect(await auditRowsWhere('unarchive')).toHaveLength(1)
    expect(await deniedRows()).toHaveLength(0)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('A 回滚 B 拒绝：工具层与适配器层都拒绝，B 的修改保持；B 自己回滚成功', async () => {
    const target = await rememberProject(SESSION_B, 'B 回滚目标一')
    await okText('omb_update', {
      id: target,
      expectedRevision: 1,
      attrs: { title: 'B 回滚目标二' },
    }, SESSION_B)
    const patch = await store.db.query<{ id: string }>(
      "select id::text as id from omb.audit_log where action = 'patch' and stream_id = $1 order by id desc limit 1",
      [target],
    )
    const patchAuditId = Number(patch.rows[0]?.id)
    expect(Number.isSafeInteger(patchAuditId)).toBe(true)

    const denied = await call('omb_admin', { action: 'rollback', auditId: patchAuditId }, SESSION_A)
    expect(denied.ok).toBe(false)
    expect(denied.text).toContain('forbidden')
    const untouched = await store.db.query<{ rolled_back_at: Date | null }>(
      'select rolled_back_at from omb.audit_log where id = $1',
      [patchAuditId],
    )
    expect(untouched.rows[0]?.rolled_back_at).toBeNull()
    expect(await titleOf(target)).toBe('B 回滚目标二')

    // 适配器层（writer-rollback）双检：绕过工具也必须拒绝跨租户回滚。
    const tenantA = auditTenantOf({ projectKey: PROJECT_A })
    if (tenantA === undefined) throw new Error('测试租户构造失败')
    const adapterDenied = await store.rollback(patchAuditId, 'assistant:session-a', {
      source: 'tool:omb_admin',
      tenant: tenantA,
    }).catch((error: unknown) => error)
    expect(adapterDenied).toBeInstanceOf(OmbFailure)
    expect((adapterDenied as OmbFailure).error.code).toBe('forbidden')
    expect((adapterDenied as OmbFailure).error.details).toMatchObject({ reason: 'cross-project' })

    // B 自己回滚：恢复旧属性，回滚审计带派生 actor/source。
    const rolled = await okText('omb_admin', { action: 'rollback', auditId: patchAuditId }, SESSION_B)
    expect(rolled).toContain('已回滚审计')
    expect(await titleOf(target)).toBe('B 回滚目标一')
    const rollbackRows = await auditRowsWhere('rollback')
    expect(rollbackRows).toHaveLength(1)
    expect(rollbackRows[0]).toMatchObject({
      actor: 'assistant:session-b',
      actor_kind: 'assistant',
      source: 'tool:omb_admin',
    })
    // 一次拒绝 + 一次成功：拒绝原因确认是跨项目，不是“缺目标”。
    const deniedRowsAll = await deniedRows()
    expect(deniedRowsAll).toHaveLength(1)
    expect(deniedRowsAll[0]?.after).toMatchObject({ operation: 'rollback', reason: 'cross-project' })
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('缺租户 fail-closed 不破：无项目会话改项目实体是 unknown-tenant，读/链/global 不受影响', async () => {
    const target = await rememberProject(SESSION_B, 'B 项目租户目标')

    const update = await call('omb_update', {
      id: target,
      expectedRevision: 1,
      attrs: { title: '无租户覆盖' },
    }, SESSION_NONE)
    expect(update.ok).toBe(false)
    expect(update.text).toContain('forbidden')
    expect(await titleOf(target)).toBe('B 项目租户目标')

    const archive = await call('omb_admin', { action: 'archive', targetId: target, reason: '无租户归档' }, SESSION_NONE)
    expect(archive.ok).toBe(false)
    expect((await entityOf(target))?.archivedAt).toBeUndefined()

    const denied = await deniedRows()
    expect(denied).toHaveLength(2)
    expect(denied.every(row => deniedPayload(row).reason === 'unknown-tenant')).toBe(true)
    expect(denied.every(row => deniedPayload(row).tenantProjectKey === '')).toBe(true)

    // fail-closed 只约束「改项目实体」：读取与 global 写入都不需要租户。
    const read = await call('omb_history', { id: target }, SESSION_NONE)
    expect(read.ok, read.text).toBe(true)
    const globalId = await rememberGlobal(SESSION_NONE, '无项目会话的全局记忆')
    expect(await revisionOf(globalId)).toBe(1)

    // 无租户仍不能替项目造记忆：项目 scope 的写入口在工具层就拒绝（invalid-input）。
    const scopedWrite = await call('omb_remember', {
      kind: 'memory',
      category: 'fact',
      scope: 'project',
      attrs: { title: '无租户项目写', body: '不应落库' },
    }, SESSION_NONE)
    expect(scopedWrite.ok).toBe(false)
    expect(scopedWrite.text).toContain('invalid-input')
    expect(await deniedRows()).toHaveLength(2)
    expect(verifyChain(await chainRows())).toBeUndefined()
  })

  it('取代只约束被取代端：把 B 实体当取代者只建链接（允许），反向取代 B 仍拒绝', async () => {
    const oldA = await rememberProject(SESSION_A, 'A 旧结论')
    const newB = await rememberProject(SESSION_B, 'B 新结论')
    const newBRevision = await revisionOf(newB)

    // A 的实体被 B 的实体取代：被修改的是 A 自己的实体 → 允许；B 侧只被链接引用。
    const allowed = await call('omb_link', {
      from: newB,
      to: oldA,
      relation: 'supersedes',
      reason: 'B 的结论更新 A',
    }, SESSION_A)
    expect(allowed.ok, allowed.text).toBe(true)
    expect(allowed.text).toContain('取代')
    expect((await entityOf(oldA))?.lifecycle).toBe('superseded')
    expect(await revisionOf(newB)).toBe(newBRevision)
    expect((await entityOf(newB))?.lifecycle).toBe('active')
    const supersedeAudits = await auditRowsWhere('supersede')
    expect(supersedeAudits).toHaveLength(1)
    expect(supersedeAudits[0]).toMatchObject({
      actor: 'assistant:session-a',
      actor_kind: 'assistant',
      source: 'tool:omb_link',
    })

    // 反向：被取代端在 B（真正的修改目标）→ A 不能取代 B 的记忆。
    const oldB = await rememberProject(SESSION_B, 'B 旧结论')
    const newA = await rememberProject(SESSION_A, 'A 新结论')
    const denied = await call('omb_link', {
      from: newA,
      to: oldB,
      relation: 'supersedes',
      reason: 'A 取代 B',
    }, SESSION_A)
    expect(denied.ok).toBe(false)
    expect(denied.text).toContain('forbidden')
    expect((await entityOf(oldB))?.lifecycle).toBe('active')

    const deniedRowsAll = await deniedRows()
    expect(deniedRowsAll).toHaveLength(1)
    expect(deniedRowsAll[0]?.after).toMatchObject({
      operation: 'supersede',
      reason: 'cross-project',
    })
    expect(verifyChain(await chainRows())).toBeUndefined()
  })
})
