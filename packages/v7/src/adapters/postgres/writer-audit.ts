import { createHash } from 'node:crypto'
import type { PoolClient, QueryResultRow } from 'pg'
import type { JsonValue } from '../../domain/json.js'
import type { Scope } from '../../domain/entity.js'
import {
  AUDIT_DENIED_ACTION,
  rollbackAccessDecision,
  type AuditRollbackFacts,
  type AuditTenant,
  type EntityScopeFact,
} from '../../domain/audit.js'
import { OmbFailure, forbidden, internal, notFound } from '../../domain/errors.js'
import type { AuditEntry, AuditRecord } from '../../ports/observability.js'
import type { CommandMeta, DomainEvent, DomainEventType } from '../../app/commands/index.js'
import { iso } from './db.js'
import { OUTBOX_NOTIFY_CHANNEL } from './outbox-notify.js'
import { canonicalJson } from './writer-support.js'

/**
 * audit_log 的 hash chain + outbox 事件写入 + 聚合 stream 版本。
 *
 * 与 writer-tables 的分工：这里写审计/事件（跨聚合的账本），表原语只写业务行；
 * 串行化（advisory lock）与链头读取都在 appendAuditRow 内完成。
 */

/** 审计链一条记录的规范字段；业务事件与运维审计两个写入入口共用。 */
export interface AuditChainEntry {
  readonly actor: string
  readonly action: string
  readonly targetIds?: readonly string[]
  readonly before?: JsonValue
  readonly after?: JsonValue
  readonly inverse?: JsonValue
  readonly jobId?: string | null
  readonly commandId?: string | null
  readonly streamId?: string | null
  readonly streamVersion?: number | null
  readonly eventType?: string | null
  readonly revision?: number | null
  readonly correlationId?: string | null
  readonly causationId?: string | null
  readonly actorKind?: string | null
  /**
   * 来源/授权方与条件更新的两侧版本。
   *
   * 这三列不参与 `auditChainPayload`：014 之前的审计行没有它们，加进哈希载荷会让
   * 历史行无法重新验链（链是 append-only 的历史承诺）。它们仍是同事务写入的审计事实，
   * 只是不改变既有链的哈希输入。
   */
  readonly source?: string | null
  readonly expectedRevision?: number | null
  readonly currentRevision?: number | null
}

/**
 * 链载荷的规范 JSON：键序固定（canonicalJson 排序）、缺省写成 null，保证同一行在
 * 任意进程/任意时间都算出同一 hash。command/event/revision 都在载荷里：命令幂等键、
 * 事件类型、stream 版本任一被改都会打断链。
 */
export function auditChainPayload(entry: AuditChainEntry): string {
  return canonicalJson({
    actor: entry.actor,
    action: entry.action,
    targetIds: [...(entry.targetIds ?? [])],
    before: entry.before ?? null,
    after: entry.after ?? null,
    inverse: entry.inverse ?? null,
    jobId: entry.jobId ?? null,
    commandId: entry.commandId ?? null,
    streamId: entry.streamId ?? null,
    streamVersion: entry.streamVersion ?? null,
    eventType: entry.eventType ?? null,
    revision: entry.revision ?? null,
    correlationId: entry.correlationId ?? null,
    causationId: entry.causationId ?? null,
    actorKind: entry.actorKind ?? null,
  })
}

/** `prev_hash` + 载荷的 sha256；空链起点用空串占位（`prev_hash` 列同时存 null）。 */
export function auditChainHash(prevHash: string | null, entry: AuditChainEntry): string {
  return createHash('sha256').update(`${prevHash ?? ''}\n${auditChainPayload(entry)}`).digest('hex')
}

interface AppendedAuditRow {
  readonly id: number
  readonly hash: string
  readonly createdAt: Date | string
}

/**
 * 追加审计行并链接 hash chain（ADR-0010）。
 *
 * 串行化：事务内先取 `omb:audit-chain` advisory lock，再读链头、写新行；并发写事务
 * 不可能算出同一个 `prev_hash`（唯一索引之外的第二道保证），也不会 fork。
 * 链头只看 `hash is not null`：迁移前遗留的无 hash 行不参与链接，新链从第一条带
 * hash 的行开始。链尾被单独删除无法仅凭链内数据发现，这是链式审计的固有限制
 * （需要外部锚点/定期快照），已在交付说明里记录。
 */
