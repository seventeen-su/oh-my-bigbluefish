import type { Category } from '../domain/entity.js'
import { RECALL_SCENARIOS } from './constants.js'
import { DEFAULT_TIME_ZONE } from './timezone.js'
import type { RecallChannel, RecallScenario } from './types.js'

/**
 * 检索配置是唯一可审计的权重/门控/重排先验来源。
 *
 * 不变量：
 * - 场景权重只在这里定义；引擎、通道、融合、重排都从配置读，不写死常量。
 * - 修改权重必须同时升 `version`，方便 recall_event / 基准报告对上版本。
 * - 原始分门控按通道设下限（各通道原始分不在同一量纲：ts_rank_cd ≈0.0x，
 *   vector cosine ≈0.5+，trigger 是权重和，state_board 0.5~1.1）。
 * - 融合层门控是**相对/一致性**规则（见 `FusionGate`）：RRF 分是排名融合分不是概率，
 *   不能当绝对相关性保证；`fusedFloor` 只留作 0/负分的健全性下限。
 * - 日历日语义（今天/昨天/前天）按 `timezone`（IANA）算，见 retrieval/timezone.ts。
 */
export interface ScenarioWeights {
  readonly trigger: number
  readonly fulltext: number
  readonly single_char: number
  readonly vector: number
  readonly time: number
  readonly state_board: number
  readonly links: number
}

/**
 * 融合层门控：把「未校准的 RRF 分」换成两种可解释的相对证据。
 *
 * - `relativeFloor`：候选融合分 / 本轮最高融合分 ≥ 该比例。RRF 分只保证「同一次查询内
 *   谁比谁强」，所以只能做相对比较；绝对分在不同查询、不同通道权重下没有可比性。
 * - `minChannels`：至少有几个通道的原始分达到各自下限（多通道共识）。
 * - `singleChannelRank`：单通道候选的通道名次 ≤ 该值即视为精确命中（排名共识），
 *   可以单独通过一致性与相对门控；图扩展候选看它来源种子的名次。
 *
 * `relativeFloor=0.35 / minChannels=2 / singleChannelRank=5` 的含义：单通道排名第 6 名
 * 以后必须有第二个通道佐证；单通道末位（例如 rank 50 的 state_board，融合分
 * 0.2/(60+50)=0.001818，高于旧的绝对下限 0.0015）不再默认通过。
 */
export interface FusionGate {
  readonly relativeFloor: number
  readonly minChannels: number
  readonly singleChannelRank: number
}

/**
 * 绝对相关性证据：相对/共识门控只能说明「本轮谁比谁强」，不能说明「这条和查询
 * 真的相关」——一个查询里全是弱候选时，相对最高分照样能通过。所以每个返回的候选
 * 还必须至少有一条**绝对证据**（精确字面触发、达到校准下限的全文分/向量余弦等）。
 *
 * 阈值全部来自真实 PostgreSQL 语料 + 本地 BGE 模型的实测（见下方各字段注释），
 * 不是编出来的常数；改阈值必须同时更新校准测试。
 *
 * `null` 表示关闭绝对门控（仅用于隔离相对门控的单元测试或显式结构查询）。
 */
