import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { EntityRow } from '../../../packages/v7/src/adapters/postgres/rows.js'
import { auditChainHash, type AuditChainEntry } from '../../../packages/v7/src/adapters/postgres/writer-audit.js'
import type { ToolContext } from '../../../packages/v7/src/adapters/dsh/host.js'
import type { RecallService } from '../../../packages/v7/src/app/recall.js'
import { RememberService } from '../../../packages/v7/src/app/remember.js'
import { UpdateService } from '../../../packages/v7/src/app/update.js'
import { auditTenantOf } from '../../../packages/v7/src/domain/audit.js'
import { attributeValue } from '../../../packages/v7/src/domain/entity-access.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import type { Result } from '../../../packages/v7/src/domain/errors.js'
import { rebindEntity } from '../../../packages/v7/src/transfer/rebind.js'
import { toolCommandId } from '../../../plugin/v7/tool-command.js'
import { createToolRuntime } from '../../../plugin/v7/tool-runtime.js'
import { prepareDatabase, resetDatabase, store } from './helpers.js'

const NOW = '2026-12-26T00:00:00.000Z'
const clock = { now: () => new Date(NOW), iso: () => NOW }
const global = { kind: 'global' } as const
const project = { kind: 'project', projectKey: 'project-a' } as const
const context = { sessionId: 'session-replay', projectKey: 'project-a', callId: 'stable-call', turn: 5 } as const

let db: PostgresStore
let remember: RememberService

beforeAll(async () => {
  await prepareDatabase()
  db = store()
  remember = new RememberService({ store: db, clock })
})
beforeEach(resetDatabase)
afterAll(async () => db.close())

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.value
}

function runtime(withUpdate = new UpdateService({ store: db })) {
  return createToolRuntime({
    store: db, clock, rememberService: remember, updateService: withUpdate,
    requireReady: async () => undefined, resolveContext: async () => context,
    recallService: {} as RecallService, status: async () => ({ ok: true, value: '' }),
  })
}

function command(ctx: ToolContext = context) {
  const tenant = auditTenantOf(ctx)
  return {
    actor: `assistant:${ctx.sessionId}`, source: 'tool:omb_update',
    commandId: toolCommandId('omb_update', ctx, {}),
    toolAuthorization: tenant === undefined ? {} : { tenant },
  }
}

async function write(input: WriteEntityInput): Promise<string> {
  return unwrap(await remember.remember(input)).entity.id
}

async function counts() {
  const { rows } = await db.db.query(`select
    (select count(*)::int from omb.audit_log) as audits,
    (select count(*)::int from omb.outbox) as outbox,
    (select count(*)::int from omb.entity where kind = 'state_version') as history,
    (select count(*)::int from omb.projection_task) as projections`)
  return rows[0]
}

