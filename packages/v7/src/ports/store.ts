import type { DynamicCacheGuard } from '../domain/dependency.js'
import type {
  Category,
  Entity,
  EntityKind,
  PatchEntityInput,
  Scope,
  StateStatus,
  StateVersion,
} from '../domain/entity.js'
import type { DependencyAttributeRef, DependencyStaleMark } from '../domain/dependency.js'
import type { AuditAuthorization, AuditTenant } from '../domain/audit.js'
import type { EvidenceInput } from '../domain/evidence.js'
import type { JsonValue } from '../domain/json.js'
import type { Expansion, Link, LinkInput } from '../domain/link.js'
import type { RetractInput, RetractResult, SupersedeInput, SupersedeResult } from '../domain/lifecycle.js'
import type { ProjectIdentity } from '../domain/project-identity.js'
import type { NormalizedWrite } from '../domain/validation.js'
import type {
  ChannelHit,
  EntityPriorFeatures,
  EntitySummary,
  StateBoardSpec,
  TextSearchSpec,
  TimeSearchSpec,
  TriggerSearchSpec,
  VectorSearchSpec,
} from './search.js'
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
  StoreStats,
  UsageEvidenceInput,
  UsageEvidenceLevel,
  UsageExposureInput,
} from './observability.js'

/**
 * 写路径端口：`Store` 是 entity/attribute/view/link/chain/audit/outbox 的读入口，
 * 写方法全部委托 `AttributeWriter`（ADR-0007）。
 *
 * 检索通道在 `search.ts`，观测/审计记录在 `observability.ts`；
 * 本文件只保留写命令的入参与结果形状，调用方按需组合，不再面对一个 26 导出的宽契约。
 */

export interface ReferenceInput {
  readonly sourceAttrName: string
  readonly sourceOrdinal: number
  readonly targetEntityId: string
  readonly targetAttrName?: string
  readonly kind: 'ref' | 'template' | 'code'
}

export interface DerivedWrite {
  readonly searchText: string
  readonly triggers: readonly { readonly kind: string; readonly key: string; readonly weight: number }[]
  readonly references?: readonly ReferenceInput[]
}

export interface SimilarAttribute {
  readonly name: string
  readonly usageCount: number
  readonly similarity: number
}

export interface SimilarEntity {
  readonly id: string
  readonly kind: EntityKind
  readonly title?: string
  readonly category?: Category
  readonly status?: StateStatus
  readonly scope: Scope
  readonly archived: boolean
  readonly score: number
  readonly reason: string
}

export interface WriteResult {
  /** 事务已提交，但写后相似建议超时或不可用。 */
  readonly suggestionsUnavailable?: boolean
  readonly entity: Entity
  readonly similarAttributes: readonly SimilarAttribute[]
  readonly similarEntities: readonly SimilarEntity[]
  readonly archivedMatches: readonly SimilarEntity[]
  /**
   * 没有产生新实体时的复用原因：
   * - `command`：同一 commandId 已执行过（工具调用重试）；
   * - `content`：同 scope/category/关键属性/时间的内容已存在（新证据已并入原实体）。
   */
  readonly deduped?: 'command' | 'content'
}

export interface PatchResult {
  readonly entity: Entity
  readonly history?: StateVersion
  /** 同一 commandId 已执行过时返回首次结果，不重复 bump revision。 */
  readonly deduped?: 'command'
}

/**
 * 写命令的可选幂等/证据参数（`Store.write/patch` 用）：
 * - `commandId`：工具调用/重试的稳定幂等键；缺省合成一次性 UUID；
 * - `evidence`：本次写入的来源证据；写事务内落证据账本，内容去重时并入原实体。
 */
export interface WriteOptions {
  readonly commandId?: string
  readonly correlationId?: string
  readonly evidence?: readonly EvidenceInput[]
  readonly actor?: string
  readonly source?: string
}

/** 宿主提供的稳定更新调用上下文；没有租户时只能修改全局实体。 */
export interface ToolPatchContext {
  readonly commandId: string
  readonly actor: string
  readonly tenant?: AuditTenant
}

export interface PreparedPatch {
  readonly input: NormalizedWrite
  readonly patch: PatchEntityInput
}

export interface ReadOptions {
  readonly includeArchived?: boolean
  readonly includeHistory?: boolean
}