export interface AbsoluteGate {
  /** trigger 字面 key 命中的原始分下限：store 的 trigger raw 是命中 key 权重和。 */
  readonly trigger: number
  /**
   * 全文 ts_rank_cd/ts_rank 的绝对下限（两阶段排序的出分口径）。
   *
   * 校准数据（10 条真实中文/英文查询 × 14 条记忆，2026-11-29）：
   * - 相关 top1：0.0215 / 0.0243 / 0.0291 / 0.0320 / 0.0327 / 0.0347 / 0.0386 / 0.0405 / 0.0422 / 0.1000；
   * - 同词诱饵（部署/测试/池 共享）最高 0.0174，完全无关查询最高 0.0130。
   * 取 0.025：高于诱饵/无关上界（0.0174）43%，低于 9/10 条相关 top1；
   * 唯一低于它的是短查询「修 bug 的测试流程」0.0215，由 vector 绝对证据兜住。
   * 它高于通道原始分下限 0.02，因此不会退化成「过 raw 门就等于绝对相关」。
   */
  readonly fulltext: number
  /**
   * 向量 cosine 的绝对下限（BGE 查询侧带指令前缀）。
   *
   * 校准数据（同一语料，query 加 `为这个句子生成表示以用于检索相关文章：`）：
   * - 相关中文 top1：0.5645 / 0.5758 / 0.5961 / 0.6248 / 0.6650 / 0.6799 / 0.6811 / 0.7366 / 0.8595；
   * - 同词诱饵最高 0.4324，完全无关查询最高 0.4483。
   * 取 0.52：高于无关上界 16%，低于相关中文下界 8.6%；英文相关查询的 0.4594
   * 低于该值，但它由全文绝对证据（0.1000）兜住——每个候选只需一条绝对证据。
   */
  readonly vector: number
  /**
   * 单字回退的绝对下限：连续子串 raw=1.0，散落命中 raw=0.5（见 searchSingleChar）。
   * 0.99 只认连续子串，散落命中不构成绝对证据。
   */
  readonly singleChar: number
}

const DEFAULT_ABSOLUTE_GATE: AbsoluteGate = Object.freeze({
  trigger: 0.9,
  fulltext: 0.025,
  vector: 0.52,
  singleChar: 0.99,
})

/**
 * 严格自动召回（T1 注入）的切面门控参数。T2 手动检索、T0 结构查询不启用。
 *
 * 设计口径（见 retrieval/strict.ts）：切面数 n 的通过门槛是
 * `max(3, ceil(n × spanCoverage))`；n ≤ 3 时按「缺一即可」（n-1，至少 1）放宽，
 * 且始终至少有 1 个锚点命中或 `minContentFacets` 个内容切面命中。
 * `required` 在编译期算好写进计划，重放不受当前配置影响。
 */
export interface StrictRecallConfig {
  /** 至少命中几个切面（n 足够大时生效）。 */
  readonly minFacets: number
  /** 切面跨度：`ceil(n × spanCoverage)`。 */
  readonly spanCoverage: number
  /** 没有锚点时，至少要有几个非项目内容切面命中。 */
  readonly minContentFacets: number
  /** 一次最多提取几个切面（5–8；多出来的按锚点优先/意图优先丢弃）。 */
  readonly maxFacets: number
  /** 锚点切面最多几个（其余名额给内容切面）。 */
  readonly maxAnchors: number
  /** CJK 短语的 bigram 覆盖率下限（部分命中时）。 */
  readonly bigramRatio: number
  /** CJK 长短语的连续公共子串下限（字）。 */
  readonly minSharedChars: number
  /** CJK 内容切面的最短长度（字）。 */
  readonly minCjkLength: number
  /** 拉丁内容切面的最短长度；`t1`/`v7` 这类 2 字符带数字的另算。 */
  readonly minLatinLength: number
}

export interface RerankPriors {
  /** 分类先验：fact/clue/event 分场景取值。 */
  readonly category: Readonly<Record<Category, number>>
  /** 命中作用域与请求项目一致时的乘数。 */
  readonly projectScope: number
  /** 新近度乘数：按半衰期衰减到 1 与 `recency` 之间。 */
  readonly recency: number
  readonly pinned: number
  /** 属性 标签/tags 含「偏好」时的乘数。 */
  readonly preferenceTag: number
  /** 使用证据（Reference/Utilization/Validation 的平滑置信度）触发的乘数上限。 */
  readonly adopted: number
  /** 被用户否定/证伪的负向乘数（只在实际 refutationRate > 0 时生效）。 */
  readonly refuted: number
  /** 来源为后台自动生成（origin 含 job/auto/...）时的降权乘数。 */
  readonly jobOrigin: number
  /** 链路强度（图扩展分）触发的乘数上限。 */
  readonly linkStrength: number
  /** 状态机有历史版本时的乘数（追踪密度的侧写，不是采用率替代）。 */
  readonly history: number
  /** 实体置信度触发的乘数上限。 */
  readonly confidence: number
  /**
   * 历史条目（superseded/retracted）的降权乘数：只在显式历史检索里出现，
   * 但绝不能因为被召回就当成当前事实加分；≤1，缺省 0.6。
   */
  readonly superseded: number
}

