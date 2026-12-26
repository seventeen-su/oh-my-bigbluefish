import type { AssociationBasis, AssociationPlan, CoRecallBasket } from '../ports/maintenance.js'

export const RECEIPT_WINDOW = 2048
export const MAX_RECEIPT_ROWS = 12
const MIN_OPPORTUNITIES = 12
const MIN_SUPPORT = 3
const MAX_PLANS = 50

// 固定边际的单侧 Fisher 尾。只对正富集求值，从观察点起相邻概率比递减且 < 1。
const logFactorial = [0]
function logChoose(n: number, k: number): number {
  for (let i = logFactorial.length; i <= n; i++) logFactorial.push(logFactorial[i - 1]! + Math.log(i))
  return logFactorial[n]! - logFactorial[k]! - logFactorial[n - k]!
}

interface Support {
  readonly opportunities: number
  readonly left: number
  readonly right: number
  readonly count: number
  readonly tests: number
}

/** 当前窗口的筛选统计，不是事实置信度，也不对连续重复运行承诺全程错误率。 */
export function associationScore(input: Support): Pick<AssociationBasis, 'strength' | 'adjustedP'> | undefined {
  const { opportunities: n, left: a, right: b, count: k, tests } = input
  if (![n, a, b, k, tests].every(Number.isSafeInteger) || n < MIN_OPPORTUNITIES || n > RECEIPT_WINDOW || tests < 1
    || k < MIN_SUPPORT || k > Math.min(a, b) || a + b - k > n) return undefined
  // lift ≥ 2，双方至少一半机会共同展示。热门常驻项和单向依附不能靠大样本过门。
  if (k * n < 2 * a * b || 2 * k < Math.max(a, b)) return undefined
  let term = 1
  let tail = term
  for (let x = k; x < Math.min(a, b); x++) {
    term *= ((a - x) * (b - x)) / ((x + 1) * (n - a - b + x + 1))
    tail += term
  }
  const logP = logChoose(a, k) + logChoose(n - a, b - k) - logChoose(n, b) + Math.log(tail) + Math.log(tests)
  if (logP > Math.log(0.01)) return undefined
  const phi = (k * n - a * b) / Math.sqrt(a * b * (n - a) * (n - b))
  return { strength: phi * k / (k + 4), adjustedP: Math.max(Number.MIN_VALUE, Math.exp(logP)) }
}

type Member = CoRecallBasket['members'][number]
interface Margin {
  member: Member
  times: number[]
}
interface Pair {
  a: Margin
  b: Margin
  count: number
}
interface Stratum {
  kind: CoRecallBasket['kind']
  projectKey: string
  width: number
  times: number[]
  margins: Map<string, Margin>
  baskets: CoRecallBasket['members'][]
}

/** 时间降序；分母和两侧边际一起截到较新端点的当前版本，不能拿它出生前的会话作对照。 */
function since(times: readonly number[], cutoff: number): number {
  let lo = 0
  let hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid]! >= cutoff) lo = mid + 1
    else hi = mid
  }
  return lo
}

function strata(sample: readonly CoRecallBasket[]): Stratum[] {
  const result = new Map<string, Stratum>()
  for (const { at, projectKey, kind, members } of sample.slice(0, RECEIPT_WINDOW).sort((a, b) => b.at - a.at)) {
    const width = members.length
    if (width < 2 || width > MAX_RECEIPT_ROWS || members.some(m => m.since > at)) continue
    const key = JSON.stringify([projectKey, kind, width])
    let s = result.get(key)
    if (!s) {
      s = { kind, projectKey, width, times: [], margins: new Map(), baskets: [] }
      result.set(key, s)
    }
    s.times.push(at)
    s.baskets.push(members)
    for (const member of members) {
      const margin = s.margins.get(member.id)
      if (margin) margin.times.push(at)
      else s.margins.set(member.id, { member, times: [at] })
    }
  }
  return [...result.values()]
}

/** 联合支持度不可能超过任一边际。先剔除只见过一两次的长尾，再按同一投递配对。 */
function coOccurrences(s: Stratum) {
  const pairs = new Map<string, Pair>()
  const triples = new Map<string, { members: readonly Member[]; count: number }>()
  for (const members of s.baskets) {
    // SQL 已按 id 排序且主键保证同一次投递的实体唯一。
    const previous: Margin[] = []
    for (const member of members) {
      const b = s.margins.get(member.id)!
      // 已有共现端点照计分母、边际与检验总数，但不能挤占待写前 50 个建议。
      if (member.occupied || b.times.length < MIN_SUPPORT) continue
      for (const a of previous) {
        const key = `${a.member.id}|${member.id}`
        const pair = pairs.get(key)
        if (pair) pair.count++
        else pairs.set(key, { a, b, count: 1 })
      }
      previous.push(b)
    }
    if (s.width === 3 && previous.length === 3) {
      const key = members.map(m => m.id).join('|')
      const triple = triples.get(key)
      if (triple) triple.count++
      else triples.set(key, { members, count: 1 })
    }
  }
  return { pairs, triples }
}

/** 不在显著性检验前按热门度截断。多重比较覆盖每层所有可能的实体对，包括从未一起出现的。 */
export function associationPlans(sample: readonly CoRecallBasket[], limit: number): AssociationPlan[] {
  const cohorts = strata(sample)
  const tests = cohorts.reduce((sum, s) => sum + s.margins.size * (s.margins.size - 1) / 2, 0)
  const plans: AssociationPlan[] = []
  for (const cohort of cohorts) {
    const { kind, width, projectKey, times } = cohort
    if (times.length < MIN_OPPORTUNITIES) continue
    const { pairs, triples } = coOccurrences(cohort)
    const passed = new Map<string, AssociationPlan['edges'][number]>()
    for (const [key, { a, b, count }] of pairs) {
      if (count < MIN_SUPPORT) continue
      const cutoff = Math.max(a.member.since, b.member.since)
      const support = { opportunities: since(times, cutoff), left: since(a.times, cutoff), right: since(b.times, cutoff), count, tests }
      const score = associationScore(support)
      if (!score) continue
      const edge = { a: a.member.id, b: b.member.id, basis: { kind, width, ...support, ...score } }
      passed.set(key, edge)
      plans.push({ projectKey, members: [a.member, b.member], edges: [edge] })
    }
    // 仅重复的完整三元投递可成组；跨投递三角、传递闭包、宽列表的子集均不建链。
    for (const [key, { members, count }] of triples) {
      if (count < MIN_SUPPORT) continue
      const [a, b, c] = members.map(m => m.id)
      const ab = passed.get(`${a}|${b}`)
      const ac = passed.get(`${a}|${c}`)
      const bc = passed.get(`${b}|${c}`)
      if (!ab || !ac || !bc || 2 * count < Math.max(ab.basis.count, ac.basis.count, bc.basis.count)) continue
      plans.push({ projectKey, members, edges: [ab, ac, bc], group: { key, count } })
    }
  }
  const weakest = (plan: AssociationPlan): number => Math.min(...plan.edges.map(edge => edge.basis.strength))
  return plans.filter(plan => plan.edges.length <= limit)
    .sort((a, b) => b.edges.length - a.edges.length || weakest(b) - weakest(a))
    .slice(0, Math.min(limit, MAX_PLANS))
}
