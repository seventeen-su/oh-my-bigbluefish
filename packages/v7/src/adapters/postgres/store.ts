import type { DynamicCacheGuard } from '../../domain/dependency.js'
import type { PoolClient, QueryResult, QueryResultRow } from 'pg'
import type { Attribute, Entity, EntityKind, PatchEntityInput, StateStatus, StateVersion } from '../../domain/entity.js'
import type { AuditAuthorization } from '../../domain/audit.js'
import type { DependencyAttributeRef, DependencyStaleMark } from '../../domain/dependency.js'
import { titleOf } from '../../domain/entity-access.js'
import { OmbFailure, internal } from '../../domain/errors.js'
import type { JsonValue } from '../../domain/json.js'
import type { Expansion } from '../../domain/link.js'
import type { RetractInput, RetractResult, SupersedeInput, SupersedeResult } from '../../domain/lifecycle.js'
import { deriveSearchText, normalizeWrite, decodeRegexTriggerKey, type NormalizedWrite } from '../../domain/validation.js'
import { MAX_CHAIN_DEPTH, chainSheetsOf, chainSummaryOf } from '../../domain/chain.js'
import { validationError } from '../../domain/validation-result.js'
import { defaultRegexService } from '../../security/regex.js'
import { REGEX_TIMEOUT_MS } from '../../security/regex-limits.js'
import type { RegexCandidate } from '../../security/regex-types.js'
import { adoptionReceiptFromResidentTrace } from '../../app/adoption.js'
import type {
  DerivedWrite,
  LinkResult,
  PatchResult,
  PreparedPatch,
  ReadOptions,
  ToolPatchContext,
  ChainRoute,
  ProfileChainMember,
  ProfileChainOutline,
  ResidentMemoryQuery,
  ResidentMemorySnapshot,
  ResidentProfileQuery,
  ResidentProfileSnapshot,
  Store,
  GraphScope,
  WriteOptions,
  WriteResult,
} from '../../ports/store.js'
import type {
  AdoptionReceiptHit,
  AdoptionReceiptInput,
  ArtifactInput,
  ArtifactRecord,
  AuditEntry,
  AuditRecord,
  RecallChannelErrorInput,
  RecallEventInput,
  ResidentTraceInput,
  RollbackResult,
  UsageEvidenceInput,
  UsageEvidenceLevel,
  UsageExposureInput,
} from '../../ports/observability.js'
import type {
  ChannelHit,
  EntityPriorFeatures,
  EntitySummary,
  StateBoardSpec,
  TextSearchSpec,
  TimeSearchSpec,
  TriggerSearchSpec,
  VectorSearchSpec,
} from '../../ports/search.js'
import type {
  CheckpointConversionRow,
  CheckpointEventInput,
  CheckpointForcedRow,
  CheckpointStats,
  CheckpointTrend,
} from '../../ports/checkpoints.js'
import { duplicateCommandIdOf, systemCommandMeta, type CommandOutcome } from '../../app/commands/index.js'
import type { ProjectIdentity } from '../../domain/project-identity.js'
import { iso, PostgresDb } from './db.js'
import { probePgvector, type PgvectorSupport } from './vector-support.js'
import {
  markRecallInjectedAudit,
  recordAdoptionReceipt,
  recordReceiptExposure,
  recordUsageEvidence,
  writeAdoptionReceipt,
} from './adoption.js'
import { projectRootRow, recordProjectIdentityRow } from './identity-store.js'
import {
  clearDependencyMarks,
  dependencyQueryOf,
  readDependencyMarks,
} from './dependency.js'
import { mapAttribute, mapEntity, type AttributeRow, type EntityRow, type ViewRow } from './rows.js'
import { LexicalStatistics, frontierSql } from './lexical-frontier.js'
import { findSimilar } from './similar.js'
import { sameProjectClause } from './project-key-sql.js'
import { findActiveByAttribute, selectAttributes, asAttributeQuery } from './writer-tables.js'
import { AttributeWriter } from './writer.js'
import { mapPgError } from './writer-support.js'

/** 单次全文检索最多拼多少个 OR 词：长工具输出 tokenize 后动辄上百词，全量会撑大 tsquery。 */
export const FULLTEXT_MAX_QUERY_TERMS = 48

/**
 * 全文精排的候选窗上限：粗筛（ts_rank，线性成本）保留这么多条，再在其上做
 * ts_rank_cd 精排。实测 10 万命中时粗筛 39ms、500 条精排 <1ms；
 * 该窗口是通道上限（≤100）的 5 倍以上，且与「全量 ts_rank_cd」的前 N 名一致。
 */
export const FULLTEXT_PREFILTER_MAX = 500
/** 候选窗下限：小 limit 时也留足余量，避免粗筛/精排的排序分歧截断前 N。 */
export const FULLTEXT_PREFILTER_MIN = 200
/** 候选窗相对单次查询 limit 的倍数。 */
export const FULLTEXT_PREFILTER_FACTOR = 10

/** 全文粗筛候选窗：max(下限, limit×倍数) 并封顶，保证有界且随 limit 放大。 */
export function fulltextPrefilterCandidates(limit: number): number {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1
  return Math.min(FULLTEXT_PREFILTER_MAX, Math.max(FULLTEXT_PREFILTER_MIN, safeLimit * FULLTEXT_PREFILTER_FACTOR))
}

// 标量与数组均使用现有 JSONB 包含索引；混入 ->> 等值比较会使整个 OR 回退逐行扫描。
const PREFERENCE_FILTER = `v.attrs @> '{"tags":["偏好"]}'::jsonb
  or v.attrs @> '{"tag":["偏好"]}'::jsonb
  or v.attrs @> '{"标签":["偏好"]}'::jsonb
  or v.attrs @> '{"标签":"偏好"}'::jsonb
  or v.attrs @> '{"tag":"偏好"}'::jsonb
  or v.attrs @> '{"tags":"偏好"}'::jsonb`

/** 标签属性名的取值顺序，与重排先验的标签语义保持一致。 */
const TAG_ATTRIBUTE_NAMES = ['标签', 'tags', 'tag'] as const

/** `entity_view.attrs` 里的标签拍平成数组；没有标签返回空数组（重排按中性处理）。 */
function tagsOfAttrs(attrs: Record<string, JsonValue> | null): string[] {
  if (attrs === null) return []
  for (const name of TAG_ATTRIBUTE_NAMES) {
    const value = attrs[name]
    if (typeof value === 'string' && value.trim().length > 0) return [value]
    if (Array.isArray(value)) {
      const tags = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      if (tags.length > 0) return tags
    }
  }
  return []
}

/** 全局偏好的适用范围；非数组/空数组一律按“旧语义=跨项目”处理。 */
function appliesToOfAttrs(attrs: Record<string, JsonValue> | null): string[] | undefined {
  if (attrs === null) return undefined
  const value = attrs['appliesTo']
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return items.length === 0 ? undefined : items
}

