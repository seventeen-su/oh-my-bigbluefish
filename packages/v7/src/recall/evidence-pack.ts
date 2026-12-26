import { estimateTokens, normalizeText, tokenize } from '../domain/text.js'
import type { RecallHit } from '../retrieval/types.js'
import { scanInjectionRisk } from '../security/trust.js'

/** 扩大比较池而不扩大投递；超过三个名额须重新选择求解器。 */
export const EVIDENCE_POOL = 10
interface Entry { readonly text: string; readonly hit: RecallHit }

/** 引文按码点定位；按同一单位截取，避免表情等占两个 UTF-16 单元挤掉末尾锚点。 */
export function compactHitText(input: string): string {
  const text = input.replace(/\s+/gu, ' ').trim()
  if (text.length <= 100) return text
  const prefix = Array.from(text.slice(0, 201))
  return prefix.length > 100 ? `${prefix.slice(0, 100).join('')}…` : text
}

export function visibleEvidence(hit: RecallHit): string {
  return compactHitText(hit.passageOffset === undefined ? hit.title?.trim() || hit.snippet : hit.snippet)
}

/** 用实际可展示内容构造单位向量。ID、同组标题、固定标签不能把同文变成独立证据。 */
function direction(hit: RecallHit): Map<string, number> {
  const text = normalizeText(visibleEvidence(hit))
  const words = new Set(tokenize(text).filter(t => t.length > 1 || /\d/u.test(t)))
  if (!words.size) words.add(text)
  const weights = new Map<string, number>()
  for (const word of words) weights.set(word, 1)
  // 数值/极性是重要的区别维度。例如同一配置的两项相反记录不能因为模板相似只留其一。
  const values = [...new Set(text.match(/[+-]?\d+(?:[.:/]\d+)*%?/gu) ?? [])]
  for (const value of values) weights.set(`n:${value}`, Math.sqrt(words.size / values.length))
  if (/(?:禁止|禁用|不得|不可|不能|无需|不允许|失败|\b(?:no|not|disabled|false|failed)\b)/u.test(text)) {
    weights.set('polarity:-', Math.sqrt(words.size * 2))
  } else if (/(?:允许|启用|成功|\b(?:yes|enabled|true|passed)\b)/u.test(text)) {
    weights.set('polarity:+', Math.sqrt(words.size * 2))
  }
  // 同一进度不是重复正文；只给状态一个小维度，避免所有进行中的任务互斥。
  if (hit.status) weights.set(`status:${hit.status}`, Math.sqrt(words.size / 8))
  const norm = Math.hypot(...weights.values())
  for (const [term, weight] of weights) weights.set(term, weight / norm)
  return weights
}

function cosine(left: Map<string, number>, right: Map<string, number>): number {
  let dot = 0
  for (const [term, weight] of left) dot += weight * (right.get(term) ?? 0)
  return Math.min(1, dot)
}

/**
 * 预算约束的 DPP MAP + 去重覆盖奖励。K 为可见词向量的 Gram 矩阵，
 * log det(diag(exp(u/2)) K diag(exp(u/2))) = Σu + log det K。
 * 至多 10 选 3（175 个非空子集），用 2/3 阶行列式闭式计算，无矩阵依赖、无随机采样。
 * 线性相关的第三条即使与前两条分别都不太像，也不再增加信息体积。
 */
export function evidencePack<T extends Entry>(entries: readonly T[], max: number, budget: number): T[] {
  if (max < 1 || !entries.length) return []
  if (entries.length === 1) return entries.slice()
  const pool = entries.slice(0, EVIDENCE_POOL)
  const features = pool.map(({ hit, text }, index) => {
    const unsafe = scanInjectionRisk(text).risk === 'high'
    return {
      vector: unsafe ? new Map([['risk:quarantine', 1]]) : direction(hit),
      facets: unsafe ? [] : [...new Set(hit.aspects?.hit ?? [])],
      cost: estimateTokens(text) + 1,
      utility: unsafe ? 0.01 : 1 / (1 + index * 0.16),
    }
  })
  const kernel = features.map((f, i) => features.slice(0, i).map(g => cosine(f.vector, g.vector)))
  const covered = new Map<string, number>()
  const chosen: number[] = []
  let best = 0
  let selected: number[] = []
  function search(start: number, remaining: number, utility: number): void {
    for (let i = start; i < pool.length; i++) {
      const item = features[i]!
      if (item.cost > remaining) continue
      let volume = 1
      if (chosen.length) {
        const a = kernel[i]![chosen[0]!]!
        volume -= a * a
        if (chosen.length === 2) {
          const b = kernel[i]![chosen[1]!]!
          const c = kernel[chosen[1]!]![chosen[0]!]!
          volume += 2 * a * b * c - b * b - c * c
        }
      }
      if (volume <= 1e-10) continue // 奇异子集的所有超集也奇异；排除浮点舍入误差。
      for (const facet of item.facets) covered.set(facet, (covered.get(facet) ?? 0) + 1)
      chosen.push(i)
      const next = utility + item.utility
      const score = next + Math.log(volume) + Math.log1p(covered.size)
      if (score > best) { selected = chosen.slice(); best = score }
      if (chosen.length < Math.min(max, 3)) search(i + 1, remaining - item.cost, next)
      chosen.pop()
      for (const facet of item.facets) {
        const count = covered.get(facet)!
        if (count === 1) covered.delete(facet)
        else covered.set(facet, count - 1)
      }
    }
  }
  search(0, budget, 0)
  // 极小预算交给装配器执行最终风险扫描、截断和逐实体回执。
  return selected.length ? selected.map(index => pool[index]!) : pool.slice(0, 1)
}