async function assertAuditChain(): Promise<void> {
  const { rows } = await db.db.query<{ prev_hash: string | null; hash: string; entry: AuditChainEntry }>(
    `select prev_hash, hash, jsonb_build_object(
       'actor', actor, 'action', action, 'targetIds', target_ids, 'before', before, 'after', after,
       'inverse', inverse, 'jobId', job_id, 'commandId', command_id, 'streamId', stream_id,
       'streamVersion', stream_version, 'eventType', event_type, 'revision', revision,
       'correlationId', correlation_id, 'causationId', causation_id, 'actorKind', actor_kind
     ) as entry from omb.audit_log order by id`,
  )
  let previous: string | null = null
  for (const { prev_hash, hash, entry } of rows) {
    expect(prev_hash).toBe(previous)
    expect(hash).toBe(auditChainHash(previous, entry))
    previous = hash
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('omb_update stable host call replay (PostgreSQL)', () => {
  it.each(['completed', 'discarded'] as const)('replays the first state receipt after %s archives it', async status => {
    const id = await write({ kind: 'state', scope: project, status: 'waiting', title: '原状态', time: NOW })
    const available = vi.fn(async () => false)
    const invalidateEmbedding = vi.fn(async () => {})
    const update = new UpdateService({
      store: db, invalidateEmbedding,
      embedder: { model: 'test', dims: 512, available, embed: async () => [] },
    })
    const tool = runtime(update)
    const patch = { id, expectedRevision: 1, status, attrs: { body: '第一次更新的正文' } }
    const first = unwrap(await tool.update(patch, context))
    const beforeRetry = await counts()
    expect(beforeRetry).toMatchObject({ audits: 2, outbox: 2, history: 1 })
    expect(await db.get(id)).toBeUndefined()
    const historyId = (await db.history(id, 10))[0]?.id
    expect(historyId).toBeDefined()
    const receipt = `已更新 state ${id}（revision 2）；历史 ${historyId}`
    expect(first).toContain(receipt)
    expect(unwrap(await tool.update(patch, { ...context, turn: 7 }))).toContain(receipt)
    expect(await counts()).toEqual(beforeRetry)
    expect(available).toHaveBeenCalledTimes(1)
    expect(invalidateEmbedding).toHaveBeenCalledTimes(1)
    const cooldown = await db.db.query<{ recorded_turn: number }>(
      'select recorded_turn from omb.recall_cooldown where entity_id = $1 and session_id = $2', [id, context.sessionId],
    )
    expect(cooldown.rows).toEqual([{ recorded_turn: 5 }])
    expect(await tool.update(patch, { ...context, callId: 'new-command' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    await assertAuditChain()
  })

  it('replays a first append after a later command fills the chain without the appended member', async () => {
    const members = await Promise.all(Array.from({ length: 65 }, (_, n) => write({
      kind: 'memory', scope: global, category: 'fact', attrs: { title: `成员 ${n}` },
    })))
    const id = await write({ kind: 'chain', scope: global, title: '容量测试', group: [] })
    const update = new UpdateService({ store: db })
    const firstPatch = { id, expectedRevision: 1, appendGroup: [members[0]!] }
    // A host without a project can still update shared records.
    const shared = { sessionId: context.sessionId, callId: context.callId }
    const first = unwrap(await update.update(firstPatch, command(shared)))
    const full = members.slice(1)
    expect(unwrap(await update.update({ id, expectedRevision: 2, group: full }, command({ ...shared, callId: 'full' }))).entity.revision).toBe(3)
    const beforeRetry = await counts()
    const replayed = unwrap(await update.update(firstPatch, command(shared)))
    expect(replayed).toEqual({ ...first, deduped: 'command' })
    expect(attributeValue(replayed.entity, 'group')).toEqual([members[0]])
    expect(attributeValue((await db.get(id))!, 'group')).toEqual(full)
    expect(await counts()).toEqual(beforeRetry)
    expect(await update.update({ id, expectedRevision: 3, appendGroup: firstPatch.appendGroup }, command({ ...shared, callId: 'fresh' })))
      .toMatchObject({ ok: false, error: { code: 'invalid-input' } })
  })

  it('binds command key to actor, action, target, revision, and original intent', async () => {
    const id = await write({ kind: 'memory', scope: global, category: 'fact', attrs: { title: '第一目标' } })
    const other = await write({ kind: 'memory', scope: global, category: 'fact', attrs: { title: '其他目标' } })
    const update = new UpdateService({ store: db })
    const patch = { id, expectedRevision: 1, attrs: { body: '原始意图' } }
    const opts = command()
    expect((await update.update(patch, opts)).ok).toBe(true)
    const beforeRetry = await counts()
    for (const [input, options] of [
      [{ ...patch, id: other }, opts],
      [{ ...patch, expectedRevision: 2 }, opts],
      [{ ...patch, attrs: { body: '不是原始意图' } }, opts],
      [patch, { ...opts, actor: 'assistant:another-session' }],
    ] as const) {
      const rejected = await update.update(input, options)
      expect(rejected).toMatchObject({ ok: false, error: { code: 'conflict' } })
      expect(JSON.stringify(rejected)).not.toContain('原始意图')
    }
    expect(await update.update({ id, pinned: true }, opts)).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await counts()).toEqual(beforeRetry)
    expect((await db.get(other))?.revision).toBe(1)
    const otherAction = command({ ...context, callId: 'different-action' })
    const written = unwrap(await remember.remember({ kind: 'memory', scope: global, category: 'fact', attrs: { title: '非更新审计' } }, otherAction))
    expect(await update.update({ id: written.entity.id, expectedRevision: 1, pinned: true }, otherAction))
      .toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect((await db.get(written.entity.id))?.revision).toBe(1)
  })

  it('keeps the original result when two equal commands race, and preserves CAS for different commands', async () => {
    const id = await write({ kind: 'state', scope: project, status: 'waiting', title: '并发更新', time: NOW })
    const update = new UpdateService({ store: db })
    const input = { id, expectedRevision: 1, status: 'completed' } as const
    const [a, b] = (await Promise.all([update.update(input, command()), update.update(input, command())])).map(unwrap)
    expect([a?.deduped, b?.deduped]).toContain('command')
    expect([a?.deduped, b?.deduped]).toContain(undefined)
    expect(a?.entity).toEqual(b?.entity)
    expect(a?.history).toEqual(b?.history)
    expect(await counts()).toMatchObject({ audits: 2, outbox: 2, history: 1 })

    const other = await write({ kind: 'memory', scope: project, category: 'fact', attrs: { title: '并发 CAS' } })
    const outcomes = await Promise.all([
      update.update({ id: other, expectedRevision: 1, title: '左' }, command({ ...context, callId: 'left' })),
      update.update({ id: other, expectedRevision: 1, title: '右' }, command({ ...context, callId: 'right' })),
    ])
    expect(outcomes.filter(result => result.ok)).toHaveLength(1)
    expect(outcomes.find(result => !result.ok)).toMatchObject({ ok: false, error: { code: 'conflict', details: { currentRevision: 2 } } })
    expect((await db.get(other))?.revision).toBe(2)
  })

  it('only accepts a released audit format when its recorded before/after proves the patch', async () => {
    const id = await write({ kind: 'state', scope: project, status: 'waiting', title: '旧回执', time: NOW, confidence: 0.7 })
    const update = new UpdateService({ store: db })
    const patch = { id, expectedRevision: 1, status: 'completed', attrs: { body: '第一次' } } as const
    const { toolAuthorization: _, ...oldOptions } = command()
    const original = unwrap(await update.update(patch, oldOptions))
    const beforeRetry = await counts()
    const replay = unwrap(await update.update(patch, command()))
    expect(replay).toMatchObject({
      deduped: 'command', entity: { id, revision: 2, archivedAt: original.entity.archivedAt }, history: original.history,
    })
    expect(attributeValue(replay.entity, 'body')).toBe('第一次')
    expect(await update.update({ ...patch, status: 'discarded' }, command())).toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect(await counts()).toEqual(beforeRetry)
    await assertAuditChain()
  })

  it('rechecks authorization under the entity lock when transfer races the tool precheck', async () => {
    const id = await write({ kind: 'memory', scope: project, category: 'fact', attrs: { title: '旧归属' } })
    const update = new UpdateService({ store: db })
    const tool = runtime(update)
    const patch = { id, expectedRevision: 1, attrs: { body: '旧租户的首次内容' } }
    expect((await tool.update(patch, context)).ok).toBe(true)
    expect(await tool.update(patch, { ...context, projectKey: 'project-b' })).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    const transferReady = deferred()
    const commitTransfer = deferred()
    const transfer = db.db.transaction(async client => {
      const { rows } = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [id])
      await client.query("insert into omb.transfer_group (id, source_project) values ('move', '{}')")
      await client.query("insert into omb.transfer_binding (entity_id, source_key, group_id) values ($1,'source','move')", [id])
      await rebindEntity(client, rows[0]!, { kind: 'project', projectKey: 'pending:move' }, { waiting: true })
      transferReady.resolve()
      await commitTransfer.promise
    })
    const entered = deferred()
    const execute = update.update.bind(update)
    const intercepted = vi.spyOn(update, 'update').mockImplementation((...args) => {
      entered.resolve()
      return execute(...args)
    })
    let raced: ReturnType<typeof tool.update> | undefined
    try {
      await Promise.race([transferReady.promise, transfer])
      raced = tool.update(patch, context)
      await Promise.race([entered.promise, raced])
      expect(intercepted).toHaveBeenCalledTimes(1) // tool precheck saw the uncommitted move's old scope
    } finally {
      commitTransfer.resolve()
      await transfer
      intercepted.mockRestore()
    }
    expect(await raced).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(await tool.update(patch, context)).toMatchObject({ ok: false, error: { code: 'not-found' } })

    // Assignment to a new tenant permits new writes there, but never replays an old tenant's receipt.
    await db.db.transaction(async client => {
      const { rows } = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [id])
      await client.query("update omb.transfer_binding set assigned_at = now(), workspace_id = 'new' where entity_id = $1", [id])
      await rebindEntity(client, rows[0]!, { kind: 'project', projectKey: 'project-b' }, { waiting: false })
    })
    const nextContext = { ...context, projectKey: 'project-b' }
    const noReplay = await tool.update(patch, nextContext)
    expect(noReplay).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(JSON.stringify(noReplay)).not.toContain('旧租户的首次内容')
    const current = (await db.get(id))!
    expect(current.revision).toBe(4)
    expect((await tool.update({ id, expectedRevision: current.revision, title: '新租户的新写入' }, { ...nextContext, callId: 'new' })).ok).toBe(true)
  })
})
