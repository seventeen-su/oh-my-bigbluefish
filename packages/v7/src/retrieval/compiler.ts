import type { Category, EntityKind, StateStatus } from '../domain/entity.js'
import { fail, invalid } from '../domain/errors.js'
import { extractQuerySignals, normalizeText, tokenize } from '../domain/text.js'
import type { AbsoluteGate, FusionGate, RetrievalConfig, ScenarioConfig, StrictRecallConfig } from './config.js'
import { RECALL_SCENARIOS, STAGE_ONE_CHANNELS } from './constants.js'
import {
  FACET_KINDS,
  FACET_SOURCES,
  extractRecallFacets,
  requiredFacetHits,
  strictSource,
  type RecallFacet,
} from './strict.js'
import { isValidTimeZone, localDayStartDaysAgo } from './timezone.js'
import type { ExpansionMode, RecallRequest, RecallScenario, StageOneChannel, TimeWindow } from './types.js'

/**
 * QueryCompiler：把一次召回请求编译成**可序列化的检索计划**。
 *
 * 设计约束（ADR-0009 / ARCHITECTURE-PLAN §4.5）：
 * - 纯函数：不读时钟、不连 store、不碰 `process`；`now` 与执行锚点都由调用方传入。
 * - 计划是数据：只有 JSON 可表达的字段，没有函数/连接/类实例；`JSON.parse(JSON.stringify(plan))` 后仍可执行。
 * - 稳定哈希：内容哈希覆盖除 `hash` 之外的全部字段，运行日志/基准报告可以用它对齐「同一份计划」。
 * - 配置版本：`configVersion` 记录编译时权重/门控版本；重放时引擎发现版本漂移会写 warning，不静默换口径。
 *
 * 时间有两层，不能混：
 * - `time.now` 是**查询时间锚点**（“昨天/最近 N 天”与场景默认回看窗按它算），可以来自请求里的 `now`；
 * - `deadline` 是**执行预算**，锚点是宿主墙钟（`executionAnchorMs`），与查询语义时间无关；
 *   否则回放一份历史计划会因为 `now` 在过去的语义时间而立刻超时。
 *
 * 日历日第三层：`time.timezone` 是 IANA 时区，决定「今天/昨天/前天」落在哪一天。
 * 它必须是显式参数（请求 > 编译上下文 > 配置），绝不隐式读 Node 本地时区。
 */

/**
 * 计划 schema 版本；字段不兼容变更必须升版本，`parseRetrievalPlan` 会拒绝旧版本。
 *
 * v4 新增 `strict` 切面块：v3 计划没有切面，重放时若按当前语义「猜」成严格
 * 或宽松都会静默改变召回口径，所以 `parseRetrievalPlan` 对 v3 直接拒绝（见 `LEGACY_PLAN_SCHEMAS`）。
 */
export const PLAN_SCHEMA = 'omb.retrieval-plan/4'

/** 兼容识别用：这些旧 schema 的计划会被明确拒绝，而不是按新语义执行。 */
export const LEGACY_PLAN_SCHEMAS = ['omb.retrieval-plan/3'] as const

/**
 * 整条召回管线的总预算（ms）：阶段一/图扩展 + 摘要/富化/事件写入都要在这个预算内。
 * 缺省对齐宿主 pre-step 的 1.5s 上限（T1 的 withTimeout 也按它）。
 */
export const DEFAULT_RECALL_BUDGET_MS = 1500

/**
 * 从总预算里预留的后处理预算（ms）：检索一结束就只剩这块时间给 summaries /
 * priorFeatures / recall_event / markAccessed。取 300ms 是给 2 条批量 SQL + 1~2 条
 * 审计写入留余量；实际剩余时间少于此值时后处理步骤会被跳过（不会启动再等）。
 */
export const DEFAULT_POST_PROCESS_RESERVE_MS = 300

/** 阶段一 + 图扩展的缺省预算（总预算 − 后处理保留）。 */
export const DEFAULT_RETRIEVAL_BUDGET_MS = DEFAULT_RECALL_BUDGET_MS - DEFAULT_POST_PROCESS_RESERVE_MS

/** 阶段一 + 阶段二扩展的总预算（ms）；旧名保留，值已改为「总预算减去后处理保留」。 */
export const DEFAULT_STAGE_ONE_BUDGET_MS = DEFAULT_RETRIEVAL_BUDGET_MS

/** 单个 provider 的超时（ms）；实际生效值 = min(本值, 计划剩余预算)。 */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 1000

/** 进入全文查询的加权词上限；与 PostgreSQL fulltext 的 OR 词上限（48）保持一致。 */
export const DEFAULT_QUERY_TERM_BUDGET = 48

/** 八个 provider 的名称（阶段一六通道 + 阶段二 links/expand）。计划按这个顺序落盘。 */
export const PROVIDER_CHANNELS = [...STAGE_ONE_CHANNELS, 'links', 'expand'] as const
export type ProviderChannel = (typeof PROVIDER_CHANNELS)[number]

/*
 * 计划字段类型故意不导出：调用方只需要 `RetrievalPlan` 这一个数据契约，
 * 内部形状（filters/time/terms/providers/...）由编译函数与 provider 共同消费，
 * 不额外扩大检索模块的公共面（架构检查上限 15 个导出）。
 */

interface PlanQuerySignals {
  readonly paths: readonly string[]
  readonly identifiers: readonly string[]
  readonly errorCodes: readonly string[]
}

