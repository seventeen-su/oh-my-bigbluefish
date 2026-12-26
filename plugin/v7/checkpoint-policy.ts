import { DURABLE_SIGNAL_LABELS, signalValue, type DurableSignal } from '../../packages/v7/src/domain/memory-signal.js'
import { tokenize } from '../../packages/v7/src/domain/text.js'

export const EXPIRY_TURNS = 3
export const EXPIRY_STEPS = 12
export const CHECKPOINT_BUDGET_CHARS = 800

export type ForcedReason = 'compaction' | 'task-completed' | 'subagent-settled'
type Position = { readonly turn?: number; readonly step?: number }
type Candidate = Position & { readonly renders: number } & (DurableSignal | {
  readonly reason: ForcedReason
  readonly text: string
  readonly matchText?: string
})

/** 价值是相对优先级，不表示已验证。按两种时钟中较老者线性衰减，过期由账本硬过滤。 */
function utility(item: Candidate, now: Position): number {
  const age = Math.max(0,
    ((now.turn ?? 0) - (item.turn ?? now.turn ?? 0)) / EXPIRY_TURNS,
    ((now.step ?? 0) - (item.step ?? now.step ?? 0)) / EXPIRY_STEPS)
  const value = 'kind' in item ? signalValue(item) : item.reason === 'compaction' ? 24 : 9
  return value * (1 - Math.min(age, 1) / 4)
}

/** 队列溢出时先释放已展示项，其余按时效价值淘汰，等值淘汰最早项。 */
export function evictionIndex(items: readonly Candidate[], now: Position): number {
  let index = 0
  let lowest = Infinity
  items.forEach((item, i) => {
    const score = item.renders ? 0 : utility(item, now)
    if (score < lowest) {
      lowest = score
      index = i
    }
  })
  return index
}

const forcedLabels = {
  'compaction': '压缩前',
  'task-completed': '阶段完成',
  'subagent-settled': '子代理完成',
} as const

/** 每种提示只付一次说明成本，计算预算与实际渲染使用相同的投影。 */
function format(items: readonly Candidate[], card: string): string {
  const blocks = card ? [card] : []
  const signals: string[] = []
  const hints = new Set<string>()
  const forced = new Map<ForcedReason, string[]>()
  for (const item of items) {
    if ('reason' in item) {
      const lines = forced.get(item.reason) ?? []
      lines.push(item.text)
      forced.set(item.reason, lines)
      continue
    }
    const source = item.source === 'assistant' ? '助手自述' : '用户'
    signals.push(`${source}·${DURABLE_SIGNAL_LABELS[item.kind]}：${item.text}`)
    if (item.source === 'assistant') hints.add('核实后再用 omb_remember 记结论与证据，未核实标线索。')
    if (item.kind === 'correction') hints.add('核对原记录，再更正或取代。')
    if (item.kind === 'preference') hints.add('跨项目偏好带证据，项目规则单记。')
    if (item.kind === 'profile') hints.add('稳定画像加入对应画像链。')
  }
  if (signals.length) blocks.push(['[OMB 记忆检查点]', '仅新增候选（问题也算）：', ...signals, ...hints].join('\n'))
  for (const [reason, lines] of forced) {
    if (reason === 'task-completed') lines.push('记结论、证据与未决问题；仅稳定工作区约定或用户偏好另归类。')
    if (reason === 'subagent-settled') lines.push('子代理会话没有 omb_* 工具，父会话核实后代写结论、证据与未决问题。')
    blocks.push([`[OMB 记忆检查点｜${forcedLabels[reason]}]`, ...lines].join('\n'))
  }
  return blocks.join('\n\n')
}

/**
 * 最多 4 条信号 + 4 条宿主事件。每轮重新计算完整条目的边际字符成本与新增词比例。
 * 重复主题最多折半，长度按平方根温和折价，避免短模板淹没长纠正或相反结论。
 * 相似度只用于排序，不用于去重或销账；没装下的项保留至下一步或过期。
 */
export function scheduleCheckpoints<T extends Candidate>(items: readonly T[], now: Position, card: string): {
  readonly selected: readonly T[]; readonly text: string
} {
  const pool = items.filter(item => !item.renders).map(item => ({
    item, value: utility(item, now),
    terms: tokenize('reason' in item ? item.matchText ?? item.text : item.text, 128)
      .filter(token => token.length > 1 || /\d/u.test(token)),
  }))
  const covered = new Set<string>()
  const selected: T[] = []
  let text = card
  while (pool.length) {
    let best = -1
    let gain = 0
    let next = text
    pool.forEach(({ item, value, terms }, index) => {
      const projected = format([...selected, item], card)
      if (projected.length > CHECKPOINT_BUDGET_CHARS) return
      const repeated = terms.reduce((n, term) => n + Number(covered.has(term)), 0)
      const novelty = 1 - 0.5 * repeated / Math.max(1, terms.length)
      const cost = projected.length - text.length
      const score = value * novelty / Math.sqrt(1 + cost / 200)
      if (score > gain) {
        gain = score
        best = index
        next = projected
      }
    })
    if (best < 0) break
    const choice = pool.splice(best, 1)[0]!
    selected.push(choice.item)
    for (const term of choice.terms) covered.add(term)
    text = next
  }
  return { selected, text }
}
