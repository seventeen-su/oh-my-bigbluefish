import type { AbsoluteGate, FusionGate, RetrievalConfig } from './config.js'
import type { FusionCandidate } from './fuse.js'
import { sortChannels } from './fuse.js'
import type { RecallChannel } from './types.js'

/**
 * 门控（SPEC §7.2 / 不变量 5）：原始分下限按通道分别设；融合层用**相对/一致性**规则；
 * 最后还有一道**绝对相关性**：相对/共识只能说明「本轮谁比谁强」，不能说明「这条真的相关」。
 *
 * 为什么不用融合分绝对下限做相关性判断：RRF 是 `sum(weight/(rrfK+rank))`，是排名融合分，
 * 不是概率、也没有跨查询可比的量纲。旧规则 `fused >= 0.0015` 几乎什么都能过：
 * 单通道末位 `state_board` 第 50 名在 manual 场景是 `0.2/(60+50)=0.001818`，已经高于下限，
 * 于是「单通道末位弱候选」被默认放行。现在的四道规则：
 *
 * 1. 原始分门控（不变）：至少一个通道的 `rawScore >= channelFloor`，否则 below-raw；
 * 2. 绝对健全性：`fused >= fusedFloor`，只挡 0/负分与明显无效的融合结果，否则 below-fused；
 * 3. 一致性（共识）：有 ≥ `minChannels` 个通道的原始分达标，**或**候选自身通道名次
 *    ≤ `singleChannelRank`（精确单通道强命中），**或**它是来自精确种子的图扩展；
 *    否则 no-consensus；
 * 4. 相对：`fused >= 本轮最高融合分 × relativeFloor`，同样的排名共识/图扩展豁免，
 *    否则 below-relative；
 * 5. 绝对相关性：每个**返回**的候选至少有一条绝对证据（精确 trigger 命中、全文分/向量余弦
 *    达到真实语料校准的下限、连续单字子串、或来自有绝对证据种子的图扩展），否则
 *    no-absolute。一个都没有时整个结果为空（`no-absolute-evidence`），宁可空也不注入噪声。
 *
 * 显式通道限定的结构查询（T0 状态看板）跳过第 5 道：它问的不是“语义相关”，而是
 * “当前项目有哪些进行中/阻塞状态”，由 filters + state_board 谓词负责。
 *
 * 单通道末位（rank 50，ratio 0.11）在第 3 步被拒；单通道第 1–5 名的精确命中即使
 * 融合分只有最高分的一小部分也保留，不会误杀。不达标的候选宁可不返回，
 * 并且**保留每一条被淘汰的原因与证据**，供 explain 组装 whyNot。
 */

export type GateRejectionCode = 'below-raw' | 'below-fused' | 'below-relative' | 'no-consensus' | 'no-absolute'

export interface GateRejection {
  readonly entityId: string
  readonly code: GateRejectionCode
  /** 淘汰时的融合分（审计用；below-raw 时它不一定低于 fusedFloor）。 */
  readonly fused: number
  /** 这一条对照的下限：below-raw 用通道原始分下限，below-fused 用绝对下限，below-relative 用比例。 */
  readonly floor: number
  /** below-raw 时原始分最接近下限的通道；没有通道证据的候选没有这个字段。 */
  readonly channel?: RecallChannel
  readonly rawScore?: number
  /** 达到通道下限的通道数（一致性门控证据）。 */
  readonly channels?: number
  /** 候选最好的通道名次；图扩展候选给来源种子的名次（排名共识证据）。 */
  readonly rank?: number
  /** below-relative：本轮参照融合分与候选/参照比例。 */
  readonly reference?: number
  readonly ratio?: number
}

/** 本次门控实际生效的下限快照，来源只有 RetrievalConfig + 计划，便于审计“用哪套阈值算的”。 */
export interface GateFloors {
  readonly channel: Readonly<Record<RecallChannel, number>>
  readonly fused: number
  readonly fusion: FusionGate
  /** 绝对相关性下限；`null` = 关闭（或结构查询跳过）。 */
  readonly absolute: AbsoluteGate | null
  /** 本次是否按结构查询跳过了绝对相关性判定。 */
  readonly structural: boolean
  /** 本次是否允许 time 通道作为纯时间查询的结构绝对证据。 */
  readonly timeStructural: boolean
  /** 相对门控的参照分（本轮通过原始分门控的最高融合分）；没有候选时缺省。 */
  readonly reference?: number
}