/** 任务的收敛键：与后台 consolidate 的语义一致（`taskId` 优先，其次 `goalId`）。 */
function taskIdOfAttrs(attrs: Record<string, JsonValue> | null): string | undefined {
  if (attrs === null) return undefined
  for (const name of ['taskId', 'goalId'] as const) {
    const value = attrs[name]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/**
 * 冷却轮次必须是可落 `integer` 的非负安全整数。
 *
 * 缺失/非法 turn 的降级在调用方（tool-runtime 跳过标记、hooks 跳过过滤），适配器这里
 * 拒绝而不是把 undefined/NaN 伪造成 0：0 会让冷却窗口永远命中，属于静默永久冷却。
 */
function assertCooldownTurn(field: 'turn' | 'turns', value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new OmbFailure(validationError([{ field, message: '必须是 0–2147483647 的整数' }]))
  }
}

/**
 * 精排使用 ts_rank_cd 的查询词上限：与改造前一致（≤8 词保留邻近度，>8 词用线性 ts_rank）。
 * 两阶段只改成本，不改出分口径，否则门控下限（按 ts_rank_cd 量纲标定）会被悄悄改写。
 */
export const FULLTEXT_FINE_TS_RANK_CD_MAX_TERMS = 8

/**
 * 每次召回最多加载多少个 regex 触发键候选。正则只在应用层执行，
 * 候选必须按 kind 索引收窄并有确定序上限，不能退化成无界全表扫描。
 */
export const TRIGGER_REGEX_CANDIDATE_LIMIT = 500

/** tsquery 词面白名单：元字符（& | ! ( ) : * < > ' \）与空白一律丢弃，避免语法错误。 */
const TSQUERY_TERM = /^[\p{L}\p{N}][\p{L}\p{N}_.\-/]*$/u
/** 单词长度上限：sha/uuid/base64 片段仍保留，超长无分隔 blob 不塞进 tsquery 撑大查询。 */
const TSQUERY_TERM_MAX_LENGTH = 256

/**
 * 词形优先级：路径 > 错误码/带数字标识符 > 英文长词 > CJK bigram > 单字。
 * 只在超过上限时用于挑保留哪 48 个词；最终输出顺序始终是原 token 顺序。
 */
function fulltextTermPriority(term: string): number {
  const latin = /[A-Za-z]/.test(term)
  const digit = /\d/.test(term)
  let priority = term.length >= 2 ? 1 : 0
  if (latin && term.length >= 3) priority += 2
  if (latin && digit) priority += 4
  if (/[\\/]/.test(term)) priority += 8
  return priority
}

/**
 * 把 tokenizer 输出收敛成有界 OR 查询词：去重、过滤 tsquery 元字符与超长词，
 * 超过 48 个时优先保留路径/错误码/标识符/长词，最后按原顺序返回（确定性）。
 * SQL 仍用参数化 `to_tsquery('simple', $1)`，词面白名单只防语法错误，不是注入防线。
 */
export function fulltextQueryTerms(tokens: readonly string[]): string[] {
  const seen = new Set<string>()
  const candidates: { term: string; index: number; priority: number }[] = []
  tokens.forEach((raw, index) => {
    const term = raw.trim()
    if (term.length === 0 || term.length > TSQUERY_TERM_MAX_LENGTH) return
    if (!TSQUERY_TERM.test(term)) return
    if (seen.has(term)) return
    seen.add(term)
    candidates.push({ term, index, priority: fulltextTermPriority(term) })
  })
  const selected = candidates
    .sort((left, right) => right.priority - left.priority
      || right.term.length - left.term.length
      || left.index - right.index)
    .slice(0, FULLTEXT_MAX_QUERY_TERMS)
  return selected.sort((left, right) => left.index - right.index).map(item => item.term)
}

function profileOutlineOf(
  row: ViewRow & { profile_owner: string; profile_key: string; members: JsonValue | null },
): ProfileChainOutline | undefined {
  if (row.profile_owner !== 'user' && row.profile_owner !== 'workspace') return undefined
  const summary = chainSummaryOf({ summary: row.attrs['summary'] ?? null })
  return {
    id: row.entity_id,
    title: row.title ?? row.entity_id,
    owner: row.profile_owner,
    key: row.profile_key,
    ...(summary === undefined ? {} : { summary }),
    sheets: chainSheetsOf(row.attrs).filter(sheet => sheet.name !== 'body' && sheet.preview !== summary),
    members: profileMembersOf(row.members),
    updatedAt: iso(row.updated_at) as string,
  }
}

function profileMembersOf(value: JsonValue | null): ProfileChainMember[] {
  if (!Array.isArray(value)) return []
  const members: ProfileChainMember[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, JsonValue>
    const id = typeof record['id'] === 'string' ? record['id'] : ''
    const kind = record['kind']
    const updatedAt = typeof record['updatedAt'] === 'string' ? record['updatedAt'] : ''
    if (id.length === 0 || updatedAt.length === 0) continue
    if (kind !== 'memory' && kind !== 'state' && kind !== 'chain' && kind !== 'state_version') continue
    const title = typeof record['title'] === 'string' && record['title'].trim().length > 0 ? record['title'] : undefined
    const status = typeof record['status'] === 'string' ? record['status'] as StateStatus : undefined
    members.push({
      id,
      kind,
      ...(title === undefined ? {} : { title }),
      ...(status === undefined ? {} : { status }),
      updatedAt,
    })
  }
  return members
}

export class PostgresStore implements Store {
  readonly db: PostgresDb
  /** 唯一写入口：所有业务表写入都经 AttributeWriter（读路径仍在本类）。 */
  private readonly writer: AttributeWriter
  private readonly lexical = new LexicalStatistics()
  /** 正则触发匹配统一走 QuickJS 安全服务（ReDoS 防线），本类不直接执行用户正则。 */
  private readonly regex = defaultRegexService
  /** pgvector 能力只探测一次；失败不缓存，数据库恢复后下一次查询会重试。 */
  private vectorSupportPromise?: Promise<PgvectorSupport>

  constructor(connectionString: string, options: { readonly legacyPreferenceBoard?: boolean } = {}) {
    this.db = new PostgresDb({ connectionString })
    this.writer = new AttributeWriter(this.db, {
      ...(options.legacyPreferenceBoard !== undefined ? { legacyPreferenceBoard: options.legacyPreferenceBoard } : {}),
    })
  }

  async close(): Promise<void> {
    await this.db.close()
  }

  /**
   * pgvector 版本能力（`0.8+` 才支持迭代扫描）。
   *
   * 失败不缓存：数据库恢复后下一次真实检索会重新探测，避免一次启动抖动把向量通道
   * 永久钉在 unavailable。`omb_status` 也直接调用本方法，不读缓存快照。
   */
  async vectorSupport(refresh = false): Promise<PgvectorSupport> {
    if (refresh) this.vectorSupportPromise = undefined
    this.vectorSupportPromise ??= probePgvector(this.db).catch(error => {
      this.vectorSupportPromise = undefined
      throw error
    })
    return this.vectorSupportPromise
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      throw mapPgError(error)
    }
  }

  /**
   * 带剩余执行预算的检索查询（RET-10）：把 `timeoutMs` 变成 PostgreSQL 事务级
   * `statement_timeout`，超时由服务端取消语句并回滚事务，连接可继续复用。
   * 多语句查询共享同一个 `startedAtMs`，后一条只拿到剩余预算，不会重新拿满。
   */
  private async searchQuery<T extends QueryResultRow = QueryResultRow>(
    spec: { readonly timeoutMs?: number },
    text: string,
    values: readonly unknown[],
    startedAtMs: number,
  ): Promise<QueryResult<T>> {
    const budgetMs = spec.timeoutMs
    if (budgetMs === undefined) return this.db.query<T>(text, values)
    const remaining = Math.max(1, Math.floor(budgetMs - (Date.now() - startedAtMs)))
    return this.db.queryWithin<T>(remaining, text, values)
  }

  /** 已有事务内设置服务端超时（fulltext/vector 需要与 `set local` 共用同一事务）。 */
  private async applyStatementTimeout(client: PoolClient, timeoutMs: number | undefined): Promise<void> {
    if (timeoutMs === undefined) return
    await client.query("select set_config('statement_timeout', $1, true)", [
      String(Math.max(1, Math.floor(timeoutMs))),
    ])
  }

  /**
   * 后处理（摘要/富化/审计/访问计数）的可选预算版本：给了 `timeoutMs` 就开一个带
   * 事务级 `statement_timeout` 的事务，让超时由服务端取消；没给保持旧行为。
   * 这里不像 `searchQuery` 那样扣减已用时间——调用方传进来的就是「当前剩余预算」。
   */
  private async queryWithinOptional<T extends QueryResultRow = QueryResultRow>(
    timeoutMs: number | undefined,
    text: string,
    values: readonly unknown[],
  ): Promise<QueryResult<T>> {
    if (timeoutMs === undefined) return this.db.query<T>(text, values)
    return this.db.queryWithin<T>(Math.max(1, Math.floor(timeoutMs)), text, values)
  }

  /**
   * 稳定 commandId 的重复提交：返回首次实体并标 `deduped:'command'`，不重复写审计/实体。
   * writer 只抛内部重复信号，这里把它翻译成写路径结果（工具重试语义）。
   */
  private async replayDuplicate(commandId: string): Promise<CommandOutcome> {
    const replay = await this.writer.result(commandId)
    if (replay === undefined) throw new OmbFailure(internal(`重复命令 ${commandId} 找不到首次结果`))
    return replay
  }

  async write(input: NormalizedWrite, _derived: DerivedWrite, options: WriteOptions = {}): Promise<WriteResult> {
    return this.run(async () => {
      // actor/source 与实体 origin 分开：工具写入由宿主派生 assistant:<session> + tool:*；
      // 缺省仍沿用旧行为（actor/origin 都取 input.origin），后台/旧调用语义不变。
      const actor = options.actor ?? input.origin
      const source = options.source ?? input.origin
      const meta = systemCommandMeta(actor, source, options)
      let outcome: CommandOutcome
      try {
        outcome = await this.writer.execute({ type: 'CreateEntity', input }, meta)
      } catch (error) {
        // 第一层幂等：工具调用重试复用的稳定 commandId 命中审计唯一索引 → 返回首次结果。
        const duplicate = duplicateCommandIdOf(error)
        if (duplicate === undefined) throw error
        outcome = await this.replayDuplicate(duplicate)
        outcome = { ...outcome, deduped: 'command' }
      }
      const entity = outcome.entity
      if (entity === undefined) throw new OmbFailure(internal('写入没有返回实体'))
      // 写入已提交。建议只读且尽力提供，取消/查询失败不能把成功写入报告为失败。
      // 候选窗口很小，但计划估价可能触发 JIT，编译时间会挤占短查询预算。
      const similar = outcome.deduped === 'content'
        ? { similarAttributes: [], similarEntities: [], archivedMatches: [] }
        : await this.db.transactionWithin(25, client => findSimilar({
          query: (sql, params) => client.query(sql, params === undefined ? [] : [...params]),
        }, {
          entityId: entity.id,
          kind: input.kind,
          attributes: entity.attributes,
          title: titleOf(entity)?.trim() ?? null,
        }), { jit: false }).catch(() => ({ similarAttributes: [], similarEntities: [], archivedMatches: [], suggestionsUnavailable: true }))
      return {
        entity,
        ...similar,
        ...(outcome.deduped !== undefined ? { deduped: outcome.deduped } : {}),
      }
    })
  }

  async patch(input: NormalizedWrite, patch: PatchEntityInput, _derived: DerivedWrite, options: WriteOptions = {}): Promise<PatchResult> {
    return this.run(async () => {
      const actor = options.actor ?? input.origin
      const source = options.source ?? input.origin
      const meta = systemCommandMeta(actor, source, options)
      let outcome: CommandOutcome
      try {
        outcome = await this.writer.execute({ type: 'PatchEntity', input, patch }, meta)
      } catch (error) {
        const duplicate = duplicateCommandIdOf(error)
        if (duplicate === undefined) throw error
        outcome = { ...await this.replayDuplicate(duplicate), deduped: 'command' }
      }
      const entity = outcome.entity
      if (entity === undefined) throw new OmbFailure(internal('更新没有返回实体'))
      return {
        entity,
        ...(outcome.history !== undefined ? { history: outcome.history } : {}),
        ...(outcome.deduped === 'command' ? { deduped: 'command' as const } : {}),
      }
    })
  }

  async patchTool(
    patch: PatchEntityInput, prepare: (entity: Entity) => PreparedPatch, context: ToolPatchContext,
  ): Promise<PatchResult> {
    return this.run(() => this.writer.patchTool(patch, prepare, context))
  }

  async archive(
    id: string,
    reason: string,
    actor: string,
    expectedRevision?: number,
    authorization?: AuditAuthorization,
  ): Promise<void> {
    await this.run(async () => {
      await this.writer.execute(
        { type: 'ArchiveEntity', id, reason },
        {
          ...systemCommandMeta(actor, authorization?.source ?? actor),
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        },
      )
    })
  }

  async unarchive(
    id: string,
    reason: string,
    actor: string,
    expectedRevision?: number,
    authorization?: AuditAuthorization,
  ): Promise<void> {
    await this.run(async () => {
      await this.writer.execute(
        { type: 'UnarchiveEntity', id, reason },
        {
          ...systemCommandMeta(actor, authorization?.source ?? actor),
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        },
      )
    })
  }

  /**
   * 取代（first-class 生命周期）：单事务确认/创建新实体、建 supersedes、标记旧实体、审计。
   * `create` 的内容在这里归一化（唯一校验入口），新实体 id 固定为 newId。
   */
  async supersede(input: SupersedeInput): Promise<SupersedeResult> {
    return this.run(async () => {
      const create = this.normalizeCreate(input.newId, input.create)
      const outcome = await this.writer.execute(
        {
          type: 'Supersede',
          oldId: input.oldId,
          newId: input.newId,
          reason: input.reason,
          ...(input.effectiveAt === undefined ? {} : { effectiveAt: input.effectiveAt }),
          ...(create === undefined ? {} : { create }),
          ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        },
        this.metaFor(input.actor, input.commandId, input.source),
      )
      const result = outcome.supersede
      if (result === undefined) throw new OmbFailure(internal('取代没有返回结果'))
      return result
    })
  }

  /** 证伪（retracted）：与取代不同的生命周期，同样单事务审计可回滚。 */
  async retract(input: RetractInput): Promise<RetractResult> {
    return this.run(async () => {
      const outcome = await this.writer.execute(
        {
          type: 'RetractEntity',
          id: input.id,
          reason: input.reason,
          ...(input.effectiveAt === undefined ? {} : { effectiveAt: input.effectiveAt }),
          ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        },
        this.metaFor(input.actor, input.commandId, input.source),
      )
      const result = outcome.retract
      if (result === undefined) throw new OmbFailure(internal('证伪没有返回结果'))
      return result
    })
  }

  /** 外部幂等键只覆盖 commandId；actor/origin 仍由 actor/source 推导。 */
  private metaFor(actor: string, commandId: string | undefined, source?: string): ReturnType<typeof systemCommandMeta> {
    const meta = systemCommandMeta(actor, source ?? actor)
    return commandId === undefined ? meta : { ...meta, commandId }
  }

  private normalizeCreate(newId: string, input: SupersedeInput['create']): NormalizedWrite | undefined {
    if (input === undefined) return undefined
    if (input.id !== undefined && input.id !== newId) {
      throw new OmbFailure({ code: 'invalid-input', message: 'create.id 必须等于 newId' })
    }
    const normalized = normalizeWrite({ ...input, id: newId })
    if (!normalized.ok) throw new OmbFailure(validationError(normalized.errors))
    return normalized.value
  }

  async link(input: {
    fromId: string
    toId: string
    relation: string
    directed?: boolean
    strength?: number
    source?: string
    origin?: string
    allowArchived?: boolean
  }): Promise<LinkResult> {
    return this.run(async () => {
      const outcome = await this.writer.execute(
        { type: 'Link', input },
        // actor 取 input.origin（工具路径是 assistant:<session>），审计 source 取 input.source
        // （工具路径是 tool:omb_link）；缺省都退回 'model'，与 7.1 行为一致。
        systemCommandMeta(input.origin ?? 'model', input.source ?? input.origin ?? 'model'),
      )
      const link = outcome.link
      if (link === undefined) throw new OmbFailure(internal('链接写入没有返回链接'))
      return { link, created: outcome.linkCreated === true }
    })
  }

  async unlink(id: string, actor: string, source?: string): Promise<void> {
    await this.run(async () => {
      await this.writer.execute({ type: 'Unlink', linkId: id }, systemCommandMeta(actor, source ?? actor))
    })
  }

  async findByAttribute(name: string, value: JsonValue, kind?: EntityKind, projectKey?: string): Promise<string | undefined> {
    return this.run(async () => {
      return findActiveByAttribute(this.db, name, value, kind, projectKey)
    })
  }

  async get(id: string, options: ReadOptions = {}): Promise<Entity | undefined> {
    return this.run(async () => {
      // 采用只读 adoption_metric 的聚合计数并即时计算 utilityConfidence：
      // 单行主键查询、查询驱动，不在召回时扫描 recall_event，也不轮询。
      const entityResult = await this.db.query<EntityRow & {
        visible_superseded_by: string | null
        attribute_rows: AttributeRow[]
        history_count: number
      }>(
        // 作用域、属性和历史数量使用同一语句快照，避免排队交接时读到一半新一半旧的属性。
        `select e.*, successor.entity_id as visible_superseded_by,
                (select coalesce(jsonb_agg(to_jsonb(a) order by a.ordinal, a.name), '[]'::jsonb)
                   from omb.attribute a where a.entity_id = e.id) as attribute_rows,
                case when e.kind = 'state' then (
                   select count(*)::int from omb.entity h
                   join omb.available_entity_view hv on hv.entity_id = h.id where h.version_of = e.id
                 ) else 0 end as history_count,
                case when coalesce(m.opportunities, 0) = 0 then 0
                     else ((greatest(0,
                              least(m.opportunities,
                                    m.validated_count * 1.0 + m.utilized_count * 0.5 + m.referenced_count * 0.2)
                              - m.refuted_count * 0.75) + 1.0)
                           / (m.opportunities + 5.0))
                end as utility_confidence,
                case when coalesce(m.opportunities, 0) = 0 then 0
                     else least(1.0, m.refuted_count::float / m.opportunities)
                end as refutation_rate
           from omb.entity e
           join omb.available_entity_view v on v.entity_id = e.id
           left join omb.available_entity_view successor on successor.entity_id = e.superseded_by
           left join omb.adoption_metric m on m.entity_id = e.id
          where e.id = $1 and ($2::boolean or e.archived_at is null)
            and (e.version_of is null or exists (
              select 1 from omb.available_entity_view parent where parent.entity_id = e.version_of
            ))`,
        [id, options.includeArchived === true],
      )
      const row = entityResult.rows[0]
      if (row === undefined) return undefined
      return mapEntity({ ...row, superseded_by: row.visible_superseded_by }, row.attribute_rows.map(mapAttribute), row.history_count)
    })
  }

  async history(stateId: string, limit: number): Promise<StateVersion[]> {
    return this.run(async () => {
      const rows = await this.db.query<EntityRow & { attribute_rows: AttributeRow[] }>(
        `select e.*,
                (select coalesce(jsonb_agg(to_jsonb(a) order by a.ordinal, a.name), '[]'::jsonb)
                   from omb.attribute a where a.entity_id = e.id) as attribute_rows
         from omb.entity e
         join omb.available_entity_view v on v.entity_id = e.id
         join omb.available_entity_view parent on parent.entity_id = e.version_of
         where e.version_of = $1 order by e.revision desc limit $2`,
        [stateId, Math.max(1, Math.min(100, limit))],
      )
      return rows.rows.map(row => this.toStateVersion(row, stateId, row.attribute_rows.map(mapAttribute)))
    })
  }

  private toStateVersion(row: EntityRow, stateId: string, attributes: readonly Attribute[]): StateVersion {
    const valueOf = (name: string): unknown => {
      const attribute = attributes.find(item => item.name === name)
      if (attribute === undefined) return undefined
      return attribute.value.kind === 'static' ? attribute.value.value : attribute.value.cachedValue
    }
    return {
      id: row.id,
      stateId,
      revision: Number(row.revision),
      status: (valueOf('status') as StateStatus | undefined) ?? 'not_started',
      title: typeof valueOf('title') === 'string' ? valueOf('title') as string : '',
      time: typeof valueOf('time') === 'string' ? valueOf('time') as string : '',
      attributes,
      ...(iso(row.archived_at) !== undefined ? { archivedAt: iso(row.archived_at) as string } : {}),
      createdAt: iso(row.created_at) as string,
    }
  }

  /** 显式作用域同时约束中间节点、父链和同组标题；未指定时保留跨项目展开。 */
  private graphScope(options: GraphScope, position: number): { sql: string; params: string[] } {
    if (options.scope === 'global') return { sql: "and v.scope = 'global'", params: [] }
    if (options.scope !== 'project') return { sql: '', params: [] }
    if (!options.projectKey) return { sql: 'and false', params: [] }
    return {
      sql: `and v.scope = 'project' and ${sameProjectClause('v.project_key', `$${position}`)}`,
      params: [options.projectKey],
    }
  }

  async expand(
    seeds: readonly string[],
    hops: 1 | 2,
    options: GraphScope & { mode?: 'links' | 'chain' | 'both'; includeArchived?: boolean; timeoutMs?: number } = {},
  ): Promise<Expansion[]> {
    if (seeds.length === 0) return []
    return this.run(async () => {
      const startedAt = Date.now()
      const scope = this.graphScope(options, 3)
      const linkRows = options.mode === 'chain' ? { rows: [] } : await this.searchQuery<{
        entity_id: string
        hop: number
        score: number
        via_link_id: string
        association_strength: number | null
        from_id: string
        relation: string
      }>(
        options,
        `with recursive visible as not materialized (select * from omb.available_entity_view v where true ${scope.sql}),
         walk (id, hop, score, via_link_id, from_id, relation, path, project_key, category, inferred, confidence) as (
           select s.id, 0, 1.0, null::text, null::text, null::text, array[s.id], seed.project_key,
                  case when seed.lifecycle = 'active' and seed.is_current and seed.archived_at is null then seed.category end, false, null::float8
           from unnest($1::text[]) as s(id)
           join visible seed on seed.entity_id = s.id
           union all
           select n.next_id,
                  w.hop + 1,
                  w.score * (case when w.hop = 0 then 0.5 else 0.25 end),
                  l.id,
                  w.id,
                  l.relation,
                  w.path || n.next_id, next.project_key, next.category, n.inferred,
                  case when n.inferred then l.strength::float8 end
           from walk w
           join omb.link l on l.archived_at is null
             and l.relation <> 'supersedes'
             and (l.from_id = w.id or (not l.directed and l.to_id = w.id))
           cross join lateral (
             select case when l.from_id = w.id then l.to_id else l.from_id end as next_id,
                    (l.relation = 'content_overlap' and l.source like 'job:overlap:%')
                      or (l.relation = 'co_recalled' and l.source like 'job:co-recall:%') as inferred
           ) n
           join visible next on next.entity_id = n.next_id
           where w.hop < $2 and not (n.next_id = any(w.path)) and not w.inferred
             -- 自动弱边是两份特定内容间的提示，不传递、不跨项目、不为修改后的内容背书。
             and (not n.inferred or (w.hop = 0 and next.lifecycle = 'active' and next.is_current and next.archived_at is null
               and w.project_key = next.project_key and (l.relation = 'co_recalled' or w.category = next.category)
               and l.source = (select (case when l.relation = 'co_recalled' then 'job:co-recall:' else 'job:overlap:' end)
                                 || a.revision::text || ':' || b.revision::text
                               from omb.entity a, omb.entity b where a.id = l.from_id and b.id = l.to_id
                                 and a.lifecycle = 'active' and b.lifecycle = 'active' and a.is_current and b.is_current
                                 and a.archived_at is null and b.archived_at is null)))
         )
         select * from (
           select distinct on (id) id as entity_id, hop, score, via_link_id, from_id, relation,
                  confidence as association_strength
             from walk where hop > 0
            order by id, score desc, inferred, confidence desc, from_id, via_link_id
         ) best
         order by score desc, association_strength desc nulls first, entity_id
         limit 100`,
        [seeds, hops, ...scope.params],
        startedAt,
      )

      const chainRows = options.mode === 'links' ? { rows: [] } : await this.searchQuery<{ chain_id: string; member_id: string; seed_id: string; position: number }>(
        options,
        `with recursive visible as not materialized (select * from omb.available_entity_view v where true ${scope.sql}),
         up (seed_id, chain_id, depth) as (
           select s.id, s.id, 0
           from unnest($1::text[]) as s(id)
           join visible seed on seed.entity_id = s.id
           union
           select up.seed_id, cm.chain_id, up.depth + 1
           from up
           join omb.chain_member cm on cm.member_id = up.chain_id
           join visible parent on parent.entity_id = cm.chain_id
           where up.depth < $2 and cm.chain_id <> up.seed_id and parent.lifecycle = 'active' and parent.archived_at is null
         ),
         roots as (
           select distinct up.seed_id, up.chain_id
           from up
           join visible v on v.entity_id = up.chain_id
           where v.kind = 'chain' and v.archived_at is null and v.lifecycle = 'active'
         ),
         walk (seed_id, chain_id, member_id, depth) as (
           select r.seed_id, r.chain_id, cm.member_id, 1
           from roots r
           join omb.chain_member cm on cm.chain_id = r.chain_id
           join visible member on member.entity_id = cm.member_id
           union
           select w.seed_id, w.chain_id, cm.member_id, w.depth + 1
           from walk w
           join omb.chain_member cm on cm.chain_id = w.member_id
           join visible member on member.entity_id = cm.member_id
           where w.depth < $2 and cm.member_id <> w.chain_id
         )
         select distinct on (member_id)
                member_id, chain_id, seed_id, depth as position
         from walk
         where not (member_id = any($1::text[]))
         order by member_id, depth asc, chain_id, seed_id
         limit 200`,
        [seeds, MAX_CHAIN_DEPTH, ...scope.params],
        startedAt,
      )

      const byId = new Map<string, Expansion>()
      for (const row of linkRows.rows) {
        byId.set(row.entity_id, {
          entityId: row.entity_id,
          hop: Number(row.hop),
          score: Number(row.score),
          viaLinkId: row.via_link_id,
          pathKind: 'link',
          ...(row.association_strength === null ? {} : { associationStrength: Number(row.association_strength) }),
          fromId: row.from_id,
          relation: row.relation,
        })
      }
      for (const row of chainRows.rows) {
        const existing = byId.get(row.member_id)
        const score = 0.4
        if (existing === undefined || existing.score < score || existing.associationStrength !== undefined) {
          byId.set(row.member_id, {
            entityId: row.member_id,
            hop: 1,
            score,
            viaLinkId: `chain:${row.chain_id}`,
            pathKind: 'chain',
            fromId: row.seed_id,
            relation: 'chain',
            chainId: row.chain_id,
            chainPosition: Number(row.position),
          })
        } else if (existing.chainId === undefined) {
          byId.set(row.member_id, { ...existing, chainId: row.chain_id, chainPosition: Number(row.position) })
        }
      }
      if (options.includeArchived !== true && byId.size > 0) {
        const ids = [...byId.keys()]
        const active = await this.searchQuery<{ entity_id: string }>(
          options,
          `select entity_id from omb.available_entity_view
           where entity_id = any($1::text[]) and archived_at is null and lifecycle = 'active'`,
          [ids],
          startedAt,
        )
        const activeIds = new Set(active.rows.map(row => row.entity_id))
        for (const id of ids) if (!activeIds.has(id)) byId.delete(id)
      }
      return [...byId.values()].sort((left, right) => right.score - left.score)
    })
  }

  /**
   * 自底向上给每个目录投票：每个独立种子只计最短路径，距离每层衰减 1/2；
   * 先保留直接命中的目录，再按激活值分配预算。自顶向下只取有界目录位置，不取成员正文。
   * UNION 在同一深度合并多父路径，最短距离消除绕环带来的重复投票；两端均校验可见性。
   */
  async routeChains(seeds: readonly string[], budget: number, timeoutMs: number, options: GraphScope): Promise<ChainRoute[]> {
    if (!seeds.length || budget < 1) return []
    const scope = this.graphScope(options, 4)
    const result = await this.queryWithinOptional<{ id: string; title: string | null; members: ChainRoute['members'] }>(timeoutMs,
      `with recursive visible as not materialized (
         select entity_id, kind, title from omb.available_entity_view v
         where is_current and lifecycle = 'active' and archived_at is null ${scope.sql}
       ), up(seed, id, depth) as (
         select s, v.entity_id, 0 from unnest($1::text[]) s join visible v on v.entity_id = s
         union
         select u.seed, a.parent_id, u.depth + 1 from up u
           join omb.recall_arc a on a.axis = 'contains' and a.child_id = u.id
           join visible v on v.entity_id = a.parent_id and v.kind = 'chain'
           where u.depth < $2 and a.parent_id <> u.seed
       ), nearest as (
         select seed, id, min(depth) d from up group by seed, id
       ), roots as materialized (
         select n.id, bool_or(d = 0) direct, sum(power(0.5::float8, d)) activation
           from nearest n join visible v on v.entity_id = n.id and v.kind = 'chain'
           group by n.id order by direct desc, activation desc, n.id limit $3
       ), down(root, id, depth) as (
         select id, id, 0 from roots
         union
         select r.root, a.child_id, r.depth + 1 from down r
           join omb.recall_arc a on a.axis = 'contains' and a.parent_id = r.id
           join visible v on v.entity_id = a.child_id
           where r.depth < $2 and a.child_id <> r.root
       ), ranked as (
         select root, id, min(depth) depth, row_number() over (partition by root
           order by (id = any($1::text[])) desc, min(depth), id) ordinal
         from down where depth > 0 group by root, id
       )
       select r.id, v.title, coalesce(m.members, '[]'::jsonb) members from roots r
       join visible v on v.entity_id = r.id
       left join (select root, jsonb_agg(jsonb_build_object('id', id, 'depth', depth) order by ordinal) members
                  from ranked where ordinal <= 257 group by root) m on m.root = r.id
       order by r.direct desc, r.activation desc, r.id`, [seeds, MAX_CHAIN_DEPTH, Math.min(64, budget), ...scope.params])
    return result.rows.map(row => ({ chainId: row.id, ...(row.title ? { title: row.title } : {}),
      members: row.members.slice(0, 256), truncated: row.members.length > 256 }))
  }

  async chainIdsFor(ids: readonly string[], timeoutMs?: number, options: GraphScope = {}): Promise<readonly string[]> {
    if (ids.length === 0) return []
    const scope = this.graphScope(options, 3)
    const rows = await this.queryWithinOptional<{ chain_id: string }>(
      timeoutMs,
      `with recursive visible as not materialized (select * from omb.available_entity_view v where true ${scope.sql}),
         up (seed_id, chain_id, depth, path) as (
         select s.id, s.id, 0, array[s.id]
         from unnest($1::text[]) as s(id)
         join visible seed on seed.entity_id = s.id
         union all
         select up.seed_id, cm.chain_id, up.depth + 1, up.path || cm.chain_id
         from up
         join omb.chain_member cm on cm.member_id = up.chain_id
         join visible parent on parent.entity_id = cm.chain_id
         where up.depth < $2 and not (cm.chain_id = any(up.path))
       )
       select distinct up.chain_id
       from up
       join visible v on v.entity_id = up.chain_id
       where v.kind = 'chain' and v.archived_at is null and v.lifecycle = 'active'
       limit 200`,
      [ids, MAX_CHAIN_DEPTH, ...scope.params],
    )
    return rows.rows.map(row => row.chain_id)
  }

  async siblingTitles(ids: readonly string[], timeoutMs: number, options: GraphScope): Promise<{ id: string; title: string }[]> {
    if (ids.length === 0) return []
    const scope = this.graphScope(options, 2)
    const result = await this.queryWithinOptional<{ id: string; title: string }>(
      timeoutMs,
      `select v.entity_id as id, v.title from omb.available_entity_view v
       where v.entity_id = any($1::text[]) and v.is_current and v.lifecycle = 'active'
         and v.archived_at is null and v.title is not null ${scope.sql}`,
      [ids, ...scope.params],
    )
    return result.rows
  }

  async summaries(ids: readonly string[], timeoutMs?: number, options: GraphScope = {}): Promise<EntitySummary[]> {
    const scope = this.graphScope(options, 2)
    if (ids.length === 0) return []
    const words = fulltextQueryTerms(options.evidenceTerms ?? []).filter(word => word.length > 1)
    const params = [ids, ...scope.params]
    const windowQuery = words.length ? `to_tsquery('simple', $${params.push(words.join(' | '))})` : undefined
    const anchors = words.filter(word => options.anchorTerms?.includes(word))
    const priority = anchors.length ? `(terms @@ to_tsquery('simple', $${params.push(anchors.join(' | '))}))` : 'false'
    const windows = windowQuery === undefined ? 'null' : `case when v.kind = 'memory' then (
      select jsonb_agg(jsonb_build_object('offset', f.start_at,
        'text', substring(v.attrs->>'body' from f.start_at + 1 for f.span)) order by f.priority desc, f.weight desc, f.start_at)
      from (select start_at, span, ${priority} as priority, ts_rank(terms, ${windowQuery}) as weight
            from omb.recall_fragment where entity_id = v.entity_id and terms @@ ${windowQuery}
            order by priority desc, weight desc, start_at limit 4) f
    ) end`
    return this.run(async () => {
      const rows = await this.queryWithinOptional<ViewRow & {
        origin: string
        history_count: number
        previous_status: EntitySummary['previousStatus'] | null
        child_count: number | null
        revision: string | number
        windows: EntitySummary['evidenceWindows'] | null
        superseded_by: string | null
        superseded_at: Date | string | null
        retracted_at: Date | string | null
        valid_from: Date | string | null
        valid_to: Date | string | null
      }>(
        timeoutMs,
        `select v.entity_id, v.kind, v.title, v.category, v.status, v.scope, v.project_key,
                v.snippet, v.search_text, v.archived_at, v.is_current, v.lifecycle, v.updated_at, v.event_time,
                case when v.kind = 'memory' then jsonb_build_object('taskId', v.attrs->'taskId', 'goalId', v.attrs->'goalId') else v.attrs end as attrs,
                ${windows} as windows, e.revision, e.origin, successor.entity_id as superseded_by,
                e.superseded_at, e.retracted_at, e.valid_from, e.valid_to,
                case when v.kind = 'chain' then (
                  select count(*)::int from omb.recall_arc a
                  join omb.available_entity_view child on child.entity_id = a.child_id
                  where a.parent_id = v.entity_id and a.axis = 'contains' and child.lifecycle = 'active'
                    and child.archived_at is null and child.is_current ${scope.sql.replaceAll('v.', 'child.')}
                ) end as child_count,
                case when v.kind = 'state' then (
                  select h.status from omb.recall_arc a join omb.available_entity_view h on h.entity_id = a.child_id
                  where a.parent_id = v.entity_id and a.axis = 'revision' ${scope.sql.replaceAll('v.', 'h.')}
                  order by a.ordinal desc limit 1
                ) end as previous_status,
                case when v.kind = 'state' then (select count(*)::int from omb.recall_arc a
                 join omb.available_entity_view hv on hv.entity_id = a.child_id
                 where a.parent_id = v.entity_id and a.axis = 'revision' ${scope.sql.replaceAll('v.', 'hv.')}) else 0 end as history_count
         from omb.available_entity_view v
         join omb.entity e on e.id = v.entity_id
         left join omb.available_entity_view successor on successor.entity_id = e.superseded_by
         where v.entity_id = any($1::text[]) ${scope.sql}`,
        params,
      )
      return rows.rows.map(row => {
        const taskId = taskIdOfAttrs(row.attrs)
        return {
          id: row.entity_id,
          kind: row.kind,
          ...(row.title !== null ? { title: row.title } : {}),
          ...(row.category !== null ? { category: row.category } : {}),
          ...(row.status !== null ? { status: row.status } : {}),
          scope: row.scope === 'global' ? { kind: 'global' as const } : { kind: 'project' as const, projectKey: row.project_key },
          ...(row.origin.length === 0 ? {} : { origin: row.origin }),
          snippet: row.snippet,
          ...(row.windows ? { evidenceWindows: row.windows, revision: Number(row.revision) } : {}),
          ...(row.previous_status ? { previousStatus: row.previous_status } : {}),
          ...(row.child_count === null ? {} : { childCount: Number(row.child_count) }),
          // 严格召回需要完整 search_text 做切面覆盖；snippet 只覆盖前 240 字。
          ...(row.search_text.length === 0 ? {} : { searchText: row.search_text }),
          archived: row.archived_at !== null,
          isCurrent: row.is_current,
          lifecycle: row.lifecycle,
          ...(row.superseded_by !== null ? { supersededBy: row.superseded_by } : {}),
          ...(iso(row.superseded_at) !== undefined ? { supersededAt: iso(row.superseded_at) as string } : {}),
          ...(iso(row.retracted_at) !== undefined ? { retractedAt: iso(row.retracted_at) as string } : {}),
          ...(iso(row.valid_from) !== undefined ? { validFrom: iso(row.valid_from) as string } : {}),
          ...(iso(row.valid_to) !== undefined ? { validTo: iso(row.valid_to) as string } : {}),
          ...(row.event_time === null ? {} : { eventTime: iso(row.event_time) as string }),
          ...(taskId === undefined ? {} : { taskId }),
          ...(row.kind === 'chain' && chainSheetsOf(row.attrs).length > 0
            ? { sheets: chainSheetsOf(row.attrs) }
            : {}),
          updatedAt: iso(row.updated_at) as string,
          historyCount: Number(row.history_count),
        }
      })
    })
  }

  /**
   * 精排富化：一条 SQL 批量取实体级先验字段（`omb.entity` 的置信度/置顶/来源/采用计数 +
   * `entity_view.attrs` 里的标签），不在候选循环里逐条 `get`（那是 N+1 且会把
   * 「谁被富化」变成截断位置的函数）。缺失的 id 不返回，调用方按中性处理。
   */
  async priorFeatures(ids: readonly string[], timeoutMs?: number): Promise<EntityPriorFeatures[]> {
    if (ids.length === 0) return []
    return this.run(async () => {
      const rows = await this.queryWithinOptional<{
        id: string
        confidence: number | null
        pinned: boolean
        origin: string
        access_count: number
        adoption_count: number
        opportunities: number | null
        referenced_count: number | null
        utilized_count: number | null
        validated_count: number | null
        refuted_count: number | null
        attrs: Record<string, JsonValue> | null
      }>(
        timeoutMs,
        `select e.id, e.confidence, e.pinned, e.origin, e.access_count, e.adoption_count,
                jsonb_build_object('tags', v.attrs->'tags', 'tag', v.attrs->'tag', '标签', v.attrs->'标签') as attrs,
                m.opportunities, m.referenced_count, m.utilized_count, m.validated_count, m.refuted_count
         from omb.entity e
         join omb.available_entity_view v on v.entity_id = e.id
         left join omb.adoption_metric m on m.entity_id = e.id
         where e.id = any($1::text[])`,
        [ids],
      )
      return rows.rows.map(row => {
        const tags = tagsOfAttrs(row.attrs)
        const opportunities = Number(row.opportunities ?? 0)
        const positive = Math.min(
          opportunities,
          Number(row.validated_count ?? 0)
            + 0.5 * Number(row.utilized_count ?? 0)
            + 0.2 * Number(row.referenced_count ?? 0),
        )
        const refuted = Number(row.refuted_count ?? 0)
        const utilityConfidence = opportunities === 0
          ? 0
          : (Math.max(0, positive - 0.75 * refuted) + 1) / (opportunities + 5)
        const refutationRate = opportunities === 0 ? 0 : Math.min(1, refuted / opportunities)
        return {
          entityId: row.id,
          ...(row.confidence === null ? {} : { confidence: Number(row.confidence) }),
          pinned: row.pinned,
          origin: row.origin,
          accessCount: Number(row.access_count),
          adoptionCount: Number(row.adoption_count),
          utilityConfidence,
          refutationRate,
          ...(tags.length === 0 ? {} : { tags }),
        }
      })
    })
  }

  async preferenceSummaries(limit: number): Promise<EntitySummary[]> {    return this.run(async () => {
      const rows = await this.db.query<ViewRow & { history_count: number }>(
        `select v.*, 0 as history_count
         from omb.available_entity_view v
         join omb.entity e on e.id = v.entity_id
         where v.kind = 'memory' and v.scope = 'global'
           and v.archived_at is null and v.is_current and v.lifecycle = 'active'
           and (${PREFERENCE_FILTER})
         order by e.pinned desc, e.salience desc,
                  greatest(
                    case when jsonb_typeof(v.attrs->'tags') = 'array' then jsonb_array_length(v.attrs->'tags') else 0 end,
                    case when jsonb_typeof(v.attrs->'tag') = 'array' then jsonb_array_length(v.attrs->'tag') else 0 end
                  ) desc,
                  v.updated_at desc
         limit $1`,
        [Math.max(1, Math.min(20, limit))],
      )
      return rows.rows.map(row => ({
        id: row.entity_id,
        kind: row.kind,
        ...(row.title !== null ? { title: row.title } : {}),
        ...(row.category !== null ? { category: row.category } : {}),
        ...(row.status !== null ? { status: row.status } : {}),
        scope: { kind: 'global' as const },
        snippet: row.snippet,
        archived: false,
        isCurrent: true,
        lifecycle: 'active' as const,
        ...(row.event_time === null ? {} : { eventTime: iso(row.event_time) as string }),
        updatedAt: iso(row.updated_at) as string,
        historyCount: 0,
      }))
    })
  }

  /**
   * T0 画像/偏好：一次查询取回全局画像、跨项目偏好与当前项目偏好。
   *
   * 谓词与 `projection.ts` 的常驻板派生保持一致；项目偏好复用 legacy_keys 兼容匹配。
   * 返回按 section 分好，调用方不再根据 tags 猜语义。
   */
  async residentMemories(query: ResidentMemoryQuery): Promise<ResidentMemorySnapshot> {
    return this.run(async () => {
      const limit = Math.max(1, Math.min(40, Math.trunc(query.limit)))
      const rows = await this.db.query<ViewRow & { resident_kind: 'profile' | 'preference' }>(
        `select v.*,
                case
                  when v.attrs @> '{"tags":["画像"]}'::jsonb or v.attrs @> '{"tag":["画像"]}'::jsonb or v.attrs @> '{"标签":["画像"]}'::jsonb or v.attrs @> '{"标签":"画像"}'::jsonb then 'profile'
                  else 'preference'
                end as resident_kind
           from omb.available_entity_view v
           join omb.entity e on e.id = v.entity_id
          where v.kind = 'memory'
            and v.archived_at is null and v.is_current and v.lifecycle = 'active'
            and (
              (v.scope = 'global' and (
                v.attrs @> '{"tags":["画像"]}'::jsonb or v.attrs @> '{"tag":["画像"]}'::jsonb or v.attrs @> '{"标签":["画像"]}'::jsonb or v.attrs @> '{"标签":"画像"}'::jsonb
                or ${PREFERENCE_FILTER}
              ))
              or (v.scope = 'project' and ${sameProjectClause('v.project_key', '$1')} and (
                ${PREFERENCE_FILTER}
              ) and not (v.attrs @> '{"tags":["画像"]}'::jsonb or v.attrs @> '{"tag":["画像"]}'::jsonb or v.attrs @> '{"标签":["画像"]}'::jsonb or coalesce(v.attrs->>'标签', '') = '画像'))
            )
          order by (case
                      when v.attrs @> '{"tags":["画像"]}'::jsonb or v.attrs @> '{"tag":["画像"]}'::jsonb or v.attrs @> '{"标签":["画像"]}'::jsonb or v.attrs @> '{"标签":"画像"}'::jsonb then 0
                      else 1
                    end),
                   e.salience desc, v.updated_at desc, v.entity_id asc
          limit $2`,
        [query.projectKey ?? '', limit],
      )
      const profile: EntitySummary[] = []
      const preferences: EntitySummary[] = []
      for (const row of rows.rows) {
        const tags = tagsOfAttrs(row.attrs)
        const appliesTo = appliesToOfAttrs(row.attrs)
        const summary: EntitySummary = {
          id: row.entity_id,
          kind: row.kind,
          ...(row.title !== null ? { title: row.title } : {}),
          ...(row.category !== null ? { category: row.category } : {}),
          ...(row.status !== null ? { status: row.status } : {}),
          scope: row.scope === 'global'
            ? { kind: 'global' as const }
            : { kind: 'project' as const, projectKey: row.project_key },
          snippet: row.snippet,
          archived: false,
          isCurrent: true,
          lifecycle: row.lifecycle,
          ...(row.event_time === null ? {} : { eventTime: iso(row.event_time) as string }),
          updatedAt: iso(row.updated_at) as string,
          historyCount: 0,
          ...(tags.length === 0 ? {} : { tags }),
          ...(appliesTo === undefined ? {} : { appliesTo }),
        }
        if (row.resident_kind === 'profile') profile.push(summary)
        else preferences.push(summary)
      }
      return { profile, preferences }
    })
  }

  /**
   * T0 画像链：显式 chainRole/profileOwner/profileKey 绑定，一条 SQL 取用户链 + 当前工作区链，
   * 成员只取直接子节点标题（详情留给 T2/expand）。项目链跨项目仍可被 T2 召回，但 T0 只注入
   * 绑定当前工作区的那一条：会话开始时没有工程上下文，绑定比语义猜测更可靠。
   */
  async residentProfiles(query: ResidentProfileQuery, timeoutMs?: number): Promise<ResidentProfileSnapshot> {
    return this.run(async () => {
      const userId = query.userId.trim()
      const workspaceKey = (query.workspaceKey ?? query.projectKey ?? '').trim()
      if (userId.length === 0) return {}
      const rows = await this.queryWithinOptional<ViewRow & { profile_owner: string; profile_key: string; members: JsonValue | null }>(
        timeoutMs,
        `select distinct on (v.attrs->>'profileOwner') v.entity_id, v.title, v.updated_at,
                coalesce((select jsonb_object_agg(a.name, a.value) from omb.attribute a
                  where a.entity_id = v.entity_id and a.value_kind = 'static' and not a.is_required
                    and a.name not in ('body','code','expression','script','source')
                    and jsonb_typeof(a.value) <> 'null' and octet_length(a.value::text) <= 8192), '{}'::jsonb) as attrs,
                v.attrs->>'profileOwner' as profile_owner,
                v.attrs->>'profileKey' as profile_key,
                coalesce((
                  select jsonb_agg(jsonb_build_object(
                    'id', m.entity_id,
                    'kind', m.kind,
                    'title', m.title,
                    'status', m.status,
                    'updatedAt', m.updated_at
                  ) order by cm.position, cm.member_id)
                  from omb.chain_member cm
                  join omb.available_entity_view m on m.entity_id = cm.member_id
                   and m.archived_at is null and m.is_current and m.lifecycle = 'active'
                  where cm.chain_id = v.entity_id
                ), '[]'::jsonb) as members
           from omb.available_entity_view v
          where v.kind = 'chain'
            and v.archived_at is null and v.is_current and v.lifecycle = 'active'
            and v.attrs->>'chainRole' = 'profile'
            and (
              (v.scope = 'global' and v.attrs->>'profileOwner' = 'user' and v.attrs->>'profileKey' = $1)
              or ($2 <> '' and v.scope = 'project' and v.attrs->>'profileOwner' = 'workspace' and v.attrs->>'profileKey' = $2)
            )
          order by v.attrs->>'profileOwner', v.updated_at desc, v.entity_id asc`,
        [userId, workspaceKey],
      )
      const snapshot: { user?: ProfileChainOutline; workspace?: ProfileChainOutline } = {}
      for (const row of rows.rows) {
        const outline = profileOutlineOf(row)
        if (outline === undefined) continue
        if (outline.owner === 'user' && snapshot.user !== undefined) continue
        if (outline.owner === 'workspace' && snapshot.workspace !== undefined) continue
        if (outline.owner === 'user') snapshot.user = outline
        else snapshot.workspace = outline
        if (snapshot.user !== undefined && snapshot.workspace !== undefined) break
      }
      return snapshot
    })
  }

  /** T0 偏好索引：全部跨项目（不按 scope/project 硬过滤），由 pinned/salience 排序兜底。 */
  async residentPreferences(limit: number, timeoutMs?: number): Promise<EntitySummary[]> {
    return this.run(async () => {
      const rows = await this.queryWithinOptional<ViewRow & { history_count: number; pinned: boolean }>(
        timeoutMs,
        `select v.entity_id, v.kind, v.title, v.category, v.status, v.scope, v.project_key,
                v.snippet, v.event_time, v.updated_at, e.pinned,
                jsonb_build_object('tags',v.attrs->'tags','tag',v.attrs->'tag','标签',v.attrs->'标签') as attrs
           from omb.available_entity_view v
           join omb.entity e on e.id = v.entity_id
          where v.kind = 'memory'
            and v.archived_at is null and v.is_current and v.lifecycle = 'active'
            and (${PREFERENCE_FILTER})
          order by e.pinned desc, e.salience desc,
                   greatest(
                     case when jsonb_typeof(v.attrs->'tags') = 'array' then jsonb_array_length(v.attrs->'tags') else 0 end,
                     case when jsonb_typeof(v.attrs->'tag') = 'array' then jsonb_array_length(v.attrs->'tag') else 0 end,
                     case when jsonb_typeof(v.attrs->'标签') = 'array' then jsonb_array_length(v.attrs->'标签') else 0 end
                   ) desc,
                   v.updated_at desc, v.entity_id asc
          limit $1`,
        [Math.max(1, Math.min(20, Math.trunc(limit)))],
      )
      return rows.rows.map(row => ({
        id: row.entity_id, pinned: row.pinned, tags: tagsOfAttrs(row.attrs),
        kind: row.kind,
        ...(row.title !== null ? { title: row.title } : {}),
        ...(row.category !== null ? { category: row.category } : {}),
        ...(row.status !== null ? { status: row.status } : {}),
        scope: row.scope === 'global'
          ? { kind: 'global' as const }
          : { kind: 'project' as const, projectKey: row.project_key },
        snippet: row.snippet,
        archived: false,
        isCurrent: true,
        lifecycle: 'active' as const,
        ...(row.event_time === null ? {} : { eventTime: iso(row.event_time) as string }),
        updatedAt: iso(row.updated_at) as string,
        historyCount: 0,
      }))
    })
  }

  async upsertEmbedding(entityId: string, model: string, dims: number, embedding: readonly number[], expectedRevision?: number, expectedText?: string): Promise<void> {
    if (dims !== 512 || embedding.length !== dims || !embedding.every(Number.isFinite)) {
      throw new OmbFailure(internal('向量必须是 512 维有限数值'))
    }
    await this.run(async () => {
      // 锁定原行后再查等待标记，不能让迟到的编码覆盖新版正文或迁移中的实体。
      await this.db.transaction(async client => {
        const target = await client.query(
          `select id from omb.entity where id = $1 and archived_at is null and lifecycle = 'active'
             and is_current and ($2::bigint is null or revision = $2) for share`,
          [entityId, expectedRevision ?? null],
        )
        if (target.rowCount === 0) return
        // 动态缓存刷新不会推进用户版本。对比未分词的正文，避免同版本旧编码回填。
        if (expectedText !== undefined) {
          const attributes = await selectAttributes(asAttributeQuery(client), entityId)
          if (deriveSearchText(attributes) !== expectedText) return
        }
        await client.query(
          `insert into omb.embedding (entity_id, model, dims, embedding)
           select v.entity_id, $2, $3, $4::vector from omb.available_entity_view v where v.entity_id = $1
           on conflict (entity_id) do update
             set model = excluded.model, dims = excluded.dims, embedding = excluded.embedding, updated_at = now()`,
          [entityId, model, dims, `[${embedding.join(',')}]`],
        )
      })
    })
  }

  async deleteEmbedding(entityId: string): Promise<void> {
    await this.run(async () => {
      await this.db.query(
        `delete from omb.embedding e using omb.available_entity_view v
         where e.entity_id = $1 and v.entity_id = e.entity_id`,
        [entityId],
      )
    })
  }

  async setAttributeCache(
    entityId: string,
    name: string,
    ordinal: number,
    value: JsonValue | undefined,
    cachedAt: string,
    error?: string,
    guard?: DynamicCacheGuard,
  ): Promise<void> {
    await this.run(() => this.writer.setAttributeCache(entityId, name, ordinal, value, cachedAt, error, guard))
  }

  async dependencyMarks(entityId: string): Promise<readonly DependencyStaleMark[]> {
    return this.run(() => readDependencyMarks(dependencyQueryOf(this.db), entityId))
  }

  async clearDependencyMarks(entityId: string, attrs?: readonly DependencyAttributeRef[]): Promise<void> {
    await this.run(() => clearDependencyMarks(dependencyQueryOf(this.db), entityId, attrs))
  }

  async rebuildView(id: string): Promise<void> {
    await this.run(() => this.writer.rebuildView(id))
  }

  async markRecallInjected(traceId: string): Promise<void> {
    // 只做事件级审计；采用指标只认 receipt（recordAdoptionReceipt），伪造 recall_event 无效。
    await this.run(() => markRecallInjectedAudit(this.db, traceId))
  }

  /**
   * 召回事件批量写入（RET-14）。
   *
   * 旧实现每个 (hit, channel) 一行 INSERT：一次 limit=10 的召回最多 30 次往返。
   * 现在一次 unnest 批量插入；adoption 的 retrieved_count 由注入 receipt 派生，
   * 不在 recall_event 层累加，避免多通道/伪造事件放大。
   */
  async recordRecall(events: readonly RecallEventInput[], timeoutMs?: number): Promise<void> {
    if (events.length === 0) return
    const rows = {
      traceId: events.map(event => event.traceId),
      sessionId: events.map(event => event.sessionId ?? null),
      turnId: events.map(event => event.turnId ?? null),
      query: events.map(event => event.query ?? null),
      trigger: events.map(event => event.trigger ?? null),
      entityId: events.map(event => event.entityId),
      channel: events.map(event => event.channel),
      rank: events.map(event => event.rank),
      rawScore: events.map(event => event.rawScore ?? null),
      fusedScore: events.map(event => event.fusedScore ?? null),
      injected: events.map(event => event.injected),
    }
    const insert = async (client: PoolClient): Promise<void> => {
      await client.query(
        `insert into omb.recall_event (
           trace_id, session_id, turn_id, query, trigger, entity_id, channel, rank,
           raw_score, fused_score, injected, injected_at
         )
         select t.trace_id, t.session_id, t.turn_id, t.query, t.trigger, t.entity_id, t.channel, t.rank,
                t.raw_score, t.fused_score, t.injected,
                case when t.injected then now() else null end
           from unnest(
             $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
             $6::text[], $7::text[], $8::int[], $9::real[], $10::real[], $11::boolean[]
           ) as t(trace_id, session_id, turn_id, query, trigger, entity_id, channel, rank, raw_score, fused_score, injected)
           join omb.available_entity_view v on v.entity_id = t.entity_id`,
        [
          rows.traceId,
          rows.sessionId,
          rows.turnId,
          rows.query,
          rows.trigger,
          rows.entityId,
          rows.channel,
          rows.rank,
          rows.rawScore,
          rows.fusedScore,
          rows.injected,
        ],
      )
      // recall_event 只是事件级审计：Retrieved/使用机会/采用层级全部由
      // `recordAdoptionReceipt` 的 kept/quarantined 派生（019）。
    }
    await this.run(() => timeoutMs === undefined
      ? this.db.transaction(insert)
      : this.db.transactionWithin(Math.max(1, Math.floor(timeoutMs)), insert))
  }

  /** 通道失败/deadline 审计（RET-08）：一次 unnest 批量插入，不逐行往返。 */
  async recordRecallChannelErrors(errors: readonly RecallChannelErrorInput[], timeoutMs?: number): Promise<void> {
    if (errors.length === 0) return
    await this.run(async () => {
      await this.queryWithinOptional(
        timeoutMs,
        `insert into omb.recall_channel_error (
           trace_id, session_id, query, channel, code, message, retryable
         )
         select t.trace_id, t.session_id, t.query, t.channel, t.code, t.message, t.retryable
           from unnest(
             $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[]
           ) as t(trace_id, session_id, query, channel, code, message, retryable)`,
        [
          errors.map(error => error.traceId),
          errors.map(error => error.sessionId ?? null),
          errors.map(error => error.query ?? null),
          errors.map(error => error.channel),
          errors.map(error => error.code),
          errors.map(error => error.message),
          errors.map(error => error.retryable),
        ],
      )
    })
  }

  /**
   * 记录会话冷却（021）：同会话重复记录只保留一行，用最新 turn 刷新窗口。
   *
   * 实现要点：
   * - 实体 id 先去重再 unnest：同一条语句 upsert 两次同一主键会被 PostgreSQL 拒绝
   *   （`ON CONFLICT DO UPDATE command cannot affect row a second time`）；
   * - 只记可用实体：并发删除、等待分配或伪造 id 不会让整批冷却失败；
   * - turn 必须是安全非负整数（缺失由调用方跳过），拒绝而不是伪造成 0。
   */
  async markSessionCooldown(sessionId: string, entityIds: readonly string[], turn: number): Promise<void> {
    const ids = [...new Set(entityIds.filter(id => id.trim().length > 0))]
    if (sessionId.trim().length === 0 || ids.length === 0) return
    assertCooldownTurn('turn', turn)
    await this.run(async () => {
      await this.db.query(
        `insert into omb.recall_cooldown (entity_id, session_id, recorded_turn, recorded_at)
         select v.entity_id, $2, $3::int, now()
           from unnest($1::text[]) as ids(entity_id)
           join omb.available_entity_view v on v.entity_id = ids.entity_id
         on conflict (entity_id, session_id) do update
           set recorded_turn = excluded.recorded_turn,
               recorded_at = excluded.recorded_at`,
        [ids, sessionId, turn],
      )
    })
  }

  /**
   * 该会话仍在冷却窗内的实体 id：`recorded_turn > turn - turns and recorded_turn <= turn`。
   *
   * 上界 `recorded_turn <= turn` 是轮次回退的防御：若宿主在 compaction 重置轮次却漏掉
   * `clearSessionCooldown`，旧行只会失效（不冷却），不会变成永久冷却。
   * `turns<=0` 表示关闭冷却，直接返回空数组（不查库）。
   */
  async cooldownEntityIds(sessionId: string, turn: number, turns: number): Promise<readonly string[]> {
    if (sessionId.trim().length === 0 || turns <= 0) return []
    assertCooldownTurn('turn', turn)
    assertCooldownTurn('turns', turns)
    const rows = await this.run(() => this.db.query<{ entity_id: string }>(
      `select c.entity_id
         from omb.recall_cooldown c
         join omb.available_entity_view v on v.entity_id = c.entity_id
        where c.session_id = $1
          and c.recorded_turn > $2::int - $3::int
          and c.recorded_turn <= $2::int
        order by c.recorded_turn desc, c.recorded_at desc`,
      [sessionId, turn, turns],
    ))
    return rows.rows.map(row => row.entity_id)
  }

  /** 清空该会话冷却行（compaction/会话换代后立即解冻）；只影响传入 session。 */
  async clearSessionCooldown(sessionId: string): Promise<void> {
    if (sessionId.trim().length === 0) return
    await this.run(async () => {
      await this.db.query('delete from omb.recall_cooldown where session_id = $1', [sessionId])
    })
  }

  async recordResidentTrace(trace: ResidentTraceInput): Promise<void> {
    // trace 与采用 receipt 同一事务落库：T0/T1 的 sections 就是现有 receipt 约定，
    // 由此派生的 kept/quarantined/dropped 是 adoption 的唯一历史来源。
    await this.run(() => this.db.transaction(async client => {
      await client.query(
        `insert into omb.resident_trace (
           trace_id, session_id, turn_id, budget_tokens, used_tokens, text, sections, dropped_sections
         ) values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::text[])
         on conflict (trace_id) do nothing`,
        [
          trace.traceId,
          trace.sessionId ?? null,
          trace.turnId ?? null,
          trace.budgetTokens,
          trace.usedTokens,
          trace.text,
          JSON.stringify(trace.sections),
          [...trace.droppedSections],
        ],
      )
      await writeAdoptionReceipt(client, adoptionReceiptFromResidentTrace(trace))
    }))
  }

  /**
   * 记录一次真实注入的 receipt（T0/T1/T2）。receipt 的 kept/quarantined 是采用证据的
   * 唯一来源；`recordExposure`/`recordUsage` 会先验证这里写下的 kept 行。
   */
  async recordAdoptionReceipt(input: AdoptionReceiptInput): Promise<readonly AdoptionReceiptHit[]> {
    return this.run(() => recordAdoptionReceipt(this.db, input))
  }

  async markAccessed(ids: readonly string[], timeoutMs?: number): Promise<void> {
    if (ids.length === 0) return
    await this.run(async () => {
      // 只给当前有效条目记访问：历史条目（superseded/retracted/archived）的访问不该参与
      // 当前重排/遗忘的证据。
      // check:ignore-next-line sec-sql-concat -- id 列表走 $1::text[] 参数，模板无外部片段
      await this.queryWithinOptional(
        timeoutMs,
        `update omb.entity e
         set access_count = e.access_count + 1, last_accessed_at = now()
         from omb.available_entity_view v
         where e.id = any($1::text[]) and v.entity_id = e.id and e.lifecycle = 'active' and e.archived_at is null`,
        [ids],
      )
    })
  }

  /**
   * 记录一次曝光（Exposure）：必须已有 kept receipt（019），否则忽略。
   * 同一 `(entity, session, task)` 只创建一个使用机会；同一 receipt 只登记一次 exposures。
   */
  async recordExposure(input: UsageExposureInput): Promise<void> {
    await this.run(() => recordReceiptExposure(this.db, input))
  }

  /**
   * 记录一条使用证据：必须已有 kept receipt，否则忽略（伪造 recall_event 不会增加采用）。
   * 机会级状态只升级一次，指标按机会计数；同一任务里重复引用/验证不会重复累计。
   */
  async recordUsage(level: UsageEvidenceLevel, input: UsageEvidenceInput): Promise<void> {
    await this.run(() => recordUsageEvidence(this.db, level, input))
  }

  async markAdopted(traceId: string, entityId: string, kind: string): Promise<void> {
    await this.run(async () => {
      await this.db.transaction(async client => {
        // 旧口径兼容读/播种：只写事件级 adopted_at 与 entity.adoption_count，
        // 不参与 receipt 派生的四态指标。插件采用链不再调用它。
        const updated = await client.query(
          `update omb.recall_event r
           set adopted_at = now(), adoption_kind = $3
           from omb.available_entity_view v
           where r.trace_id = $1 and r.entity_id = $2 and v.entity_id = r.entity_id and r.adopted_at is null`,
          [traceId, entityId, kind],
        )
        if (updated.rowCount !== null && updated.rowCount > 0) {
          // 采用率只累计当前有效条目：历史条目的旧计数保留，但不再被新召回放大。
          // check:ignore-next-line sec-sql-concat -- entityId 走 $1 参数，模板是常量 SQL
          await client.query(
            `update omb.entity e
             set adoption_count = e.adoption_count + 1
             from omb.available_entity_view v
             where e.id = $1 and v.entity_id = e.id and e.lifecycle = 'active' and e.archived_at is null`,
            [entityId],
          )
        }
      })
    })
  }

  async recordArtifact(input: ArtifactInput): Promise<void> {
    await this.run(async () => {
      await this.db.query(
        `insert into omb.artifact (id, session_id, kind, content, source, metadata)
         values ($1,$2,$3,$4,$5,$6::jsonb)
         on conflict (id) do nothing`,
        [
          input.id,
          input.sessionId ?? null,
          input.kind,
          input.content,
          input.source ?? 'dsh',
          input.metadata === undefined ? '{}' : JSON.stringify(input.metadata),
        ],
      )
    })
  }

  async listArtifacts(limit: number, options: { readonly id?: string } = {}): Promise<ArtifactRecord[]> {
    return this.run(async () => {
      const rows = await this.db.query<{
        id: string
        session_id: string | null
        kind: string
        content: string
        source: string
        metadata: JsonValue
        created_at: Date | string
      }>(
        `select id, session_id, kind, content, source, metadata, created_at
         from omb.artifact where processed_at is null
           and ($2::text is null or id = $2)
         order by created_at asc limit $1`,
        [Math.max(1, Math.min(200, limit)), options.id ?? null],
      )
      return rows.rows.map(row => ({
        id: row.id,
        ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
        kind: row.kind,
        content: row.content,
        source: row.source,
        metadata: row.metadata,
        createdAt: iso(row.created_at) as string,
      }))
    })
  }

  async markArtifactProcessed(id: string): Promise<void> {
    await this.run(async () => {
      await this.db.query('update omb.artifact set processed_at = now() where id = $1', [id])
    })
  }

  /** 项目身份登记（012 注册表）；SQL 与并集语义在 `identity-store.ts`。 */
  async recordProjectIdentity(identity: ProjectIdentity): Promise<void> {
    await this.run(() => recordProjectIdentityRow(this.db, identity))
  }

  /** 后台动态文件属性的 path-guard 根：取该 projectId 最近活跃的工作区路径。 */
  async projectRootOf(projectId: string): Promise<string | undefined> {
    return this.run(() => projectRootRow(this.db, projectId))
  }

  async stats(): Promise<{
    memory: number
    state: number
    chain: number
    archived: number
    attrNames: readonly string[]
    categories: Record<'fact' | 'clue' | 'event', number>
    scopes: { global: number; project: number }
    recentStates: Array<{ id: string; title?: string; status: string }>
  }> {
    return this.run(async () => {
      const counts = await this.db.query<{ kind: string; count: string; archived: string }>(
        `select kind, count(*) filter (where archived_at is null)::text as count,
                count(*) filter (where archived_at is not null)::text as archived
         from omb.available_entity_view group by kind`,
      )
      const byKind = new Map(counts.rows.map(row => [row.kind, row]))
      const attrs = await this.db.query<{ name: string }>(
        'select name from omb.attr_registry order by usage_count desc, name asc limit 12',
      )
      const facets = await this.db.query<{ category: string | null; scope: string; count: string }>(
        `select category, scope, count(*)::text as count
         from omb.available_entity_view
         where archived_at is null and is_current and lifecycle = 'active'
         group by category, scope`,
      )
      const categories = { fact: 0, clue: 0, event: 0 }
      const scopes = { global: 0, project: 0 }
      for (const row of facets.rows) {
        const count = Number(row.count)
        if (row.category === 'fact' || row.category === 'clue' || row.category === 'event') categories[row.category] += count
        if (row.scope === 'global') scopes.global += count
        else scopes.project += count
      }
      const states = await this.db.query<{ id: string; title: string | null; status: string }>(
        `select entity_id as id, title, status
         from omb.available_entity_view
         where kind = 'state' and archived_at is null and is_current and lifecycle = 'active'
           and status is not null
         order by updated_at desc limit 3`,
      )
      return {
        memory: Number(byKind.get('memory')?.count ?? 0),
        state: Number(byKind.get('state')?.count ?? 0),
        chain: Number(byKind.get('chain')?.count ?? 0),
        archived: counts.rows.reduce((sum, row) => sum + Number(row.archived), 0),
        attrNames: attrs.rows.map(row => row.name),
        categories,
        scopes,
        recentStates: states.rows.map(row => ({
          id: row.id,
          ...(row.title !== null ? { title: row.title } : {}),
          status: row.status,
        })),
      }
    })
  }

  async listAudit(limit: number, targetId?: string): Promise<AuditRecord[]> {
    return this.run(async () => {
      const rows = await this.db.query<{
        id: string
        actor: string
        action: string
        target_ids: string[]
        inverse: JsonValue | null
        created_at: Date | string
        rolled_back_at: Date | string | null
        actor_kind: string | null
        source: string | null
        expected_revision: string | null
        current_revision: string | null
      }>(
        `select id, actor, action, target_ids, inverse, created_at, rolled_back_at,
                actor_kind, source, expected_revision, current_revision
         from omb.audit_log a
         where ($2::text is null or $2 = any(a.target_ids))
           and not exists (
             select 1 from omb.transfer_binding b where b.entity_id = any(a.target_ids) and b.assigned_at is null
           )
         order by id desc limit $1`,
        [Math.max(1, Math.min(200, limit)), targetId ?? null],
      )
      return rows.rows.map(row => ({
        id: Number(row.id),
        actor: row.actor,
        action: row.action,
        targetIds: row.target_ids,
        ...(row.inverse !== null ? { inverse: row.inverse } : {}),
        createdAt: iso(row.created_at) as string,
        ...(iso(row.rolled_back_at) !== undefined ? { rolledBackAt: iso(row.rolled_back_at) as string } : {}),
        ...(row.actor_kind === null ? {} : { actorKind: row.actor_kind }),
        ...(row.source === null ? {} : { source: row.source }),
        ...(row.expected_revision === null ? {} : { expectedRevision: Number(row.expected_revision) }),
        ...(row.current_revision === null ? {} : { currentRevision: Number(row.current_revision) }),
      }))
    })
  }

  /** 运维审计（自动刷新/遗忘的 skipped/conflict）：与业务写共用 hash chain 入口。 */
  async recordAudit(entry: AuditEntry): Promise<number> {
    return this.run(() => this.writer.recordAudit(entry))
  }

  async rollback(auditId: number, actor: string, authorization?: AuditAuthorization): Promise<RollbackResult> {
    return this.run(() => this.writer.rollback(auditId, actor, authorization))
  }

  // 检索通道由本类的独立查询实现，避免把图/融合逻辑塞进 Store。
  async fulltext(spec: TextSearchSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchFulltext(spec))
  }

  async triggers(spec: TriggerSearchSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchTriggers(spec))
  }

  async singleChar(spec: TextSearchSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchSingleChar(spec))
  }

  async vector(spec: VectorSearchSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchVector(spec))
  }

  async time(spec: TimeSearchSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchTime(spec))
  }

  async stateBoard(spec: StateBoardSpec): Promise<ChannelHit[]> {
    return this.run(() => this.searchStateBoard(spec))
  }

  private scopeClause(spec: TextSearchSpec | VectorSearchSpec | TimeSearchSpec | StateBoardSpec | TriggerSearchSpec, params: unknown[]): string {
    const clauses: string[] = []
    if (spec.includeHistory !== true) clauses.push('v.is_current = true')
    if (spec.includeArchived !== true) clauses.push('v.archived_at is null')
    // 当前召回排除 superseded/retracted；归档由 includeArchived 单独控制（lifecycle='archived'
    // 的行只有显式 includeArchived 才能出现）。历史检索（includeSuperseded）放开全部四种状态。
    if (spec.includeSuperseded !== true) clauses.push(`v.lifecycle in ('active', 'archived')`)
    if (spec.kind !== undefined) {
      params.push(spec.kind)
      clauses.push(`v.kind = $${params.length}`)
    }
    if (spec.category !== undefined) {
      params.push(spec.category)
      clauses.push(`v.category = $${params.length}`)
    }
    if (spec.status !== undefined && spec.status.length > 0) {
      params.push(spec.status)
      clauses.push(`v.status = any($${params.length}::text[])`)
    }
    if (spec.scope === 'global') clauses.push(`v.scope = 'global'`)
    if (spec.scope === 'project') {
      clauses.push(`v.scope = 'project'`)
      if (spec.projectKey !== undefined) {
        params.push(spec.projectKey)
        // projectKey 现在是稳定 projectId；旧行仍是迁移前的路径键，用身份注册表的
        // legacy_keys 展开匹配，避免升级后旧项目记忆整体失效。
        clauses.push(sameProjectClause('v.project_key', `$${params.length}`))
      }
    }
    return clauses.length > 0 ? `and ${clauses.join(' and ')}` : ''
  }

  /**
   * 两阶段排序（ADR-0013 性能预算）：粗筛用线性成本的 `ts_rank` 取出有界候选窗，
   * 再在候选窗上用改造前同一个精排函数出分。
   *
   * 为什么必须两段：
   * - CJK 查询会被 tokenize 成单字 + bigram 的 OR 词表，单字在真实语料里几乎命中全表。
   *   10 万命中实测：ts_rank_cd 163ms / ts_rank 38ms（cover-density 成本随 OR 词数与命中
   *   文档数超线性增长，ts_rank 是线性的），单段 ts_rank_cd 无法在阶段一预算内完成。
   * - 出分口径不能换：ts_rank 会按 OR 词数摊薄（0.0608×命中词数/查询词数），长查询里只
   *   共享一个词的记忆会掉到 channelFloors.fulltext（0.02）以下被静默淘汰；ts_rank_cd 的
   *   覆盖密度按命中词累计（每词 0.1），门控/融合分/explain 都按这个量纲标定。
   * - 候选窗（`fulltextPrefilterCandidates`）远大于通道上限（≤100）与默认 limit，
   *   500 条的精排成本可忽略；10 万命中夹具上与「全量 ts_rank_cd」的前 50 名一致。
   */
  private async searchFulltext(spec: TextSearchSpec): Promise<ChannelHit[]> {
    // 全 AND（tokens.join(' & ')）会让长工具输出/自然语言几乎恒零命中（RET-02）：
    // 改成有界 OR，由 fulltextQueryTerms 负责去重、白名单与词数上限。
    const terms = fulltextQueryTerms(spec.tokens)
    if (terms.length === 0) return []
    const params: unknown[] = []
    const filter = this.scopeClause(spec, params)
    const limit = Math.max(1, Math.min(100, spec.limit))
    const size = fulltextPrefilterCandidates(limit)
    const anchors = terms.filter(term => term.length > 1 && spec.anchorTerms?.includes(term))
    const started = performance.now()
    const remaining = (): number | undefined => spec.timeoutMs === undefined ? undefined
      : Math.max(1, spec.timeoutMs - (performance.now() - started))
    const route = !spec.includeArchived && !spec.includeHistory
    const run = async (client: PoolClient) => {
      let hints = route ? this.lexical.select(terms, size) : []
      const refresh = hints === undefined
      if (refresh) {
        await this.lexical.refresh(client)
        hints = this.lexical.select(terms, size)
      }
      const hot = (hints ?? []).filter(term => !anchors.includes(term))
      const sql = frontierSql({ terms, filter, params, size, limit, anchors, hot,
        fine: terms.length <= FULLTEXT_FINE_TS_RANK_CD_MAX_TERMS ? 'ts_rank_cd' : 'ts_rank' })
      // 即使回退分支没有行，Gather Merge 也可能先启动进程。命中有界前沿时不为冷分支付费。
      if (hot.length || process.platform === 'win32') {
        await client.query(`select set_config('max_parallel_workers_per_gather', '0', true),
          set_config('statement_timeout', coalesce($1, current_setting('statement_timeout')), true)`,
        [spec.timeoutMs === undefined ? null : String(Math.floor(remaining()!))])
      } else if (refresh) await this.applyStatementTimeout(client, remaining())
      return client.query<{ entity_id: string; raw: number }>(sql, params)
    }
    const rows = spec.timeoutMs === undefined ? await this.db.transaction(run) : await this.db.transactionWithin(spec.timeoutMs, run)
    return rows.rows.map((row, index) => ({ entityId: row.entity_id, rank: index + 1, rawScore: Number(row.raw), channel: 'fulltext' }))
  }

  private async searchSingleChar(spec: TextSearchSpec): Promise<ChannelHit[]> {
    if (spec.query.trim().length === 0) return []
    const params: unknown[] = [spec.query.trim()]
    const filter = this.scopeClause(spec, params)
    params.push(Math.max(1, Math.min(20, spec.limit)))
    const rows = await this.searchQuery<{ entity_id: string; raw: number }>(
      spec,
      // datctype=C 的库里 similarity('中文','中') 恒为 0，不能拿它当 rawScore；
      // chars GIN 给出覆盖全文的候选（不再用 240 字 snippet 复核，否则尾部字符必漏，RET-01）；
      // search_text 是 tokenize 后以空格分隔的词，去空格近似原文，用于给连续子串更高 raw。
      `select v.entity_id,
              case when strpos(replace(v.search_text, ' ', ''), $1) > 0 then 1.0 else 0.5 end as raw
       from omb.available_entity_view v
       where v.chars @> string_to_array($1, NULL) ${filter}
       order by raw desc, v.updated_at desc, v.entity_id asc
       limit $${params.length}`,
      params,
      Date.now(),
    )
    return rows.rows.map((row, index) => ({ entityId: row.entity_id, rank: index + 1, rawScore: Number(row.raw), channel: 'single_char' }))
  }

  private async searchVector(spec: VectorSearchSpec): Promise<ChannelHit[]> {
    if (spec.embedding.length !== 512 || !spec.embedding.every(Number.isFinite)) throw new OmbFailure(internal('向量必须是 512 维有限数值'))
    const support = await this.vectorSupport()
    if (support.version === undefined) {
      throw new OmbFailure({ code: 'unsupported', message: support.reason ?? 'pgvector 未安装' })
    }
    const params: unknown[] = [`[${spec.embedding.join(',')}]`]
    const filter = this.scopeClause(spec, params)
    const model = spec.model === undefined ? '' : `and e.model = $${params.push(spec.model)}`
    params.push(Math.max(1, Math.min(100, spec.limit)))
    return this.db.transaction(async client => {
      if (support.iterativeScan) {
        // pgvector 过滤在 HNSW 扫描之后发生；0.8+ 不开迭代扫描会静默少返回。
        await client.query("set local hnsw.iterative_scan = 'relaxed_order'")
      } else {
        // 0.8 以前没有迭代扫描：强制顺序扫描做 exact 检索。慢但结果完整，
        // 不允许 HNSW 过滤后静默少返回，也不能让 recall 直接坏掉。
        await client.query('set local enable_indexscan = off')
        await client.query('set local enable_indexonlyscan = off')
        await client.query('set local enable_bitmapscan = off')
      }
      await this.applyStatementTimeout(client, spec.timeoutMs)
      const rows = await client.query<{ entity_id: string; raw: number }>(
        `select v.entity_id, 1 - (e.embedding <=> $1::vector) as raw
         from omb.embedding e
         join omb.available_entity_view v on v.entity_id = e.entity_id
         where true ${filter} ${model}
         order by e.embedding <=> $1::vector
         limit $${params.length}`,
        params,
      )
      return rows.rows.map((row, index) => ({ entityId: row.entity_id, rank: index + 1, rawScore: Number(row.raw), channel: 'vector' }))
    })
  }

  private async searchTime(spec: TimeSearchSpec): Promise<ChannelHit[]> {
    const params: unknown[] = [spec.from, spec.to, spec.now]
    const filter = this.scopeClause(spec, params)
    params.push(Math.max(1, Math.min(100, spec.limit)))
    const rows = await this.searchQuery<{ entity_id: string; raw: number }>(
      spec,
      `select v.entity_id,
              1.0 / (1.0 + greatest(0, extract(epoch from ($3::timestamptz - v.event_time)) / 86400.0 / 30.0)) as raw
       from omb.available_entity_view v
       where v.event_time >= $1::timestamptz and v.event_time <= $2::timestamptz ${filter}
       order by v.event_time desc
       limit $${params.length}`,
      params,
      Date.now(),
    )
    return rows.rows.map((row, index) => ({ entityId: row.entity_id, rank: index + 1, rawScore: Number(row.raw), channel: 'time' }))
  }

  private async searchStateBoard(spec: StateBoardSpec): Promise<ChannelHit[]> {
    const params: unknown[] = [spec.now]
    const filter = this.scopeClause(spec, params)
    params.push(Math.max(1, Math.min(50, spec.limit)))
    const rows = await this.searchQuery<{ entity_id: string; raw: number }>(
      spec,
      `select v.entity_id,
              case v.status when 'blocked' then 1.0 when 'in_progress' then 0.9 when 'waiting' then 0.7 else 0.5 end
              + 0.1 / (1.0 + greatest(0, extract(epoch from ($1::timestamptz - v.event_time)) / 86400.0 / 30.0)) as raw
       from omb.available_entity_view v
       where v.kind = 'state' and v.status in ('in_progress','blocked','waiting') ${filter}
       order by raw desc, v.updated_at desc
       limit $${params.length}`,
      params,
      Date.now(),
    )
    return rows.rows.map((row, index) => ({ entityId: row.entity_id, rank: index + 1, rawScore: Number(row.raw), channel: 'state_board' }))
  }

  private async searchTriggers(spec: TriggerSearchSpec): Promise<ChannelHit[]> {
    const scores = new Map<string, number>()
    const startedAt = Date.now()
    if (spec.keys.length > 0) {
      const params: unknown[] = [spec.keys]
      const filter = this.scopeClause(spec, params)
      // 不能写成 `where t.key = any($1)`：trigger_key 现有索引是 (kind, key)，
      // 没有 key 前导列时会退化成全表扫描。把候选键展开成 (kind,key) 等值探针后，
      // 走 trigger_key_lookup 索引；仍是单条参数化查询，无 N+1。
      const rows = await this.searchQuery<{ entity_id: string; raw: number }>(
        spec,
        `select t.entity_id, sum(t.weight) as raw
         from (select distinct key from unnest($1::text[]) as input(key)) as cand
         cross join (values ('path'),('tool'),('error'),('entity'),('text')) as k(kind)
         join omb.trigger_key t on t.kind = k.kind and t.key = cand.key
         join omb.available_entity_view v on v.entity_id = t.entity_id
         where true ${filter}
         group by t.entity_id
         order by raw desc
         limit 50`,
        params,
        startedAt,
      )
      for (const row of rows.rows) scores.set(row.entity_id, Math.max(scores.get(row.entity_id) ?? 0, Number(row.raw)))
    }
    if (spec.regexText !== undefined && spec.regexText.trim().length > 0) {
      const filterParams: unknown[] = []
      const filter = this.scopeClause(spec, filterParams)
      // 正则只在应用层执行（SPEC §7.1）；候选先按 trigger_key(kind,key) 索引收窄到 regex 类，
      // 并且只取 scope/kind 过滤后的实体。固定上限 + 确定序，避免无 order by 时按物理顺序静默截断。
      const rows = await this.searchQuery<{ entity_id: string; key: string; weight: number }>(
        spec,
        `select t.entity_id, t.key, t.weight
         from omb.trigger_key t
         join omb.available_entity_view v on v.entity_id = t.entity_id
         where t.kind = 'regex' ${filter}
         order by t.entity_id asc, t.key asc
         limit ${TRIGGER_REGEX_CANDIDATE_LIMIT}`,
        filterParams,
        startedAt,
      )
      if (rows.rows.length > 0) {
        // 用户正则一律在 QuickJS 沙箱执行：单条 50ms 上限 + 输入/源码/候选上限 + 并发上限。
        // 静态检查只做快速拒绝；超时说明存在病态正则，降级为“本通道只按字面触发键匹配”，
        // 由 channels 记录 channel error 并重试一次，不能因为一条正则丢掉路径/错误码等字面命中。
        const entries = rows.rows.map((row, index) => {
          const { source, flags } = decodeRegexTriggerKey(row.key)
          const candidate: RegexCandidate = {
            id: String(index),
            source,
            ...(flags === undefined ? {} : { flags }),
          }
          return { candidate, entityId: row.entity_id, weight: Number(row.weight) }
        })
        const outcome = await this.regex.match({
          input: spec.regexText,
          candidates: entries.map(entry => entry.candidate),
        })
        if (outcome.status === 'timeout') {
          throw new OmbFailure({
            code: 'sandbox-timeout',
            message: `正则触发匹配超过 ${REGEX_TIMEOUT_MS}ms CPU 上限，已降级为仅按字面触发键匹配`,
            retryable: false,
          })
        }
        if (outcome.status === 'ok') {
          for (const id of outcome.matchedIds) {
            const entry = entries[Number(id)]
            if (entry === undefined) continue
            scores.set(entry.entityId, Math.max(scores.get(entry.entityId) ?? 0, entry.weight * 1.2))
          }
        }
        // invalid-input/busy/engine-error：正则分支本次跳过，字面触发键结果照常返回。
      }
    }
    return [...scores.entries()]
      .sort((left, right) => right[1] - left[1]
        || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      .slice(0, Math.max(1, Math.min(50, spec.limit)))
      .map(([entityId, raw], index) => ({ entityId, rank: index + 1, rawScore: raw, channel: 'trigger' }))
  }

  // -------------------------------------------------------------------------
  // 主动记忆检查点：会话状态持久化 + 写入侧转化率事件
  // -------------------------------------------------------------------------

  /** 读取一个会话的检查点状态；没有行时 undefined（新会话）。 */
  async loadCheckpointSession(sessionId: string): Promise<unknown | undefined> {
    const result = await this.db.query<{ state: unknown }>(
      'select state from omb.checkpoint_session where session_id = $1',
      [sessionId],
    )
    return result.rows[0]?.state
  }

  /**
   * 原子保存检查点状态并追加事件。
   *
   * 状态先 upsert、事件再 append，二者同一事务：不会出现“检查点已销账但转化事件丢失”。
   * 事件写入失败会让整个事务回滚，账本下次再重试（宁可少记一次统计，也不伪造转化）。
   */
  async saveCheckpointSession(
    sessionId: string,
    state: unknown,
    events: readonly CheckpointEventInput[],
  ): Promise<void> {
    await this.db.transaction(async client => {
      await client.query(
        `insert into omb.checkpoint_session (session_id, state)
         values ($1, $2::jsonb)
         on conflict (session_id) do update
           set state = excluded.state,
               revision = omb.checkpoint_session.revision + 1,
               updated_at = now()`,
        [sessionId, JSON.stringify(state)],
      )
      for (const event of events) {
        await client.query(
          `insert into omb.checkpoint_event (
             checkpoint_key, session_id, item_class, kind, source, event, turn, step, seq,
             excerpt, excerpt_hash, entity_ids, written_entity_id, match_score
           ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            event.checkpointKey,
            event.sessionId,
            event.itemClass,
            event.kind,
            event.source ?? null,
            event.event,
            event.turn ?? null,
            event.step ?? null,
            event.seq ?? null,
            event.excerpt ?? null,
            event.excerptHash ?? null,
            event.entityIds ?? [],
            event.writtenEntityId ?? null,
            event.matchScore ?? null,
          ],
        )
      }
    })
  }

  async clearCheckpointSession(sessionId: string): Promise<void> {
    await this.db.query('delete from omb.checkpoint_session where session_id = $1', [sessionId])
  }

  /**
   * 按类型/来源聚合检查点生命周期。
   *
   * 分母是 `detected`（每个检查点只入队一次），分子是 `written_same_turn` +
   * `written_cross_turn`。`shown` 只说明提醒送达；`fallback` 是未展示就写入；
   * `expired` 是过期/会话清理时仍未处理。强制检查点另算 handled/expired。
   */
  async checkpointStats(options: { readonly days?: number; readonly windowHours?: number } = {}): Promise<CheckpointStats> {
    const days = Math.max(1, Math.min(365, Math.trunc(options.days ?? 90)))
    const windowHours = Math.max(1, Math.min(24 * 30, Math.trunc(options.windowHours ?? 24)))
    const since = `now() - ($1::int * interval '1 day')`
    const rows = await this.db.query<{
      item_class: 'signal' | 'forced'
      kind: string
      source: string | null
      detected: number
      shown: number
      written_same: number
      written_cross: number
      expired: number
      fallback: number
    }>(
      `select item_class, kind, source,
              count(*) filter (where event = 'detected')::int as detected,
              count(*) filter (where event = 'shown')::int as shown,
              count(*) filter (where event = 'written_same_turn')::int as written_same,
              count(*) filter (where event = 'written_cross_turn')::int as written_cross,
              count(*) filter (where event = 'expired')::int as expired,
              count(*) filter (where event = 'fallback')::int as fallback
         from omb.checkpoint_event
        where created_at >= ${since}
        group by item_class, kind, source
        order by item_class, kind, source nulls first`,
      [days],
    )
    const converted: CheckpointConversionRow[] = rows.rows.map(row => ({
      itemClass: row.item_class,
      kind: row.kind,
      ...(row.source === null ? {} : { source: row.source }),
      detected: Number(row.detected),
      shown: Number(row.shown),
      writtenSameTurn: Number(row.written_same),
      writtenCrossTurn: Number(row.written_cross),
      expired: Number(row.expired),
      fallback: Number(row.fallback),
    }))
    const forcedRows = await this.db.query<{ kind: string; handled: number; expired: number }>(
      `select kind,
              count(*) filter (where event in ('written_same_turn', 'written_cross_turn'))::int as handled,
              count(*) filter (where event = 'expired')::int as expired
         from omb.checkpoint_event
        where item_class = 'forced' and created_at >= ${since}
        group by kind
        order by kind`,
      [days],
    )
    const forced: CheckpointForcedRow[] = forcedRows.rows.map(row => ({
      kind: row.kind,
      handled: Number(row.handled),
      expired: Number(row.expired),
    }))
    const trendResult = await this.db.query<{
      current_detected: number
      current_written: number
      previous_detected: number
      previous_written: number
    }>(
      `select
         count(*) filter (where event = 'detected' and created_at >= now() - ($1::int * interval '1 hour'))::int as current_detected,
         count(*) filter (where event in ('written_same_turn','written_cross_turn') and created_at >= now() - ($1::int * interval '1 hour'))::int as current_written,
         count(*) filter (where event = 'detected' and created_at >= now() - ($1::int * interval '1 hour') * 2 and created_at < now() - ($1::int * interval '1 hour'))::int as previous_detected,
         count(*) filter (where event in ('written_same_turn','written_cross_turn') and created_at >= now() - ($1::int * interval '1 hour') * 2 and created_at < now() - ($1::int * interval '1 hour'))::int as previous_written
       from omb.checkpoint_event`,
      [windowHours],
    )
    const trendRow = trendResult.rows[0]
    const rate = (written: number, detected: number): number => detected <= 0 ? 0 : written / detected
    const trend: CheckpointTrend = {
      windowHours,
      currentRate: rate(Number(trendRow?.current_written ?? 0), Number(trendRow?.current_detected ?? 0)),
      previousRate: rate(Number(trendRow?.previous_written ?? 0), Number(trendRow?.previous_detected ?? 0)),
      currentDetected: Number(trendRow?.current_detected ?? 0),
      previousDetected: Number(trendRow?.previous_detected ?? 0),
    }
    return { rows: converted, forced, trend }
  }

  /** 清掉超过保留期的事件；只在 status/启动等低频路径调用，不做固定轮询。 */
  async pruneCheckpointEvents(days = 90): Promise<number> {
    const keep = Math.max(1, Math.min(3650, Math.trunc(days)))
    const result = await this.db.query(
      `delete from omb.checkpoint_event where created_at < now() - ($1::int * interval '1 day')`,
      [keep],
    )
    return result.rowCount ?? 0
  }

  /**
   * 清掉长期没有更新的会话状态；热重载/重启不会无限累积旧 session。
   * 30 天足够覆盖一个长期项目的会话恢复窗口；真正需要的内容早已由用户写入实体。
   */
  async pruneCheckpointSessions(days = 30): Promise<number> {
    const keep = Math.max(1, Math.min(3650, Math.trunc(days)))
    const result = await this.db.query(
      `delete from omb.checkpoint_session where updated_at < now() - ($1::int * interval '1 day')`,
      [keep],
    )
    return result.rowCount ?? 0
  }
}

