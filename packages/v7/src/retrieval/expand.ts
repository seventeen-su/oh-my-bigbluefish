import { attributeValue, titleOf } from '../domain/entity-access.js'
import type { Entity } from '../domain/entity.js'
import type { JsonValue } from '../domain/json.js'
import type { Expansion } from '../domain/link.js'
import type { Store } from '../ports/store.js'
import type { ChannelHit } from '../ports/search.js'
import type { RetrievalConfig } from './config.js'
import type { ExpansionMode, StageOneChannel } from './types.js'
import { STAGE_ONE_CHANNELS } from './constants.js'

export interface SeedRef {
  readonly entityId: string
  readonly channel: StageOneChannel
  readonly rank: number
  readonly rawScore: number
}

export interface SeedSet {
  readonly refs: readonly SeedRef[]
  readonly byEntity: ReadonlyMap<string, readonly SeedRef[]>
  /** 去重后的种子实体（保持首次出现顺序）。 */
  readonly entityIds: readonly string[]
}

export interface ChainInfo {
  readonly chainId: string
  readonly title?: string
  /** 递归补齐后的成员集合；图扩展阶段允许原地追加。 */
  readonly members: Set<string>
  readonly depths?: ReadonlyMap<string, number>
}

export interface ExpansionOutcome {
  readonly expansions: readonly Expansion[]
  readonly chains: ReadonlyMap<string, ChainInfo>
  readonly warnings: readonly string[]
}

type RankedHit = Pick<ChannelHit, 'entityId' | 'rank' | 'rawScore'>

/** 单通道内每个实体只有一票。融合用最佳原名次，门控用最强原始分，两者可来自不同行。 */
export function bestHitsByEntity(hits: readonly ChannelHit[]): Iterable<RankedHit> {
  if (hits.length < 2) return hits
  const best = new Map<string, RankedHit>()
  for (const hit of hits) {
    const previous = best.get(hit.entityId)
    if (previous === undefined) best.set(hit.entityId, hit)
    else if (hit.rank < previous.rank || hit.rawScore > previous.rawScore) {
      best.set(hit.entityId, {
        entityId: hit.entityId,
        rank: Math.min(previous.rank, hit.rank),
        rawScore: Math.max(previous.rawScore, hit.rawScore),
      })
    }
  }
  return best.values()
}

/** 每通道取前 seedLimit 个不同实体作为阶段二种子；同实体跨通道保留多条种子记录用于解释。 */
export function collectSeeds(
  hitsByChannel: ReadonlyMap<StageOneChannel, readonly ChannelHit[]>,
  config: RetrievalConfig,
): SeedSet {
  const refs: SeedRef[] = []
  const byEntity = new Map<string, SeedRef[]>()
  for (const channel of STAGE_ONE_CHANNELS) {
    const rows = hitsByChannel.get(channel)
    if (rows === undefined || rows.length === 0) continue
    const hits = [...bestHitsByEntity(rows)].sort((left, right) => left.rank - right.rank)
    for (const hit of hits.slice(0, config.seedLimit)) {
      const ref: SeedRef = { entityId: hit.entityId, channel, rank: hit.rank, rawScore: hit.rawScore }
      refs.push(ref)
      const existing = byEntity.get(hit.entityId)
      if (existing === undefined) byEntity.set(hit.entityId, [ref])
      else existing.push(ref)
    }
  }
  return { refs, byEntity, entityIds: [...byEntity.keys()] }
}

const CHANNEL_ORDER: ReadonlyMap<StageOneChannel, number> = new Map(
  STAGE_ONE_CHANNELS.map((channel, index) => [channel, index] as const),
)

function betterSeed(left: SeedRef, right: SeedRef): SeedRef {
  if (left.rank !== right.rank) return left.rank < right.rank ? left : right
  const leftOrder = CHANNEL_ORDER.get(left.channel) ?? Number.MAX_SAFE_INTEGER
  const rightOrder = CHANNEL_ORDER.get(right.channel) ?? Number.MAX_SAFE_INTEGER
  return leftOrder <= rightOrder ? left : right
}