export interface LinkResult {
  readonly link: Link
  readonly created: boolean
}

/**
 * 一次写入的执行上下文（乐观锁之外的身份信息）。
 *
 * - `actor`：真正执行写入的实体（user/model/job:extract/system:refresh），写进
 *   `audit_log.actor`/`actor_kind`；
 * - `source`：授权/来源（user/model/job:extract/system:refresh），写进 `audit_log.source`，
 *   与实体自身的 `origin` 分开：后台刷新可以 actor=system、source=system:refresh，而
 *   `entity.origin` 仍保留为 `job`（检索先验据此降权）。
 *
 * `expectedRevision` 不在这里：更新必须显式带在 `PatchEntityInput` 上，适配器对缺失直接
 * 拒绝，不提供“默认无条件覆盖”的兼容路径。
 */
export interface WriteContext {
  readonly actor?: string
  readonly source?: string
}

/**
 * T0 常驻层的画像/偏好一次性查询。
 *
 * 返回分好的两段，而不是让调用方再猜 `tags`：画像 (profile) 永远全局；偏好可以
 * 全局（跨项目）或当前项目内。`limit` 是两段合计上限，适配器可以按段截断。
 */
export interface ResidentMemoryQuery {
  readonly projectKey?: string
  readonly limit: number
}

export interface ResidentMemorySnapshot {
  readonly profile: readonly EntitySummary[]
  readonly preferences: readonly EntitySummary[]
}

/** 画像链的直接成员索引；只给标题/状态，不把成员正文全量注入。 */
export interface ProfileChainMember {
  readonly id: string
  readonly kind: EntityKind
  readonly title?: string
  readonly status?: StateStatus
  readonly updatedAt: string
}

/** 画像链的 Sheet 预览：chain 上除保留属性外的每个属性都是一张表。 */
export interface ProfileSheet {
  readonly name: string
  readonly preview: string
}

export interface ProfileChainOutline {
  readonly id: string
  readonly title: string
  readonly owner: 'user' | 'workspace'
  readonly key: string
  readonly summary?: string
  readonly sheets: readonly ProfileSheet[]
  readonly members: readonly ProfileChainMember[]
  readonly updatedAt: string
}

export interface ResidentProfileQuery {
  /** 单用户本地绑定的稳定键；缺省由调用方给 default。 */
  readonly userId: string
  /** 当前工作区身份（workspaceId），不是 projectKey。 */
  readonly workspaceKey?: string
  /** 兼容旧调用方；没有 workspaceKey 时回退 projectKey。 */
  readonly projectKey?: string
}

export interface ResidentProfileSnapshot {
  readonly user?: ProfileChainOutline
  readonly workspace?: ProfileChainOutline
}

export interface ChainRoute {
  readonly chainId: string
  readonly title?: string
  readonly members: readonly { readonly id: string; readonly depth: number }[]
  readonly truncated: boolean
}

export interface GraphScope {
  /** 仅摘要查询使用：同一数据库快照下重取最相关的少量原文窗口。 */
  readonly evidenceTerms?: readonly string[]
  readonly anchorTerms?: readonly string[]
  readonly scope?: 'global' | 'project'
  readonly projectKey?: string
}

