import { estimateTokens, tokenize } from '../domain/text.js'
import type { RecallHit } from '../retrieval/types.js'
import { scanInjectionRisk } from '../security/trust.js'

interface Entry { readonly text: string; readonly hit: RecallHit }

function overlap(a: Set<string>, b: Set<string>): number {
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / Math.max(1, a.size + b.size - shared)
}

/**
 * 求解带长度限制的子集选择：至多六个已通过严格门的候选，至多三条投递。
 * 穷举只有 41 个非空可行组合，无需模型重排。覆盖奖励按切面去重，重复正文
 * 用 Jaccard 成对扣分；不改变原始相关分或投递顺序，不把隔离内容算成覆盖。
 */
export function evidencePack<T extends Entry>(entries: readonly T[], max: number, budget: number): T[] {
  if (entries.length < 2) return entries.slice(0, max)
  const pool = entries.slice(0, 6)
  const features = pool.map(({ hit, text }, index) => {
    const unsafe = scanInjectionRisk(text).risk === 'high'
    const source = hit.passageOffset === undefined ? hit.title || hit.snippet : hit.snippet
    return {
      terms: new Set(tokenize(source.slice(0, 256)).filter(token => token.length > 1)),
      facets: unsafe ? [] : hit.aspects?.hit ?? [],
      cost: estimateTokens(text) + 1,
      utility: unsafe ? 0.05 : 1 / (1 + index * 0.22),
    }
  })
  const similarity = features.map(f => features.map(g => overlap(f.terms, g.terms)))
  let best = 0
  let selected: T[] = []
  for (let mask = 1; mask < 1 << pool.length; mask++) {
    let score = 0
    let cost = 0
    const subset: T[] = []
    const covered = new Set<string>()
    for (let i = 0; i < pool.length; i++) {
      if (!(mask & (1 << i))) continue
      const item = pool[i]!
      const feature = features[i]!
      subset.push(item)
      cost += feature.cost
      score += feature.utility
      for (const facet of feature.facets) covered.add(facet)
      for (let j = 0; j < i; j++) {
        if (mask & (1 << j)) score -= 1.1 * similarity[i]![j]! ** 2
      }
    }
    if (subset.length > max || cost > budget) continue
    score += covered.size * 0.34
    if (score > best) { selected = subset; best = score }
  }
  // 极小预算沿用装配器的截断/空返回与逐实体回执，不能为了塞下 ID 省略风险扫描。
  return selected.length ? selected : pool.slice(0, 1)
}