/**
 * 聚焦查询的落盘形状：不同通道用不同文本，审计时能直接看到「这次到底拿什么去查」。
 *
 * - `fulltext`：精确诊断文本（error/tool）+ 用户意图，词表从它编译；
 * - `vector`：只吃用户意图/短上下文（自然语言语义）；
 * - `singleChar`：语义聚焦文本（很短时才触发单字回退）；
 * - `trigger`：与全文同一份聚焦文本（正则触发只在这个文本上匹配）。
 */
interface PlanQueries {
  readonly fulltext: string
  readonly vector: string
  readonly singleChar: string
  readonly trigger: string
}

/** 单个聚焦片段的上限：工具输出可能很长，但查询编译只需要有界词表。 */
const FOCUS_PART_MAX = 1200
/** 全文聚焦文本的总上限；超过部分靠词表预算（48 词）裁剪。 */
const FOCUS_TOTAL_MAX = 2400
/** 合并多段文本的 signals 上限（单段 extractQuerySignals 自带更小的段内上限）。 */
const MERGED_PATH_MAX = 12
const MERGED_ERROR_CODE_MAX = 12
const MERGED_IDENTIFIER_MAX = 24

/** 查询词的权重来源；provider 只按顺序消费 term，权重用于裁剪与审计。 */
type WeightedTermKind = 'signal' | 'path' | 'phrase' | 'term'

interface WeightedTerm {
  readonly term: string
  readonly weight: number
  readonly kind: WeightedTermKind
}

interface PlanFilters {
  readonly scope?: 'global' | 'project'
  readonly projectKey?: string
  readonly kind?: EntityKind
  readonly category?: Category
  readonly status?: readonly StateStatus[]
  readonly includeArchived: boolean
  readonly includeHistory: boolean
  /** 历史检索开关：false 时只允许 lifecycle=active（默认）。 */
  readonly includeSuperseded: boolean
}

interface PlanTime {
  /** 查询时间锚点（ISO 8601）；时间通道与重排衰减都按它算。 */
  readonly now: string
  /** 日历日解析使用的 IANA 时区；计划显式记录，重放不依赖编译机本地时区。 */
  readonly timezone: string
  /** time 通道的回看窗：显式 > 查询相对时间 > 场景默认。 */
  readonly lookback: TimeWindow
  /** 显式且合法的请求时间窗；只有它会收窄最终候选。 */
  readonly explicit?: TimeWindow
  /**
   * 回看窗由**查询里的相对时间词**推出（今天/昨天/最近 N 天）：这类纯时间查询
   * 允许 time 通道提供结构绝对证据（"昨天做了什么"不能因为没有内容词而永远空）。
   */
  readonly queryDerived: boolean
  /** 请求里给了非法 timeWindow 时的回退原因；序列化在计划里，重放也能解释。 */
  readonly fallbackReason?: string
}

interface PlanProviderConfig {
  readonly channel: ProviderChannel
  readonly enabled: boolean
  /** 该 provider 单次查询的候选上限（传给 store 的 limit）。 */
  readonly limit: number
  /** 该 provider 的超时（ms），运行时再与计划剩余预算取小。 */
  readonly timeoutMs: number
}

interface PlanBudget {
  /** 进入全文查询的加权词上限。 */
  readonly terms: number
  /** 每个 provider 的候选上限。 */
  readonly candidates: number
  /** 每通道进入阶段二图扩展的种子数。 */
  readonly seeds: number
  /** 最多解析多少个思维链组。 */
  readonly chainGroups: number
}

interface PlanThresholds {
  /** 查询归一化长度 ≤ 该值才允许单字回退。 */
  readonly singleCharMaxQueryLength: number
  /** 融合分绝对健全性下限（RRF 分未校准，不承担相关性过滤职责）。 */
  readonly fusedFloor: number
  /** 本次计划生效的融合层相对/一致性门控快照（含场景校准）。 */
  readonly fusionGate: FusionGate
  /** 本次计划生效的绝对相关性门控快照；`null` = 显式关闭（结构查询/单测隔离）。 */
  readonly absoluteGate: AbsoluteGate | null
}

interface PlanDeadline {
  /** 编译锚点 + 总预算；绝对时刻，用于审计与队列超时。 */
  readonly atMs: number
  /** 整条召回管线的总预算（ms），含后处理。 */
  readonly ms: number
  /** 阶段一 + 图扩展的预算（ms）；`ms - retrievalMs` 留给后处理。 */
  readonly retrievalMs: number
}

/** 严格门控没有生效的原因：请求没开（T2/manual），或显式通道结构查询（T0）。 */
export type PlanStrictReason = 'request-not-strict' | 'structural-channels'

/**
 * 计划里的严格自动召回快照。
 *
 * - `facets` 是编译期从本步聚焦文本提取的可审计切面；`required` 由它算出，
 *   重放时用计划里的值，不受当前配置影响；
 * - `settings` 是阈值快照（bigram 覆盖率等），与门控阈值同口径；
 * - `enabled=false` 时 `reason` 说明为什么没套语义严格门（没开 / 结构查询），
 *   不会静默改变语义。
 */
export interface PlanStrict {
  readonly enabled: boolean
  readonly reason?: PlanStrictReason
  readonly facets: readonly RecallFacet[]
  readonly required: number
  /** 并列意图独立满足门槛，不跨句凑数；旧计划缺省为单组。 */
  readonly alternatives?: readonly { readonly facets: readonly RecallFacet[]; readonly required: number }[]
  readonly settings: StrictRecallConfig
  /** 被识别为项目名并从切面里剔除的 token（审计：项目名不是相关性证据）。 */
  readonly projectTokens: readonly string[]
  /** 被停用词/泛词/长度规则丢弃的候选片段（有界，审计用）。 */
  readonly dropped: readonly string[]
}

