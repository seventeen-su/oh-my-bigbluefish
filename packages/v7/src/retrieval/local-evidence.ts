import { normalizeText, tokenize } from '../domain/text.js'
import type { EntitySummary, EvidenceWindow } from '../ports/search.js'
import type { PlanStrict } from './compiler.js'
import { anchorPattern, assessAspects, extractRecallFacets, slash, type AspectAssessment, type FacetKind } from './strict.js'

/** 对含有强制单词锚点的所有意图做同一层候选保留。不能用路径的一部分冒充完整锚点。 */
export function anchorTerms(strict: PlanStrict, terms: readonly string[]): { anchorTerms?: string[] } {
  if (!strict.enabled) return {}
  const result = new Set<string>()
  for (const group of [strict, ...(strict.alternatives ?? [])]) {
    const anchors = group.facets.filter(facet => facet.anchor)
    if (!anchors.length) return {}
    for (const facet of anchors) {
      const tokens = tokenize(facet.text, 2)
      const word = tokens[0]
      if (!word || tokens.length !== 1 || word !== normalizeText(facet.text) || word.length < 2 || !terms.includes(word)) return {}
      result.add(word)
    }
  }
  return { anchorTerms: [...result] }
}

/** T2 只借用完整切面定位，不参与门控。超出工具查询上限时沿用词袋，避免截断造词。 */
export function manualPatterns(query: string, config: PlanStrict['settings']): ReadonlyMap<string, RegExp> {
  const patterns = new Map<string, RegExp>()
  if (query.length > 4_096) return patterns
  for (const facet of extractRecallFacets({ query, config }).facets.slice(0, 48)) {
    const term = slash(normalizeText(facet.text))
    patterns.set(term, anchorPattern(facet.kind, term))
  }
  return patterns
}

interface Located {
  readonly summary: EntitySummary
  readonly assessment?: AspectAssessment
  readonly offset?: number
  readonly window?: EvidenceWindow
}

/** 最小覆盖窗：保留原件的连续引文，不从相距很远的段落拼接一句话。 */
function excerpt(
  window: EvidenceWindow, needles: readonly string[], anchors: ReadonlyMap<string, FacetKind>,
  manual?: ReadonlyMap<string, RegExp>,
): { offset: number; snippet: string; gain: number; complete: boolean } {
  const chars = Array.from(window.text)
  // 兼容字符可能展开成多个 UTF-16 单元，保留从匹配位置到原文码点的映射。
  const positions: number[] = []
  const text = chars.map((char, index) => {
    const word = char.normalize('NFKC').toLowerCase()
    for (let k = 0; k < word.length; k++) positions.push(index)
    return word
  }).join('')
  const raw = anchors.size || manual?.size ? slash(text) : text
  const maxSpan = 92
  const byEnd: { start: number; term: string }[][] = []
  const record = (term: string, i: number, length: number): void => {
    const start = positions[i]!
    const end = positions[i + length - 1]! + 1
    if (end - start > maxSpan) return
    const hits = byEnd[end] ??= []
    hits.push({ start, term })
  }
  const collect = (term: string, pattern: RegExp): void => {
    for (const hit of raw.matchAll(pattern)) record(term, hit.index, hit[0].length)
  }
  if (manual) for (const [term, pattern] of manual) collect(term, pattern)
  // 完整命中和分词不叠加计分，只有缺少完整证据才使用词袋。
  const complete = byEnd.length > 0
  const tokens = complete ? [] : [...new Set(needles.map(normalizeText).filter(term => term.length > 1))].slice(0, 48)
  for (const term of tokens) {
    const kind = anchors.get(term)
    if (kind) {
      collect(term, anchorPattern(kind, slash(term)))
      continue
    }
    for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) record(term, i, term.length)
  }
  let best = { start: 0, end: 0, gain: 0, anchored: false }
  // 固定右端后，每个词最靠右的起点决定它在哪些区间内可见。按起点聚合，同一词只留一票。
  const latest = new Map<string, number>()
  const weights = new Uint16Array(chars.length)
  let totalWeight = 0
  let anchorStart = -1
  for (let end = 1; end < byEnd.length; end++) {
    const hits = byEnd[end]
    if (!hits) continue
    for (const { start, term } of hits) {
      const previous = latest.get(term)
      if (previous !== undefined && previous >= start) continue
      // 权重放大 12 倍，用整数累加，避免匹配顺序改变同分位置。
      const weight = 12 + Math.min(12, term.length)
      if (previous !== undefined) weights[previous]! -= weight
      else totalWeight += weight
      weights[start]! += weight
      latest.set(term, start)
      if (anchors.has(term)) anchorStart = Math.max(anchorStart, start)
    }
    let weight = 0
    for (let start = end - 1; start >= 0 && end - start <= maxSpan; start--) {
      if (!weights[start]) continue
      weight += weights[start]!
      const anchored = start <= anchorStart
      const gain = weight * (360 / 12) / (360 + end - start)
      if (anchored !== best.anchored ? anchored : gain > best.gain || (gain === best.gain && start < best.start)) {
        best = { start, end, gain, anchored }
      }
      if (weight === totalWeight) break
    }
  }
  const left = Math.max(0, Math.min(chars.length - 96, best.start - Math.floor((96 - best.end + best.start) / 3)))
  const right = Math.min(left + 96, chars.length)
  return { offset: window.offset + left, gain: best.gain, complete,
    snippet: `${left || window.offset ? '…' : ''}${chars.slice(left, right).join('').replace(/\s+/gu, ' ').trim()}${right < chars.length ? '…' : ''}` }
}

/** 局部匹配实行 MaxSim：一个窗口须独立满足同一意图的门槛，标题可作上下文，整篇词袋不能补票。 */
export function locateEvidence(
  summary: EntitySummary, strict: PlanStrict | undefined, terms: readonly string[], manual?: ReadonlyMap<string, RegExp>,
): Located {
  const evaluate = (row: EntitySummary): AspectAssessment | undefined => strict === undefined ? undefined
    : assessAspects(strict.facets, row, strict.settings, strict.required, strict.alternatives)
  const windows = summary.evidenceWindows
  if (!windows?.length) {
    const assessment = evaluate(summary)
    return { summary, ...(assessment ? { assessment } : {}) }
  }
  let best: Located | undefined
  let utility = -1
  let complete = false
  const { searchText: _whole, evidenceWindows: _windows, ...metadata } = summary
  for (const window of windows) {
    const assessment = evaluate({ ...metadata, snippet: window.text })
    // 没有通过严格门的窗口只需提供最接近的失败原因，不需要算引文。
    if (assessment && !assessment.passed) {
      if (utility < 0 && (!best || assessment.matched.length > (best.assessment?.matched.length ?? 0))) {
        best = { summary, assessment }
      }
      continue
    }
    const needles = assessment ? assessment.matched.map(item => item.sharedText ?? item.facet.text) : terms
    const anchors = new Map(assessment?.matched.filter(item => item.facet.anchor)
      .map(({ facet }) => [normalizeText(facet.text), facet.kind] as const))
    const focus = excerpt(window, needles, anchors, manual)
    const score = (assessment?.matched.length ?? 0) * 4 + focus.gain
    if (focus.complete !== complete ? !focus.complete : score <= utility) continue
    complete = focus.complete
    utility = score
    best = { summary: { ...metadata, snippet: focus.snippet }, offset: focus.offset, window, ...(assessment ? { assessment } : {}) }
  }
  return best ?? { summary }
}
