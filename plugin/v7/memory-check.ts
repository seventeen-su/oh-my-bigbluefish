/**
 * 主动记忆检查点账本：把“刚刚出现过值得长期保存的内容”变成一次可见、可销账的提醒。
 *
 * 为什么不是再写一段静态提示：静态提示会被长上下文稀释，模型在任务中途不会主动回看。
 * 这里复用 DSH 的 `systemPrompt.context` 通道（与 Timeline 的进度提醒同构）：
 * - 用户消息出现 strong 信号时入队；用户短确认 + 上一条助手在提方案时算决定；
 * - 助手自己产出的根因/阶段完成/项目错误与遗漏/版本/commit/链接/未决问题也入队；
 * - 压缩（compaction/*）、任务完成（team/task、goal/change）、子代理结算各自强制一条
 *   检查点，保留到下一次 pre-step，再按次数节流，不会每步刷屏；
 * - 下一次 pre-step 立即显示检查点（含原文短句、要调用的工具、未记录原因）；
 * - 同一轮只显示一次，连续 12 步未销账升级再次显示；跨轮仍未写则标“上一轮未记录”；
 * - `omb_remember`/`omb_update` 成功后销账，检查点立即消失；
 * - 没有信号时不写任何文本，避免每轮都占预算。
 *
 * 这里只保存进程内会话态；DSH 重启后丢失是接受的，用户消息仍在会话日志/上下文里，
 * 下一次新消息会重新触发。检查点本身不写库、不自动写记忆，避免误判污染长期库。
 */
import { createHash } from 'node:crypto'
import {
  DURABLE_SIGNAL_LABELS,
  detectAssistantSignals,
  detectConfirmationSignal,
  detectDurableSignals,
  type DurableSignal,
  type DurableSignalKind,
} from '../../packages/v7/src/domain/memory-signal.js'

export interface MemoryPosition {
  readonly turn?: number
  readonly step?: number
}

/** 任务完成（`team/task` completed 或 `goal/change` complete）时展示的检查点输入。 */
export interface TaskCompletionObservation {
  readonly taskId: string
  /** 真实 task 事件里的 subject/description（goal 时为 objective）。 */
  readonly text: string
  readonly eventType?: string
}

/**
 * 子代理结算输入。
 *
 * DSH 没有父会话可见的 `subagent/end` 会话事件：`subagent/end` 是 subagent 服务的
 * Cordis 生命周期事件；父会话实际看到的是 `user/message` 且 `source.kind='subagent-settled'`。
 * 两种来源都归一到这里，由父会话代写子代理发现（子代理会话没有 omb_* 工具）。
 */
export interface SubagentSettlementObservation {
  readonly childSessionId?: string
  readonly stopReason?: string
  /** 子代理的结算摘要 + 收尾消息（来自 settlement user/message 的 content）。 */
  readonly text: string
}

interface PendingSignal extends DurableSignal {
  readonly turn?: number
  readonly step?: number
  /** 超过这个轮次仍没有写入就过期，避免误判永久刷屏；新用户消息会重新入队。 */
  readonly expiresTurn?: number
  readonly seq: number
}

interface ShownCheckpoint {
  /** 只由待记录信号决定；级别变化（new/stale/missed）不重置同轮次数。 */
  readonly signature: string
  readonly count: number
  readonly turn?: number
  readonly step?: number
}

type ForcedReason = 'compaction' | 'task-completed' | 'subagent-settled'

interface ForcedCheckpoint {
  /** 同一触发只保留一条：压缩按 compactionId、子代理按会话+内容、任务按完成序号。 */
  readonly key: string
  readonly reason: ForcedReason
  /** 同一压缩事务的 start/summary/end 会更新这条文案，所以不是 readonly。 */
  text: string
  readonly turn?: number
  readonly step?: number
  readonly expiresTurn?: number
  /** 已展示次数；最多 2 次（首次 + 隔 12 步/跨轮的一次升级），避免每步刷屏。 */
  renders: number
  lastRenderTurn?: number
  lastRenderStep?: number
}