export interface ScenarioConfig {
  readonly weights: ScenarioWeights
  /** time 通道与重排时间衰减使用的默认回看天数。 */
  readonly timeWindowDays: number
  readonly priors: RerankPriors
  /** 场景级融合门控校准：按场景放宽/收紧单通道排名共识；缺省用全局 `fusionGate`。 */
  readonly gate?: FusionGate
}

export interface RetrievalConfig {
  /** 权重/门控版本；每次调整权重升版本。 */
  readonly version: string
  readonly rrfK: number
  /** 每通道进入阶段二图扩展的种子数。 */
  readonly seedLimit: number
  /** 每通道最多取多少条阶段一命中。 */
  readonly channelLimit: number
  /** 图扩展跳数衰减：1 跳 / 2 跳。 */
  readonly hopDecay: Readonly<Record<1 | 2, number>>
  /** 每通道原始分绝对下限。 */
  readonly channelFloors: Readonly<Record<RecallChannel, number>>
  /**
   * 融合分**绝对**下限。RRF 分未校准，这个值只挡 0/负分与明显无效的融合结果，
   * 不承担相关性过滤职责；相关性由 `fusionGate` 的相对/一致性规则判断。
   */
  readonly fusedFloor: number
  /**
   * 手动检索（omb_recall）的最低相关度：只保留分数 ≥ 本轮最高分 × 该比例的命中。
   * 与 T1 的多切面严格门不同，它只挡住“同项目/同词”的低分候选，不要求多通道共识。
   */
  readonly manualScoreFloor: number
  /**
   * 手动检索的强向量绝对下限：只命中向量、没有全文/锚点共识时，cosine 必须达到该值。
   * 0.60 高于无关查询上界（0.4483）与真实校准中最低相关 top1（0.5645）之间，
   * 宁可返回“无强相关记忆”，也不让 nonsense query 靠 0.52–0.57 的向量分混进来。
   */
  readonly manualVectorStrongFloor: number
  /** 手动检索的向量共识下限：向量达到该值且有全文/锚点证据时才保留。 */
  readonly manualVectorConsensusFloor: number
  /** 融合层相对/一致性门控（全局缺省；场景可覆盖）。 */
  readonly fusionGate: FusionGate
  /**
   * 严格自动召回的切面门控参数；只在请求显式 `strict: true`（T1 注入）且
   * 不是显式通道结构查询时生效。
   */
  readonly strictRecall: StrictRecallConfig
  /**
   * 绝对相关性门控（每个返回候选至少一条绝对证据）；`null` 显式关闭，
   * 只用于隔离相对门控的单测或调用方明确声明的结构查询。
   */
  readonly absoluteGate: AbsoluteGate | null
  /** 查询日历日（今天/昨天/前天）使用的 IANA 时区；显式配置，不读宿主本地时区。 */
  readonly timezone: string
  /** 全文零命中时，查询归一化长度 ≤ 该值才跑单字回退。 */
  readonly singleCharMaxQueryLength: number
  readonly defaultLimit: number
  readonly maxLimit: number
  /** 最多解析多少个思维链组的成员（避免一次召回打爆读取）。 */
  readonly maxChainGroups: number
  /**
   * 精排富化窗口的**下限**：初排（全部候选，只用摘要级特征）之后，对前
   * `max(rerankEnrichTopK, limit)` 名做一次批量富化再精排。窗口取 max 保证
   * 所有返回结果都拿到富化证据，截断位置本身不会造成隐性惩罚/奖励。
   */
  readonly rerankEnrichTopK: number
  readonly rerankHalfLifeDays: number
  readonly scenarios: Readonly<Record<RecallScenario, ScenarioConfig>>
}