export interface GateOutcome {
  readonly passed: readonly FusionCandidate[]
  readonly belowRaw: number
  readonly belowFused: number
  readonly belowRelative: number
  readonly belowConsensus: number
  /** 通过了相对/共识但**没有绝对证据**而被淘汰的候选数。 */
  readonly belowAbsolute: number
  /** 每条被淘汰候选的原因；长度恒等于五个 below 计数之和。 */
  readonly rejected: readonly GateRejection[]
  readonly floors: GateFloors
}

export interface GateOptions {
  /** T2 已按各通道原始分、共识与显式结构条件核实的直接证据。 */
  readonly manualEvidenceIds?: ReadonlySet<string>
  /**
   * 结构查询（显式 channels 限定，例如 T0 状态看板）：跳过绝对相关性判定。
   * 只有计划里带显式 channels 时才为 true；普通语义召回必须走绝对门控。
   */
  readonly structural?: boolean
  /**
   * 纯时间查询（查询里有"昨天/最近 N 天"等相对时间词）：允许 time 通道以
   * `channelFloors.time` 作为结构绝对证据。否则「昨天做了什么」这类没有内容词的
   * 查询会永远空——它问的不是语义相似，而是时间窗内的事件。
   */
  readonly timeStructural?: boolean
}

interface RawMiss {
  readonly channel: RecallChannel
  readonly rawScore: number
  readonly floor: number
}

/** 候选的证据视图：哪些通道达标、排名共识来自哪里。 */
interface Evidence {
  readonly candidate: FusionCandidate
  /** 原始分达到该通道下限的通道（按 RECALL_CHANNELS 顺序）。 */
  readonly channels: readonly RecallChannel[]
  /** 其中阶段一通道的最好名次（links 是派生通道，没有名次）。 */
  readonly bestRank: number | undefined
  /** 图扩展候选：来源种子的名次与通道。 */
  readonly seedRank: number | undefined
  /** 只有 links 通道的候选（阶段一没有直接命中，完全靠图扩展带来）。 */
  readonly expansionOnly: boolean
}

/**
 * 淘汰理由要说“差多少”，所以挑原始分**最接近**该通道下限的一条通道证据：
 * 差距 = raw - floor，取最大者（仍为负值），而不是简单取原始分最高的通道。
 */
function closestRawMiss(
  candidate: FusionCandidate,
  floors: Readonly<Record<RecallChannel, number>>,
): RawMiss | undefined {
  let best: RawMiss | undefined
  let bestGap = Number.NEGATIVE_INFINITY
  for (const channel of sortChannels(candidate.rawByChannel.keys())) {
    const rawScore = candidate.rawByChannel.get(channel)
    if (rawScore === undefined) continue
    const floor = floors[channel]
    const gap = rawScore - floor
    if (gap > bestGap) {
      bestGap = gap
      best = { channel, rawScore, floor }
    }
  }
  return best
}

function evidenceOf(candidate: FusionCandidate, config: RetrievalConfig): Evidence {
  const channels: RecallChannel[] = []
  let bestRank: number | undefined
  for (const channel of sortChannels(candidate.rawByChannel.keys())) {
    const rawScore = candidate.rawByChannel.get(channel)
    if (rawScore === undefined || rawScore < config.channelFloors[channel]) continue
    channels.push(channel)
    if (channel === 'links') continue
    const rank = candidate.rankByChannel.get(channel)
    if (rank !== undefined && (bestRank === undefined || rank < bestRank)) bestRank = rank
  }
  return {
    candidate,
    channels,
    bestRank,
    seedRank: candidate.link?.seedRank,
    expansionOnly: channels.length > 0 && channels.every(channel => channel === 'links'),
  }
}

/**
 * 排名共识：单通道候选的通道名次足够靠前 = 精确命中；图扩展候选看来源种子。
 * 这是「一致性/排名共识」里不受融合分标度影响的那一半。
 */