interface SessionMemory {
  readonly pending: PendingSignal[]
  lastUserHash?: string
  lastUserTurn?: number
  lastWriteTurn?: number
  shown?: ShownCheckpoint
  seq: number
  /** 最近一条有文本的助手消息；短确认需要它判断上一条是否在提方案。 */
  lastAssistantText?: string
  /** 上一条助手消息的内容哈希：同一内容只观察一次。 */
  assistantHash?: string
  /** 已经入队过的助手信号（kind+内容哈希）；同一结论在后续步骤重复出现时不再入队。 */
  seenAssistant: string[]
  /** 已经观察过的子代理结算（child+内容哈希）；pre-step 与 session/event 双通道去重。 */
  seenSettlements: string[]
  forced: ForcedCheckpoint[]
}

const SESSION_LIMIT = 256
const PENDING_LIMIT = 4
/** 同一轮首次显示后，至少隔这么多步仍未写才再提醒；避免长工具循环每 3 步刷屏。 */
const SAME_TURN_REPEAT_STEPS = 12
/** 同一轮最多显示两次：首次 + 一次升级；跨轮会重新从首次开始。 */
const MAX_SAME_TURN_SHOWN = 2
const MAX_EXCERPT = 140
/** 每类强制检查点最多保留 4 条；正常一次会话不会同时堆满。 */
const FORCED_LIMIT = 4
/** 助手信号去重集合上限：足够覆盖一轮长任务，又不无限增长。 */
const SEEN_ASSISTANT_LIMIT = 128
const SEEN_SETTLEMENT_LIMIT = 64
/** 传给短确认判断的上一条助手文本上限；方案通常出现在前半段。 */
const LAST_ASSISTANT_LIMIT = 2_000

function compact(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

function excerpt(input: string, limit = MAX_EXCERPT): string {
  const text = compact(input)
  if (text.length <= limit) return text
  let end = limit
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

function hash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 32)
}

function kindLabel(kind: DurableSignalKind): string {
  return DURABLE_SIGNAL_LABELS[kind]
}

function forcedLabel(reason: ForcedReason): string {
  if (reason === 'compaction') return '压缩前'
  if (reason === 'task-completed') return '阶段完成'
  return '子代理完成'
}

/** DSH 结算消息把管理器摘要放在收尾消息之前；检查点优先展示收尾消息里的实际发现。 */
function subagentDetail(input: string): string {
  const text = compact(input)
  for (const marker of ['Its closing message:', 'closing message:', '收尾消息：']) {
    const index = text.indexOf(marker)
    if (index >= 0) {
      const detail = text.slice(index + marker.length).trim()
      if (detail.length > 0) return detail
    }
  }
  return text
}

function signalKey(signal: DurableSignal): string {
  return `${signal.kind}:${hash(compact(signal.text))}`
}

/**
 * 会话级检查点账本。所有方法失败都只影响提醒，不影响宿主主流程；调用方仍应 try/catch。
 */
export class MemoryCheckpointLedger {
  private readonly sessions = new Map<string, SessionMemory>()

  /** 观察一条**真实用户**消息；同一 turn 的同一文本只处理一次。 */
  observeUserMessage(sessionId: string, text: string, position: MemoryPosition = {}): void {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    const state = this.stateOf(sessionId)
    const digest = hash(trimmed)
    if (state.lastUserHash === digest && state.lastUserTurn === position.turn) return
    state.lastUserHash = digest
    state.lastUserTurn = position.turn
    // 只提醒 strong 信号。weak 结果保留给诊断，但不能进入检查点；
    // 否则“默认”“必须完成这个任务”这类当前指令会被当成长期偏好。
    const signals = detectDurableSignals(trimmed, PENDING_LIMIT)
      .filter(signal => signal.strength === 'strong')
    // 短确认只有在上一条助手消息确实在提方案/计划/步骤时才算决定；普通“好”不触发。
    const confirmation = detectConfirmationSignal(trimmed, state.lastAssistantText)
    if (confirmation !== undefined) signals.push(confirmation)
    if (signals.length === 0) return
    this.pushSignals(state, signals, position)
    state.shown = undefined
  }