const NEUTRAL_CATEGORY: Readonly<Record<Category, number>> = { fact: 1, clue: 1, event: 1 }

/** 融合层门控缺省：单通道只保留前 5 名，更深的单通道命中必须有第二个通道佐证。 */
const DEFAULT_FUSION_GATE: FusionGate = Object.freeze({
  relativeFloor: 0.35,
  minChannels: 2,
  singleChannelRank: 5,
})

/**
 * 严格自动召回缺省：5 个切面时要求 3 个命中（用户建议的 3/5），8 个切面时 4 个；
 * 短语部分覆盖要过半 bigram 或 4 个连续字。数值来自对抗语料校准
 * （tests/v7/integration/strict-recall.test.ts + unit/retrieval/strict.test.ts）。
 */
const DEFAULT_STRICT_RECALL: StrictRecallConfig = Object.freeze({
  minFacets: 3,
  spanCoverage: 0.6,
  minContentFacets: 3,
  maxFacets: 8,
  maxAnchors: 4,
  bigramRatio: 0.5,
  minSharedChars: 4,
  minCjkLength: 2,
  minLatinLength: 3,
})

function priors(overrides: Partial<RerankPriors> = {}): RerankPriors {
  return {
    category: NEUTRAL_CATEGORY,
    projectScope: 1,
    recency: 1,
    pinned: 1,
    preferenceTag: 1,
    adopted: 1,
    refuted: 0.8,
    jobOrigin: 1,
    linkStrength: 1,
    history: 1,
    confidence: 1,
    superseded: 0.6,
    ...overrides,
  }
}

/**
 * 默认配置。场景权重来自 SPEC §7.2：
 * - manual：全文/向量为主；
 * - tool-before：触发匹配加权；
 * - tool-error：错误签名/事件类加权；
 * - session-start：状态机/偏好加权；
 * - last-time：时间窗放宽、时间通道加权。
 *
 * `session-start` 的门控放宽到单通道前 10 名：看板/偏好本身就是单通道信号，
 * 当前项目在做什么不该因为「只出现在 state_board 的第 7 条」被丢掉。
 */
