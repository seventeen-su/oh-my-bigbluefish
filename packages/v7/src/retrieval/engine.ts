import { toOmbError } from '../domain/errors.js'
import { newId } from '../domain/ids.js'
import type { Clock } from '../ports/clock.js'
import type { Embedder } from '../ports/embedding.js'
import type { GraphScope, Store } from '../ports/store.js'
import type { EntityPriorFeatures, EntitySummary, EvidenceWindow } from '../ports/search.js'
import type { RecallChannelErrorInput, RecallEventInput } from '../ports/observability.js'
import { runStageOnePlan, type StageOneOutcome } from './channels.js'
import {
  compileRetrievalPlan,
  parseRetrievalPlan,
  type RetrievalPlan,
} from './compiler.js'
import type { RetrievalConfig } from './config.js'
import { DEFAULT_RETRIEVAL_CONFIG } from './config.js'
import { createDeadline, runWithinDeadline, type Deadline } from './deadline.js'
import {
  explainAspectRejection,
  explainEmpty,
  explainFiltered,
  explainHit,
  type StrictExplanation,
  type WhyNot,
} from './explain.js'
import { collectSeeds, type ChainInfo, type SeedSet } from './expand.js'
import { applyExpansions, fuseStageOne, sortChannels, type FusionCandidate } from './fuse.js'
import { gateCandidates } from './gate.js'
import { filterManual, hasManualEvidence } from './manual.js'
import { runExpansionProviders, type ExpansionRunResult } from './providers/index.js'
import { rerankPrior, type PriorResult } from './rerank.js'
import { anchorTerms, locateEvidence, manualPatterns } from './local-evidence.js'
import { facetLabel, type AspectAssessment } from './strict.js'
import type {
  EmptyReason,
  ExpansionStats,
  RecallChannel,
  RecallHit,
  RecallRequest,
  RecallResult,
  TimeWindow,
} from './types.js'

export interface RecallEngineDeps {
  readonly store: Store
  readonly embedder: Embedder
  readonly clock: Clock
  /** 审计配置；缺省用 DEFAULT_RETRIEVAL_CONFIG。 */
  readonly config?: RetrievalConfig
  /**
   * 整条召回管线的总预算（ms）；缺省 DEFAULT_RECALL_BUDGET_MS（1500）。
   * summaries/priorFeatures/recall_event/markAccessed 都只能用这块预算的剩余部分。
   */
  readonly totalBudgetMs?: number
  /** 后处理保留预算（ms）；缺省 DEFAULT_POST_PROCESS_RESERVE_MS（300）。 */
  readonly postReserveMs?: number
  /** 阶段一 + 阶段二扩展的预算覆盖（ms）；缺省 = 总预算 − 后处理保留。 */
  readonly stageOneBudgetMs?: number
  /** 单个 provider 超时（ms）；缺省 DEFAULT_PROVIDER_TIMEOUT_MS。 */
  readonly providerTimeoutMs?: number
}

/** `recallFromPlan` 的审计字段；检索语义全部来自 plan，这里只影响 recall_event。 */
export interface RecallPlanAudit {
  readonly traceId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly trigger?: string
  readonly injected?: boolean
}

type Passage = EvidenceWindow & { readonly revision: number }

/** 中断同步投递选择，避免把预算耗尽当成候选已取完，提交部分结果。 */
class ExcerptDeadlineError extends Error {}

/** 实时 T2 工具投递：格式/安全不写进可重放的检索计划。候选已过门控，按分数惰性构造。 */
export interface ManualRecallDelivery {
  readonly includeSiblingTitles: boolean
  readonly includePassages?: boolean
  select(window: {
    readonly candidates: Iterable<RecallHit>
    /** 迭代到该候选时即可核对原窗。原窗不进入 RecallHit、重放计划和审计。 */
    readonly passages?: ReadonlyMap<string, Passage>
    readonly candidateCount: number
    readonly chains: ReadonlyMap<string, ChainInfo>
    readonly limit: number
  }): readonly RecallHit[]
}

interface RecallExecution {
  readonly plan: RetrievalPlan
  readonly traceId: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly trigger?: string
  readonly injected: boolean
  readonly delivery?: ManualRecallDelivery
}

interface ScoredCandidate {
  readonly candidate: FusionCandidate
  readonly summary: EntitySummary
  readonly prior: PriorResult
  readonly score: number
}

interface FilteredCandidate {
  readonly candidate: FusionCandidate
  readonly summary: EntitySummary
}

interface TimeWindowBounds {
  readonly fromMs: number
  readonly toMs: number
}

const MAX_CHAIN_SIBLINGS = 12
/** 通道失败审计最多占用的预算：它是审计写入，不能挤掉/拖垮后面的召回后处理。 */
const CHANNEL_AUDIT_MAX_MS = 100
/** 后处理写步骤（recall_event / markAccessed）至少需要的剩余预算；不够就不启动。 */
const MIN_POST_WRITE_MS = 25
/** 后处理读步骤（summaries / priorFeatures / 同组标题）至少需要的剩余预算。 */
const MIN_POST_READ_MS = 5

function resolveNowIso(request: RecallRequest, clock: Clock): string {
  if (request.now !== undefined) {
    const parsed = Date.parse(request.now)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  const iso = clock.iso()
  const parsed = Date.parse(iso)
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  return new Date().toISOString()
}

function traceIdOf(request: RecallRequest): string {
  return request.traceId !== undefined && request.traceId.trim().length > 0 ? request.traceId : newId('trace')
}

/** 无 eventTime（非状态机实体）或时间无法解析时按未知处理：不因时间窗排除。 */
function withinTimeWindow(bounds: TimeWindowBounds, eventTime: string | undefined): boolean {
  if (eventTime === undefined) return true
  const eventMs = Date.parse(eventTime)
  if (!Number.isFinite(eventMs)) return true
  return eventMs >= bounds.fromMs && eventMs <= bounds.toMs
}

function boundsOf(window: TimeWindow): TimeWindowBounds {
  return { fromMs: Date.parse(window.from), toMs: Date.parse(window.to) }
}

/**
 * 后处理失败是不是「预算用尽」导致的：适配器的服务端取消（statement_timeout）
 * 与 deadline race 都会表现为异常，但语义必须是 deadline 而不是 summaries-failed。
 */
function looksLikeTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /statement timeout|canceling statement|deadline|timeout/i.test(message)
}