  /**
   * 观察助手自己产出的文本（真实 `assistant/message` 事件，或宿主并入 pre-step 的消息）。
   *
   * 同一内容只观察一次；同一结论在后续步骤重复出现时不再入队（按 kind+内容哈希）。
   */
  observeAssistantMessage(sessionId: string, text: string, position: MemoryPosition = {}): void {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    const state = this.stateOf(sessionId)
    const digest = hash(compact(trimmed))
    if (state.assistantHash === digest) return
    state.assistantHash = digest
    state.lastAssistantText = compact(trimmed).slice(0, LAST_ASSISTANT_LIMIT)
    const signals = detectAssistantSignals(trimmed, PENDING_LIMIT)
    if (signals.length === 0) return
    const fresh: DurableSignal[] = []
    for (const signal of signals) {
      const key = signalKey(signal)
      if (state.seenAssistant.includes(key)) continue
      state.seenAssistant.push(key)
      fresh.push(signal)
    }
    while (state.seenAssistant.length > SEEN_ASSISTANT_LIMIT) state.seenAssistant.shift()
    if (fresh.length === 0) return
    this.pushSignals(state, fresh, position)
  }

  /**
   * 压缩事件：DSH 没有“压缩前”插件钩子，最早只能观察到 `compaction/start`
   * （它在摘要之前落库）。这里只登记一条强检查点，保留到下一次 pre-step 再展示，
   * 绝不伪造不存在的 pre-compaction hook。
   */
  observeCompaction(sessionId: string, kind: string, compactionId?: string): void {
    const state = this.stateOf(sessionId)
    const key = compactionId === undefined || compactionId.length === 0
      ? 'compaction'
      : `compaction:${compactionId}`
    const existing = state.forced.find(item => item.key === key)
    const text = `宿主压缩了上下文（${kind}）。清窗口前先落库：未写结论、错误/回归、版本/commit/GitHub 链接、未决问题。`
    if (existing !== undefined) {
      existing.text = text
      return
    }
    this.pushForced(state, { key, reason: 'compaction', text, renders: 0 })
  }

  /** 任务完成：除了切任务边界，还要提醒写“本阶段结论、证据、未决问题”。 */
  observeTaskCompleted(
    sessionId: string,
    observation: TaskCompletionObservation,
    position: MemoryPosition = {},
  ): void {
    if (observation.taskId.trim().length === 0) return
    const state = this.stateOf(sessionId)
    state.seq += 1
    const detail = excerpt(observation.text)
    // goal/change 的目标用“目标”而不是“任务”，避免把长期目标说成一次性任务。
    const subject = observation.taskId.startsWith('goal:')
      ? `目标 ${observation.taskId.slice('goal:'.length)}`
      : `任务 ${observation.taskId}`
    const text = detail.length === 0
      ? `${subject} 已完成。请写本阶段结论、证据（测试/命令/文件）与未决问题。`
      : `${subject} 已完成：${detail}。请写本阶段结论、证据（测试/命令/文件）与未决问题。`
    this.pushForced(state, {
      key: `task:${observation.taskId}:${state.seq}`,
      reason: 'task-completed',
      text,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      ...(position.turn === undefined ? {} : { expiresTurn: position.turn + 3 }),
      renders: 0,
    })
  }