function preciseEnough(evidence: Evidence, gate: FusionGate): boolean {
  if (evidence.bestRank !== undefined && evidence.bestRank <= gate.singleChannelRank) return true
  return evidence.expansionOnly
    && evidence.seedRank !== undefined
    && evidence.seedRank <= gate.singleChannelRank
}

/** 该通道的绝对下限；time/state_board/links 是结构或派生通道，没有独立绝对下限。 */
function absoluteFloorOf(channel: RecallChannel, gate: AbsoluteGate): number | undefined {
  if (channel === 'trigger') return gate.trigger
  if (channel === 'fulltext') return gate.fulltext
  if (channel === 'vector') return gate.vector
  if (channel === 'single_char') return gate.singleChar
  return undefined
}

interface AbsoluteEvidence {
  readonly channel: RecallChannel
  readonly value: number
  readonly floor: number
}

/**
 * 绝对证据：每个候选至少要有其中一条。
 *
 * 图扩展候选的绝对证据来自**来源种子**：links 的 rawScore = 种子原分 × 跳数衰减，
 * 所以种子原分 = rawScore / decay；种子通道的绝对下限不变（衰减只影响融合贡献，
 * 不该让“精确种子扩展出来的一条”因为跳数而失去绝对证据）。
 */
function absoluteEvidenceOf(
  evidence: Evidence,
  gate: AbsoluteGate,
  timeFloor: number | undefined,
): AbsoluteEvidence | undefined {
  const candidate = evidence.candidate
  const checks: readonly (readonly [RecallChannel, number | undefined])[] = [
    ['trigger', absoluteFloorOf('trigger', gate)],
    ['fulltext', absoluteFloorOf('fulltext', gate)],
    ['vector', absoluteFloorOf('vector', gate)],
    ['single_char', absoluteFloorOf('single_char', gate)],
    // 纯时间查询：time 原始分（时间窗内的衰减分）达到通道下限即结构证据。
    ['time', timeFloor],
  ]
  for (const [channel, floor] of checks) {
    const raw = candidate.rawByChannel.get(channel)
    if (floor === undefined || raw === undefined || raw < floor) continue
    return { channel, value: raw, floor }
  }
  const link = candidate.link
  if (link === undefined) return undefined
  const floor = absoluteFloorOf(link.seedChannel, gate)
  if (floor === undefined || !(link.decay > 0)) return undefined
  const seedRaw = link.seedChannelRaw ?? link.rawScore / link.decay
  if (!Number.isFinite(seedRaw) || seedRaw < floor) return undefined
  return { channel: link.seedChannel, value: seedRaw, floor }
}

/**
 * 绝对门控淘汰时展示“最接近”的证据（value/floor 最大），让 whyNot 能说清差多少。
 * 没有语义通道证据（只有 state_board 等）时返回 undefined，由 explain 用通道名兜底。
 */
function closestAbsoluteMiss(
  evidence: Evidence,
  gate: AbsoluteGate,
  timeFloor: number | undefined,
): AbsoluteEvidence | undefined {
  let best: AbsoluteEvidence | undefined
  let bestRatio = Number.NEGATIVE_INFINITY
  const checks: readonly (readonly [RecallChannel, number | undefined])[] = [
    ['trigger', absoluteFloorOf('trigger', gate)],
    ['fulltext', absoluteFloorOf('fulltext', gate)],
    ['vector', absoluteFloorOf('vector', gate)],
    ['single_char', absoluteFloorOf('single_char', gate)],
    ['time', timeFloor],
  ]
  for (const [channel, floor] of checks) {
    const raw = evidence.candidate.rawByChannel.get(channel)
    if (floor === undefined || floor <= 0 || raw === undefined) continue
    const ratio = raw / floor
    if (ratio > bestRatio) {
      bestRatio = ratio
      best = { channel, value: raw, floor }
    }
  }
  return best
}

/**
 * 原始分门控 + 融合层相对/一致性门控 + 绝对相关性门控。
 * 阈值全部来自配置（`channelFloors` / `fusedFloor` / `fusionGate` / `absoluteGate`），
 * 函数里没有魔法数。
 */
