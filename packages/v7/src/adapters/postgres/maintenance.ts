import type { Category, EntityKind, StateStatus } from '../../domain/entity.js'
import { isEvidenceSourceType, isEvidenceVerificationStatus, type EvidenceRecord } from '../../domain/evidence.js'
import type { JsonValue } from '../../domain/json.js'
import { systemCommandMeta } from '../../app/commands/index.js'
import type {
  AttrAliasCandidate,
  BrokenReference,
  AssociationPlan,
  AssociationResult,
  CoRecallBasket,
  EntityEvidence,
  RediscoveryCandidate,
  MaintenanceQueries,
  OverlapBasis,
  OverlapTarget,
  RecentEntity,
  RecentFilter,
} from '../../ports/maintenance.js'
import type { DependencyStaleTarget } from '../../ports/dependency.js'
import { iso, PostgresDb } from './db.js'
import { readDependencyTargets } from './dependency.js'
import { AttributeWriter } from './writer.js'
import { MAX_RECEIPT_ROWS, RECEIPT_WINDOW } from '../../jobs/association.js'

/** 自动归并不能改写结构、来源、画像绑定以及后台用作身份的字段。 */
const PROTECTED_ATTRIBUTES = [
  'id', 'category', 'scope', 'title', 'status', 'time', 'group', 'body', 'summary', 'tags', 'tag',
  'chainRole', 'profileOwner', 'profileKey', 'statusRule', 'autoGroupKey', 'goalId', 'taskId',
  'source', 'artifactId', 'evidence', 'promotedFrom', 'promotedAt', 'userConfirmed', 'assertedBy', 'verified',
]

interface RecentRow {
  entity_id: string
  kind: EntityKind
  category: Category | null
  status: StateStatus | null
  title: string | null
  snippet: string
  attrs: Record<string, unknown>
  origin: string
  confidence: number | null
  pinned: boolean
  salience: number
  adoption_count: number
  access_count: number
  updated_at: Date | string
}

export class PostgresMaintenance implements MaintenanceQueries {
  /** 维护写操作只委托给统一写者。 */
  private readonly writer: AttributeWriter

  constructor(private readonly db: PostgresDb) {
    this.writer = new AttributeWriter(db)
  }

  linkOverlap(a: OverlapTarget, b: OverlapTarget, basis: OverlapBasis): Promise<boolean> {
    return this.writer.linkOverlap(a, b, basis)
  }

  async staleDynamic(limit: number): Promise<string[]> {
    const rows = await this.db.query<{ entity_id: string }>(
      `select a.entity_id
       from omb.attribute a
       join omb.available_entity_view v on v.entity_id = a.entity_id
       where a.value_kind = 'dynamic' and v.archived_at is null and v.is_current and v.lifecycle = 'active'
         and a.expr->>'kind' is distinct from 'migrated'
         and (a.cached_at is null
              or a.last_error is not null
              or exists (select 1 from omb.dynamic_stale s where s.entity_id = a.entity_id
                           and s.attr_name = a.name and s.ordinal = a.ordinal)
              or a.cached_at + (coalesce(a.stale_after_ms, 300000) * interval '1 millisecond') <= now())
       group by a.entity_id
       order by min(coalesce(a.cached_at, '-infinity'::timestamptz)), a.entity_id
       limit $1`,
      [Math.max(1, Math.min(200, limit))],
    )
    return rows.rows.map(row => row.entity_id)
  }

  /** 事件驱动的依赖刷新入口：只读本次 root 造成的标记，不参与全库扫描。 */
  async dependencyTargets(rootEntityId: string, limit: number): Promise<readonly DependencyStaleTarget[]> {
    return readDependencyTargets(this.db, rootEntityId, limit)
  }

  async missingEmbeddings(limit: number, model?: string): Promise<string[]> {
    const rows = await this.db.query<{ entity_id: string }>(
      `select v.entity_id
       from omb.available_entity_view v
       left join omb.embedding e on e.entity_id = v.entity_id
       where v.archived_at is null and v.is_current and v.lifecycle = 'active'
         and (e.entity_id is null or ($2::text is not null and e.model <> $2))
       order by v.updated_at desc
       limit $1`,
      [Math.max(1, Math.min(200, limit)), model ?? null],
    )
    return rows.rows.map(row => row.entity_id)
  }