export interface RetrievalPlan {
  readonly schema: string
  readonly configVersion: string
  readonly scenario: RecallScenario
  readonly query: string
  /** 聚焦查询快照；旧请求的四个字段都等于 `query`。 */
  readonly queries: PlanQueries
  readonly normalizedQuery: string
  readonly expand: ExpansionMode
  readonly hops: 1 | 2
  /** 显式通道限定（T0 看板）：结构查询不要求语义绝对证据，也跳过图扩展。 */
  readonly channels?: readonly StageOneChannel[]
  readonly filters: PlanFilters
  readonly time: PlanTime
  readonly signals: PlanQuerySignals
  readonly terms: readonly WeightedTerm[]
  readonly phrases: readonly string[]
  readonly providers: readonly PlanProviderConfig[]
  readonly limit: number
  readonly budget: PlanBudget
  readonly thresholds: PlanThresholds
  /** 严格自动召回切面快照；T1 注入为 enabled，T2/T0 为 disabled+reason。 */
  readonly strict: PlanStrict
  readonly manualGate?: RecallRequest['manualGate']
  readonly deadline: PlanDeadline
  /** 计划内容哈希（不含本字段）；`parseRetrievalPlan` 会重算校验。 */
  readonly hash: string
}

export interface PlanCompileContext {
  readonly config: RetrievalConfig
  /** 查询时间锚点（ISO 8601）。 */
  readonly now: string
  /** 执行锚点（ms，宿主墙钟）；deadline 从这里 + 预算。 */
  readonly executionAnchorMs: number
  /** 日历日时区（IANA）；请求里的 `timezone` 优先，其次这里，最后用配置的 `timezone`。 */
  readonly timezone?: string
  /** 整条召回管线预算（ms）；缺省 DEFAULT_RECALL_BUDGET_MS。 */
  readonly totalBudgetMs?: number
  /** 后处理保留预算（ms）；缺省 DEFAULT_POST_PROCESS_RESERVE_MS，且 ≤ 总预算−1。 */
  readonly postReserveMs?: number
  /** 阶段一 + 图扩展预算；缺省 = 总预算 − 后处理保留。 */
  readonly retrievalBudgetMs?: number
  /** 旧名兼容：等同 retrievalBudgetMs（调用方仍按「阶段一预算」理解）。 */
  readonly budgetMs?: number
  readonly providerTimeoutMs?: number
  readonly termBudget?: number
}

type PlanBody = Omit<RetrievalPlan, 'hash'>