  /**
   * 子代理结算：给父会话一条检查点，提醒父会话代写子代理发现。
   *
   * 子代理会话没有 omb_* 工具；同一条结算可能经 pre-step messages 与
   * `user/message`（source.kind='subagent-settled'）两条路到达，按 child+内容去重。
   */
  observeSubagentSettled(
    sessionId: string,
    observation: SubagentSettlementObservation,
    position: MemoryPosition = {},
  ): void {
    const text = compact(observation.text)
    const who = observation.childSessionId === undefined
      ? '子代理'
      : `子代理 ${observation.childSessionId}`
    const detail = excerpt(subagentDetail(text))
    const key = `subagent:${observation.childSessionId ?? 'unknown'}:${hash(detail)}`
    const state = this.stateOf(sessionId)
    if (state.seenSettlements.includes(key)) return
    state.seenSettlements.push(key)
    while (state.seenSettlements.length > SEEN_SETTLEMENT_LIMIT) state.seenSettlements.shift()
    state.seq += 1
    const stop = observation.stopReason === undefined ? '' : `（${observation.stopReason}）`
    const body = [
      `${who} 已结束${stop}${detail.length === 0 ? '' : `：${detail}`}`,
      '子代理会话没有 omb_* 工具，请父会话代写它的结论、证据与未决问题。',
    ].join(' ')
    this.pushForced(state, {
      key: `subagent:${state.seq}`,
      reason: 'subagent-settled',
      text: body,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      ...(position.turn === undefined ? {} : { expiresTurn: position.turn + 3 }),
      renders: 0,
    })
  }