  async recent(limit: number, filter: RecentFilter = {}): Promise<RecentEntity[]> {
    const rows = await this.db.query<RecentRow>(
      `select v.entity_id, v.kind, v.category, v.status, v.title, v.snippet, v.attrs,
              e.origin, e.confidence, e.pinned, e.salience, e.adoption_count, e.access_count, v.updated_at
       from omb.available_entity_view v
       join omb.entity e on e.id = v.entity_id
       where v.archived_at is null and v.is_current and v.lifecycle = 'active'
         and ($2::text is null or v.kind = $2)
         and ($3::text is null or v.category = $3)
         and (not $4::boolean or not e.pinned)
       order by v.updated_at desc, v.entity_id
       limit $1`,
      [Math.max(1, Math.min(200, limit)), filter.kind ?? null, filter.category ?? null, filter.excludePinned === true],
    )
    return rows.rows.map(row => ({
      id: row.entity_id,
      kind: row.kind,
      ...(row.category !== null ? { category: row.category } : {}),
      ...(row.status !== null ? { status: row.status } : {}),
      ...(row.title !== null ? { title: row.title } : {}),
      snippet: row.snippet,
      attrs: row.attrs as Record<string, JsonValue>,
      origin: row.origin,
      ...(row.confidence !== null ? { confidence: row.confidence } : {}),
      pinned: row.pinned,
      salience: row.salience,
      adoptionCount: row.adoption_count,
      accessCount: row.access_count,
      updatedAt: iso(row.updated_at) as string,
    }))
  }

  async coRecallWindow(): Promise<CoRecallBasket[]> {
    // 先按时间截窗，再选每会话最近一次投递；选取不依赖命中的实体。超宽、跨作用域、
    // 含旧版或不可见成员的投递整条放弃，不把裁剪后的子集当作一次完整的共同召回。
    const rows = await this.db.query<CoRecallBasket>(
      `with recent as materialized (
         select trace_id, session_id, kind, created_at from omb.adoption_receipt
          where injected and kind in ('t1', 't2') and session_id is not null and btrim(session_id) <> ''
          order by created_at desc, trace_id desc limit $1
       ), latest as (
         select distinct on (btrim(session_id)) trace_id, kind, created_at
           from recent order by btrim(session_id), created_at desc, trace_id desc
       ), shown as materialized (
         select r.*, h.entity_id, h.updated_at from latest r
         cross join lateral (
           select *, count(*) over () as total from (
             select entity_id, disposition, updated_at from omb.adoption_receipt_hit
              where trace_id = r.trace_id order by entity_id limit $2
           ) bounded
         ) h where h.total < $2 and h.disposition = 'kept'
       ), endpoints as materialized (
         select v.entity_id, v.project_key, e.revision, v.updated_at,
                exists (select 1 from omb.link l where l.relation = 'co_recalled' and l.archived_at is null
                         and (l.from_id = v.entity_id or l.to_id = v.entity_id)) as occupied
           from (select distinct entity_id from shown) ids
           join omb.available_entity_view v using (entity_id)
           join omb.entity e on e.id = v.entity_id
          where v.archived_at is null and v.is_current and v.lifecycle = 'active' and v.kind in ('memory', 'state')
       )
       select (extract(epoch from r.created_at) * 1000000)::float8 as at, r.kind,
              min(v.project_key) as "projectKey",
              json_agg(json_build_object('id', v.entity_id, 'revision', v.revision, 'occupied', v.occupied,
                                        'since', extract(epoch from v.updated_at) * 1000000)
                       order by v.entity_id collate "C") as members
         from shown r left join endpoints v on v.entity_id = r.entity_id and v.updated_at <= r.created_at
          and (r.updated_at is null or date_trunc('milliseconds', r.updated_at) = date_trunc('milliseconds', v.updated_at))
        group by r.trace_id, r.created_at, r.kind
       having count(*) >= 2 and count(*) = count(v.entity_id) and min(v.project_key) = max(v.project_key)
        order by r.created_at desc, r.trace_id desc`,
      [RECEIPT_WINDOW, MAX_RECEIPT_ROWS + 1],
    )
    return rows.rows
  }