async function appendAuditRow(client: PoolClient, entry: AuditChainEntry, event?: EventBody): Promise<AppendedAuditRow> {
  // 同一条 simple-query 消息的两个语句各自获取快照。不能合成一个 CTE：
  // 等锁前取得的快照可能漏掉前一事务刚提交的链头。
  const locked = await client.query(`select pg_advisory_xact_lock(hashtext('omb:audit-chain'));
    select hash from omb.audit_log where hash is not null order by id desc limit 1`)
  if (!Array.isArray(locked) || !locked[1]) throw new OmbFailure(internal('未取得审计链头'))
  const prevHash: string | null = locked[1].rows[0]?.hash ?? null
  const hash = auditChainHash(prevHash, entry)
  const insert = `insert into omb.audit_log (
       actor, action, target_ids, before, after, inverse, job_id,
       command_id, stream_id, stream_version, event_type, revision,
       correlation_id, causation_id, actor_kind, source, expected_revision, current_revision,
       prev_hash, hash
     ) values ($1,$2,$3::text[],$4::jsonb,$5::jsonb,$6::jsonb,$7,
       $8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     returning id, created_at, event_type`
  // 只对新出箱行唤醒；id、seq 和 UTC 毫秒时间与返回的 DomainEvent 取自同一条审计行。
  const statement = event === undefined ? insert : `with written as (${insert}), queued as (
      insert into omb.outbox (event_id, topic, payload)
      select id, event_type, $21::jsonb || jsonb_build_object('id', id::text, 'seq', id,
        'occurredAt', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      from written on conflict (event_id) do nothing returning event_id
    ) select id, created_at, (select pg_notify($22, event_id::text) from queued) from written`
  const result = await client.query<{ id: string; created_at: Date | string }>(statement,
    [
      entry.actor,
      entry.action,
      [...(entry.targetIds ?? [])],
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
      entry.inverse === undefined ? null : JSON.stringify(entry.inverse),
      entry.jobId ?? null,
      entry.commandId ?? null,
      entry.streamId ?? null,
      entry.streamVersion ?? null,
      entry.eventType ?? null,
      entry.revision ?? null,
      entry.correlationId ?? null,
      entry.causationId ?? null,
      entry.actorKind ?? null,
      entry.source ?? null,
      entry.expectedRevision ?? null,
      entry.currentRevision ?? null,
      prevHash,
      hash,
      ...(event === undefined ? [] : [JSON.stringify(event), OUTBOX_NOTIFY_CHANNEL]),
    ],
  )
  const row = result.rows[0]
  if (row === undefined) throw new OmbFailure(internal('审计写入没有返回行'))
  return { id: Number(row.id), hash, createdAt: row.created_at }
}

export async function insertAudit(client: PoolClient, entry: AuditEntry): Promise<number> {
  const inserted = await appendAuditRow(client, {
    actor: entry.actor,
    action: entry.action,
    ...(entry.targetIds === undefined ? {} : { targetIds: entry.targetIds }),
    ...(entry.before === undefined ? {} : { before: entry.before }),
    ...(entry.after === undefined ? {} : { after: entry.after }),
    ...(entry.inverse === undefined ? {} : { inverse: entry.inverse }),
    jobId: entry.jobId ?? null,
    actorKind: entry.actorKind ?? null,
    source: entry.source ?? null,
    expectedRevision: entry.expectedRevision ?? null,
    currentRevision: entry.currentRevision ?? null,
  })
  return inserted.id
}

type EventBody = Omit<DomainEvent, 'id' | 'seq' | 'occurredAt'>

interface EventInput {
  readonly meta: CommandMeta
  readonly action: string
  readonly eventType: DomainEventType
  readonly streamId: string
  readonly streamVersion: number
  readonly targetIds: readonly string[]
  readonly payload: Record<string, JsonValue>
  readonly before?: JsonValue
  readonly after?: JsonValue
  readonly inverse?: JsonValue
}

/**
 * 追加一条领域事件：audit_log（含 command/stream 元数据 + hash chain）+ outbox
 * 同一事务写入。`event.id` 取 audit_log.id，重复命令重放时 id 不变（event_id 稳定）。
 */