/** 重排先验只需要请求里的少量字段；从计划重建一个只读视图，避免把原 request 透传进来。 */
function requestViewOf(plan: RetrievalPlan): RecallRequest {
  return {
    query: plan.query,
    scenario: plan.scenario,
    expand: plan.expand,
    hops: plan.hops,
    limit: plan.limit,
    ...(plan.filters.scope === undefined ? {} : { scope: plan.filters.scope }),
    ...(plan.filters.projectKey === undefined ? {} : { projectKey: plan.filters.projectKey }),
    ...(plan.filters.kind === undefined ? {} : { kind: plan.filters.kind }),
    ...(plan.filters.category === undefined ? {} : { category: plan.filters.category }),
    ...(plan.filters.status === undefined ? {} : { status: plan.filters.status }),
    ...(plan.filters.includeArchived ? { includeArchived: true } : {}),
    ...(plan.filters.includeHistory ? { includeHistory: true } : {}),
    ...(plan.filters.includeSuperseded ? { includeSuperseded: true } : {}),
    ...(plan.time.explicit === undefined ? {} : { timeWindow: plan.time.explicit }),
    now: plan.time.now,
  }
}

function compareScored(left: ScoredCandidate, right: ScoredCandidate): number {
  if (right.score !== left.score) return right.score - left.score
  return left.candidate.entityId < right.candidate.entityId ? -1 : left.candidate.entityId > right.candidate.entityId ? 1 : 0
}

function visibleSibling(summary: EntitySummary, legacyScope?: GraphScope): boolean {
  if (!summary.isCurrent || summary.archived || summary.lifecycle !== 'active') return false
  // 旧适配器可能忽略作用域；新适配器由数据库同时校验稳定项目键和旧键。
  if (legacyScope?.scope === 'global') return summary.scope.kind === 'global'
  if (legacyScope?.scope !== 'project') return true
  return summary.scope.kind === 'project' && !!legacyScope.projectKey && summary.scope.projectKey === legacyScope.projectKey
}

/** 仅补缺失标题；每组扫一次，不按候选重复展开相同成员。 */
function missingSiblingIdsOf(
  hitIds: ReadonlySet<string>, chains: ReadonlyMap<string, ChainInfo>, summaries: ReadonlyMap<string, EntitySummary>,
): string[] {
  const missing = new Set<string>()
  for (const { chainId, members } of chains.values()) {
    if (!hitIds.has(chainId) && ![...members].some(id => hitIds.has(id))) continue
    for (const id of members) if (!summaries.has(id)) missing.add(id)
  }
  return [...missing].sort()
}

function chainMembershipsOf(
  hitId: string,
  chains: ReadonlyMap<string, ChainInfo>,
): Array<{ readonly id: string; readonly title?: string }> {
  const result: Array<{ readonly id: string; readonly title?: string }> = []
  for (const chain of chains.values()) {
    // 链不是自己的成员：只在它确实被某条链包含时标注“所属链”。
    if (!chain.members.has(hitId)) continue
    result.push({
      id: chain.chainId,
      ...(chain.title === undefined ? {} : { title: chain.title }),
    })
  }
  return result
    .sort((left, right) => (chains.get(left.id)?.depths?.get(hitId) ?? 1) - (chains.get(right.id)?.depths?.get(hitId) ?? 1)
      || (left.title ?? left.id).localeCompare(right.title ?? right.id))
    .slice(0, 4)
}

function chainSiblingTitles(
  hitId: string,
  chains: ReadonlyMap<string, ChainInfo>,
  titles: ReadonlyMap<string, string>,
  orderedMembers?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const push = (value: string | undefined): void => {
    const title = value?.trim()
    if (title === undefined || title.length === 0 || seen.has(title)) return
    seen.add(title)
    result.push(title)
  }
  for (const chain of chains.values()) {
    const isChain = chain.chainId === hitId
    const isMember = chain.members.has(hitId)
    if (!isChain && !isMember) continue
    if (!isChain) push(chain.title)
    if (result.length >= MAX_CHAIN_SIBLINGS) return result
    for (const memberId of orderedMembers?.get(chain.chainId) ?? [...chain.members].sort()) {
      if (memberId === hitId) continue
      push(titles.get(memberId))
      if (result.length >= MAX_CHAIN_SIBLINGS) return result
    }
  }
  return result
}

/**
 * 计划驱动的两阶段召回引擎。
 *
 * 阶段一：`runStageOnePlan` 执行六个 provider（五个并行 + 单字回退条件执行），
 * 每个 provider 有独立 deadline/状态，单个失败不拖垮其它；deadline 在报告里记为
 * failed + `deadline:` reason，并在 warnings 里明示。
 * 阶段二：`runExpansionProviders` 执行 expand → links（按计划 expand 模式），失败降级为 warning。
 * 之后是加权 RRF（k 来自配置，默认 60）融合、原始分门控 + 融合层相对/一致性门控、
 * 两级场景重排、显式时间窗收窄，最后写 recall_event；空结果一定带 emptyReason，不静默返回 []。
 *
 * 计划可序列化：`compilePlan(request)` 得到纯数据计划，`recallFromPlan(JSON 往返后的计划)`
 * 可以重放同一份检索语义；配置版本漂移会在 warnings 里暴露，不静默换口径。
 * 门控阈值与日历日时区都从计划读（计划是权威），重放不受当前配置影响。
 *
 * 图扩展（RET-05）：来源种子按真实路径解析——链扩展取组内最好种子，2 跳继承 1 跳祖先的
 * 种子；解析不到来源的路径跳过并写 warning，**不**回退到全局最强种子（那会伪造 why 归因、
 * 放大融合贡献与 links 原始分）。
 *
 * 通道失败（RET-08）：阶段一失败/deadline 不只留在 RecallResult，还尽力写入
 * `omb.recall_channel_error`；写失败只降级为 warning，不影响召回。
 *
 * 两级重排（`rerankEnrichTopK`，RET-06）：
 * 1. 初排：**全部**候选只用摘要级特征（分类/新近度/作用域/历史/链路）算分；
 * 2. 精排：对初排前 `max(rerankEnrichTopK, limit)` 名做**一次**批量富化
 *    （`store.priorFeatures`），把置信度/置顶/偏好标签/采用率/来源加进来再排序。
 * 窗口不小于返回条数，所以截断位置不会决定谁拿到实体级乘数；富化缺失按中性处理。
 *
 * 融合门控（RET-07）：`fusedFloor` 只做 0/负分的健全性下限；相关性由相对分/通道共识/
 * 排名共识判断（见 gate.ts）。日历日（RET-09）按计划里的 IANA 时区解析。
 *
 * 通道限定（RET-11）：请求可显式给 `channels` 只跑部分阶段一通道（T0 状态看板用它避免
 * 为 5 条状态跑完整六通道 + 图扩展）；该限定会写进计划的 providers.enabled，可审计。
 */
