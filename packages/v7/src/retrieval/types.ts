import type { Category, EntityKind, Scope, StateStatus } from '../domain/entity.js'
import type { ChainSheet } from '../domain/chain.js'
import type { OmbErrorCode } from '../domain/errors.js'
import type { JsonValue } from '../domain/json.js'
import type { ManualGate } from './manual.js'
import type { EntityLifecycle } from '../domain/lifecycle.js'
import type {
  EXPANSION_MODES,
  RECALL_CHANNELS,
  RECALL_SCENARIOS,
  STAGE_ONE_CHANNELS,
} from './constants.js'

export type StageOneChannel = (typeof STAGE_ONE_CHANNELS)[number]
export type RecallChannel = (typeof RECALL_CHANNELS)[number]
export type RecallScenario = (typeof RECALL_SCENARIOS)[number]
export type ExpansionMode = (typeof EXPANSION_MODES)[number]

export interface TimeWindow {
  readonly from: string
  readonly to: string
}

/**
 * T1 事件召回的**聚焦查询**：由宿主（hooks）把一步里的不同信号分开传入，
 * 不再拼成一个「最近两轮 + 工具输出 + 标识符」的大 blob。
 *
 * 编译器据此生成不同查询：
 * - 全文/触发更信 `error`/`tool`（错误码、路径、标识符是精确信号）；
 * - 向量只吃 `intent`/`context`（自然语言语义），不把工具输出与路径混进语义查询；
 * - `intent` 还决定时间窗解析（“昨天/最近 3 天”等词通常出现在用户请求里）。
 *
 * 所有字段可选且会去空白/截断；全部缺省时回退到 `RecallRequest.query`，
 * 旧调用方（T2 工具、T0、测试）不需要改。
 */
export interface RecallQueryFocus {
  /** 用户当前请求/意图（自然语言）。 */
  readonly intent?: string
  /** 当前工具的错误文本或失败输出（错误码/路径/堆栈首行）。 */
  readonly error?: string
  /** 当前工具名与参数（路径、标识符），只在没有错误文本时作为全文聚焦的补充。 */
  readonly tool?: string
  /** 短上下文（例如上一条用户消息）；只在 intent 缺省时兜底语义查询，不拼进全文查询。 */
  readonly context?: string
}

export interface RecallRequest {
  readonly query: string
  /**
   * 聚焦查询（T1 用）。提供后 fulltext/vector/trigger/single_char 各自使用
   * 不同聚焦文本；不提供时全部退回 `query`（旧调用方语义不变）。
   */
  readonly focus?: RecallQueryFocus
  readonly scenario?: RecallScenario
  /** 缺省 'both'：链接与思维链成员都做图扩展；显式 `channels` 时缺省 'none'。 */
  readonly expand?: ExpansionMode
  /**
   * 只跑这些阶段一通道（T0 状态看板用它避免为几条状态跑完整六通道）。
   *
   * 显式给出时：计划里的 `providers.enabled` 只点亮这些通道，图扩展不执行；
   * 空数组非法。缺省跑全部六通道，按 `expand` 决定阶段二。
   */
  readonly channels?: readonly StageOneChannel[]
  readonly scope?: 'global' | 'project'
  readonly projectKey?: string
  /** 本地项目根只用于在严格切面提取前剔除项目路径，不替代作用域键。 */
  readonly projectRoot?: string
  readonly kind?: EntityKind
  readonly category?: Category
  readonly status?: readonly StateStatus[]
  readonly includeArchived?: boolean
  readonly includeHistory?: boolean
  /**
   * 历史检索：默认 false（只返回 lifecycle=active）。打开后 superseded/retracted 条目可被召回，
   * 但它们只是历史证据，不能当作当前有效；归档仍由 `includeArchived` 单独控制。
   */
  readonly includeSuperseded?: boolean
  /**
   * 严格自动召回：T1 自动注入必须是 `true`，T2 手动检索保持宽松（缺省 `false`）。
   *
   * 打开后，候选除了要过原始分/绝对/共识门控，还必须在本步聚焦文本的多个
   * **切面**上同时命中（见 `retrieval/strict.ts`）：项目名本身不构成切面，
   * 只有锚点（路径/错误码/版本/commit/ID/引号短语）或 ≥3 个内容切面才算证据。
   * 显式 `channels` 的结构查询（T0 状态看板）不套语义严格门，计划里会记录原因。
   */
  readonly strict?: boolean
  /** T2 在截断、审计和访问计数之前执行的手动门控。 */
  readonly manualGate?: ManualGate
  readonly limit?: number
  readonly hops?: 1 | 2
  /** 显式时间窗；缺省时按场景的 timeWindowDays 从 now 回推。 */
  readonly timeWindow?: TimeWindow
  /**
   * 查询日历日使用的 IANA 时区（如 `Asia/Shanghai`）；缺省用检索配置的 `timezone`。
   * 只影响「今天/昨天/前天」这类**日历日**解析，不影响其余相对时间（最近 N 天）。
   */
  readonly timezone?: string
  /** 注入时钟（ISO 8601）；不传用 Clock 端口。 */
  readonly now?: string
  readonly traceId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly trigger?: string
  /** 候选审计是否标记为已注入；T0/T1 延迟投递为 false，T2 工具结果为 true。 */
  readonly injected?: boolean
}