export async function insertEvent(client: PoolClient, input: EventInput): Promise<DomainEvent> {
  const event: EventBody = {
    streamId: input.streamId,
    streamVersion: input.streamVersion,
    type: input.eventType,
    actor: input.meta.actor,
    origin: input.meta.origin,
    payload: input.payload,
    ...(input.inverse !== undefined ? { inverse: input.inverse } : {}),
  }
  const inserted = await appendAuditRow(client, {
    actor: input.meta.actor.id,
    action: input.action,
    targetIds: input.targetIds,
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.after === undefined ? {} : { after: input.after }),
    ...(input.inverse === undefined ? {} : { inverse: input.inverse }),
    commandId: input.meta.commandId,
    streamId: input.streamId,
    streamVersion: input.streamVersion,
    eventType: input.eventType,
    revision: input.streamVersion,
    correlationId: input.meta.correlationId,
    causationId: input.meta.causationId ?? null,
    actorKind: input.meta.actor.kind,
    source: input.meta.origin,
    expectedRevision: input.meta.expectedRevision ?? null,
  }, event)
  return { ...event, id: String(inserted.id), seq: inserted.id, occurredAt: iso(inserted.createdAt) as string }
}

/** 同一 stream 的版本必须唯一（008 部分唯一索引）：在聚合行锁内取下一个版本。 */
export async function nextStreamVersion(client: PoolClient, streamId: string): Promise<number> {
  const result = await client.query<{ next: string }>(
    'select coalesce(max(stream_version), 0) + 1 as next from omb.audit_log where stream_id = $1',
    [streamId],
  )
  return Number(result.rows[0]?.next ?? 1)
}

// ---------------------------------------------------------------------------
// 越权检查的只读事实（与审计同源；工具路径把这里的结果交给 domain/audit 判定）
// ---------------------------------------------------------------------------

/**
 * 只读查询能力：PostgresDb 与事务内 PoolClient 都能提供，避免把整只连接池类型
 * 拖进审计辅助函数（也让测试可以用最小 fake）。
 */
export interface AuditQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: T[] }>
}

/** 写入侧只隔离等待分配；归档、历史或还未生成派生视图的新实体不算等待。 */
export async function pendingTransferIds(db: AuditQueryable, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await db.query<{ entity_id: string }>(
    'select entity_id from omb.transfer_binding where entity_id = any($1::text[]) and assigned_at is null',
    [ids],
  )
  return new Set(rows.rows.map(row => row.entity_id))
}

/** 迁移先锁实体再改变归属；与其串行，并用锁后的新语句检查等待状态。 */
export async function lockTransferTargets(
  client: PoolClient,
  ids: readonly string[],
  mode: 'update' | 'reference' = 'reference',
): Promise<void> {
  if (ids.length === 0) return
  await client.query(mode === 'update'
    ? 'select id from omb.entity where id = any($1::text[]) order by id for update'
    : 'select id from omb.entity where id = any($1::text[]) order by id for key share', [ids])
  if ((await pendingTransferIds(client, ids)).size !== 0) throw new OmbFailure(notFound('实体不存在'))
}

/** 审计行里做授权判定所需的列；不回传 before/after（可能含正文）。 */
export interface AuditAccessRow {
  readonly id: number
  readonly action: string
  readonly actor: string
  readonly actorKind: string | null
  readonly source: string | null
  readonly targetIds: readonly string[]
  readonly rolledBackAt: string | null
}

interface AuditAccessDbRow {
  readonly id: string
  readonly action: string
  readonly actor: string
  readonly actor_kind: string | null
  readonly source: string | null
  readonly target_ids: string[]
  readonly rolled_back_at: Date | string | null
}

/** 读取单条审计的授权事实；不存在返回 undefined（调用方转 not-found）。 */
export async function readAuditAccessRow(db: AuditQueryable, auditId: number): Promise<AuditAccessRow | undefined> {
  const result = await db.query<AuditAccessDbRow>(
    `select id::text as id, action, actor, actor_kind, source, target_ids, rolled_back_at
       from omb.audit_log a
      where a.id = $1 and not exists (
        select 1 from omb.transfer_binding b where b.entity_id = any(a.target_ids) and b.assigned_at is null
      )`,
    [auditId],
  )
  return result.rows[0] === undefined ? undefined : auditAccessOf(result.rows[0])
}