export function bestSeedForEntity(seedSet: SeedSet, entityId: string): SeedRef | undefined {
  const refs = seedSet.byEntity.get(entityId)
  if (refs === undefined || refs.length === 0) return undefined
  return refs.reduce(betterSeed)
}

/** 链扩展的种子：优先用「组内成员里排名最好的种子」解释来源。 */
export function bestSeedForChain(seedSet: SeedSet, chain: ChainInfo): SeedRef | undefined {
  let best: SeedRef | undefined
  for (const memberId of chain.members) {
    const seed = bestSeedForEntity(seedSet, memberId)
    if (seed === undefined) continue
    best = best === undefined ? seed : betterSeed(best, seed)
  }
  return best
}

function parseGroup(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function chainIdOf(expansion: Expansion): string | undefined {
  return expansion.chainId
}

/**
 * 阶段二：以阶段一种子做 1–2 跳图扩展。
 *
 * - 扩展本身失败不致命：调用方把异常降级成 warning，阶段一结果照常返回。
 * - 思维链成员标题需要「组」属性：Store.expand 只给出 chainId / 成员 id，
 *   所以对发现的每个组读一次 `Store.get(chainId)`，从必填属性 `group` 取全部成员。
 *   读组失败时退化为「扩展结果里出现过的成员」，并留 warning。
 * - `options.includeChains=false`（expand=links）时跳过组解析，不读思维链。
 */
export async function expandSeeds(
  store: Store,
  seedSet: SeedSet,
  hops: 1 | 2,
  config: RetrievalConfig,
  options: { readonly includeChains?: boolean; readonly includeArchived?: boolean } = {},
): Promise<ExpansionOutcome> {
  if (seedSet.entityIds.length === 0) {
    return { expansions: [], chains: new Map(), warnings: [] }
  }
  const warnings: string[] = []
  const expansions = await store.expand(seedSet.entityIds, hops, {
    ...(options.includeArchived !== undefined ? { includeArchived: options.includeArchived } : {}),
  })
  if (options.includeChains === false) {
    return { expansions, chains: new Map(), warnings }
  }

  const chainIds: string[] = []
  const membersByChain = new Map<string, Set<string>>()
  for (const expansion of expansions) {
    const chainId = chainIdOf(expansion)
    if (chainId === undefined) continue
    if (!membersByChain.has(chainId)) {
      chainIds.push(chainId)
      membersByChain.set(chainId, new Set())
    }
    membersByChain.get(chainId)?.add(expansion.entityId)
  }
  chainIds.sort()

  const limitedChainIds = chainIds.slice(0, config.maxChainGroups)
  if (chainIds.length > limitedChainIds.length) {
    warnings.push(`发现 ${chainIds.length} 个思维链组，只解析前 ${limitedChainIds.length} 个（maxChainGroups）`)
  }

  const chainEntities = await Promise.allSettled(limitedChainIds.map(chainId =>
    store.get(chainId, options.includeArchived === true ? { includeArchived: true } : {}),
  ))
  const chains = new Map<string, ChainInfo>()
  chainEntities.forEach((settled, index) => {
    const chainId = limitedChainIds[index]
    if (chainId === undefined) return
    const members = new Set(membersByChain.get(chainId) ?? [])
    let title: string | undefined
    let entity: Entity | undefined
    if (settled.status === 'fulfilled') entity = settled.value
    else warnings.push(`读取思维链组 ${chainId} 失败：${settled.reason instanceof Error ? settled.reason.message : String(settled.reason)}`)
    if (entity !== undefined) {
      title = titleOf(entity)
      for (const memberId of parseGroup(attributeValue(entity, 'group'))) members.add(memberId)
    }
    chains.set(chainId, { chainId, members, ...(title === undefined ? {} : { title }) })
  })

  return { expansions, chains, warnings }
}

function isChainPath(row: Expansion): boolean {
  if (row.pathKind !== undefined) return row.pathKind === 'chain'
  // 旧适配器用合成边或链实体本身标识链路径；人工链接也可命名为 chain。
  return row.chainId !== undefined && (row.viaLinkId === `chain:${row.chainId}`
    || (row.fromId === row.chainId && row.relation === 'chain'))
}

/** 按 T2 的 expand 模式裁剪阶段二结果：none/links/chain/both。 */
export function filterExpansions(expansions: readonly Expansion[], mode: ExpansionMode): Expansion[] {
  if (mode === 'none') return []
  if (mode === 'links') return expansions.filter(expansion => !isChainPath(expansion))
  if (mode === 'chain') return expansions.filter(isChainPath)
  return [...expansions]
}

/**
 * 一条图扩展的归因来源。
 *
 * - `chain`：思维链扩展，来源是已解析组成员里排名最好的阶段一种子；
 * - `direct`：链接扩展的 `fromId` 本身就是阶段一种子；
 * - `ancestor`：2 跳扩展的 `fromId` 是 1 跳中间节点，来源种子从已解析的 1 跳结果继承；
 * - `unknown`：路径被 `limit` 截断、思维链组超出 `maxChainGroups` 等，无法证明来源。
 *
 * 归因必须诚实：`unknown` 不允许回退到「本轮全局最强种子」。那会把深种子的弱路径
 * 伪装成 rank 1 的精确路径（融合贡献、links 原始分、why 归因同时被放大）。
 */
export type ExpansionProvenanceSource = 'chain' | 'direct' | 'ancestor' | 'unknown'

export interface ExpansionProvenance {
  readonly seed?: SeedRef
  readonly source: ExpansionProvenanceSource
}

/**
 * 为每个扩展实体解析真实来源种子。
 *
 * 只依赖 store.expand 已返回的扩展行：
 * - 链扩展先按已解析的链成员找种子；
 * - 链接扩展先看 `fromId` 是否种子，2 跳再看 `fromId` 是否有一条已归因的 1 跳行。
 *
 * 结果按实体去重（`store.expand` 本身按实体聚合并取最小跳数，这里再容忍假存储
 * 返回重复行：低跳优先、同跳保持首条）。
 */
export function resolveExpansionProvenance(
  expansions: readonly Expansion[],
  seedSet: SeedSet,
  chains: ReadonlyMap<string, ChainInfo>,
): ReadonlyMap<string, ExpansionProvenance> {
  const ordered = [...expansions].sort((left, right) => left.hop - right.hop
    || (left.entityId < right.entityId ? -1 : left.entityId > right.entityId ? 1 : 0))
  const resolved = new Map<string, ExpansionProvenance>()
  for (const expansion of ordered) {
    if (resolved.has(expansion.entityId)) continue
    if (expansion.chainId !== undefined && isChainPath(expansion)) {
      const chain = chains.get(expansion.chainId)
      const chainSeed = chain === undefined ? undefined : bestSeedForChain(seedSet, chain)
      if (chainSeed !== undefined) {
        resolved.set(expansion.entityId, { seed: chainSeed, source: 'chain' })
        continue
      }
      // 组没解析成功（超出 maxChainGroups）时，只有链实体自己就是阶段一种子才能证明来源。
      const directSeed = bestSeedForEntity(seedSet, expansion.fromId)
      resolved.set(expansion.entityId, directSeed === undefined
        ? { source: 'unknown' }
        : { seed: directSeed, source: 'direct' })
      continue
    }
    const directSeed = bestSeedForEntity(seedSet, expansion.fromId)
    if (directSeed !== undefined) {
      resolved.set(expansion.entityId, { seed: directSeed, source: 'direct' })
      continue
    }
    // 2 跳：fromId 是中间节点；它的 1 跳行已按 hop 升序解析，直接继承真实祖先种子。
    // 1 跳扩展的 fromId 理应是种子；解析不到说明本次扩展被截断/过滤，按 unknown 处理。
    const ancestor = expansion.hop > 1 ? resolved.get(expansion.fromId) : undefined
    if (ancestor?.seed !== undefined) {
      resolved.set(expansion.entityId, { seed: ancestor.seed, source: 'ancestor' })
      continue
    }
    resolved.set(expansion.entityId, { source: 'unknown' })
  }
  return resolved
}