export function gateCandidates(
  candidates: readonly FusionCandidate[],
  config: RetrievalConfig,
  options: GateOptions = {},
): GateOutcome {
  const gate = config.fusionGate
  const absoluteGate = options.structural === true ? null : config.absoluteGate
  const timeFloor = options.timeStructural === true ? config.channelFloors.time : undefined
  const evidence: Evidence[] = []
  const rejected: GateRejection[] = []
  let belowRaw = 0

  for (const candidate of candidates) {
    const item = evidenceOf(candidate, config)
    if (item.channels.length === 0) {
      belowRaw += 1
      const miss = closestRawMiss(candidate, config.channelFloors)
      rejected.push({
        entityId: candidate.entityId,
        code: 'below-raw',
        fused: candidate.fused,
        floor: miss?.floor ?? 0,
        ...(miss === undefined ? {} : { channel: miss.channel, rawScore: miss.rawScore }),
      })
      continue
    }
    evidence.push(item)
  }

  // 相对门控的参照分：本轮通过原始分门控的最高融合分。查询级相对比较才不受标度影响。
  const reference = evidence.reduce((best, item) => Math.max(best, item.candidate.fused), 0)
  let passed: FusionCandidate[] = []
  let belowFused = 0
  let belowRelative = 0
  let belowConsensus = 0

  for (const item of evidence) {
    const candidate = item.candidate
    if (candidate.fused < config.fusedFloor) {
      belowFused += 1
      rejected.push({
        entityId: candidate.entityId,
        code: 'below-fused',
        fused: candidate.fused,
        floor: config.fusedFloor,
      })
      continue
    }
    const precise = preciseEnough(item, gate)
    const consensus = item.channels.length >= gate.minChannels || precise
    if (!consensus) {
      belowConsensus += 1
      const rankEvidence = item.bestRank ?? item.seedRank
      rejected.push({
        entityId: candidate.entityId,
        code: 'no-consensus',
        fused: candidate.fused,
        floor: gate.minChannels,
        channels: item.channels.length,
        ...(rankEvidence === undefined ? {} : { rank: rankEvidence }),
      })
      continue
    }
    const ratio = reference > 0 ? candidate.fused / reference : 1
    if (gate.relativeFloor > 0 && !precise && ratio < gate.relativeFloor) {
      belowRelative += 1
      rejected.push({
        entityId: candidate.entityId,
        code: 'below-relative',
        fused: candidate.fused,
        floor: gate.relativeFloor,
        channels: item.channels.length,
        reference,
        ratio,
        ...(item.bestRank === undefined ? {} : { rank: item.bestRank }),
      })
      continue
    }
    passed.push(candidate)
  }

  let belowAbsolute = 0
  if (absoluteGate !== null) {
    const evidenceById = new Map(evidence.map(item => [item.candidate.entityId, item]))
    const kept: FusionCandidate[] = []
    for (const candidate of passed) {
      const item = evidenceById.get(candidate.entityId)
      const manual = options.manualEvidenceIds
      const accepted = manual === undefined
        ? item !== undefined && absoluteEvidenceOf(item, absoluteGate, timeFloor) !== undefined
        : manual.has(candidate.entityId) || (candidate.link !== undefined && manual.has(candidate.link.seedId))
      if (accepted) {
        kept.push(candidate)
        continue
      }
      belowAbsolute += 1
      const miss = item === undefined ? undefined : closestAbsoluteMiss(item, absoluteGate, timeFloor)
      rejected.push({
        entityId: candidate.entityId,
        code: 'no-absolute',
        fused: candidate.fused,
        floor: miss?.floor ?? 0,
        ...(miss === undefined ? {} : { channel: miss.channel, rawScore: miss.value }),
      })
    }
    passed = kept
  }

  return {
    passed,
    belowRaw,
    belowFused,
    belowRelative,
    belowConsensus,
    belowAbsolute,
    rejected,
    floors: {
      channel: config.channelFloors,
      fused: config.fusedFloor,
      fusion: gate,
      absolute: absoluteGate,
      structural: options.structural === true,
      timeStructural: timeFloor !== undefined,
      ...(evidence.length === 0 ? {} : { reference }),
    },
  }
}
