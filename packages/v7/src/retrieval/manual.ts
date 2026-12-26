import type { RecallChannel } from './types.js'

/** T2 的手动门控快照；结构通道只有显式过滤条件才能作证据。 */
export interface ManualGate {
  readonly relativeFloor: number
  readonly vectorStrong: number
  readonly vectorConsensus: number
  readonly status: boolean
  readonly time: boolean
}

export function hasManualEvidence(raw: Readonly<Partial<Record<RecallChannel, number>>>, gate: ManualGate): boolean {
  const fulltext = raw.fulltext ?? 0
  const vector = raw.vector ?? 0
  const trigger = raw.trigger ?? 0
  const singleChar = raw.single_char ?? 0
  return fulltext >= 0.025 || trigger >= 0.9 || singleChar >= 0.99
    || vector >= gate.vectorStrong
    || (vector >= gate.vectorConsensus && (fulltext > 0 || trigger > 0 || singleChar > 0))
    || (gate.status && (raw.state_board ?? 0) >= 0.45)
    || (gate.time && (raw.time ?? 0) >= 0.2)
}

/** 阶段一不能拿同批其它实体替自己背书；扩展只继承实际来源种子的证据。 */
export function filterManual<T>(
  items: readonly T[],
  gate: ManualGate,
  view: (item: T) => {
    readonly entityId: string
    readonly rawScores: Readonly<Partial<Record<RecallChannel, number>>>
    readonly score: number
    readonly expansionSeedId?: string
  },
): { kept: T[]; absolute: number; relative: number } {
  const views = items.map(view)
  const direct = new Set(views.filter(item => hasManualEvidence(item.rawScores, gate)).map(item => item.entityId))
  const evidenced = views.filter(item => direct.has(item.entityId)
    || (item.expansionSeedId !== undefined && direct.has(item.expansionSeedId)))
  const floor = evidenced.reduce((best, item) => Math.max(best, item.score), 0) * gate.relativeFloor
  const eligible = new Set(evidenced.filter(item => item.score >= floor).map(item => item.entityId))
  const kept = items.filter((_, index) => {
    const item = views[index]
    if (item === undefined || !eligible.has(item.entityId)) return false
    return direct.has(item.entityId) || (item.expansionSeedId !== undefined && eligible.has(item.expansionSeedId))
  })
  return { kept, absolute: items.length - evidenced.length, relative: evidenced.length - kept.length }
}