export const DEFAULT_RETRIEVAL_CONFIG: RetrievalConfig = Object.freeze({
  version: 'v7-retrieval-6',
  rrfK: 60,
  seedLimit: 8,
  channelLimit: 50,
  hopDecay: Object.freeze({ 1: 0.5, 2: 0.25 }),
  channelFloors: Object.freeze({
    trigger: 0.5,
    fulltext: 0.02,
    single_char: 0.2,
    // 校准（真实 BGE 查询前缀 cosine）：无关查询 top1 最高 0.4483，相关中文最低 0.5645。
    // 0.45 只做「进入融合」的原始分下限（略高于无关上界），相关性由 absoluteGate.vector 判定。
    vector: 0.45,
    time: 0.2,
    state_board: 0.45,
    links: 0.1,
  }),
  fusedFloor: 0.0015,
  manualScoreFloor: 0.55,
  manualVectorStrongFloor: 0.6,
  manualVectorConsensusFloor: 0.52,
  fusionGate: DEFAULT_FUSION_GATE,
  strictRecall: DEFAULT_STRICT_RECALL,
  absoluteGate: DEFAULT_ABSOLUTE_GATE,
  timezone: DEFAULT_TIME_ZONE,
  singleCharMaxQueryLength: 2,
  defaultLimit: 10,
  maxLimit: 50,
  maxChainGroups: 8,
  rerankEnrichTopK: 24,
  rerankHalfLifeDays: 30,
  scenarios: Object.freeze({
    manual: {
      weights: { trigger: 0.4, fulltext: 1, single_char: 0.5, vector: 1, time: 0.3, state_board: 0.2, links: 0.5 },
      timeWindowDays: 7,
      priors: priors({
        category: { fact: 1.05, clue: 0.95, event: 0.85 },
        projectScope: 1.05,
        recency: 1.1,
        pinned: 1.1,
        preferenceTag: 1.05,
        adopted: 1.1,
        jobOrigin: 0.9,
        linkStrength: 1.1,
        history: 1.05,
        confidence: 1.05,
      }),
    },
    'tool-before': {
      weights: { trigger: 1.4, fulltext: 0.7, single_char: 0.3, vector: 0.4, time: 0.3, state_board: 0.2, links: 0.4 },
      timeWindowDays: 7,
      priors: priors({
        projectScope: 1.05,
        recency: 1.1,
        pinned: 1.1,
        adopted: 1.1,
        jobOrigin: 0.9,
        linkStrength: 1.1,
        confidence: 1.05,
      }),
    },
    'tool-error': {
      weights: { trigger: 1.6, fulltext: 0.6, single_char: 0.3, vector: 0.4, time: 0.5, state_board: 0.6, links: 0.4 },
      timeWindowDays: 30,
      priors: priors({
        category: { fact: 1, clue: 1.05, event: 1.2 },
        projectScope: 1.05,
        recency: 1.1,
        pinned: 1.1,
        adopted: 1.1,
        jobOrigin: 0.9,
        linkStrength: 1.1,
        confidence: 1.05,
      }),
    },
    'session-start': {
      weights: { trigger: 0.5, fulltext: 0.6, single_char: 0.2, vector: 0.4, time: 0.4, state_board: 1.5, links: 0.6 },
      timeWindowDays: 14,
      priors: priors({
        category: { fact: 1.05, clue: 0.95, event: 0.9 },
        projectScope: 1.1,
        recency: 1.05,
        pinned: 1.15,
        preferenceTag: 1.2,
        adopted: 1.1,
        jobOrigin: 0.9,
        linkStrength: 1.05,
        history: 1.1,
        confidence: 1.05,
      }),
      gate: Object.freeze({ ...DEFAULT_FUSION_GATE, singleChannelRank: 10 }),
    },
    'last-time': {
      weights: { trigger: 0.4, fulltext: 0.7, single_char: 0.3, vector: 0.4, time: 1.5, state_board: 0.4, links: 0.5 },
      timeWindowDays: 60,
      priors: priors({
        projectScope: 1.05,
        recency: 1.15,
        pinned: 1.1,
        adopted: 1.1,
        jobOrigin: 0.9,
        linkStrength: 1.05,
        confidence: 1.05,
      }),
    },
  }),
})

export interface RerankPriorOverrides {
  readonly category?: Partial<Record<Category, number>>
  readonly projectScope?: number
  readonly recency?: number
  readonly pinned?: number
  readonly preferenceTag?: number
  readonly adopted?: number
  readonly jobOrigin?: number
  readonly linkStrength?: number
  readonly history?: number
  readonly confidence?: number
  readonly superseded?: number
}

export interface ScenarioConfigOverrides {
  readonly weights?: Partial<ScenarioWeights>
  readonly timeWindowDays?: number
  readonly priors?: RerankPriorOverrides
  /** 场景级融合门控校准；只覆盖显式给出的字段，其余沿用全局 `fusionGate`。 */
  readonly gate?: Partial<FusionGate>
}