  /** 一次成功的 omb_remember/omb_update 销掉当前轮及更早的未记录信号与强制检查点。 */
  noteWrite(sessionId: string, position: MemoryPosition = {}): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    const writeTurn = position.turn ?? state.lastUserTurn
    state.lastWriteTurn = writeTurn
    const kept = writeTurn === undefined
      ? []
      : state.pending.filter(item => item.turn !== undefined && item.turn > writeTurn)
    state.pending.splice(0, state.pending.length, ...kept)
    // 写入成功说明模型已经处理了检查点：压缩/任务/子代理的提醒一并销账。
    state.forced.splice(0, state.forced.length)
    state.shown = undefined
  }

  /**
   * 生成本次 pre-step 的检查点文本；空串表示不显示，并应覆盖写空以清掉旧文本。
   *
   * 显示策略：首次/信号变化/跨轮立即显示；同一轮最多两次，第二次至少隔 12 步。
   * 强制检查点（压缩/任务完成/子代理结算）首次立即显示，最多再显示一次。
   */
  render(sessionId: string, position: MemoryPosition = {}): string {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return ''
    const turn = position.turn
    if (turn !== undefined) {
      const kept = state.pending.filter(item => item.expiresTurn === undefined || turn < item.expiresTurn)
      state.pending.splice(0, state.pending.length, ...kept)
      const forced = state.forced.filter(item => item.expiresTurn === undefined || turn < item.expiresTurn)
      state.forced.splice(0, state.forced.length, ...forced)
    }
    const pendingText = state.pending.length === 0 ? '' : this.pendingText(state, position)
    const forcedText = this.forcedText(state, position)
    if (pendingText.length === 0 && forcedText.length === 0) {
      // 只有“没有待记录信号”才清展示状态；同轮节流返回空串时不能重置，
      // 否则每 12 步的升级会退化成每次都按首次显示。
      if (state.pending.length === 0) state.shown = undefined
      return ''
    }
    return [pendingText, forcedText].filter(part => part.length > 0).join('\n\n')
  }

  /** 当前未记录信号数；`omb_status`/诊断可读。 */
  pendingCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.pending.length ?? 0
  }

  /** 当前未销账的强制检查点数（压缩/任务完成/子代理结算）；测试与诊断可读。 */
  forcedCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.forced.length ?? 0
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  dispose(): void {
    this.sessions.clear()
  }

  /** 入队一批信号：按 kind+文本去重，限制总量，并刷新展示状态。 */
  private pushSignals(state: SessionMemory, signals: readonly DurableSignal[], position: MemoryPosition): void {
    for (const signal of signals) {
      if (state.pending.some(item => item.text === signal.text && item.kind === signal.kind)) continue
      state.seq += 1
      state.pending.push({
        ...signal,
        ...(position.turn === undefined ? {} : { turn: position.turn }),
        ...(position.step === undefined ? {} : { step: position.step }),
        ...(position.turn === undefined ? {} : { expiresTurn: position.turn + 3 }),
        seq: state.seq,
      })
    }
    while (state.pending.length > PENDING_LIMIT) state.pending.shift()
  }

  private pushForced(state: SessionMemory, entry: ForcedCheckpoint): void {
    const existing = state.forced.find(item => item.key === entry.key)
    if (existing !== undefined) return
    state.forced.push(entry)
    while (state.forced.length > FORCED_LIMIT) state.forced.shift()
  }

  /** 首次立即显示；之后最多再显示一次（同轮隔 12 步或跨轮），避免长任务每步刷屏。 */
  private shouldRenderForced(entry: ForcedCheckpoint, position: MemoryPosition): boolean {
    if (entry.renders === 0) return true
    if (entry.renders >= 2) return false
    const sameTurn = entry.lastRenderTurn !== undefined
      && position.turn !== undefined
      && entry.lastRenderTurn === position.turn
    if (!sameTurn) return true
    if (entry.lastRenderStep === undefined || position.step === undefined) return false
    return position.step - entry.lastRenderStep >= SAME_TURN_REPEAT_STEPS
  }

  private forcedText(state: SessionMemory, position: MemoryPosition): string {
    const lines: string[] = []
    for (const entry of state.forced) {
      if (!this.shouldRenderForced(entry, position)) continue
      entry.renders += 1
      entry.lastRenderTurn = position.turn
      entry.lastRenderStep = position.step
      lines.push(`[OMB 记忆检查点｜${forcedLabel(entry.reason)}]`, entry.text)
    }
    if (lines.length === 0) return ''
    lines.push(
      '请在继续任务或给出最终回答前调用 omb_remember/omb_update 写入；'
        + '已写过的用 omb_update 或 omb_link，不要重复写。',
    )
    return lines.join('\n')
  }

  /** 待记录信号的展示策略：首次/信号变化/跨轮立即显示；同轮最多两次。 */
  private pendingText(state: SessionMemory, position: MemoryPosition): string {
    const missed = state.pending.some(item => (
      item.turn !== undefined && position.turn !== undefined && item.turn < position.turn
    ))
    const stale = state.pending.some(item => (
      item.step !== undefined && position.step !== undefined && position.step - item.step >= SAME_TURN_REPEAT_STEPS
    ))
    const signature = state.pending.map(item => `${item.kind}:${item.text}`).join('\u0000')
    const shown = state.shown
    const sameTurn = shown !== undefined && shown.turn === position.turn
    if (shown !== undefined && shown.signature === signature && sameTurn) {
      // 同一轮同一批信号：最多显示两次，第二次只在隔够步数后出现。
      if (shown.count >= MAX_SAME_TURN_SHOWN) return ''
      if (shown.step === undefined || position.step === undefined) return ''
      if (position.step - shown.step < SAME_TURN_REPEAT_STEPS) return ''
    }
    const count = shown !== undefined && shown.signature === signature && sameTurn
      ? shown.count + 1
      : 1
    state.shown = {
      signature,
      count,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
    }
    return this.textOf(state, missed, stale)
  }

  private textOf(state: SessionMemory, missed: boolean, stale: boolean): string {
    const lines = [
      `[OMB 记忆检查点${missed ? '｜上一轮未记录' : ''}]`,
      `已出现 ${state.pending.length} 条值得长期保存的信号，尚未写入：`,
      ...state.pending.map((item, index) => `${index + 1}. ${kindLabel(item.kind)}：${excerpt(item.text)}`),
      '请在最终回答前调用 omb_remember 写入（kind=memory, category=fact，attrs 至少含 title 与 body）；'
        + '如果这是已有状态机的变化，用 omb_update。若判定不需要长期保存，在回答中说明原因；不要只说“我会记住”。',
    ]
    if (missed) lines.push('上一轮已经出现过这些信号；先补写，再继续当前任务。')
    else if (stale) lines.push('已连续多步未记录；先补写，再继续当前任务。')
    return lines.join('\n')
  }

  private stateOf(sessionId: string): SessionMemory {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const state: SessionMemory = {
      pending: [],
      seq: 0,
      seenAssistant: [],
      seenSettlements: [],
      forced: [],
    }
    this.sessions.set(sessionId, state)
    while (this.sessions.size > SESSION_LIMIT) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    return state
  }
}