  applyAssociation(plans: readonly AssociationPlan[]): Promise<AssociationResult> {
    return this.writer.applyAssociation(plans)
  }

  async rediscoveryCandidates(limit: number, threshold: number, period: number): Promise<RediscoveryCandidate[]> {
    const rows = await this.db.query<{
      entity_id: string
      salience: number
      category: Category | null
      pinned: boolean
      updated_at: Date | string
      revision: string
    }>(
      // 低活跃度只选择检查窗口。机会级采用信号来自真实回执，访问次数不算证据。
      // 按期轮换，未找到相关记忆的条目不会永久占据窗口。保留画像链闭包与偏好豁免。
      `with recursive profile_member(member_id, depth) as (
         select cm.member_id, 0
           from omb.chain_member cm
           join omb.available_entity_view chain on chain.entity_id = cm.chain_id
           join omb.available_entity_view member on member.entity_id = cm.member_id
          where chain.kind = 'chain'
            and chain.archived_at is null and chain.is_current and chain.lifecycle = 'active'
            and chain.attrs->>'chainRole' = 'profile'
         union
         select cm.member_id, pm.depth + 1
           from profile_member pm
           join omb.chain_member cm on cm.chain_id = pm.member_id
           join omb.available_entity_view member on member.entity_id = cm.member_id
          where pm.depth < 8
       ), evidence as (
         select v.entity_id, v.category, v.kind, e.confidence, e.pinned, v.updated_at,
                e.revision,
                (case when coalesce(m.opportunities, 0) = 0 then 0
                      else ((greatest(0,
                               least(m.opportunities,
                                     m.validated_count * 1.0 + m.utilized_count * 0.5 + m.referenced_count * 0.2)
                               - m.refuted_count * 0.75) + 1.0)
                            / (m.opportunities + 5.0))
                 end) as utility_confidence,
                (case when coalesce(m.opportunities, 0) = 0 then 0
                      else least(1.0, m.refuted_count::float / m.opportunities)
                 end) as refutation_rate
           from omb.available_entity_view v
           join omb.entity e on e.id = v.entity_id
           left join omb.adoption_metric m on m.entity_id = v.entity_id
          where v.kind = 'memory' and v.archived_at is null and v.is_current
            and v.lifecycle = 'active' and e.pinned = false
            and not (v.attrs @> '{"tags":["偏好"]}'::jsonb)
            and not (v.attrs @> '{"tag":["偏好"]}'::jsonb)
            and not (v.attrs @> '{"标签":["偏好"]}'::jsonb)
            and coalesce(v.attrs->>'标签', '') <> '偏好'
            and coalesce(v.attrs->>'tag', '') <> '偏好'
            and coalesce(v.attrs->>'tags', '') <> '偏好'
            and not (v.attrs @> '{"tags":["画像"]}'::jsonb)
            and not (v.attrs @> '{"tag":["画像"]}'::jsonb)
            and not (v.attrs @> '{"标签":["画像"]}'::jsonb)
            and coalesce(v.attrs->>'标签', '') <> '画像'
            and not exists (select 1 from profile_member pm where pm.member_id = v.entity_id)
       ), scored as (
         select entity_id, category, pinned, updated_at, revision,
                (0.45 * exp(-extract(epoch from (now() - updated_at)) / 86400.0 / 30.0)
                 + 0.10 * (1 + utility_confidence - refutation_rate)
                 + 0.15 * coalesce(confidence, 0.5)
                 + 0.10 * (case category when 'fact' then 0.9 when 'clue' then 0.6 else 0.3 end)
                 + 0.10 * (case kind when 'state' then 0.8 else 0.5 end)) as salience
           from evidence
       ), candidates as (
         select *, row_number() over (order by salience, entity_id) - 1 as position,
                count(*) over () as total
           from scored where salience < $1
       )
       select entity_id, salience, category, pinned, updated_at, revision
         from candidates
        order by (position + total - ($3::bigint * $2::bigint) % total) % total
        limit $2`,
      [threshold, Math.max(1, Math.min(200, limit)), period],
    )
    return rows.rows.map(row => ({
      id: row.entity_id,
      salience: row.salience,
      ...(row.category !== null ? { category: row.category } : {}),
      pinned: row.pinned,
      updatedAt: iso(row.updated_at) as string,
      revision: Number(row.revision),
    }))
  }