export interface RetrievalConfigOverrides {
  readonly version?: string
  readonly rrfK?: number
  readonly seedLimit?: number
  readonly channelLimit?: number
  readonly hopDecay?: Partial<Record<1 | 2, number>>
  readonly channelFloors?: Partial<Record<RecallChannel, number>>
  readonly fusedFloor?: number
  readonly manualScoreFloor?: number
  readonly manualVectorStrongFloor?: number
  readonly manualVectorConsensusFloor?: number
  readonly fusionGate?: Partial<FusionGate>
  /** 严格自动召回切面门控参数；只覆盖显式字段。 */
  readonly strictRecall?: Partial<StrictRecallConfig>
  /**
   * 绝对门控覆盖：对象 = 覆盖显式字段；`null` = 关闭绝对门控。
   * 不传 = 沿用默认校准值；禁止静默用 0 关闭，必须显式写 `null`。
   */
  readonly absoluteGate?: Partial<AbsoluteGate> | null
  /** IANA 时区；插件组合根会按配置/宿主显式传入。 */
  readonly timezone?: string
  readonly singleCharMaxQueryLength?: number
  readonly defaultLimit?: number
  readonly maxLimit?: number
  readonly maxChainGroups?: number
  readonly rerankEnrichTopK?: number
  readonly rerankHalfLifeDays?: number
  readonly scenarios?: Partial<Record<RecallScenario, ScenarioConfigOverrides>>
}

function mergePriors(base: RerankPriors, override?: RerankPriorOverrides): RerankPriors {
  if (override === undefined) return base
  const category = { ...base.category, ...(override.category ?? {}) }
  return {
    ...base,
    ...(override.category === undefined ? {} : { category }),
    ...(override.projectScope === undefined ? {} : { projectScope: override.projectScope }),
    ...(override.recency === undefined ? {} : { recency: override.recency }),
    ...(override.pinned === undefined ? {} : { pinned: override.pinned }),
    ...(override.preferenceTag === undefined ? {} : { preferenceTag: override.preferenceTag }),
    ...(override.adopted === undefined ? {} : { adopted: override.adopted }),
    ...(override.jobOrigin === undefined ? {} : { jobOrigin: override.jobOrigin }),
    ...(override.linkStrength === undefined ? {} : { linkStrength: override.linkStrength }),
    ...(override.history === undefined ? {} : { history: override.history }),
    ...(override.confidence === undefined ? {} : { confidence: override.confidence }),
    ...(override.superseded === undefined ? {} : { superseded: override.superseded }),
  }
}

function mergeGate(base: FusionGate, override?: Partial<FusionGate>): FusionGate {
  if (override === undefined) return base
  return {
    relativeFloor: override.relativeFloor ?? base.relativeFloor,
    minChannels: override.minChannels ?? base.minChannels,
    singleChannelRank: override.singleChannelRank ?? base.singleChannelRank,
  }
}

function mergeScenarios(
  base: RetrievalConfig,
  globalGate: FusionGate,
  override: RetrievalConfigOverrides['scenarios'] = {},
): Record<RecallScenario, ScenarioConfig> {
  const scenarios = {} as Record<RecallScenario, ScenarioConfig>
  for (const name of RECALL_SCENARIOS) {
    const baseScenario = base.scenarios[name]
    // 场景门控 = 全局门控 + 该场景相对默认全局的校准差 + 调用方显式覆盖。
    // 这样全局改 relativeFloor 时，只校准了 singleChannelRank 的场景也会跟着走。
    const delta = baseScenario.gate === undefined ? {} : diffGate(baseScenario.gate, base.fusionGate)
    const gate = mergeGate(mergeGate(globalGate, delta), override[name]?.gate)
    const scenarioOverride = override[name]
    const baseWithGate: ScenarioConfig = { ...baseScenario, gate }
    if (scenarioOverride === undefined) {
      scenarios[name] = baseWithGate
      continue
    }
    scenarios[name] = {
      ...baseWithGate,
      weights: { ...baseWithGate.weights, ...(scenarioOverride.weights ?? {}) },
      timeWindowDays: scenarioOverride.timeWindowDays ?? baseWithGate.timeWindowDays,
      priors: mergePriors(baseWithGate.priors, scenarioOverride.priors),
    }
  }
  return scenarios
}

/** 场景门控相对全局门控的差分（只保留真正不同的字段）。 */
function diffGate(gate: FusionGate, globalGate: FusionGate): Partial<FusionGate> {
  return {
    ...(gate.relativeFloor === globalGate.relativeFloor ? {} : { relativeFloor: gate.relativeFloor }),
    ...(gate.minChannels === globalGate.minChannels ? {} : { minChannels: gate.minChannels }),
    ...(gate.singleChannelRank === globalGate.singleChannelRank ? {} : { singleChannelRank: gate.singleChannelRank }),
  }
}