export class RecallEngine {
  readonly config: RetrievalConfig
  private readonly store: Store
  private readonly embedder: Embedder
  private readonly clock: Clock
  /** 调用方的动态刷新等后处理也应共享这个预算。 */
  readonly recallBudgetMs: number | undefined
  private readonly postReserveMs: number | undefined
  private readonly stageOneBudgetMs: number | undefined
  private readonly providerTimeoutMs: number | undefined
  /** 存储缺少批量富化能力只提示一次，不让每次召回都刷同一条 warning。 */
  private enrichmentGapReported = false

  constructor(deps: RecallEngineDeps) {
    this.store = deps.store
    this.embedder = deps.embedder
    this.clock = deps.clock
    this.config = deps.config ?? DEFAULT_RETRIEVAL_CONFIG
    this.recallBudgetMs = deps.totalBudgetMs
    this.postReserveMs = deps.postReserveMs
    this.stageOneBudgetMs = deps.stageOneBudgetMs
    this.providerTimeoutMs = deps.providerTimeoutMs
  }

  /** 纯编译：同一请求 + 时钟锚点永远得到同一份计划（含同一 hash）。 */
  compilePlan(request: RecallRequest): RetrievalPlan {
    return compileRetrievalPlan(request, {
      config: this.config,
      now: resolveNowIso(request, this.clock),
      executionAnchorMs: this.executionAnchorMs(),
      ...(this.recallBudgetMs === undefined ? {} : { totalBudgetMs: this.recallBudgetMs }),
      ...(this.postReserveMs === undefined ? {} : { postReserveMs: this.postReserveMs }),
      ...(this.stageOneBudgetMs === undefined ? {} : { retrievalBudgetMs: this.stageOneBudgetMs }),
      ...(this.providerTimeoutMs === undefined ? {} : { providerTimeoutMs: this.providerTimeoutMs }),
    })
  }