export interface Store {
  write(input: NormalizedWrite, derived: DerivedWrite, options?: WriteOptions): Promise<WriteResult>
  get(id: string, options?: ReadOptions): Promise<Entity | undefined>
  /** `patch.expectedRevision` 必填；缺失由适配器拒绝（invalid-input）。 */
  patch(input: NormalizedWrite, patch: PatchEntityInput, derived: DerivedWrite, options?: WriteOptions): Promise<PatchResult>
  /** 先检查工具更新是否重放，再读取当前属性准备新补丁；旧审计在原写前镜像上核对。 */
  patchTool?(
    patch: PatchEntityInput, prepare: (entity: Entity) => PreparedPatch, context: ToolPatchContext,
  ): Promise<PatchResult>
  /**
   * 归档。`expectedRevision` 用于自动归档/遗忘的 CAS：调用方用选择时读到的版本，
   * 新更新先提交时归档失败而不是把新状态归档。缺省只用于人工显式归档。
   * `authorization` 是工具路径的审计来源；提供 tenant 时适配器也会做越权校验。
   */
  archive(id: string, reason: string, actor: string, expectedRevision?: number, authorization?: AuditAuthorization): Promise<void>
  unarchive(id: string, reason: string, actor: string, expectedRevision?: number, authorization?: AuditAuthorization): Promise<void>
  /**
   * 取代一个旧实体：同一事务创建/确认新实体、建 `supersedes` 关系、把旧实体标成
   * `superseded`（写 valid_to/superseded_*）、更新 entity_view 与看板投影、写审计+inverse。
   * 旧实体已由同一个新实体取代时幂等返回 `alreadyApplied`；由另一个实体取代则 conflict。
   */
  supersede(input: SupersedeInput): Promise<SupersedeResult>
  /**
   * 证伪一条事实（不是取代）：`lifecycle='retracted'`、写 retracted_at/valid_to、审计可回滚。
   * 证伪与取代是两种不同生命周期，不能互相覆盖。
   */
  retract(input: RetractInput): Promise<RetractResult>
  link(input: LinkInput): Promise<LinkResult>
  unlink(id: string, actor: string, source?: string): Promise<void>
  history(stateId: string, limit: number): Promise<StateVersion[]>
  expand(
    seeds: readonly string[],
    hops: 1 | 2,
    options?: GraphScope & { mode?: 'links' | 'chain' | 'both'; includeArchived?: boolean; timeoutMs?: number },
  ): Promise<Expansion[]>
  /**
   * 查询这些种子直接所属/自身就是的思维链 id。
   * `expand` 只返回组内“非种子成员”，当全部成员都已是阶段一种子时没有扩展行，
   * 仅靠 expansions 会丢失组标题与同组关系；该方法用于补上这一层组元数据。
   * 未实现时旧路径退化为只看 expansions，不伪造同组成员。
   */
  routeChains?(seeds: readonly string[], budget: number, timeoutMs: number, scope: GraphScope): Promise<readonly ChainRoute[]>
  chainIdsFor?(ids: readonly string[], timeoutMs?: number, scope?: GraphScope): Promise<readonly string[]>
  fulltext(spec: TextSearchSpec): Promise<ChannelHit[]>
  triggers(spec: TriggerSearchSpec): Promise<ChannelHit[]>
  singleChar(spec: TextSearchSpec): Promise<ChannelHit[]>
  vector(spec: VectorSearchSpec): Promise<ChannelHit[]>
  time(spec: TimeSearchSpec): Promise<ChannelHit[]>
  stateBoard(spec: StateBoardSpec): Promise<ChannelHit[]>
  /**
   * 实体摘要批量读取。`timeoutMs` 是本次查询的剩余预算：适配器应把它变成服务端取消
   * （PostgreSQL 事务级 statement_timeout）；忽略它的旧实现仍可用，但做不到真取消。
   */
  summaries(ids: readonly string[], timeoutMs?: number, scope?: GraphScope): Promise<EntitySummary[]>
  /** 同组预览只投影作用域内当前有效、未归档的标题。旧适配器可回退到批量摘要。 */
  siblingTitles?(ids: readonly string[], timeoutMs: number, scope: GraphScope): Promise<readonly { id: string; title: string }[]>
  /**
   * 精排富化：**一次批量查询**拿实体级先验字段（confidence/pinned/origin/采用率/标签）。
   * 返回顺序与入参无关，缺失的 id 不返回；调用方按缺失走中性策略。
   * 未实现时精排退化为摘要级先验（对所有候选一致，不产生截断偏差）。
   */
  priorFeatures?(ids: readonly string[], timeoutMs?: number): Promise<EntityPriorFeatures[]>
  /**
   * 旧 T0 偏好查询：全局、标签=偏好、未归档，按 pinned/salience 排序。
   * 保留给旧适配器/测试；新调用方优先 `residentMemories`（含画像与项目偏好）。
   */
  preferenceSummaries?(limit: number): Promise<EntitySummary[]>
  /** 旧 T0 画像/偏好读法（标签旁路，只用于兼容旧 fake）。 */
  residentMemories?(query: ResidentMemoryQuery): Promise<ResidentMemorySnapshot>
  /**
   * T0 画像链：按显式 binding 取用户画像链与当前工作区画像链。
   * 只读链结构/摘要/成员标题，不注入成员正文；一条 SQL 取回两条链。
   * `timeoutMs` 是 T0 直读预算：适配器应转成服务端取消（PostgreSQL 事务级
   * `statement_timeout`），不能只 race 放弃等待；缺省用连接默认值。
   */
  residentProfiles?(query: ResidentProfileQuery, timeoutMs?: number): Promise<ResidentProfileSnapshot>
  /**
   * T0 偏好索引：跨项目读取（不按 scope/project 硬过滤），按 pinned/salience 取前 N；
   * 同显著度优先标签更具体的条目，再按 updated；偏好正文仍由 T1/T2 强相关门禁按需召回。
   * `timeoutMs` 与 `residentProfiles` 同义：T0 直读预算，超时由服务端取消。
   */
  residentPreferences?(limit: number, timeoutMs?: number): Promise<EntitySummary[]>
  upsertEmbedding(entityId: string, model: string, dims: number, embedding: readonly number[], expectedRevision?: number, expectedText?: string): Promise<void>
  /** 正文变化后先删旧向量，避免重建完成前检索到过期语义。 */
  deleteEmbedding(entityId: string): Promise<void>
  setAttributeCache(
    entityId: string,
    name: string,
    ordinal: number,
    value: JsonValue | undefined,
    cachedAt: string,
    error?: string,
    guard?: DynamicCacheGuard,
  ): Promise<void>
  /**
   * 依赖失效标记：上游实体 write/patch/archive 时在同一事务里落 `omb.dynamic_stale`，
   * 动态属性读取必须消费它（不能只看 `stale_after_ms`）。空数组表示没有待刷新依赖。
   */
  dependencyMarks(entityId: string): Promise<readonly DependencyStaleMark[]>
  /** 某个依赖标记刷新成功后清除；`attrs` 省略表示清掉该实体全部标记。 */
  clearDependencyMarks(entityId: string, attrs?: readonly DependencyAttributeRef[]): Promise<void>
  rebuildView(id: string): Promise<void>
  /**
   * 召回事件批量写入。`timeoutMs` 是剩余预算：适配器用单条语句 + 服务端超时，
   * 超时要么整批回滚、要么整批提交，不允许半写。
   */
  recordRecall(events: readonly RecallEventInput[], timeoutMs?: number): Promise<void>
  /**
   * 通道级失败/deadline 证据落库（RET-08）。召回结果里的 `channelErrors` 只覆盖 provider
   * 报告的问题；runner 级 deadline 只有报告 reason，这一层负责把两类失败都变成可审计行。
   * 旧 fake/只读存储可以不实现；调用方必须允许“审计降级但召回不失败”。
   */
  recordRecallChannelErrors?(errors: readonly RecallChannelErrorInput[], timeoutMs?: number): Promise<void>
  /**
   * 事件级审计：把该 trace 的 recall_event 标成真正投递（injected=true）。
   * **不再影响采用指标**：Retrieved/机会/采用层级只从 `recordAdoptionReceipt` 派生。
   */
  markRecallInjected?(traceId: string): Promise<void>
  /**
   * 记录会话冷却（021）：把刚写入当前会话的实体按 `(entity_id, session_id)` upsert，
   * 用本次 `turn` 刷新窗口。同一会话重复标记只保留一行；实体 id 先去重。
   *
   * **turn 缺失策略**：由调用方负责不调用（`tool-runtime` 在 `context.turn` 缺失时跳过），
   * 绝不把缺失值伪造成 `0`（那会让窗口永远命中）。适配器对非安全整数或负数 `turn`
   * 抛 `invalid-input`，不静默接受。
   *
   * 失败语义：冷却只是召回降噪，写失败不应让调用方的记忆写入失败（调用方降级）。
   * 旧 fake 存储可以不实现；`PostgresStore` 实现。
   */
  markSessionCooldown?(sessionId: string, entityIds: readonly string[], turn: number): Promise<void>
  /**
   * 返回该会话内仍处于冷却窗的实体 id。
   *
   * 窗口语义：`recorded_turn > turn - turns and recorded_turn <= turn`。
   * `turns=3` 时 turn 1 写入的实体在 turn 1/2/3 命中、turn 4 解冻；`turns<=0` 表示
   * 关闭（返回空数组）。查询只命中传入的 `sessionId`：不同会话与子代理会话互不影响；
   * `recorded_turn > turn` 的旧轮次行按陈旧数据处理（不冷却），避免轮次回退造成永久冷却。
   *
   * 默认 `turns` 取插件配置 `recallCooldownTurns`（默认 3，可由
   * `OMB_RECALL_COOLDOWN_TURNS` 覆盖；0 关闭），由组合根传给本方法。
   */
  cooldownEntityIds?(sessionId: string, turn: number, turns: number): Promise<readonly string[]>
  /**
   * 清空该会话的全部冷却行（compaction / 会话换代后立即解冻）。
   * 只影响传入的 `sessionId`；幂等，空会话 id 是 no-op。
   */
  clearSessionCooldown?(sessionId: string): Promise<void>
  /** 记录一次 T0 常驻构建（预算、段落、裁剪），不参与 adopted 统计。 */
  recordResidentTrace(trace: ResidentTraceInput): Promise<void>
  /**
   * 记录一次真实注入的 receipt（T0/T1/T2）：receipt 的 kept/quarantined/dropped 是
   * Retrieved 与后续 Reference/Utilization/Validation 的唯一来源。
   *
   * 返回本次输入里 disposition='kept' 的命中（已带标题），调用方据此登记 Exposure
   * 与引用候选；quarantined/dropped 永不登记。同 traceId 重复写入按主键幂等合并。
   */
  recordAdoptionReceipt(input: AdoptionReceiptInput): Promise<readonly AdoptionReceiptHit[]>
  /** 检索命中即记一次访问；旧 fake 可不实现。`timeoutMs` 同上，适配器尽力做服务端取消。 */
  markAccessed?(ids: readonly string[], timeoutMs?: number): Promise<void>
  /** 按静态属性值查活跃实体；后台收敛（goalId/taskId/自动分组键）使用。 */
  findByAttribute?(name: string, value: JsonValue, kind?: EntityKind, projectKey?: string): Promise<string | undefined>
  /**
   * 记录一次曝光：必须已有该实体在本 session 的 kept receipt（否则忽略，伪造
   * recall_event 不会创建机会）。同一 `(entityId, sessionId, taskId)` 只创建一个
   * 使用机会；同一 receipt 对同一实体只登记一次，不同 receipt 只增加 exposures。
   */
  recordExposure(input: UsageExposureInput): Promise<void>
  /**
   * 记录一条引用/使用/验证/证伪证据。同样必须已有 kept receipt；机会级状态只升级
   * 一次，指标按机会计数，因此同一任务里多次引用/验证不会重复累计成功次数。
   */
  recordUsage(level: UsageEvidenceLevel, input: UsageEvidenceInput): Promise<void>
  /**
   * 旧口径：字符串命中直接记 adopted。仅为历史调用方/数据播种保留，
   * 插件采用链不再调用；重排与遗忘也不读它。
   */
  markAdopted(traceId: string, entityId: string, kind: string): Promise<void>
  listAudit(limit: number, targetId?: string): Promise<AuditRecord[]>
  /**
   * 追加一条运维审计（自动刷新/遗忘的 skipped/conflict）。不改业务行、不 bump revision；
   * 可选：内存 fake 或只读场景可以不实现，调用方必须允许“审计降级但业务不失败”。
   */
  recordAudit?(entry: AuditEntry): Promise<number>
  /**
   * 回滚单条审计。`authorization.tenant` 提供时按审计 target_ids 的实体作用域
   * 做越权校验（项目外/无法证明归属一律拒绝）；缺省保持旧调用语义。
   */
  rollback(auditId: number, actor: string, authorization?: AuditAuthorization): Promise<RollbackResult>
  recordArtifact(input: ArtifactInput): Promise<void>
  listArtifacts(limit: number, options?: { readonly id?: string }): Promise<ArtifactRecord[]>
  markArtifactProcessed(id: string): Promise<void>
  /**
   * 登记项目身份映射（旧 fake 可不实现）。每个 workspace 一行：legacy_keys 取并集，
   * 让迁移前的旧 projectKey（路径）仍能被新 projectId 命中。
   */
  recordProjectIdentity?(identity: ProjectIdentity): Promise<void>
  /**
   * 按 projectId 取最近工作区的路径锚点。`projectId` 不是路径，动态文件属性的
   * path-guard 需要它（后台 refresh 没有调用方传入 projectRoot）。旧 fake 可不实现。
   */
  projectRootOf?(projectId: string): Promise<string | undefined>
  stats(): Promise<StoreStats>
}