  async attrAliasCandidates(limit: number): Promise<AttrAliasCandidate[]> {
    const rows = await this.db.query<{
      name: string
      alias: string
      similarity: number
      usage: number
    }>(
      `with active as (
         select a.name, count(distinct a.entity_id)::int as usage_count
           from omb.attribute a join omb.available_entity_view v on v.entity_id = a.entity_id
          where not a.is_required and v.archived_at is null and v.is_current and v.lifecycle = 'active'
            and a.name <> all($2::text[]) and octet_length(a.name) = length(a.name)
          group by a.name
       )
       select case when a.usage_count > b.usage_count then a.name else b.name end as name,
              case when a.usage_count > b.usage_count then b.name else a.name end as alias,
              similarity(a.name, b.name) as similarity, greatest(a.usage_count, b.usage_count) as usage
       from active a join active b on a.name < b.name
       where similarity(a.name, b.name) >= 0.5
       order by similarity desc, usage desc, a.name, b.name
       limit $1`,
      [Math.max(1, Math.min(100, limit)), PROTECTED_ATTRIBUTES],
    )
    return rows.rows.map(row => ({
      name: row.name,
      alias: row.alias,
      similarity: row.similarity,
      usage: row.usage,
    }))
  }

  async brokenReferences(limit: number): Promise<BrokenReference[]> {
    return this.brokenReferencesWhere('', [], limit)
  }

  /** 定向：只查指向该实体属性的引用（EntityPatched / AttributeRenamed 事件用）。 */
  async brokenReferencesForTarget(entityId: string, limit: number): Promise<BrokenReference[]> {
    return this.brokenReferencesWhere('and r.target_entity_id = $2', [entityId], limit)
  }

  /** 定向：只查该实体自己作为源头的引用（线索晋升前检查）。 */
  async brokenReferencesForSource(entityId: string, limit: number): Promise<BrokenReference[]> {
    return this.brokenReferencesWhere('and r.source_entity_id = $2', [entityId], limit)
  }

  private async brokenReferencesWhere(extra: string, extraParams: readonly string[], limit: number): Promise<BrokenReference[]> {
    const params: unknown[] = [Math.max(1, Math.min(500, limit)), ...extraParams]
    const rows = await this.db.query<{
      source_entity_id: string
      source_attr_name: string
      source_ordinal: number
      revision: string
      cached_at: Date | string | null
      mark_token: string | null
      target_entity_id: string
      target_attr_name: string
      kind: string
    }>(
      // check:ignore-next-line sec-sql-concat -- extra 是内部常量片段（''/target/source 三种），不是外部输入
      `select r.source_entity_id, r.source_attr_name, r.source_ordinal,
              r.target_entity_id, r.target_attr_name, r.kind, e.revision, src.cached_at, mark.xmin::text as mark_token
       from omb.reference r
       join omb.available_entity_view source on source.entity_id = r.source_entity_id
       join omb.entity e on e.id = source.entity_id
       join omb.available_entity_view target on target.entity_id = r.target_entity_id
       join omb.attribute src on src.entity_id = r.source_entity_id
         and src.name = r.source_attr_name and src.ordinal = r.source_ordinal
       left join omb.dynamic_stale mark on mark.entity_id = src.entity_id
         and mark.attr_name = src.name and mark.ordinal = src.ordinal
       where source.archived_at is null and source.is_current and source.lifecycle = 'active'
         and src.value_kind = 'dynamic' and src.expr->>'kind' is distinct from 'migrated'
         and r.target_attr_name <> '' and not exists (
               select 1 from omb.attribute a
               where a.entity_id = r.target_entity_id and a.name = r.target_attr_name
             ) ${extra}
       limit $1`,
      params,
    )
    return rows.rows.map(row => ({
      guard: {
        revision: Number(row.revision),
        ...(row.cached_at === null ? {} : { cachedAt: iso(row.cached_at) as string }),
        ...(row.mark_token === null ? {} : { markToken: row.mark_token }),
      },
      sourceId: row.source_entity_id,
      sourceAttr: row.source_attr_name,
      sourceOrdinal: row.source_ordinal,
      targetId: row.target_entity_id,
      targetAttr: row.target_attr_name,
      kind: row.kind,
    }))
  }