function mergeAbsoluteGate(override: RetrievalConfigOverrides['absoluteGate']): AbsoluteGate | null {
  if (override === null) return null
  if (override === undefined) return DEFAULT_ABSOLUTE_GATE
  return {
    trigger: override.trigger ?? DEFAULT_ABSOLUTE_GATE.trigger,
    fulltext: override.fulltext ?? DEFAULT_ABSOLUTE_GATE.fulltext,
    vector: override.vector ?? DEFAULT_ABSOLUTE_GATE.vector,
    singleChar: override.singleChar ?? DEFAULT_ABSOLUTE_GATE.singleChar,
  }
}

/** 生成一份可审计的检索配置；只替换显式给出的字段，其余沿用默认值。 */
export function createRetrievalConfig(overrides: RetrievalConfigOverrides = {}): RetrievalConfig {
  const fusionGate = mergeGate(DEFAULT_RETRIEVAL_CONFIG.fusionGate, overrides.fusionGate)
  const scenarios = mergeScenarios(DEFAULT_RETRIEVAL_CONFIG, fusionGate, overrides.scenarios)
  return {
    version: overrides.version ?? DEFAULT_RETRIEVAL_CONFIG.version,
    rrfK: overrides.rrfK ?? DEFAULT_RETRIEVAL_CONFIG.rrfK,
    seedLimit: overrides.seedLimit ?? DEFAULT_RETRIEVAL_CONFIG.seedLimit,
    channelLimit: overrides.channelLimit ?? DEFAULT_RETRIEVAL_CONFIG.channelLimit,
    hopDecay: {
      ...DEFAULT_RETRIEVAL_CONFIG.hopDecay,
      ...(overrides.hopDecay ?? {}),
    },
    channelFloors: {
      ...DEFAULT_RETRIEVAL_CONFIG.channelFloors,
      ...(overrides.channelFloors ?? {}),
    },
    fusedFloor: overrides.fusedFloor ?? DEFAULT_RETRIEVAL_CONFIG.fusedFloor,
    manualScoreFloor: overrides.manualScoreFloor ?? DEFAULT_RETRIEVAL_CONFIG.manualScoreFloor,
    manualVectorStrongFloor: overrides.manualVectorStrongFloor ?? DEFAULT_RETRIEVAL_CONFIG.manualVectorStrongFloor,
    manualVectorConsensusFloor: overrides.manualVectorConsensusFloor ?? DEFAULT_RETRIEVAL_CONFIG.manualVectorConsensusFloor,
    fusionGate,
    strictRecall: {
      ...DEFAULT_RETRIEVAL_CONFIG.strictRecall,
      ...(overrides.strictRecall ?? {}),
    },
    absoluteGate: mergeAbsoluteGate(overrides.absoluteGate),
    timezone: overrides.timezone ?? DEFAULT_RETRIEVAL_CONFIG.timezone,
    singleCharMaxQueryLength: overrides.singleCharMaxQueryLength ?? DEFAULT_RETRIEVAL_CONFIG.singleCharMaxQueryLength,
    defaultLimit: overrides.defaultLimit ?? DEFAULT_RETRIEVAL_CONFIG.defaultLimit,
    maxLimit: overrides.maxLimit ?? DEFAULT_RETRIEVAL_CONFIG.maxLimit,
    maxChainGroups: overrides.maxChainGroups ?? DEFAULT_RETRIEVAL_CONFIG.maxChainGroups,
    rerankEnrichTopK: overrides.rerankEnrichTopK ?? DEFAULT_RETRIEVAL_CONFIG.rerankEnrichTopK,
    rerankHalfLifeDays: overrides.rerankHalfLifeDays ?? DEFAULT_RETRIEVAL_CONFIG.rerankHalfLifeDays,
    scenarios,
  }
}
