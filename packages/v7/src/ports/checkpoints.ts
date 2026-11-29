/**
 * 主动记忆检查点的持久化/转化率端口。
 *
 * 检查点账本本身是纯会话逻辑；这里只定义它需要的两个能力：
 * - `load/save`：整个会话状态（待办信号、强制检查点、去重集合）按 session 原子存取；
 * - `save` 同时追加事件，保证“状态变化”和“转化率事件”在同一事务里，不会出现
 *   状态已清空但事件丢失、或事件已写但状态回滚。
 *
 * 事件只记录判定所需的最小信息：信号摘录（已限长）、类型、来源、轮次和匹配分，
 * 不复制整段会话正文。
 */

export type CheckpointItemClass = 'signal' | 'forced'

export type CheckpointEventName =
  | 'detected'
  | 'shown'
  | 'written_same_turn'
  | 'written_cross_turn'
  | 'expired'
  | 'fallback'

export interface CheckpointEventInput {
  /** 同一检查点生命周期内稳定：信号用 kind+摘录哈希，强制检查点用 key。 */
  readonly checkpointKey: string
  readonly sessionId: string
  readonly itemClass: CheckpointItemClass
  /** 信号类型（preference/decision/...）或强制原因（compaction/task-completed/subagent-settled）。 */
  readonly kind: string
  readonly source?: string
  readonly event: CheckpointEventName
  readonly turn?: number
  readonly step?: number
  readonly seq?: number
  /** 已限长的原文摘录；只用于人工诊断，不重新注入。 */
  readonly excerpt?: string
  readonly excerptHash?: string
  /** 本次写入返回的实体 id（有则记录，便于对账）。 */
  readonly entityIds?: readonly string[]
  readonly writtenEntityId?: string
  /** `matchWrittenSignal` 的覆盖分；只对 written/fallback 有意义。 */
  readonly matchScore?: number
}

/** 检查点账本的持久化后端；实现必须保证 save 的状态+事件原子。 */
export interface CheckpointJournal {
  load(sessionId: string): Promise<unknown | undefined>
  save(sessionId: string, state: unknown, events: readonly CheckpointEventInput[]): Promise<void>
  clear?(sessionId: string): Promise<void>
}

/** 按类型/来源聚合的转化率。detected 是分母；written 是同轮+跨轮。 */
export interface CheckpointConversionRow {
  readonly itemClass: CheckpointItemClass
  readonly kind: string
  readonly source?: string
  readonly detected: number
  readonly shown: number
  readonly writtenSameTurn: number
  readonly writtenCrossTurn: number
  readonly expired: number
  readonly fallback: number
}

/** 强制检查点单独统计：被真正内容匹配并销账 vs 过期未处理。 */
export interface CheckpointForcedRow {
  readonly kind: string
  readonly handled: number
  readonly expired: number
}

/** 近两个时间窗的总体转化率；用于 `omb_status` 的近期趋势。 */
export interface CheckpointTrend {
  readonly windowHours: number
  readonly currentRate: number
  readonly previousRate: number
  readonly currentDetected: number
  readonly previousDetected: number
}

export interface CheckpointStats {
  readonly rows: readonly CheckpointConversionRow[]
  readonly forced: readonly CheckpointForcedRow[]
  readonly trend: CheckpointTrend
}