  async conflictSuppressed(a: string, b: string): Promise<boolean> {
    const [left, right] = a < b ? [a, b] : [b, a]
    // check:ignore-next-line sec-sql-concat -- 值走 $1；模板只拼 pair_key 参数值，不是 SQL 片段
    const rows = await this.db.query('select 1 from omb.conflict_suppression where pair_key = $1', [`${left}|${right}`])
    return rows.rowCount !== 0
  }

  async evidenceFor(entityId: string): Promise<EntityEvidence> {
    const entity = await this.db.query<{ content_key: string | null }>(
      `select e.content_key from omb.entity e
       join omb.available_entity_view v on v.entity_id = e.id where e.id = $1`,
      [entityId],
    )
    const records = await this.db.query<{
      id: string
      entity_id: string
      source_type: string
      source_id: string
      observed_at: Date | string
      content_hash: string
      confidence: number
      verification_status: string
      subject_key: string
      detail: string | null
      created_at: Date | string
    }>(
      `select ev.id, ev.entity_id, ev.source_type, ev.source_id, ev.observed_at, ev.content_hash,
              ev.confidence, ev.verification_status, ev.subject_key, ev.detail, ev.created_at
       from omb.evidence ev
       join omb.available_entity_view v on v.entity_id = ev.entity_id
       where ev.entity_id = $1 and ev.content_hash = $2
       order by (ev.source_type = 'verification' and ev.verification_status = 'refuted') desc,
                (ev.source_type = 'verification' or ev.source_type = 'user' and ev.confidence >= 0.8) desc,
                ev.observed_at desc, ev.id desc
       limit 200`,
      [entityId, entity.rows[0]?.content_key ?? null],
    )
    const evidence: EvidenceRecord[] = []
    for (const row of records.rows) {
      if (!isEvidenceSourceType(row.source_type) || !isEvidenceVerificationStatus(row.verification_status)) continue
      evidence.push({
        id: row.id,
        entityId: row.entity_id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        observedAt: iso(row.observed_at) as string,
        contentHash: row.content_hash,
        confidence: row.confidence,
        verificationStatus: row.verification_status,
        subjectKey: row.subject_key,
        ...(row.detail !== null && row.detail.length > 0 ? { detail: row.detail } : {}),
        createdAt: iso(row.created_at) as string,
      })
    }
    const contentHash = entity.rows[0]?.content_key ?? undefined
    return {
      ...(contentHash !== null && contentHash !== undefined ? { contentHash } : {}),
      evidence,
    }
  }

  /**
   * 属性名归并（后台 attr-alias 任务的入口）。
   *
   * 不再直写属性表/视图：交给 `AttributeWriter` 的 RenameAttribute 单事务，
   * 同一事务内完成属性行、attr_registry、reference、受影响实体的 view/触发键、
   * 审计（action 沿用历史标签 `attr-alias`）与 outbox 追加；失败整体回滚。
   * 返回受影响实体 id（顺序与 writer 的确定性排序一致）。
   */
  async renameAttribute(from: string, to: string): Promise<string[]> {
    if (from === to || from.trim().length === 0 || to.trim().length === 0) return []
    // 必填属性改名会直接破坏 entity_view 的列语义；即使相似度命中也不允许。
    if (PROTECTED_ATTRIBUTES.includes(from) || PROTECTED_ATTRIBUTES.includes(to)) return []
    const outcome = await this.writer.execute(
      { type: 'RenameAttribute', from, to, reason: 'attr-alias', auditAction: 'attr-alias' },
      systemCommandMeta('job:attr-alias', 'job:attr-alias'),
    )
    return [...(outcome.entityIds ?? [])]
  }
}