const DAY_MS = 86_400_000
const CJK_CHAR = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,20}/gu
const QUOTED = /"([^"]{2,40})"|“([^”]{2,40})”|'([^']{2,40})'/gu
const MAX_PHRASES = 8
const INVALID_WINDOW_REASON = 'timeWindow 不是合法且 from<=to 的 ISO 时间，已回退到场景默认时间窗'

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (value.length === 0 || seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

/**
 * 从查询里解析显式相对时间（今天/昨天/前天/上周/最近 N 天周月/N 天前）。
 * 只做确定性匹配，不猜「上次/之前」——那是调用方切到 `last-time` 场景的事。
 *
 * 「今天/昨天/前天」是**当地日历日**：按 `timeZone` 求当地零点，不用 UTC 日历日，
 * 也不用 `now - 24h`（DST 日不是 24 小时）。「最近 N 天/上周」是时长语义，保持锚点回退。
 */
function queryTimeWindow(query: string, nowIso: string, timeZone: string): TimeWindow | undefined {
  const anchor = Date.parse(nowIso)
  if (!Number.isFinite(anchor)) return undefined
  const to = new Date(anchor).toISOString()
  const dayStart = (daysAgo: number): string => new Date(localDayStartDaysAgo(timeZone, anchor, daysAgo)).toISOString()
  if (/昨天/.test(query)) return { from: dayStart(1), to }
  if (/前天/.test(query)) return { from: dayStart(2), to }
  if (/今天/.test(query)) return { from: dayStart(0), to }
  if (/上周|过去一周|最近一周/.test(query)) return { from: new Date(anchor - 7 * DAY_MS).toISOString(), to }
  const relative = /最近\s*(\d{1,3})\s*(天|日|周|个?月)/.exec(query) ?? /(\d{1,3})\s*(天|日|周|个?月)(?:前|内)/.exec(query)
  if (relative !== null) {
    const count = Number(relative[1])
    const unit = relative[2] ?? '天'
    if (!Number.isFinite(count) || count <= 0) return undefined
    const days = unit.includes('周') ? count * 7 : unit.includes('月') ? count * 30 : count
    return { from: new Date(anchor - Math.min(days, 365) * DAY_MS).toISOString(), to }
  }
  return undefined
}

function validTimeWindow(window: TimeWindow | undefined): TimeWindow | undefined {
  if (window === undefined) return undefined
  const from = Date.parse(window.from)
  const to = Date.parse(window.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return undefined
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/** 时区解析顺序：请求 > 编译上下文 > 配置；非法值直接拒绝，不静默换成 UTC。 */
function resolveTimeZone(request: RecallRequest, context: PlanCompileContext): string {
  const requested = request.timezone ?? context.timezone ?? context.config.timezone
  if (!isValidTimeZone(requested)) {
    fail(invalid(`时区必须是可解析的 IANA 名称（如 Asia/Shanghai），实际：${String(requested)}`))
  }
  return requested
}

function compileTime(
  request: RecallRequest,
  scenario: ScenarioConfig,
  anchorMs: number,
  timeZone: string,
  semanticQuery: string,
): PlanTime {
  const now = new Date(anchorMs).toISOString()
  const explicit = validTimeWindow(request.timeWindow)
  if (explicit !== undefined) return { now, timezone: timeZone, lookback: explicit, explicit, queryDerived: false }
  const fallback = request.timeWindow === undefined ? {} : { fallbackReason: INVALID_WINDOW_REASON }
  const queryWindow = queryTimeWindow(semanticQuery, now, timeZone)
  if (queryWindow !== undefined) {
    return { now, timezone: timeZone, lookback: queryWindow, queryDerived: true, ...fallback }
  }
  return {
    now,
    timezone: timeZone,
    lookback: { from: new Date(anchorMs - scenario.timeWindowDays * DAY_MS).toISOString(), to: now },
    queryDerived: false,
    ...fallback,
  }
}

/** 单个聚焦片段：压成一行、去空白、限长；空串视为缺省。 */
function cleanFocusPart(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  return text.length <= FOCUS_PART_MAX ? text : text.slice(0, FOCUS_PART_MAX)
}

/** 按顺序拼接去重片段，总长有界；没有片段时返回空串（调用方再回退 query）。 */
function joinFocusParts(parts: readonly (string | undefined)[]): string {
  const seen = new Set<string>()
  const kept: string[] = []
  let length = 0
  for (const part of parts) {
    if (part === undefined || seen.has(part)) continue
    seen.add(part)
    if (length + part.length > FOCUS_TOTAL_MAX && kept.length > 0) break
    kept.push(part)
    length += part.length + 1
  }
  return kept.join('\n').slice(0, FOCUS_TOTAL_MAX).trim()
}

/**
 * 聚焦查询编译：同一份 focus 生成四种用途的文本（见 PlanQueries）。
 *
 * 关键取舍：
 * - 全文可以同时吃 error/tool/intent（都是这一步的聚焦片段），但**不含** context；
 * - 向量只吃 intent/context：工具输出、路径、错误码是精确信号，不是语义；
 * - trigger 正则与全文同源；字面 key 由合并 signals 单独提供。
 */
function compileQueries(request: RecallRequest): PlanQueries {
  const focus = request.focus
  if (focus === undefined) {
    return { fulltext: request.query, vector: request.query, singleChar: request.query, trigger: request.query }
  }
  const intent = cleanFocusPart(focus.intent)
  const error = cleanFocusPart(focus.error)
  const tool = cleanFocusPart(focus.tool)
  const context = cleanFocusPart(focus.context)
  const fulltext = joinFocusParts([error, tool, intent]) || request.query
  const vector = joinFocusParts([intent, context]) || error || tool || request.query
  const singleChar = intent ?? context ?? request.query
  return { fulltext, vector, singleChar, trigger: fulltext }
}

/** 语义查询（时间窗解析/单字回退）：用户意图优先，其次短上下文，最后才用整段 query。 */
function semanticQueryOf(request: RecallRequest, queries: PlanQueries): string {
  const focus = request.focus
  if (focus === undefined) return queries.vector
  return joinFocusParts([cleanFocusPart(focus.intent), cleanFocusPart(focus.context)]) || queries.vector
}

/**
 * signals（路径/错误码/标识符）从**所有聚焦片段**合并：错误文本与工具参数里的精确信号
 * 不该被丢弃，但也不能让一个长工具输出挤掉用户请求里的信号。顺序：错误 → 工具 → 意图 →
 * 上下文，各段内部保持原顺序，跨段去重后有界；focus 全空时才回退到旧 `query`。
 */
function compileSignals(request: RecallRequest): PlanQuerySignals {
  const parts = request.focus === undefined
    ? [request.query]
    : [
        request.focus.error,
        request.focus.tool,
        request.focus.intent,
        request.focus.context,
      ].filter((part): part is string => part !== undefined && part.trim().length > 0)
  const effectiveParts = parts.length > 0 ? parts : [request.query]
  const paths: string[] = []
  const identifiers: string[] = []
  const errorCodes: string[] = []
  for (const part of effectiveParts) {
    const signals = extractQuerySignals(part)
    paths.push(...signals.paths)
    identifiers.push(...signals.identifiers)
    errorCodes.push(...signals.errorCodes)
  }
  return {
    paths: uniqueStrings(paths).slice(0, MERGED_PATH_MAX),
    identifiers: uniqueStrings(identifiers).slice(0, MERGED_IDENTIFIER_MAX),
    errorCodes: uniqueStrings(errorCodes).slice(0, MERGED_ERROR_CODE_MAX),
  }
}

/** 引号片段与连续 CJK 片段：给短语内词更高权重，保留“这几个字挨在一起”的意图。 */
function extractPhrases(query: string): string[] {
  const found: string[] = []
  for (const match of query.matchAll(QUOTED)) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value !== undefined) found.push(value)
  }
  for (const match of normalizeText(query).matchAll(CJK_RUN)) found.push(match[0])
  return uniqueStrings(found).slice(0, MAX_PHRASES)
}

interface RankedTerm extends WeightedTerm {
  readonly index: number
}

/**
 * 加权词表：信号（路径/错误码/标识符）> 路径片段/短语 > 普通词 > CJK 单字。
 * 超过预算时按权重、词长、原顺序裁剪，保证同一查询永远得到同一份词表。
 */
function compileTerms(query: string, signals: PlanQuerySignals, phrases: readonly string[], budget: number, strict: PlanStrict): WeightedTerm[] {
  const tokens = tokenize(query)
  const signalTokens = new Set<string>()
  for (const value of [...signals.errorCodes, ...signals.identifiers]) {
    for (const token of tokenize(value)) signalTokens.add(token)
  }
  const pathTokens = new Set<string>()
  for (const path of signals.paths) {
    for (const token of tokenize(path)) pathTokens.add(token)
  }
  const phraseTokens = new Set<string>()
  for (const phrase of phrases) {
    for (const token of tokenize(phrase)) phraseTokens.add(token)
  }
  const ranked: RankedTerm[] = tokens.map((term, index) => {
    if (signalTokens.has(term)) return { term, weight: 1.5, kind: 'signal', index }
    if (pathTokens.has(term)) return { term, weight: 1.25, kind: 'path', index }
    if (phraseTokens.has(term)) return { term, weight: 1.25, kind: 'phrase', index }
    if (CJK_CHAR.test(term)) return { term, weight: 0.8, kind: 'term', index }
    return { term, weight: 1, kind: 'term', index }
  })
  ranked.sort((left, right) => right.weight - left.weight
    || right.term.length - left.term.length
    || left.index - right.index)
  const ordered = ranked.map(({ term, weight, kind }) => ({ term, weight, kind }))
  if (!strict.enabled || !strict.alternatives?.length) return ordered.slice(0, budget)

  // 多意图预留一半原预算轮流取具体切面词，剩余位置沿用原排序。后段可能已被全文
  // tokenize 上限截断，直接从计划切面切词；不为并列问题追加查询、扩大 48 词预算。
  const groups = [strict, ...strict.alternatives].map(group =>
    group.facets.flatMap(facet => tokenize(facet.text)).filter(term => !CJK_CHAR.test(term)))
  const selected = new Map<string, WeightedTerm>()
  const reserve = Math.min(budget, Math.max(groups.length, Math.floor(budget / 2)))
  const byTerm = new Map(ordered.map(item => [item.term, item]))
  const longest = Math.max(...groups.map(group => group.length))
  for (let offset = 0; offset < longest && selected.size < reserve; offset += 1) {
    for (const group of groups) {
      const term = group[offset]
      if (term !== undefined) selected.set(term, byTerm.get(term) ?? { term, kind: 'phrase', weight: 1.25 })
      if (selected.size >= reserve) break
    }
  }
  for (const item of ordered) {
    if (selected.size >= budget) break
    selected.set(item.term, item)
  }
  return [...selected.values()]
}

function compileFilters(request: RecallRequest): PlanFilters {
  return {
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(request.projectKey === undefined ? {} : { projectKey: request.projectKey }),
    ...(request.kind === undefined ? {} : { kind: request.kind }),
    ...(request.category === undefined ? {} : { category: request.category }),
    ...(request.status === undefined ? {} : { status: [...request.status] }),
    includeArchived: request.includeArchived === true,
    includeHistory: request.includeHistory === true,
    includeSuperseded: request.includeSuperseded === true,
  }
}

/**
 * 严格自动召回编译：只有请求显式 `strict: true` 才提取切面；显式 channels 的结构查询
 * （T0 状态看板）保留切面审计但 `enabled=false`，因为它问的不是语义相关。
 * 切面提取是纯函数，项目名/停用词在编译期就剔除，计划里能看到「拿什么去匹配」。
 */
function compileStrict(
  request: RecallRequest,
  channels: readonly StageOneChannel[] | undefined,
  config: RetrievalConfig,
): PlanStrict {
  const settings = config.strictRecall
  if (request.strict !== true) {
    return {
      enabled: false,
      reason: 'request-not-strict',
      facets: [],
      required: 0,
      settings,
      projectTokens: [],
      dropped: [],
    }
  }
  const { text, source } = strictSource(request)
  // 只拆显式并列意图，不拆逗号、错误堆栈或工具输出，也不增加 provider 调用。
  const parts = source === 'intent' || source === 'query'
    ? text.split(/[；;。！？!?\n]+|[，,]\s*(?=另外|其次|同时|还有)/u).filter(part => part.trim())
    : [text]
  const groups = (parts.length > 0 ? parts : [text]).slice(0, 3).map(part => {
    const extraction = extractRecallFacets({
      ...(source === 'query' ? {} : { focus: { [source]: part } }),
      query: part,
      ...(request.projectKey === undefined ? {} : { projectKey: request.projectKey }),
      ...(request.projectRoot === undefined ? {} : { projectRoot: request.projectRoot }),
      config: settings,
    })
    // 短错误码可单独召回；明确同时给出对象时，只有同码不足以证明是同一故障。
    const { facets } = extraction
    const explicitTarget = source === 'intent' || source === 'query' || facets.every(facet => facet.anchor)
    const required = facets.length === 2 && explicitTarget && facets.some(facet => facet.anchor)
      ? 2 : requiredFacetHits(facets.length, settings)
    return { ...extraction, required }
  })
  const viable = groups.filter(group => group.facets.some(facet => facet.anchor)
    || group.facets.length >= settings.minContentFacets)
  const primary = viable[0] ?? groups[0]!
  const alternatives = viable.slice(1).map(({ facets, required }) => ({ facets, required }))
  const enabled = channels === undefined
  return {
    enabled,
    ...(enabled ? {} : { reason: 'structural-channels' as const }),
    facets: primary.facets,
    required: primary.required,
    ...(alternatives.length === 0 ? {} : { alternatives }),
    settings,
    projectTokens: primary.projectTokens,
    dropped: groups.flatMap(group => group.dropped).slice(0, 24),
  }
}

function resolveChannels(channels: RecallRequest['channels']): readonly StageOneChannel[] | undefined {
  if (channels === undefined) return undefined
  if (channels.length === 0) fail(invalid('channels 不能是空数组'))
  const unique: StageOneChannel[] = []
  for (const channel of channels) {
    if (!(STAGE_ONE_CHANNELS as readonly string[]).includes(channel)) {
      fail(invalid(`channels 只允许阶段一通道（${STAGE_ONE_CHANNELS.join('/')}），实际：${String(channel)}`))
    }
    if (!unique.includes(channel)) unique.push(channel)
  }
  return unique
}

/**
 * provider 开关。显式限定通道时只点亮这些通道且不启用图扩展（T0 状态看板路径）；
 * 未限定时沿用 `expand` 的既有语义：links/expand 只在计划要求图扩展时启用。
 */
function compileProviders(
  config: RetrievalConfig,
  expand: ExpansionMode,
  timeoutMs: number,
  channels: readonly StageOneChannel[] | undefined,
): PlanProviderConfig[] {
  const narrowed = channels === undefined ? undefined : new Set(channels)
  return PROVIDER_CHANNELS.map(channel => ({
    channel,
    enabled: narrowed !== undefined
      ? narrowed.has(channel as StageOneChannel)
      : channel === 'links' || channel === 'expand' ? expand !== 'none' : true,
    limit: config.channelLimit,
    timeoutMs,
  }))
}

function resolveLimit(request: RecallRequest, config: RetrievalConfig): number {
  const requested = request.limit ?? config.defaultLimit
  if (!Number.isFinite(requested)) return config.defaultLimit
  return Math.max(1, Math.min(config.maxLimit, Math.floor(requested)))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalize(item))
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = source[key]
      if (item === undefined) continue
      result[key] = canonicalize(item)
    }
    return result
  }
  return value
}