function auditAccessOf(row: AuditAccessDbRow): AuditAccessRow {
  return {
    id: Number(row.id),
    action: row.action,
    actor: row.actor,
    actorKind: row.actor_kind,
    source: row.source,
    targetIds: row.target_ids,
    rolledBackAt: iso(row.rolled_back_at) ?? null,
  }
}

export function rollbackFactsOf(row: AuditAccessRow): AuditRollbackFacts {
  return {
    id: row.id,
    action: row.action,
    actor: row.actor,
    actorKind: row.actorKind,
    source: row.source,
    targetIds: row.targetIds,
  }
}

/**
 * 批量读取可用实体作用域（含归档行，不含等待分配的实体）。
 * 缺失的 id 不返回：调用方必须把“查不到作用域”当成不可证明归属并拒绝。
 */
export async function readEntityScopes(
  db: AuditQueryable,
  ids: readonly string[],
): Promise<ReadonlyMap<string, Scope>> {
  const unique = [...new Set(ids.filter(id => id.length > 0))]
  if (unique.length === 0) return new Map()
  const result = await db.query<{ entity_id: string; scope: string; project_key: string }>(
    `select v.entity_id, v.scope, v.project_key
       from omb.available_entity_view v
       join omb.entity e on e.id = v.entity_id
       left join omb.available_entity_view parent on parent.entity_id = e.version_of
      where v.entity_id = any($1::text[]) and (e.version_of is null or parent.entity_id is not null)`,
    [unique],
  )
  const scopes = new Map<string, Scope>()
  for (const row of result.rows) {
    scopes.set(
      row.entity_id,
      row.scope === 'project' && row.project_key.length > 0
        ? { kind: 'project', projectKey: row.project_key }
        : { kind: 'global' },
    )
  }
  return scopes
}

/** 把 id 列表映射成作用域事实；查不到作用域的 id 带 `scope: undefined`（fail-closed）。 */
export async function readAuthorizationTargets(
  db: AuditQueryable,
  ids: readonly string[],
): Promise<readonly EntityScopeFact[]> {
  const scopes = await readEntityScopes(db, ids)
  return ids.map(id => {
    const scope = scopes.get(id)
    return scope === undefined ? { id } : { id, scope }
  })
}