  async recall(request: RecallRequest, mode?: 'injection' | ManualRecallDelivery): Promise<RecallResult> {
    const plan = this.compilePlan(request)
    const { strict } = plan
    // 仅投递路径可以使用不可达证明。诊断与计划重放保留逐候选 whyNot，不虚构通道命中。
    if (mode === 'injection' && strict.enabled && [strict, ...(strict.alternatives ?? [])].every(group =>
      !group.facets.length || (!group.facets.some(f => f.anchor) && group.facets.length < strict.settings.minContentFacets))) {
      return {
        traceId: traceIdOf(request), configVersion: this.config.version, scenario: plan.scenario, query: plan.query,
        hits: [], channelErrors: [], channels: [], warnings: [], expansion: { seeds: 0, expanded: 0, chains: 0 },
        emptyReason: { code: 'insufficient-aspect-coverage', message: '各意图均缺少锚点且内容切面不足，未运行检索通道' },
        timings: { stageOneMs: 0, postMs: 0, totalMs: 0 },
      }
    }
    return this.execute({
      plan,
      traceId: traceIdOf(request),
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.turnId === undefined ? {} : { turnId: request.turnId }),
      ...(request.trigger === undefined ? {} : { trigger: request.trigger }),
      injected: request.injected === true,
      ...(plan.manualGate !== undefined && typeof mode === 'object' ? { delivery: mode } : {}),
    })
  }

  /**
   * 用**序列化后的计划**重放召回；结构/hash 不符直接抛 invalid-input，不执行被篡改的计划。
   * 注意：计划里的 deadline 是绝对时刻，历史计划需要用 `rebaseRetrievalPlan` 重新锚定执行窗口。
   */
  async recallFromPlan(plan: unknown, audit: RecallPlanAudit = {}): Promise<RecallResult> {
    const parsed = parseRetrievalPlan(plan)
    return this.execute({
      plan: parsed,
      traceId: audit.traceId !== undefined && audit.traceId.trim().length > 0 ? audit.traceId : newId('trace'),
      ...(audit.sessionId === undefined ? {} : { sessionId: audit.sessionId }),
      ...(audit.turnId === undefined ? {} : { turnId: audit.turnId }),
      ...(audit.trigger === undefined ? {} : { trigger: audit.trigger }),
      injected: audit.injected === true,
    })
  }

  private executionAnchorMs(): number {
    const parsed = Date.parse(this.clock.iso())
    return Number.isFinite(parsed) ? parsed : Date.now()
  }

  private async execute(input: RecallExecution): Promise<RecallResult> {
    const plan = input.plan
    const scenario = this.config.scenarios[plan.scenario]
    const startedAt = performance.now()
    // 总 deadline 从进入 execute 的这一刻开始：编译/参数校验之后的所有步骤共用它。
    // 只采一次墙钟锚点；之后按单调时钟扣减，避免阶段二把阶段一耗时算两遍。
    const anchor = Math.max(this.executionAnchorMs(), plan.deadline.atMs - plan.deadline.ms)
    const deadline = createDeadline(plan.deadline.atMs - anchor, startedAt)
    const warnings: string[] = []
    if (plan.configVersion !== this.config.version) {
      warnings.push(`plan 由检索配置 ${plan.configVersion} 编译，当前配置 ${this.config.version}：融合/门控按当前配置计算。`)
    }

    const stageOne = await runStageOnePlan(
      { store: this.store, embedder: this.embedder },
      plan,
      { executionAnchorMs: anchor },
    )
    const stageOneMs = performance.now() - startedAt
    warnings.push(...stageOne.warnings)
    const stageOneHitCount = [...stageOne.hitsByChannel.values()].reduce((sum, hits) => sum + hits.length, 0)
    // RET-08：通道失败/降级证据尽力落库；审计写入单独限额，不能占用后处理的全部剩余预算。
    await this.recordChannelFailures(input, stageOne, warnings, deadline)

    // 计划是权威：种子数按 plan.budget.seeds 取（重放一份旧计划时不能悄悄用当前配置的 seedLimit）。
    const seedConfig: RetrievalConfig = plan.budget.seeds === this.config.seedLimit
      ? this.config
      : { ...this.config, seedLimit: plan.budget.seeds }
    const candidates = fuseStageOne(stageOne.hitsByChannel, scenario.weights, this.config.rrfK)
    const manual = plan.manualGate
    // T2 弱种子不能扩出邻居；先合并同一实体的词法/向量通道，再按证据筛选种子。
    const strongIds = manual === undefined ? undefined : new Set([...candidates.values()]
      .filter(candidate => hasManualEvidence(Object.fromEntries(candidate.rawByChannel), manual))
      .map(candidate => candidate.entityId))
    const seedHits = strongIds === undefined ? stageOne.hitsByChannel : new Map(
      [...stageOne.hitsByChannel].map(([channel, hits]) => [channel, hits.filter(hit => strongIds.has(hit.entityId))] as const),
    )
    const seedSet: SeedSet = collectSeeds(seedHits, seedConfig)
    const expansionAnchorMs = anchor + (performance.now() - startedAt)
    const expansion = await this.expand(plan, seedSet, warnings, expansionAnchorMs)
    const expansionStats: ExpansionStats = {
      seeds: seedSet.entityIds.length,
      expanded: expansion.expansions.length,
      chains: expansion.chains.size,
    }

    if (expansion.expansions.length > 0) {
      const applied = applyExpansions(candidates, expansion.expansions, seedSet, expansion.chains, scenario.weights, seedConfig)
      if (applied.unresolved > 0) {
        warnings.push(
          `图扩展有 ${applied.unresolved} 条路径无法归因到阶段一种子（2 跳截断或思维链组超出上限），已跳过：不伪造全局最强种子。`,
        )
      }
    }
    // 门控阈值以计划为权威：重放一份历史计划时不能悄悄换用当前配置的门控。
    // 显式 channels（T0 状态看板）是结构查询：跳过语义绝对证据，但保留原始分/相对门控。
    const gate = gateCandidates([...candidates.values()], {
      ...this.config,
      fusedFloor: plan.thresholds.fusedFloor,
      fusionGate: plan.thresholds.fusionGate,
      absoluteGate: plan.thresholds.absoluteGate,
    }, {
      structural: plan.channels !== undefined,
      ...(strongIds === undefined ? {} : { manualEvidenceIds: strongIds }),
      // 查询里带“昨天/最近 N 天”等相对时间词：纯时间查询允许 time 通道作为结构证据。
      timeStructural: plan.time.queryDerived === true,
    })
    // 有结果时 below 统计不会进 emptyReason；用一条 warning 保证门控淘汰不静默。
    if (gate.passed.length > 0 && gate.rejected.length > 0) {
      warnings.push(
        `门控淘汰 ${gate.rejected.length} 条候选（belowRaw=${gate.belowRaw}，belowFused=${gate.belowFused}，`
        + `belowRelative=${gate.belowRelative}，noConsensus=${gate.belowConsensus}，noAbsolute=${gate.belowAbsolute}）：`
        + '证据不足的不进入结果。',
      )
    }
    // 严格自动召回（T1）：计划里 enabled 才生效；T2/T0 结构查询是 disabled + reason。
    const strict = plan.strict.enabled ? plan.strict : undefined
    if (strict !== undefined && strict.facets.length === 0) {
      warnings.push(
        '严格自动召回：本步聚焦文本没有可用切面（项目名/泛词不构成相关性证据），自动召回返回空，不注入。',
      )
    }

    const timingsNow = (): RecallResult['timings'] => {
      const totalMs = performance.now() - startedAt
      return { stageOneMs, postMs: Math.max(0, totalMs - stageOneMs), totalMs }
    }
    const empty = (reason: EmptyReason): RecallResult => ({
      traceId: input.traceId,
      configVersion: this.config.version,
      scenario: plan.scenario,
      query: plan.query,
      hits: [],
      emptyReason: reason,
      channelErrors: stageOne.errors,
      channels: stageOne.reports,
      expansion: expansionStats,
      warnings: [...warnings],
      timings: timingsNow(),
    })
    /** 总预算在某个后处理步骤用尽：空结果必须能解释「不是没相关，而是没算完」。 */
    const deadlineEmpty = (stage: string): RecallResult => {
      warnings.push(`召回总预算 ${plan.deadline.ms}ms 用尽（${stage}）：返回空结果，不返回不完整命中。`)
      return empty(explainEmpty({
        query: plan.query,
        stageOneHitCount,
        reports: stageOne.reports,
        gate,
        filteredOut: 0,
        summariesFailed: false,
        filteredReasons: [],
        deadlineExceeded: stage,
      }))
    }

    const weakManual = (filtered: number): RecallResult => empty({
      code: 'weak-relevance',
      message: `没有强相关证据；已过滤 ${filtered} 条低相关候选（需要全文/锚点/强向量证据）`,
      details: { filtered, strong: 0 },
    })
    if (gate.passed.length === 0) {
      if (manual !== undefined && candidates.size > 0) return weakManual(candidates.size)
      return empty(explainEmpty({
        query: plan.query,
        stageOneHitCount,
        reports: stageOne.reports,
        gate,
        filteredOut: 0,
        summariesFailed: false,
        filteredReasons: [],
      }))
    }

    const summaryMap = new Map<string, EntitySummary>()
    const offsets = new Map<string, number>()
    const passages = input.delivery?.includePassages ? new Map<string, Passage>() : undefined
    const evidenceTerms = plan.terms.map(item => item.term)
    // 严格门须在排序前逐窗判定。普通 T2 的引文不参与打分，等投递或重放实际取用时再定位。
    const deferExcerpt = manual !== undefined && strict === undefined
    let patterns: ReadonlyMap<string, RegExp> | undefined
    const locate = (summary: EntitySummary) => {
      if (deferExcerpt) patterns ??= manualPatterns(plan.query, plan.strict.settings)
      const located = locateEvidence(summary, strict, evidenceTerms, patterns)
      if (located.offset !== undefined) offsets.set(summary.id, located.offset)
      if (passages && located.window && strongIds?.has(summary.id) && summary.kind === 'memory'
        && summary.lifecycle === 'active' && summary.isCurrent && !summary.archived
        && summary.revision !== undefined && Number.isSafeInteger(summary.revision) && summary.revision > 0) {
        passages.set(summary.id, { ...located.window, revision: summary.revision })
      }
      return located
    }
    let summariesFailed = false
    const summaryIds = gate.passed.map(candidate => candidate.entityId)
    if (deadline.remainingMs() < MIN_POST_READ_MS) return deadlineEmpty('实体摘要读取')
    try {
      const step = await runWithinDeadline(deadline, '实体摘要读取', timeoutMs => this.store.summaries(summaryIds, timeoutMs, { ...plan.filters, evidenceTerms, ...anchorTerms(plan.strict, evidenceTerms) }))
      if (step.status === 'deadline') {
        warnings.push(step.message)
        return deadlineEmpty('实体摘要读取')
      }
      for (const summary of step.value) summaryMap.set(summary.id, summary)
    } catch (error) {
      if (looksLikeTimeout(error) || deadline.remainingMs() < MIN_POST_READ_MS) {
        warnings.push(`读取实体摘要超出剩余预算：${toOmbError(error).message}`)
        return deadlineEmpty('实体摘要读取')
      }
      summariesFailed = true
      warnings.push(`读取实体摘要失败：${toOmbError(error).message}`)
    }
    if (summariesFailed) {
      return empty(explainEmpty({
        query: plan.query,
        stageOneHitCount,
        reports: stageOne.reports,
        gate,
        filteredOut: 0,
        summariesFailed: true,
        filteredReasons: [],
      }))
    }

    const filters = plan.filters
    const filtered: FilteredCandidate[] = []
    const filteredReasons: WhyNot[] = []
    // 严格自动召回：切面判定放在硬过滤之后、重排之前——先证明「值得召回」，再排序。
    const aspectRejections: WhyNot[] = []
    const aspectEvidence = new Map<string, AspectAssessment>()
    let aspectBest: StrictExplanation['best']
    let closestGroup: AspectAssessment | undefined
    let filteredOut = 0
    let timeFiltered = 0
    const timeWindow = plan.time.explicit === undefined ? undefined : boundsOf(plan.time.explicit)
    for (const candidate of gate.passed) {
      const summary = summaryMap.get(candidate.entityId)
      if (summary === undefined) {
        filteredOut += 1
        filteredReasons.push(explainFiltered('missing-summary', candidate.entityId))
        continue
      }
      if (!filters.includeArchived && summary.archived) {
        filteredOut += 1
        filteredReasons.push(explainFiltered('archived', candidate.entityId))
        continue
      }
      if (!filters.includeHistory && !summary.isCurrent) {
        filteredOut += 1
        filteredReasons.push(explainFiltered('history', candidate.entityId))
        continue
      }
      // 生命周期：默认只返回当前有效；历史检索才允许被取代/被证伪的条目，且必须带标记。
      // 纯归档行由 includeArchived 控制（archived_at 过滤已在前一条分支处理），这里放行 lifecycle=archived。
      const lifecycleAllowed = summary.lifecycle === 'active'
        || (summary.lifecycle === 'archived' && filters.includeArchived)
      if (!filters.includeSuperseded && !lifecycleAllowed) {
        filteredOut += 1
        const code = summary.lifecycle === 'retracted' ? 'retracted' : 'superseded'
        const at = summary.lifecycle === 'retracted' ? summary.retractedAt : summary.supersededAt
        filteredReasons.push(explainFiltered(code, candidate.entityId, `lifecycle=${summary.lifecycle}${at === undefined ? '' : ` at=${at}`}`))
        continue
      }
      if (filters.kind !== undefined && summary.kind !== filters.kind) {
        filteredOut += 1
        filteredReasons.push(explainFiltered('kind', candidate.entityId, `kind=${summary.kind} expected=${filters.kind}`))
        continue
      }
      if (filters.category !== undefined && summary.category !== filters.category) {
        filteredOut += 1
        filteredReasons.push(
          explainFiltered('category', candidate.entityId, `category=${summary.category ?? 'undefined'} expected=${filters.category}`),
        )
        continue
      }
      if (filters.status !== undefined && (summary.status === undefined || !filters.status.includes(summary.status))) {
        filteredOut += 1
        filteredReasons.push(
          explainFiltered('status', candidate.entityId, `status=${summary.status ?? 'undefined'} expected=${filters.status.join('|')}`),
        )
        continue
      }
      // 显式 timeWindow 对最终候选统一收窄：事件时间在窗外的实体不进入 hits。
      // 没有 eventTime 的实体（记忆/思维链等没有 time 属性）按未知处理，不凭空排除。
      if (timeWindow !== undefined && !withinTimeWindow(timeWindow, summary.eventTime)) {
        filteredOut += 1
        timeFiltered += 1
        filteredReasons.push(
          explainFiltered(
            'time-window',
            candidate.entityId,
            `eventTime=${summary.eventTime ?? 'unknown'} window=${new Date(timeWindow.fromMs).toISOString()}..${new Date(timeWindow.toMs).toISOString()}`,
          ),
        )
        continue
      }
      if (deadline.remainingMs() <= 0) return deadlineEmpty('严格切面判定')
      if (deferExcerpt) {
        filtered.push({ candidate, summary })
        continue
      }
      const located = locate(summary)
      const assessment = located.assessment
      if (assessment) {
        if (!assessment.passed) {
          aspectRejections.push(explainAspectRejection({
            entityId: candidate.entityId,
            hit: assessment.matched.map(item => facetLabel(item.facet)),
            missing: assessment.missing.map(facetLabel),
            required: assessment.required,
            reason: assessment.reason ?? 'below-coverage',
          }))
          if (aspectBest === undefined || assessment.matched.length > aspectBest.hits) {
            aspectBest = { entityId: candidate.entityId, hits: assessment.matched.length }
            closestGroup = assessment
          }
          continue
        }
        aspectEvidence.set(candidate.entityId, assessment)
      }
      filtered.push({ candidate, summary: located.summary })
    }

    const strictExplanation: StrictExplanation | undefined = strict === undefined || aspectRejections.length === 0
      ? undefined
      : {
          required: closestGroup?.required ?? strict.required,
          facetCount: closestGroup === undefined ? strict.facets.length : closestGroup.matched.length + closestGroup.missing.length,
          rejected: aspectRejections,
          ...(aspectBest === undefined ? {} : { best: aspectBest }),
        }
    if (strict !== undefined && aspectRejections.length > 0) {
      const rules = [strict, ...(strict.alternatives ?? [])].map(group => `${group.required}/${group.facets.length}`)
      warnings.push(
        `严格自动召回按切面淘汰 ${aspectRejections.length} 条候选（同一意图需要 ${rules.join(' 或 ')} 个切面，`
        + `指定锚点时须命中锚点，否则至少 ${strict.settings.minContentFacets} 个内容切面）。`,
      )
    }

    if (filtered.length === 0) {
      return empty(explainEmpty({
        query: plan.query,
        stageOneHitCount,
        reports: stageOne.reports,
        gate,
        filteredOut,
        timeFiltered,
        summariesFailed: false,
        filteredReasons,
        ...(strictExplanation === undefined ? {} : { strict: strictExplanation }),
      }))
    }

    const requestView = requestViewOf(plan)
    const scoreOf = (candidate: FusionCandidate, summary: EntitySummary, features?: EntityPriorFeatures): ScoredCandidate => {
      const prior = rerankPrior({
        summary,
        ...(features === undefined ? {} : { features }),
        linkStrength: candidate.link?.linkScore ?? 0,
        scenario,
        config: this.config,
        request: requestView,
        now: plan.time.now,
      })
      return { candidate, summary, prior, score: candidate.fused * prior.factor }
    }

    // 初排：全部候选、同一套廉价摘要特征，先得到没有富化偏差的顺序。
    const prelim: ScoredCandidate[] = filtered.map(item => scoreOf(item.candidate, item.summary))
    prelim.sort(compareScored)

    // 富化窗口 ≥ 计划限制：返回的每一条都拿到实体级证据，截断位置不再是“谁被富化”的依据。
    const enrichWindow = Math.max(0, Math.min(prelim.length, Math.max(this.config.rerankEnrichTopK, plan.limit)))
    const enrichIds = prelim.slice(0, enrichWindow).map(item => item.candidate.entityId)
    const featuresById = await this.priorFeaturesOf(enrichIds, warnings, deadline)
    const ranked = prelim.map((item, index) => {
      if (index >= enrichWindow) return item
      const features = featuresById.get(item.candidate.entityId)
      // 窗口内但没拿到富化数据：与窗口外完全同一套中性策略，不额外加减乘数。
      return features === undefined ? item : scoreOf(item.candidate, item.summary, features)
    })
    const scored = manual === undefined ? ranked : filterManual(ranked, manual, item => ({
      entityId: item.candidate.entityId,
      rawScores: Object.fromEntries(item.candidate.rawByChannel),
      score: item.score,
      ...(item.candidate.link === undefined ? {} : { expansionSeedId: item.candidate.link.seedId }),
    })).kept
    if (manual !== undefined && scored.length < ranked.length) {
      if (scored.length === 0) return weakManual(ranked.length)
      warnings.push(`手动检索过滤掉 ${ranked.length - scored.length} 条低相关命中（证据不足或低于 ${manual.relativeFloor.toFixed(2)}×最高分）`)
    }
    scored.sort(compareScored)
    // T2 工具只在真实可投递的父链下折叠；其它调用（含计划重放）仍取原检索窗口。
    let selected = scored
    if (input.delivery === undefined) {
      const selectedChainIds = new Set<string>()
      for (const item of scored.slice(0, plan.limit)) {
        if (item.summary.kind === 'chain' && expansion.chains.has(item.candidate.entityId)) {
          selectedChainIds.add(item.candidate.entityId)
        }
      }
      const suppressedMembers = new Set<string>()
      for (const chainId of selectedChainIds) {
        const chain = expansion.chains.get(chainId)
        if (chain === undefined) continue
        for (const memberId of chain.members) {
          if (memberId !== chainId) suppressedMembers.add(memberId)
        }
      }
      // 允许链成环，不能将整组全部抹掉。
      for (const chainId of selectedChainIds) {
        if (!suppressedMembers.has(chainId)) continue
        const parents = [...selectedChainIds].filter(id => id !== chainId && expansion.chains.get(id)?.members.has(chainId))
        if (parents.every(id => suppressedMembers.has(id) && expansion.chains.get(chainId)?.members.has(id))) {
          suppressedMembers.delete(chainId)
        }
      }
      const visible = scored.filter(item => !suppressedMembers.has(item.candidate.entityId))
      // 只由扩展带入的结果不能在来源链已折叠或超出窗口后孤立出现。
      const seedWindow = new Set(visible.slice(0, plan.limit).map(item => item.candidate.entityId))
      selected = visible.filter(({ candidate }) => strongIds === undefined || strongIds.has(candidate.entityId)
        || (candidate.link !== undefined && seedWindow.has(candidate.link.seedId))).slice(0, plan.limit)
      if (manual !== undefined && selected.length === 0) return weakManual(scored.length)
    }

    // 未过严格门的链标题不能经“属链”旁路进入提示，也不为未通过的兄弟额外读库。
    const displayChains = strict === undefined ? expansion.chains
      : new Map([...expansion.chains].filter(([id]) => aspectEvidence.has(id)))
    const delivery = input.delivery
    const titles = new Map<string, string>()
    if (delivery?.includeSiblingTitles !== false) {
      for (const summary of summaryMap.values()) {
        if (!visibleSibling(summary, this.store.siblingTitles === undefined ? filters : undefined)) continue
        if (strict !== undefined && !aspectEvidence.has(summary.id)) continue
        if (summary.title !== undefined) titles.set(summary.id, summary.title)
      }
    }
    const missingSiblingIds = strict === undefined && delivery?.includeSiblingTitles !== false && displayChains.size > 0
      ? missingSiblingIdsOf(new Set(selected.map(item => item.candidate.entityId)), displayChains, summaryMap)
      : []
    if (missingSiblingIds.length > 0) {
      if (deadline.remainingMs() < MIN_POST_READ_MS) {
        warnings.push('思维链同组标题读取跳过：召回总预算已用尽（同组标题为空，不影响命中）')
      } else {
        try {
          const step = await runWithinDeadline(
            deadline,
            '思维链同组标题读取',
            async timeoutMs => {
              if (this.store.siblingTitles !== undefined) return this.store.siblingTitles(missingSiblingIds, timeoutMs, filters)
              const rows = await this.store.summaries(missingSiblingIds, timeoutMs, filters)
              return rows.filter(row => visibleSibling(row, filters))
            },
          )
          if (step.status === 'deadline') {
            warnings.push(`${step.message}（同组标题为空，不影响命中）`)
          } else {
            for (const { id, title } of step.value) if (title !== undefined) titles.set(id, title)
          }
        } catch (error) {
          warnings.push(`读取思维链同组标题失败：${toOmbError(error).message}`)
        }
      }
    }

    const orderedMembers = delivery?.includeSiblingTitles === true
      ? new Map([...displayChains].map(([id, chain]) => [id, [...chain.members].sort()]))
      : undefined
    const toHit = (item: ScoredCandidate): RecallHit => {
      let snippet = item.summary.snippet
      if (deferExcerpt && item.summary.evidenceWindows?.length) {
        if (deadline.remainingMs() <= 0) throw new ExcerptDeadlineError()
        snippet = locate(item.summary).summary.snippet
        if (deadline.remainingMs() <= 0) throw new ExcerptDeadlineError()
      }
      const candidate = item.candidate
      const channels = sortChannels(candidate.rawByChannel.keys())
      const rawScores: Partial<Record<RecallChannel, number>> = {}
      for (const channel of channels) {
        const raw = candidate.rawByChannel.get(channel)
        if (raw !== undefined) rawScores[channel] = raw
      }
      const aspects = aspectEvidence.get(candidate.entityId)
      const why = explainHit({ candidate, prior: item.prior, score: item.score })
      if (aspects !== undefined && strict !== undefined) {
        why.push(`aspect:${aspects.matched.length}/${aspects.matched.length + aspects.missing.length} required=${aspects.required}`)
      }
      const offset = offsets.get(candidate.entityId)
      if (offset !== undefined) why.push(`body@${offset}`)
      const memberships = chainMembershipsOf(candidate.entityId, displayChains)
      return {
        entityId: candidate.entityId,
        kind: item.summary.kind,
        ...(item.summary.title === undefined ? {} : { title: item.summary.title }),
        snippet,
        ...(offset === undefined ? {} : { passageOffset: offset }),
        ...(item.summary.previousStatus ? { previousStatus: item.summary.previousStatus } : {}),
        ...(item.summary.childCount === undefined ? {} : { childCount: item.summary.childCount }),
        ...(item.summary.category === undefined ? {} : { category: item.summary.category }),
        ...(item.summary.status === undefined ? {} : { status: item.summary.status }),
        scope: item.summary.scope,
        ...(item.summary.origin === undefined ? {} : { origin: item.summary.origin }),
        updatedAt: item.summary.updatedAt,
        ...(item.summary.eventTime === undefined ? {} : { eventTime: item.summary.eventTime }),
        ...(item.summary.taskId === undefined ? {} : { taskId: item.summary.taskId }),
        lifecycle: item.summary.lifecycle,
        ...(item.summary.supersededAt === undefined ? {} : { supersededAt: item.summary.supersededAt }),
        ...(item.summary.supersededBy === undefined ? {} : { supersededBy: item.summary.supersededBy }),
        ...(item.summary.retractedAt === undefined ? {} : { retractedAt: item.summary.retractedAt }),
        ...(item.summary.validFrom === undefined ? {} : { validFrom: item.summary.validFrom }),
        ...(item.summary.validTo === undefined ? {} : { validTo: item.summary.validTo }),
        score: item.score,
        fusedScore: candidate.fused,
        why,
        channels,
        rawScores,
        chainSiblings: delivery?.includeSiblingTitles === false ? [] : chainSiblingTitles(candidate.entityId, displayChains, titles, orderedMembers),
        ...(memberships.length === 0 ? {} : { chainMemberships: memberships }),
        ...(item.summary.sheets === undefined ? {} : { sheets: item.summary.sheets }),
        historyCount: item.summary.historyCount,
        ...(candidate.link === undefined ? {} : { expanded: true, expansionSeedId: candidate.link.seedId }),
        ...(aspects === undefined
          ? {}
          : {
              aspects: {
                hit: aspects.matched.map(match => facetLabel(match.facet)),
                missing: aspects.missing.map(facetLabel),
                required: aspects.required,
              },
            }),
      }
    }
    let hits: readonly RecallHit[]
    try {
      hits = delivery === undefined ? selected.map(toHit) : delivery.select({
        candidates: (function* () { for (const item of selected) yield toHit(item) })(),
        ...(passages === undefined ? {} : { passages }),
        candidateCount: selected.length,
        chains: displayChains,
        limit: plan.limit,
      })
    } catch (error) {
      if (error instanceof ExcerptDeadlineError) return deadlineEmpty('手动引文定位')
      throw error
    }

    await this.recordRecall(input, hits, warnings, deadline)
    // 访问计数只记当前有效条目：历史条目的访问不该反过来影响当前重排/遗忘。
    const currentHits = hits.filter(hit => hit.lifecycle === 'active').map(hit => hit.entityId)
    if (currentHits.length > 0) await this.markAccessed(currentHits, warnings, deadline)

    return {
      traceId: input.traceId,
      configVersion: this.config.version,
      scenario: plan.scenario,
      query: plan.query,
      hits,
      channelErrors: stageOne.errors,
      channels: stageOne.reports,
      expansion: expansionStats,
      warnings,
      timings: timingsNow(),
    }
  }

  /** 阶段二：计划要求图扩展时才执行；失败只降级为 warning，阶段一结果照常返回。 */
  private async expand(
    plan: RetrievalPlan,
    seedSet: SeedSet,
    warnings: string[],
    nowMs: number,
  ): Promise<ExpansionRunResult> {
    const empty: ExpansionRunResult = { expansions: [], chains: new Map(), warnings: [], outcomes: [] }
    if (plan.expand === 'none') return empty
    try {
      const result = await runExpansionProviders(
        plan,
        { store: this.store, embedder: this.embedder },
        { nowMs, seeds: seedSet.entityIds },
      )
      warnings.push(...result.warnings)
      return result
    } catch (error) {
      warnings.push(`图扩展失败（阶段一结果保留）：${toOmbError(error).message}`)
      return empty
    }
  }

  /**
   * 精排富化：**一次**批量读取（不逐条 `store.get`，也不轮询）。
   * 返回缺失/抛错/端口未实现都退化为中性策略：对应候选保持初排分数，
   * 与其它未富化候选完全一致，不产生位置相关的惩罚或奖励。
   */
  private async priorFeaturesOf(
    ids: readonly string[],
    warnings: string[],
    deadline: Deadline,
  ): Promise<Map<string, EntityPriorFeatures>> {
    const features = new Map<string, EntityPriorFeatures>()
    if (ids.length === 0) return features
    if (this.store.priorFeatures === undefined) {
      if (!this.enrichmentGapReported) {
        this.enrichmentGapReported = true
        warnings.push('存储未实现批量富化读取（priorFeatures）：精排退化为摘要级中性先验。')
      }
      return features
    }
    if (deadline.remainingMs() < MIN_POST_READ_MS) {
      warnings.push('批量富化跳过：召回总预算已用尽（未富化候选按中性先验处理，命中仍有效）')
      return features
    }
    try {
      const read = this.store.priorFeatures.bind(this.store)
      const step = await runWithinDeadline(deadline, '批量富化', timeoutMs => read(ids, timeoutMs))
      if (step.status === 'deadline') {
        warnings.push(`${step.message}（召回总预算不足；未富化候选按中性先验处理，命中仍有效）`)
        return features
      }
      for (const item of step.value) features.set(item.entityId, item)
    } catch (error) {
      if (looksLikeTimeout(error) || deadline.remainingMs() < MIN_POST_READ_MS) {
        warnings.push(`批量富化超出剩余预算（未富化候选按中性先验处理）：${toOmbError(error).message}`)
        return features
      }
      warnings.push(`批量富化失败（未富化候选按中性先验处理）：${toOmbError(error).message}`)
      return features
    }
    if (features.size < ids.length) {
      warnings.push(`批量富化只返回 ${features.size}/${ids.length} 条，其余按中性先验处理`)
    }
    return features
  }

  /**
   * 通道失败证据落库（RET-08）。输入有两部分：
   * - provider 报告的问题（`stageOne.errors`，含 code/retryable）；
   * - 只有报告没有 issue 的失败（例如计划 deadline 已过期时 runner 不启动查询），
   *   按报告 reason 补一条审计行，避免“通道 failed 但错误表为空”。
   *
   * 没有 store 方法时静默跳过（旧 fake 存储）；写失败只加 warning。
   */
  private async recordChannelFailures(
    execution: RecallExecution,
    stageOne: StageOneOutcome,
    warnings: string[],
    deadline: Deadline,
  ): Promise<void> {
    const record = this.store.recordRecallChannelErrors
    if (record === undefined) return
    const base = {
      traceId: execution.traceId,
      ...(execution.sessionId === undefined ? {} : { sessionId: execution.sessionId }),
      ...(execution.plan.query.length === 0 ? {} : { query: execution.plan.query }),
    }
    const entries: RecallChannelErrorInput[] = []
    const covered = new Set<string>()
    for (const issue of stageOne.errors) {
      covered.add(issue.channel)
      entries.push({
        ...base,
        channel: issue.channel,
        code: issue.code,
        message: issue.message.trim().length > 0 ? issue.message : `通道 ${issue.channel} 失败但没有给出错误详情`,
        retryable: issue.retryable,
      })
    }
    for (const report of stageOne.reports) {
      if (report.status !== 'failed' || covered.has(report.channel)) continue
      const deadline = report.reason?.startsWith('deadline:') === true
      entries.push({
        ...base,
        channel: report.channel,
        code: deadline ? 'timeout' : 'internal',
        message: report.reason !== undefined && report.reason.trim().length > 0
          ? report.reason
          : `通道 ${report.channel} 失败但没有给出原因`,
        retryable: deadline,
      })
    }
    if (entries.length === 0) return
    // 审计写入单独限时：它是证据，不是召回前置条件，不能挤掉摘要/富化预算。
    if (deadline.remainingMs() < MIN_POST_WRITE_MS) {
      warnings.push('通道错误审计写入跳过：召回总预算已用尽（错误证据仍保留在 channelErrors/warnings）。')
      return
    }
    const auditBudget = createDeadline(
      Math.min(Math.max(0, deadline.remainingMs()), CHANNEL_AUDIT_MAX_MS),
    )
    try {
      const step = await runWithinDeadline(auditBudget, '通道错误审计', timeoutMs => record.call(this.store, entries, timeoutMs))
      if (step.status === 'deadline') {
        warnings.push(`${step.message}（通道错误证据仍保留在 channelErrors/warnings，召回结果不受影响）`)
      }
    } catch (error) {
      if (looksLikeTimeout(error)) {
        warnings.push(`通道错误审计写入超出召回预算（服务端已取消；错误证据仍保留在 channelErrors/warnings，召回结果不受影响）：${toOmbError(error).message}`)
      } else {
        warnings.push(`通道错误审计写入失败（召回结果不受影响）：${toOmbError(error).message}`)
      }
    }
  }

  private async recordRecall(
    execution: RecallExecution,
    hits: readonly RecallHit[],
    warnings: string[],
    deadline: Deadline,
  ): Promise<void> {
    const events: RecallEventInput[] = []
    hits.forEach((hit, index) => {
      for (const channel of hit.channels) {
        const rawScore = hit.rawScores[channel]
        if (rawScore === undefined) continue
        events.push({
          traceId: execution.traceId,
          ...(execution.sessionId === undefined ? {} : { sessionId: execution.sessionId }),
          ...(execution.turnId === undefined ? {} : { turnId: execution.turnId }),
          ...(execution.plan.query.length === 0 ? {} : { query: execution.plan.query }),
          ...(execution.trigger === undefined ? {} : { trigger: execution.trigger }),
          entityId: hit.entityId,
          channel,
          rank: index + 1,
          rawScore,
          fusedScore: hit.fusedScore,
          injected: execution.injected,
        })
      }
    })
    if (events.length === 0) return
    if (deadline.remainingMs() < MIN_POST_WRITE_MS) {
      warnings.push('recall_event 写入跳过：召回总预算已用尽（命中结果仍有效；事件审计缺失不改变召回语义）。')
      return
    }
    try {
      const step = await runWithinDeadline(
        deadline,
        'recall_event 写入',
        timeoutMs => this.store.recordRecall(events, timeoutMs),
      )
      if (step.status === 'deadline') {
        warnings.push(`${step.message}（召回总预算不足；批量插入是单条语句：服务端要么整批提交要么回滚，不会半写；命中结果仍返回）`)
      }
    } catch (error) {
      if (looksLikeTimeout(error)) {
        warnings.push(`recall_event 写入超出召回总预算（服务端已取消整批写入，不会半写；命中结果仍返回）：${toOmbError(error).message}`)
      } else {
        warnings.push(`recall_event 写入失败：${toOmbError(error).message}`)
      }
    }
  }

  /**
   * 访问计数：只记当前有效条目，且只在剩余预算内尽力更新。
   * 它不是召回结果的一部分；预算不足直接跳过，超时只留 warning，不把召回判失败。
   */
  private async markAccessed(ids: readonly string[], warnings: string[], deadline: Deadline): Promise<void> {
    const mark = this.store.markAccessed
    if (mark === undefined) return
    if (deadline.remainingMs() < MIN_POST_WRITE_MS) return
    try {
      const step = await runWithinDeadline(deadline, '访问计数更新', timeoutMs => mark.call(this.store, ids, timeoutMs))
      if (step.status === 'deadline') warnings.push(`${step.message}（不影响召回结果）`)
    } catch {
      // 访问计数失败一直是最佳努力：旧实现也吞掉，不新增用户可见噪声。
    }
  }
}
