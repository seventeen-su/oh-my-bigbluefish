import type { Entity } from '../../domain/entity.js'
import { attributeValue, titleOf } from '../../domain/entity-access.js'
import { MAX_CHAIN_DEPTH } from '../../domain/chain.js'
import type { JsonValue } from '../../domain/json.js'
import type { Expansion } from '../../domain/link.js'
import { filterExpansions, type ChainInfo } from '../expand.js'
import type { RetrievalPlan } from '../compiler.js'
import { runProvider, type ProviderRunServices } from './run.js'
import type { IndexProvider, ProviderContext, ProviderOutcome, ProviderResult } from './types.js'

/**
 * 阶段二两个 provider：
 * - `expand`：按计划种子执行 1–2 跳图扩展（store.expand）；
 * - `links`：按计划的 expand 模式收敛扩展结果（links/chain/both），并按需读取思维链组。
 *
 * 拆成两个 provider 是为了让「取扩展」和「收敛/解析链」各有独立状态与 deadline；
 * 任一失败都只影响阶段二，阶段一命中照常返回（engine 把失败降级成 warning）。
 */

function skipped(reason: string): ProviderResult {
  return { status: 'skipped', reason }
}

function groupMembers(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

/** 1–2 跳图扩展；种子来自 engine 的 collectSeeds（每通道前 seedLimit 的并集）。 */
export class ExpandProvider implements IndexProvider {
  readonly channel = 'expand' as const

  async search(plan: RetrievalPlan, context: ProviderContext): Promise<ProviderResult> {
    if (plan.expand === 'none') return skipped('expand=none，不执行阶段二图扩展')
    if (context.seeds.length === 0) return skipped('没有阶段一种子，不执行图扩展')
    const expansions = await context.store.expand(
      context.seeds,
      plan.hops,
      {
        ...(plan.filters.includeArchived ? { includeArchived: true } : {}),
        mode: plan.expand, scope: plan.filters.scope, projectKey: plan.filters.projectKey,
        timeoutMs: context.timeoutMs,
      },
    )
    return { status: 'ok', expansions }
  }
}

/**
 * 收敛图扩展：
 * - `links` 只保留链接扩展，**不读思维链组**；
 * - `chain` 只保留思维链扩展，并读取组属性拿全部成员与标题；
 * - `both` 两者都要。
 * 组读取失败只降级该组的成员集合（保留扩展里出现过的成员）并留 warning，不影响阶段一。
 */
export class LinksProvider implements IndexProvider {
  readonly channel = 'links' as const

  async search(plan: RetrievalPlan, context: ProviderContext): Promise<ProviderResult> {
    if (plan.expand === 'none') return skipped('expand=none，不做链接/思维链收敛')
    const includeChains = plan.expand === 'chain' || plan.expand === 'both'
    const expansions = filterExpansions(context.expansions, plan.expand)
    const warnings: string[] = []
    const chains = includeChains
      ? await resolveChains(plan, context, warnings)
      : new Map<string, ChainInfo>()
    return {
      status: expansions.length > 0 ? 'ok' : 'empty',
      expansions,
      chains,
      ...(warnings.length === 0 ? {} : { warnings }),
    }
  }
}

async function resolveChains(
  plan: RetrievalPlan,
  context: ProviderContext,
  warnings: string[],
): Promise<ReadonlyMap<string, ChainInfo>> {
  if (context.store.routeChains !== undefined) {
    const routes = await context.store.routeChains(context.seeds, plan.budget.chainGroups, context.timeoutMs, plan.filters)
    return new Map(routes.map(route => {
      if (route.truncated) warnings.push(`思维链 ${route.chainId} 目录超过 256 项，已优先保留本次命中和近邻`)
      const depths = new Map(route.members.map(item => [item.id, item.depth]))
      return [route.chainId, { chainId: route.chainId, members: new Set(depths.keys()), depths,
        ...(route.title === undefined ? {} : { title: route.title }) }]
    }))
  }
  const chainIds: string[] = []
  const membersByChain = new Map<string, Set<string>>()
  const priority = new Map<string, number>()
  const add = (chainId: string, score: number): void => {
    if (!membersByChain.has(chainId)) {
      chainIds.push(chainId)
      membersByChain.set(chainId, new Set())
      priority.set(chainId, score)
    } else {
      priority.set(chainId, Math.min(priority.get(chainId) ?? score, score))
    }
  }
  for (const expansion of context.expansions) {
    const chainId = expansion.chainId
    if (chainId === undefined) continue
    add(chainId, context.seeds.includes(chainId) ? 0 : 1)
    membersByChain.get(chainId)?.add(expansion.entityId)
  }
  // 阶段一的种子可能已经覆盖整条链的全部成员，此时 expand 没有“非种子成员”可返回；
  // 单独补一次组归属查询，否则命中成员会丢失组标题与同组关系。
  if (context.store.chainIdsFor !== undefined) {
    try {
      for (const chainId of await context.store.chainIdsFor(context.seeds, context.timeoutMs, plan.filters)) {
        add(chainId, context.seeds.includes(chainId) ? 0 : 1)
      }
    } catch (error) {
      warnings.push(`读取种子思维链组失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 直接命中的链实体优先，其次按组 id 稳定排序；组预算截断时先丢低优先组。
  chainIds.sort((left, right) => (priority.get(left) ?? 1) - (priority.get(right) ?? 1) || left.localeCompare(right))
  const limited = chainIds.slice(0, Math.max(1, plan.budget.chainGroups))
  if (chainIds.length > limited.length) {
    warnings.push(`发现 ${chainIds.length} 个思维链组，只解析前 ${limited.length} 个（maxChainGroups）`)
  }
  if (context.signal.aborted) return new Map()
  const entities = await Promise.allSettled(limited.map(chainId =>
    context.store.get(chainId, plan.filters.includeArchived ? { includeArchived: true } : {}),
  ))
  const chains = new Map<string, ChainInfo>()
  entities.forEach((settled, index) => {
    const chainId = limited[index]
    if (chainId === undefined) return
    const members = new Set(membersByChain.get(chainId) ?? [])
    let title: string | undefined
    let entity: Entity | undefined
    if (settled.status === 'fulfilled') entity = settled.value
    else warnings.push(`读取思维链组 ${chainId} 失败：${settled.reason instanceof Error ? settled.reason.message : String(settled.reason)}`)
    if (entity !== undefined) {
      title = titleOf(entity)
      for (const memberId of groupMembers(attributeValue(entity, 'group'))) members.add(memberId)
    }
    chains.set(chainId, { chainId, members, ...(title === undefined ? {} : { title }) })
  })
  await expandNestedChains(plan, context, chains, warnings)
  return chains
}

/**
 * 递归补齐嵌套链成员：chain 允许把 chain 作为成员，空链/多树/环都合法。
 *
 * 每个根链独立 BFS，visited 截断环，MAX_CHAIN_DEPTH 与实体总量双重上限防止脏数据
 * 把一次召回拖成全库遍历。这里只读 group 属性，不建立动态引用依赖边。
 */
async function expandNestedChains(
  plan: RetrievalPlan,
  context: ProviderContext,
  chains: ReadonlyMap<string, ChainInfo>,
  warnings: string[],
): Promise<void> {
  const { store, signal } = context
  const maxEntities = 256
  for (const [rootId, chain] of chains) {
    const visited = new Set<string>([rootId])
    let frontier = [...chain.members].filter(id => id !== rootId)
    let depth = 1
    let expanded = 0
    while (frontier.length > 0 && depth <= MAX_CHAIN_DEPTH && expanded < maxEntities) {
      const seen = new Set<string>()
      const unique = frontier.filter(id => {
        if (seen.has(id) || visited.has(id)) return false
        seen.add(id)
        return true
      })
      if (unique.length === 0) break
      let summaries
      try {
        if (signal.aborted) return
        summaries = await store.summaries(unique, context.timeoutMs, plan.filters)
      } catch (error) {
        warnings.push(`读取嵌套链成员失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      // 缺失/不可见的成员也算已访问，否则下一层会重复批查直到深度上限。
      for (const id of unique) visited.add(id)
      const chainIds = summaries.filter(summary => summary.kind === 'chain').map(summary => summary.id)
      for (const chainId of chainIds) {
        if (signal.aborted) return
        if (expanded >= maxEntities) break
        expanded += 1
        let entity: Entity | undefined
        try {
          entity = await store.get(chainId, { includeArchived: false })
        } catch (error) {
          warnings.push(`读取嵌套链 ${chainId} 失败：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (entity === undefined) continue
        for (const memberId of groupMembers(attributeValue(entity, 'group'))) {
          chain.members.add(memberId)
        }
      }
      frontier = [...chain.members].filter(id => id !== rootId && !visited.has(id))
      depth += 1
    }
    if (frontier.length > 0 && depth > MAX_CHAIN_DEPTH) {
      warnings.push(`思维链 ${rootId} 嵌套超过 ${MAX_CHAIN_DEPTH} 层，已截断`)
    }
    if (expanded >= maxEntities) {
      warnings.push(`思维链 ${rootId} 嵌套成员超过 ${maxEntities} 个，已截断`)
    }
  }
}

export interface ExpansionRunOptions {
  readonly nowMs: number
  readonly seeds: readonly string[]
}

export interface ExpansionRunResult {
  /** 收敛后的扩展（已按计划 expand 模式裁剪）。 */
  readonly expansions: readonly Expansion[]
  readonly chains: ReadonlyMap<string, ChainInfo>
  /** 阶段二降级/部分失败的提示；engine 原样并入 RecallResult.warnings。 */
  readonly warnings: readonly string[]
  readonly outcomes: readonly ProviderOutcome[]
}

/** 顺序执行 expand → links；任一步失败都返回空扩展 + 明确 warning，不向上抛。 */
export async function runExpansionProviders(
  plan: RetrievalPlan,
  services: ProviderRunServices,
  options: ExpansionRunOptions,
): Promise<ExpansionRunResult> {
  const warnings: string[] = []
  if (plan.expand === 'none' || options.seeds.length === 0) {
    return { expansions: [], chains: new Map(), warnings, outcomes: [] }
  }
  const expandOutcome = await runProvider(new ExpandProvider(), plan, services, {
    nowMs: options.nowMs,
    seeds: options.seeds,
  })
  const outcomes: ProviderOutcome[] = [expandOutcome]
  warnings.push(...expandOutcome.warnings)
  if (expandOutcome.status === 'failed' || expandOutcome.status === 'deadline') {
    warnings.push(`图扩展失败（阶段一结果保留）：${expandOutcome.reason ?? '未知错误'}`)
    return { expansions: [], chains: new Map(), warnings, outcomes }
  }
  // links 模式没有扩展就没有可做的事；chain/both 仍要解析“全部成员都已是种子”的组元数据。
  if (expandOutcome.expansions.length === 0 && plan.expand === 'links') {
    return { expansions: [], chains: new Map(), warnings, outcomes }
  }
  const linksOutcome = await runProvider(new LinksProvider(), plan, services, {
    nowMs: options.nowMs + expandOutcome.elapsedMs,
    seeds: options.seeds,
    expansions: expandOutcome.expansions,
  })
  outcomes.push(linksOutcome)
  warnings.push(...linksOutcome.warnings)
  if (linksOutcome.status === 'failed' || linksOutcome.status === 'deadline') {
    warnings.push(`思维链/链接收敛失败（阶段一结果保留）：${linksOutcome.reason ?? '未知错误'}`)
    return { expansions: [], chains: new Map(), warnings, outcomes }
  }
  return { expansions: linksOutcome.expansions, chains: linksOutcome.chains, warnings, outcomes }
}

/** 阶段二 provider 的固定顺序（expand 产出 links 的输入）。 */
export function createExpansionProviders(): readonly IndexProvider[] {
  return [new ExpandProvider(), new LinksProvider()]
}