/** 稳定序列化：对象键排序、丢弃 undefined，保证同一内容永远得到同一字符串。 */
function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

/** FNV-1a 64 位；纯字符串运算，不引入 node:crypto（retrieval 只依赖 domain+ports）。 */
function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function fingerprint(body: PlanBody): string {
  return fnv1a64(stableStringify(body))
}

/** 计划内容指纹：去掉 `hash` 后重算，供审计与稳定性测试使用。 */
export function planFingerprint(plan: RetrievalPlan): string {
  const { hash: _hash, ...rest } = plan
  return fingerprint(rest)
}

function requireFinite(value: number, label: string): number {
  if (!Number.isFinite(value)) fail(invalid(`${label} 必须是有限数字`))
  return value
}

/**
 * 编译入口。同一 `(request, config, now, executionAnchorMs, 预算)` 永远得到同一份计划（含同一 hash）。
 * 场景级门控校准在这里就解析进 `thresholds.fusionGate`，让计划本身说明「用哪套门控」。
 */
export function compileRetrievalPlan(request: RecallRequest, context: PlanCompileContext): RetrievalPlan {
  const anchorMs = Date.parse(context.now)
  if (!Number.isFinite(anchorMs)) fail(invalid(`now 必须是合法 ISO 时间，实际：${context.now}`))
  requireFinite(context.executionAnchorMs, 'executionAnchorMs')
  const scenarioName: RecallScenario = request.scenario ?? 'manual'
  const scenario = context.config.scenarios[scenarioName]
  if (scenario === undefined) fail(invalid(`未知召回场景：${scenarioName}`))
  const totalMs = Math.max(1, Math.floor(context.totalBudgetMs ?? DEFAULT_RECALL_BUDGET_MS))
  // 小预算下后处理保留也按比例缩小：否则 120ms 的总预算会被 300ms 的固定保留吃光，
  // 阶段一直接 0ms 可用、连“哪一步超时”都解释不了。
  const defaultReserve = Math.min(DEFAULT_POST_PROCESS_RESERVE_MS, Math.floor(totalMs / 4))
  const reserveCandidate = Math.floor(context.postReserveMs ?? defaultReserve)
  const postReserve = Math.min(Math.max(0, reserveCandidate), Math.max(0, totalMs - 1))
  const retrievalDefault = Math.max(1, totalMs - postReserve)
  const retrievalMs = Math.min(
    totalMs,
    Math.max(1, Math.floor(context.retrievalBudgetMs ?? context.budgetMs ?? retrievalDefault)),
  )
  const providerTimeoutMs = Math.max(1, Math.floor(context.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS))
  const termBudget = Math.max(1, Math.floor(context.termBudget ?? DEFAULT_QUERY_TERM_BUDGET))
  const channels = resolveChannels(request.channels)
  // T1 的候选生成和最终门控使用同一主来源。query 原文另存审计，不允许二次拼回。
  let focused = request
  if (request.strict === true && channels === undefined) {
    const { source, text } = strictSource(request)
    const query = text.slice(0, FOCUS_PART_MAX)
    focused = { ...request, query, focus: source === 'query' ? {} : { [source]: query } }
  }
  const queries = compileQueries(focused)
  const signals = compileSignals(focused)
  const phrases = extractPhrases(queries.fulltext)
  // 显式通道限定是“最小召回”语义：不跑图扩展，避免为 T0 状态再打一次 links/expand。
  const expand: ExpansionMode = channels === undefined ? (request.expand ?? 'both') : 'none'
  const timeZone = resolveTimeZone(request, context)
  const strict = compileStrict(focused, channels, context.config)

  const body: PlanBody = {
    schema: PLAN_SCHEMA,
    configVersion: context.config.version,
    scenario: scenarioName,
    query: request.query,
    queries,
    normalizedQuery: normalizeText(queries.fulltext),
    expand,
    hops: request.hops === 1 ? 1 : 2,
    ...(channels === undefined ? {} : { channels }),
    filters: compileFilters(request),
    time: compileTime(focused, scenario, anchorMs, timeZone, semanticQueryOf(focused, queries)),
    signals,
    phrases,
    terms: compileTerms(queries.fulltext, signals, phrases, termBudget, strict),
    providers: compileProviders(context.config, expand, providerTimeoutMs, channels),
    limit: resolveLimit(request, context.config),
    budget: {
      terms: termBudget,
      candidates: context.config.channelLimit,
      seeds: context.config.seedLimit,
      chainGroups: context.config.maxChainGroups,
    },
    thresholds: {
      singleCharMaxQueryLength: context.config.singleCharMaxQueryLength,
      fusedFloor: context.config.fusedFloor,
      fusionGate: scenario.gate ?? context.config.fusionGate,
      absoluteGate: context.config.absoluteGate,
    },
    strict,
    ...(request.manualGate === undefined ? {} : { manualGate: { ...request.manualGate } }),
    deadline: {
      atMs: Math.floor(context.executionAnchorMs) + totalMs,
      ms: totalMs,
      retrievalMs,
    },
  }
  return { ...body, hash: fingerprint(body) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 反序列化 + 校验。用于 `RecallEngine.recallFromPlan`：结构不对或 hash 不符就抛 invalid-input，
 * 不让被篡改/不兼容的计划静默执行（否则问题只会在召回质量上体现）。
 */
export function parseRetrievalPlan(value: unknown): RetrievalPlan {
  if (!isRecord(value)) fail(invalid('RetrievalPlan 必须是对象'))
  if (value.schema !== PLAN_SCHEMA) {
    // 旧 v3 计划没有 strict 切面块：按新语义执行会静默把 T1 严格召回退化成宽松召回，
    // 所以明确拒绝并说明原因，而不是尽力兼容。
    const legacy = (LEGACY_PLAN_SCHEMAS as readonly string[]).includes(String(value.schema))
    fail(invalid(
      `RetrievalPlan schema 不匹配：期望 ${PLAN_SCHEMA}，实际 ${String(value.schema)}`
      + (legacy ? '（v3 计划没有 strict 切面块，重放会静默改口径，已拒绝；请用当前编译器重新编译）' : ''),
    ))
  }
  for (const key of ['query', 'normalizedQuery', 'configVersion', 'hash'] as const) {
    if (typeof value[key] !== 'string') fail(invalid(`RetrievalPlan.${key} 必须是字符串`))
  }
  if (!RECALL_SCENARIOS.includes(value.scenario as RecallScenario)) {
    fail(invalid(`RetrievalPlan.scenario 非法：${String(value.scenario)}`))
  }
  for (const key of ['filters', 'time', 'signals', 'budget', 'thresholds', 'deadline'] as const) {
    if (!isRecord(value[key])) fail(invalid(`RetrievalPlan.${key} 必须是对象`))
  }
  for (const key of ['terms', 'phrases', 'providers'] as const) {
    if (!Array.isArray(value[key])) fail(invalid(`RetrievalPlan.${key} 必须是数组`))
  }
  const time = value.time as Record<string, unknown>
  if (typeof time.timezone !== 'string' || !isValidTimeZone(time.timezone)) {
    fail(invalid(`RetrievalPlan.time.timezone 必须是可解析的 IANA 时区，实际：${String(time.timezone)}`))
  }
  if (typeof time.queryDerived !== 'boolean') {
    fail(invalid('RetrievalPlan.time.queryDerived 必须是布尔值'))
  }
  const queries = value.queries
  if (!isRecord(queries)) fail(invalid('RetrievalPlan.queries 必须是对象'))
  for (const key of ['fulltext', 'vector', 'singleChar', 'trigger'] as const) {
    if (typeof queries[key] !== 'string') fail(invalid(`RetrievalPlan.queries.${key} 必须是字符串`))
  }
  const thresholds = value.thresholds as Record<string, unknown>
  if (!Number.isFinite(thresholds.fusedFloor) || !isRecord(thresholds.fusionGate)) {
    fail(invalid('RetrievalPlan.thresholds 必须带 fusedFloor 与 fusionGate（门控快照）'))
  }
  if (thresholds.absoluteGate !== null) {
    if (!isRecord(thresholds.absoluteGate)) {
      fail(invalid('RetrievalPlan.thresholds.absoluteGate 必须是对象或 null'))
    }
    for (const key of ['trigger', 'fulltext', 'vector', 'singleChar'] as const) {
      if (!Number.isFinite(thresholds.absoluteGate[key])) {
        fail(invalid(`RetrievalPlan.thresholds.absoluteGate.${key} 必须是有限数字`))
      }
    }
  }
  if (value.manualGate !== undefined) {
    const gate = value.manualGate
    if (!isRecord(gate) || typeof gate.status !== 'boolean' || typeof gate.time !== 'boolean') {
      fail(invalid('RetrievalPlan.manualGate 必须带 status/time 标记'))
    }
    for (const key of ['relativeFloor', 'vectorStrong', 'vectorConsensus'] as const) {
      const floor = gate[key]
      if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) {
        fail(invalid(`RetrievalPlan.manualGate.${key} 必须是 0..1 的有限数字`))
      }
    }
  }
  const deadline = value.deadline as Record<string, unknown>
  const atMs = Number(deadline.atMs)
  const totalMs = Number(deadline.ms)
  const retrievalMs = Number(deadline.retrievalMs)
  if (!Number.isFinite(atMs) || !Number.isFinite(totalMs) || !Number.isFinite(retrievalMs)) {
    fail(invalid('RetrievalPlan.deadline 必须带 atMs / ms / retrievalMs 有限数字'))
  }
  if (retrievalMs < 1 || retrievalMs > totalMs) {
    fail(invalid('RetrievalPlan.deadline.retrievalMs 必须在 1..ms 范围内'))
  }
  if (!Number.isFinite(value.limit)) {
    fail(invalid('RetrievalPlan.limit 必须是有限数字'))
  }
  const strict = value.strict
  if (!isRecord(strict)) fail(invalid('RetrievalPlan.strict 必须是对象'))
  if (typeof strict.enabled !== 'boolean') fail(invalid('RetrievalPlan.strict.enabled 必须是布尔值'))
  if (!Array.isArray(strict.facets)) fail(invalid('RetrievalPlan.strict.facets 必须是数组'))
  if (!Number.isFinite(strict.required) || Number(strict.required) < 0) {
    fail(invalid('RetrievalPlan.strict.required 必须是非负有限数字'))
  }
  const allFacets: unknown[] = [...strict.facets]
  if (strict.alternatives !== undefined) {
    if (!Array.isArray(strict.alternatives) || strict.alternatives.length > 2) {
      fail(invalid('RetrievalPlan.strict.alternatives 最多允许两组额外意图'))
    }
    for (const group of strict.alternatives) {
      if (!isRecord(group) || !Array.isArray(group.facets) || !Number.isSafeInteger(group.required)
        || Number(group.required) < 1 || Number(group.required) > group.facets.length) {
        fail(invalid('RetrievalPlan.strict.alternatives 必须带切面与合法门槛'))
      }
      allFacets.push(...group.facets)
    }
  }
  for (const facet of allFacets) {
    if (!isRecord(facet)) fail(invalid('RetrievalPlan.strict.facets 的元素必须是对象'))
    if (typeof facet.text !== 'string' || facet.text.length === 0) {
      fail(invalid('RetrievalPlan.strict.facets[].text 必须是非空字符串'))
    }
    if (!(FACET_KINDS as readonly string[]).includes(String(facet.kind))) {
      fail(invalid(`RetrievalPlan.strict.facets[].kind 非法：${String(facet.kind)}`))
    }
    if (!(FACET_SOURCES as readonly string[]).includes(String(facet.source))) {
      fail(invalid(`RetrievalPlan.strict.facets[].source 非法：${String(facet.source)}`))
    }
    if (typeof facet.anchor !== 'boolean') fail(invalid('RetrievalPlan.strict.facets[].anchor 必须是布尔值'))
  }
  const settings = strict.settings
  if (!isRecord(settings)) fail(invalid('RetrievalPlan.strict.settings 必须是对象'))
  for (const key of ['minFacets', 'spanCoverage', 'minContentFacets', 'bigramRatio', 'minSharedChars'] as const) {
    if (!Number.isFinite(settings[key])) fail(invalid(`RetrievalPlan.strict.settings.${key} 必须是有限数字`))
  }
  // enabled=true 但 facets=[] 是合法计划（查询只剩项目名/泛词）：引擎会对所有候选
  // 返回 insufficient-aspect-coverage 空结果，而不是拒绝执行。
  if (strict.reason !== undefined) {
    if (strict.reason !== 'request-not-strict' && strict.reason !== 'structural-channels') {
      fail(invalid(`RetrievalPlan.strict.reason 非法：${String(strict.reason)}`))
    }
  }
  if (value.channels !== undefined) {
    if (!Array.isArray(value.channels) || value.channels.length === 0) {
      fail(invalid('RetrievalPlan.channels 必须是非空数组'))
    }
    for (const channel of value.channels) {
      if (!(STAGE_ONE_CHANNELS as readonly string[]).includes(String(channel))) {
        fail(invalid(`RetrievalPlan.channels 含非法通道：${String(channel)}`))
      }
    }
  }
  const plan = value as unknown as RetrievalPlan
  if (planFingerprint(plan) !== plan.hash) {
    fail(invalid('RetrievalPlan hash 不匹配：计划内容被修改或来自不兼容版本'))
  }
  return plan
}

/**
 * 重放辅助：把计划的执行期限重新锚到新的宿主墙钟，查询语义字段与权重全部不变。
 * 用于「历史计划回放/基准」；正常 `recall` 不需要它（编译时已锚在当前时钟）。
 *
 * `budgetMs` 现在表示**整条管线总预算**；阶段一预算会被夹到不超过它（保留原计划的
 * 后处理额度比例失效时以总预算为准）。
 */
export function rebaseRetrievalPlan(plan: RetrievalPlan, executionAnchorMs: number, budgetMs?: number): RetrievalPlan {
  requireFinite(executionAnchorMs, 'executionAnchorMs')
  const ms = Math.max(1, Math.floor(budgetMs ?? plan.deadline.ms))
  const retrievalMs = Math.min(ms, Math.max(1, plan.deadline.retrievalMs))
  const { hash: _hash, ...rest } = plan
  const body: PlanBody = { ...rest, deadline: { atMs: Math.floor(executionAnchorMs) + ms, ms, retrievalMs } }
  return { ...body, hash: fingerprint(body) }
}

/**
 * 阶段一 + 图扩展的绝对期限（ms）：providers 的 deadline 检查用它，后处理只能用
 * `deadline.atMs` 之前的剩余时间。
 */
export function retrievalDeadlineAtMs(plan: RetrievalPlan): number {
  return plan.deadline.atMs - (plan.deadline.ms - plan.deadline.retrievalMs)
}