/** 链接端点的实体 id；越权检查必须同时看两端（任一在项目外都拒绝）。 */
export async function readLinkEndpoints(
  db: AuditQueryable,
  linkId: string,
): Promise<{ readonly fromId: string; readonly toId: string } | undefined> {
  const result = await db.query<{ from_id: string; to_id: string }>(
    `select l.from_id, l.to_id from omb.link l
     join omb.available_entity_view f on f.entity_id = l.from_id
     join omb.available_entity_view t on t.entity_id = l.to_id
     where l.id = $1`,
    [linkId],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : { fromId: row.from_id, toId: row.to_id }
}

/**
 * 回滚的适配器层越权校验：只在调用方提供 tenant 时生效（旧测试/后台入口保持旧语义）。
 * 事务内已经 `for update` 锁住审计行，这里再读 target 作用域，避免 TOCTOU 下把
 * 项目外实体回滚掉。
 */
export async function assertRollbackTenantAllowed(
  client: PoolClient,
  facts: AuditRollbackFacts,
  tenant: AuditTenant | undefined,
): Promise<void> {
  if (tenant === undefined) return
  const targets = await readAuthorizationTargets(client, facts.targetIds)
  const decision = rollbackAccessDecision({ facts, targets, tenant })
  if (!decision.allowed) {
    throw new OmbFailure(forbidden(decision.message, {
      auditId: facts.id,
      reason: decision.reason,
      targetIds: decision.targetIds,
    }))
  }
}

interface AuditListRow {
  readonly id: string
  readonly actor: string
  readonly action: string
  readonly target_ids: string[]
  readonly targets_redacted: boolean
  readonly inverse: JsonValue | null
  readonly created_at: Date | string
  readonly rolled_back_at: Date | string | null
  readonly actor_kind: string | null
  readonly source: string | null
  readonly expected_revision: string | null
  readonly current_revision: string | null
}

/**
 * 按租户列出审计。
 *
 * 可见性分三类（fail-closed：目标作用域查不到就不展示）：
 * 1. 全部 target 都是 global 或当前项目：完整展示；
 * 2. 越权拒绝行（action='denied'）：用 `after.tenantProjectKey` 证明它是本租户的拒绝
 *    记录；返回时清空 target_ids，避免把外项目 id 带进工具输出；
 * 3. 当前会话自己发起的跨项目引用（如 A 链接 B）：至少一个 target 在本租户时才可见，
 *    且只返回本租户/global 的 target id，省略 `inverse` 并标 `targetsRedacted`。
 *
 * 第 3 类要求 `actor` 等于当前派生 actor：B 项目发起的 B↔A 审计 actor 不同，A 看不到，
 * 因此不会泄露其他项目的 actor/内容。多会话同项目但 actor 不同的跨项目行也保守隐藏。
 */
export async function listAuditWithinTenant(
  db: AuditQueryable,
  options: { readonly limit: number; readonly tenant?: AuditTenant; readonly actor?: string },
): Promise<readonly AuditRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit)))
  const aliases = options.tenant?.aliases ?? []
  const result = await db.query<AuditListRow>(
    `select a.id::text as id, a.actor, a.action,
            case when a.action = $3 then '{}'::text[] else visible.ids end as target_ids,
            (a.action <> $3 and visible.hidden_count > 0) as targets_redacted,
            a.inverse, a.created_at, a.rolled_back_at, a.actor_kind, a.source,
            a.expected_revision, a.current_revision
       from omb.audit_log a
       cross join lateral (
         select
           coalesce(
             array_agg(t.entity_id order by t.ordinality) filter (where v.entity_id is not null),
             '{}'::text[]
           ) as ids,
           count(*) filter (where v.entity_id is null)::int as hidden_count
           from unnest(a.target_ids) with ordinality as t(entity_id, ordinality)
           left join omb.available_entity_view v
             on v.entity_id = t.entity_id
            and (v.scope = 'global' or v.project_key = any($2::text[]))
       ) visible
      where (
        a.action = $3
        and coalesce(a.after->>'tenantProjectKey', '') = any($2::text[])
      ) or (
        a.action <> $3
        and (
          (cardinality(a.target_ids) > 0 and visible.hidden_count = 0)
          or (cardinality(a.target_ids) = 0 and a.actor = $4)
          or (
            a.actor = $4
            and visible.hidden_count > 0
            and cardinality(a.target_ids) > visible.hidden_count
          )
        )
      )
      order by a.id desc
      limit $1`,
    [limit, aliases, AUDIT_DENIED_ACTION, options.actor ?? ''],
  )
  return result.rows.map(row => ({
    id: Number(row.id),
    actor: row.actor,
    action: row.action,
    targetIds: row.target_ids,
    ...(row.targets_redacted ? { targetsRedacted: true } : {}),
    // 脱敏行不返回 inverse：它可能引用外项目实体/内容；本租户侧目标仍可见。
    ...(row.inverse === null || row.targets_redacted ? {} : { inverse: row.inverse }),
    createdAt: iso(row.created_at) as string,
    ...(iso(row.rolled_back_at) !== undefined ? { rolledBackAt: iso(row.rolled_back_at) as string } : {}),
    ...(row.actor_kind === null ? {} : { actorKind: row.actor_kind }),
    ...(row.source === null ? {} : { source: row.source }),
    ...(row.expected_revision === null ? {} : { expectedRevision: Number(row.expected_revision) }),
    ...(row.current_revision === null ? {} : { currentRevision: Number(row.current_revision) }),
  }))
}

/** 当前租户的越权拒绝次数（`omb_admin audit` 报出，便于发现探测/注入尝试）。 */
export async function countDeniedWithinTenant(db: AuditQueryable, tenant: AuditTenant | undefined): Promise<number> {
  const aliases = tenant?.aliases ?? []
  const result = await db.query<{ count: string }>(
    `select count(*)::text as count
       from omb.audit_log
      where action = $1
        and coalesce(after->>'tenantProjectKey', '') = any($2::text[])`,
    [AUDIT_DENIED_ACTION, aliases],
  )
  return Number(result.rows[0]?.count ?? 0)
}