export type ChannelStatus = 'ok' | 'empty' | 'skipped' | 'failed' | 'unavailable'

export interface ChannelReport {
  readonly channel: StageOneChannel
  readonly status: ChannelStatus
  readonly hitCount: number
  readonly reason?: string
}

export interface ChannelError {
  readonly channel: RecallChannel
  readonly code: OmbErrorCode
  readonly message: string
  readonly retryable: boolean
}

export type EmptyReasonCode =
  | 'empty-query'
  | 'no-stage-one-hits'
  | 'all-channels-failed'
  | 'below-threshold'
  | 'no-absolute-evidence'
  | 'weak-relevance'
  | 'insufficient-aspect-coverage'
  | 'filtered-out'
  | 'summaries-failed'
  | 'deadline'

export interface EmptyReason {
  readonly code: EmptyReasonCode
  readonly message: string
  readonly details?: JsonValue
}

/**
 * 严格自动召回的切面证据：为什么这条命中被保留（`hit`）或淘汰（`missing`）。
 * 只在 `strict` 请求里出现；宽松检索不产生这个字段。
 */
export interface AspectEvidence {
  /** 命中的切面标签（`anchor:path:...` / `content:content:...`）。 */
  readonly hit: readonly string[]
  /** 未命中的切面标签。 */
  readonly missing: readonly string[]
  /** 本条需要的命中数。 */
  readonly required: number
}

export interface RecallHit {
  readonly passageOffset?: number
  readonly previousStatus?: StateStatus
  readonly childCount?: number
  readonly entityId: string
  readonly kind: EntityKind
  readonly title?: string
  readonly snippet: string
  readonly category?: Category
  readonly status?: StateStatus
  readonly scope: Scope
  /** 实体写入者来源；T1 用它计算信任，不再一律按 model=0.80。 */
  readonly origin?: string
  readonly updatedAt: string
  /** 实体事件时间（状态机等）；T0 任务筛选用它判断“最近状态”，缺省用 updatedAt。 */
  readonly eventTime?: string
  /** 状态机/聚合键（`attrs.taskId` 或 `attrs.goalId`）；T0 据此排除其它任务的旧状态。 */
  readonly taskId?: string
  /** 内容真值状态：active 之外的命中只在历史检索里出现，必须标明「不是当前有效」。 */
  readonly lifecycle: EntityLifecycle
  /** 被取代的时间与取代者（历史条目标记）。 */
  readonly supersededAt?: string
  readonly supersededBy?: string
  /** 被证伪时间（历史条目标记）。 */
  readonly retractedAt?: string
  /** 有效期窗口；`validTo` 缺省表示仍在生效。 */
  readonly validFrom?: string
  readonly validTo?: string
  /** 最终分：融合分 × 重排先验（先验乘数限制在 [0.5, 1.5]）。 */
  readonly score: number
  /** RRF 融合分（门控用），便于审计「为什么这条排在这里」。 */
  readonly fusedScore: number
  readonly why: readonly string[]
  readonly channels: readonly RecallChannel[]
  readonly rawScores: Readonly<Partial<Record<RecallChannel, number>>>
  /** 命中思维链成员/组时带出的同组标题（组标题在前，其它成员标题随后，不含自身）。 */
  readonly chainSiblings: readonly string[]
  /** 该命中实际属于哪些思维链（多父/嵌套时可能多条）；用于“单独召回成员时标注所属链”。 */
  readonly chainMemberships?: readonly { readonly id: string; readonly title?: string }[]
  /** chain 的多属性 Sheet 预览（每个非保留属性是一张表）。 */
  readonly sheets?: readonly ChainSheet[]
  readonly historyCount: number
  /** 这条命中是否由图扩展带到结果里（阶段一直接命中为缺省）。 */
  readonly expanded?: boolean
  /** 扩展结果只继承该实体的证据，不得借用其它强命中。 */
  readonly expansionSeedId?: string
  /** 严格自动召回的切面证据；宽松检索缺省。 */
  readonly aspects?: AspectEvidence
}

export interface ExpansionStats {
  /** 去重后的种子实体数（每通道前 seedLimit 的并集）。 */
  readonly seeds: number
  /** 图扩展返回的候选数（含已在阶段一出现的实体）。 */
  readonly expanded: number
  /** 命中的思维链组数。 */
  readonly chains: number
}

export interface RecallResult {
  readonly traceId: string
  readonly configVersion: string
  readonly scenario: RecallScenario
  readonly query: string
  readonly hits: readonly RecallHit[]
  readonly emptyReason?: EmptyReason
  readonly channelErrors: readonly ChannelError[]
  readonly channels: readonly ChannelReport[]
  readonly expansion: ExpansionStats
  readonly warnings: readonly string[]
  /** 本机耗时；仅用于基准与诊断，不参与排序。 */
  readonly timings?: {
    readonly stageOneMs: number
    /** 后处理（摘要/富化/审计/访问计数）耗时；超预算时这些步骤被跳过或取消。 */
    readonly postMs?: number
    readonly totalMs: number
  }
}
