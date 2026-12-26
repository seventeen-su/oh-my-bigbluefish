/**
 * 主动记忆检查点账本：把“刚刚出现过值得长期保存的内容”变成一次可见、可销账的提醒。
 *
 * 为什么不是再写一段静态提示：静态提示会被长上下文稀释，模型在任务中途不会主动回看。
 * 这里复用 DSH 的 `systemPrompt.context` 通道（与 Timeline 的进度提醒同构）：
 * - 用户消息出现 strong 信号时入队；用户短确认 + 上一条助手在提方案时算决定；
 * - 助手侧只观察**可见正文**（`text`/`output_text`），绝不观察 reasoning 或 OMB 工具回显；
 * - 压缩（compaction/*）、任务完成（team/task、goal/change）、子代理结算各自强制一条
 *   检查点；会话开始/压缩后首次还会注入一张 OMB 能力卡，告诉模型有哪些形状与工具；
 * - 每个检查点只展示一次：同一轮不重复、跨轮不重复、没有“先补写”的二次催促；
 *   新信号到达时只补报新增项，不重播旧项；
 * - `omb_remember`/`omb_update` 成功后按**写入正文与候选（含用户原话上下文）**双向判定，
 *   不同角度写出的同一结论也能销账，无关小写入不能销账；
 * - 每个检查点都有稳定 key；检测/展示/写入/过期/未展示即写入（自动兜底）写成事件，
 *   用于 `omb_status` 的按类型转化率与趋势。
 *
 * 账本状态按 sessionId 持久化到数据库；进程重启/热重载后首次使用会先恢复再判定。
 * 恢复失败不阻塞宿主：只记录错误，退回进程内状态，下一次写入再尝试保存。
 */
import { createHash } from 'node:crypto'
import { scanInjectionRisk } from '../../packages/v7/src/security/trust.js'
import {
  DURABLE_SIGNAL_LABELS,
  assistantSignalAlreadyWritten,
  detectAssistantSignals,
  detectConfirmationSignal,
  detectDurableSignals,
  matchWrittenSignal,
  type DurableSignal,
  type DurableSignalKind,
  type DurableSignalSource,
} from '../../packages/v7/src/domain/memory-signal.js'
import type {
  CheckpointEventInput,
  CheckpointJournal,
} from '../../packages/v7/src/ports/checkpoints.js'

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

/** 一次成功的 `omb_remember`/`omb_update` 实际写进库的内容（由宿主钩子提供）。 */
export interface WrittenMemory {
  /** 成功写入的内容，不包括工具回执里的相似记忆与归档冲突；空串禁止销账。 */
  readonly text: string
  readonly entityIds?: readonly string[]
}

export interface NoteWriteResult {
  readonly matchedSignals: number
  readonly matchedForced: number
  readonly remainingSignals: number
  readonly remainingForced: number
}

interface PendingSignal extends DurableSignal {
  /** 会话内去重键（kind+内容哈希）；同一内容再次被检测时复用。 */
  readonly key: string
  /** 生命周期事件键：每次重新检测都不同，避免同一内容多次入队把转化率分母重复累加。 */
  readonly eventKey: string
  readonly source: DurableSignalSource
  /** 信号所在的完整用户消息（限长）；销账时比对整段上下文，不只比对被截断的短句。 */
  readonly originText?: string
  readonly turn?: number
  readonly step?: number
  /** 超过这个轮次仍没有写入就过期，避免误判永久刷屏；新用户消息会重新入队。 */
  readonly expiresTurn?: number
  /** 超过这个步数仍没有写入就过期；与轮次取先到者。 */
  readonly expiresStep?: number
  readonly seq: number
  /** 已经真正展示给模型的次数；0 表示模型在提醒前就自己写了（自动兜底）。 */
  renders: number
}

type ForcedReason = 'compaction' | 'task-completed' | 'subagent-settled'
/** 强制检查点来源比普通信号多一个宿主系统事件（压缩）。 */
type ForcedSource = DurableSignalSource | 'system'

interface ForcedCheckpoint {
  /** 同一触发只保留一条：压缩按 compactionId、子代理按会话+内容、任务按完成序号。 */
  readonly key: string
  readonly reason: ForcedReason
  /** prune 可能先到且没有 ID；后续协同事件补全 ID，但不改已发出的事件键。 */
  compactionId?: string
  readonly source: ForcedSource
  /** 同一压缩事务的 start/summary/end 会更新这条文案，所以不是 readonly。 */
  text: string
  /** 用于与写入正文做重合判定的“具体内容”；压缩没有具体正文时缺省。 */
  readonly matchText?: string
  readonly turn?: number
  readonly step?: number
  readonly expiresTurn?: number
  readonly expiresStep?: number
  /** 已展示次数；展示一次后不再重复。 */
  renders: number
  lastRenderTurn?: number
  lastRenderStep?: number
}

interface SessionMemory {
  readonly sessionId: string
  readonly pending: PendingSignal[]
  /** 仅会话内短暂比对，不把写入正文复制到检查点快照或事件。 */
  recentWrites: (MemoryPosition & { readonly text: string })[]
  lastUserHash?: string
  lastUserTurn?: number
  lastWriteTurn?: number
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
  /** 是否已经注入过会话能力卡；压缩后重置，让新窗口重新知道 OMB 的形状。 */
  onboarded?: boolean
}

interface PersistedSession {
  readonly version?: number
  readonly pending?: readonly unknown[]
  readonly forced?: readonly unknown[]
  readonly lastUserHash?: string
  readonly lastUserTurn?: number
  readonly lastWriteTurn?: number
  readonly seq?: number
  readonly lastAssistantText?: string
  readonly assistantHash?: string
  readonly seenAssistant?: readonly unknown[]
  readonly seenSettlements?: readonly unknown[]
  readonly onboarded?: boolean
}

const SESSION_LIMIT = 256
/** 每条消息最多检测 3 个信号；队列可保留 4 条，避免第 4 条在展示前被挤掉。 */
const SIGNAL_PER_MESSAGE_LIMIT = 3
const PENDING_LIMIT = 4
const RECENT_WRITE_LIMIT = 4
/** 完整用户消息只保留到该长度；销账比对需要上下文，但不能把整段超长消息写进会话状态。 */
const MAX_ORIGIN_CHARS = 2_000
const MAX_EXCERPT = 140
/** 每类强制检查点最多保留 4 条；正常一次会话不会同时堆满。 */
const FORCED_LIMIT = 4
/** 助手信号去重集合上限：足够覆盖一轮长任务，又不无限增长。 */
const SEEN_ASSISTANT_LIMIT = 128
const SEEN_SETTLEMENT_LIMIT = 64
/** 传给短确认判断的上一条助手文本上限；方案通常出现在前半段。 */
const LAST_ASSISTANT_LIMIT = 2_000
/** 压缩检查点没有具体正文：只有足够长、且带结论/证据类词的写入才可能覆盖它。 */
const COMPACTION_SUBSTANTIVE_CHARS = 120
/** pre-step/post-execute 不能被数据库连接超时拖住；恢复超时先按本地状态渲染，后台继续加载。 */
const HYDRATE_WAIT_MS = 300
/** 数据库长时间不可用时，待写事件不能无限占内存；保留最近一批，旧事件由失败日志暴露。 */
const PENDING_EVENT_LIMIT = 512
/**
 * 提醒时效只按会话位置，不按墙钟：3 轮 / 12 步先到者过期。
 * 与 T1 的 7 轮/90 步、检查点二次升级的 12 步参考同一量纲；没有位置时靠只展示一次兜底。
 */
const CHECKPOINT_EXPIRY_TURNS = 3
const CHECKPOINT_EXPIRY_STEPS = 12
const CHECKPOINT_BUDGET_CHARS = 800

/**
 * 会话能力卡：只在会话第一次 pre-step 与压缩后第一次 pre-step 注入。
 *
 * 它回答三件事：OMB 是什么、一次工作有哪几种形状、每种形状用什么工具与字段。
 * 不放进每轮都可见的静态协议：那样会把常驻上下文撑大；也不依赖模型主动加载 skill。
 */
const ONBOARDING_TEXT = [
  '[OMB 记忆协议｜会话开始]',
  '问题→过程→结论：先查旧决定；有新证据再记，进度变了更新原状态，不重复写。',
  '自主记录/检索是长期授权，用户拒绝则停。字段示例见 omb-memory。',
].join('\n')

/** OMB 自己的注入/工具回显：这些文本不能反过来被当成助手结论。 */
const OMB_ECHO = /(?:^|\n)\s*\[OMB (?:记忆上下文|事件召回|常驻|记忆检查点|记忆协议)|（trace trc_[a-z0-9]+）|已写入 (?:memory|state|chain) (?:mem|st|chn)_/mu

function isOmbEcho(text: string): boolean {
  return OMB_ECHO.test(text)
}

function compact(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

// 先筛掉高风险内容，再生成摘录和检查点快照；不能只在渲染时隐藏凭据。
function unsafeCheckpoint(input: string): boolean {
  for (let start = 0; start < input.length; start += 3584) {
    if (scanInjectionRisk(input.slice(start, start + 4096)).risk === 'high') return true
  }
  return false
}

function excerpt(input: string, limit = MAX_EXCERPT): string {
  if (unsafeCheckpoint(input)) return '[已隔离]'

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
  return `${signal.kind}:${hash(compact(signal.text).replace(/…$/u, ''))}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 没有可比的会话位置，或收到倒序的旧消息时，不能推断这是刚写过的复述。 */
function isRecent(write: MemoryPosition, position: MemoryPosition): boolean {
  const turns = write.turn === undefined || position.turn === undefined ? undefined : position.turn - write.turn
  const steps = write.step === undefined || position.step === undefined ? undefined : position.step - write.step
  if (turns === undefined && steps === undefined) return false
  if (turns !== undefined && (turns < 0 || turns >= CHECKPOINT_EXPIRY_TURNS)) return false
  // 新一轮的 step 可以从 1 重新开始。
  return steps === undefined || (steps < CHECKPOINT_EXPIRY_STEPS && (steps >= 0 || (turns ?? 0) > 0))
}

function sameTurn(itemTurn: number | undefined, writeTurn: number | undefined): boolean {
  return itemTurn !== undefined && writeTurn !== undefined && itemTurn === writeTurn
}

function isDurableKind(value: unknown): value is DurableSignalKind {
  return typeof value === 'string' && value in DURABLE_SIGNAL_LABELS
}

function isSource(value: unknown): value is DurableSignalSource {
  return value === 'user' || value === 'assistant' || value === 'task' || value === 'subagent'
}

/**
 * 会话级检查点账本。所有方法失败都只影响提醒，不影响宿主主流程；调用方仍应 try/catch。
 *
 * 同步方法是单测/旧调用方的兼容入口；生产 pre-step 使用 `renderAsync`/`noteWriteAsync`，
 * 它们会先等待该会话的持久化状态恢复。
 */
export class MemoryCheckpointLedger {
  private readonly sessions = new Map<string, SessionMemory>()
  private readonly journal?: CheckpointJournal
  private readonly reportError: (message: string, error: unknown) => void
  private readonly loadPromises = new Map<string, Promise<void>>()
  private readonly loaded = new Set<string>()
  private readonly savePromises = new Map<string, Promise<void>>()
  private readonly dirty = new Set<string>()
  private readonly pendingEvents = new Map<string, CheckpointEventInput[]>()
  /** clear 期间禁止新的保存链；过期事件由 clear 的最终保存统一处理。 */
  private readonly clearing = new Set<string>()
  /** dispose 后立即拒绝新的展示/销账；落库由后台 disposeAsync 完成。 */
  private disposed = false

  constructor(options: {
    readonly journal?: CheckpointJournal
    readonly onError?: (message: string, error: unknown) => void
  } = {}) {
    this.journal = options.journal
    this.reportError = options.onError ?? (() => {})
  }

  /** 观察一条**真实用户**消息；同一 turn 的同一文本只处理一次。 */
  observeUserMessage(sessionId: string, text: string, position: MemoryPosition = {}): void {
    const trimmed = text.trim()
    if (trimmed.length === 0 || unsafeCheckpoint(trimmed)) return
    this.hydrateLater(sessionId)
    const state = this.stateOf(sessionId)
    const digest = hash(trimmed)
    if (state.lastUserHash === digest && state.lastUserTurn === position.turn) return
    state.lastUserHash = digest
    state.lastUserTurn = position.turn
    // 只提醒 strong 信号。weak 结果保留给诊断，但不能进入检查点；
    // 否则“默认”“必须完成这个任务”这类当前指令会被当成长期偏好。
    const signals = detectDurableSignals(trimmed, SIGNAL_PER_MESSAGE_LIMIT)
      .filter(signal => signal.strength === 'strong')
    // 短确认只有在上一条助手消息确实在提方案/计划/步骤时才算决定；普通“好”不触发。
    const confirmation = detectConfirmationSignal(trimmed, state.lastAssistantText)
    if (confirmation !== undefined) signals.push(confirmation)
    if (signals.length === 0) return
    this.pushSignals(state, signals, position, trimmed.slice(0, MAX_ORIGIN_CHARS))
    this.scheduleSave(sessionId)
  }

  /**
   * 观察助手自己产出的文本（真实 `assistant/message` 事件，或宿主并入 pre-step 的消息）。
   *
   * 同一内容只观察一次；同一结论在后续步骤重复出现时不再入队（按 kind+内容哈希）。
   */
  observeAssistantMessage(sessionId: string, text: string, position: MemoryPosition = {}): void {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    // OMB 自己的注入/工具结果被模型原样转述时，不能当成新结论。
    if (isOmbEcho(trimmed) || unsafeCheckpoint(trimmed)) return
    this.hydrateLater(sessionId)
    const state = this.stateOf(sessionId)
    const digest = hash(compact(trimmed))
    if (state.assistantHash === digest) return
    state.assistantHash = digest
    state.lastAssistantText = compact(trimmed).slice(0, LAST_ASSISTANT_LIMIT)
    // 复述和已展示过的内容都不占本条消息的新提醒名额。用户侧纠正不经过写前去重。
    const writes = state.recentWrites.filter(write => isRecent(write, position))
    const fresh = detectAssistantSignals(trimmed, SIGNAL_PER_MESSAGE_LIMIT, signal =>
      state.seenAssistant.includes(signalKey(signal))
      || writes.some(write => assistantSignalAlreadyWritten(signal, write.text)))
    state.seenAssistant.push(...fresh.map(signalKey))
    while (state.seenAssistant.length > SEEN_ASSISTANT_LIMIT) state.seenAssistant.shift()
    if (fresh.length > 0) this.pushSignals(state, fresh, position)
    this.scheduleSave(sessionId)
  }

  /**
   * 压缩事件：DSH 没有“压缩前”插件钩子，最早只能观察到 `compaction/start`
   * （它在摘要之前落库）。这里只登记一条强检查点，保留到下一次 pre-step 再展示，
   * 绝不伪造不存在的 pre-compaction hook。
   */
  observeCompaction(
    sessionId: string,
    kind: string,
    compactionId?: string,
    position: MemoryPosition = {},
  ): void {
    this.hydrateLater(sessionId)
    const state = this.stateOf(sessionId)
    this.expireBefore(state, position)
    const id = stringOrUndefined(compactionId)
    const cycles = state.forced.filter(item => item.reason === 'compaction').reverse()
    // prune 没有事务 ID 时只在同一个待展示窗口合并，不可把两个已知的不同事务合为一条。
    const identified = id === undefined ? undefined : cycles.find(item =>
      item.compactionId === id || item.key === `compaction:${id}`)
    const existing = identified ?? cycles.find(item => item.renders === 0 && (id === undefined || item.compactionId === undefined))
    const text = `宿主压缩了上下文（${kind}）。压缩已发生；关键结论/错误/版本/链接/未决问题没落库就先补写。`
    if (existing !== undefined) {
      existing.compactionId ??= id
      if (kind !== 'compaction/prune') existing.text = text
      this.scheduleSave(sessionId)
      return
    }
    // 压缩换了一个上下文窗口：同一事务只重置一次能力卡与近期写入。
    state.onboarded = false
    state.recentWrites = []
    if (id === undefined) state.seq += 1
    this.pushForced(state, {
      key: id === undefined ? `compaction-anon:${state.seq}` : `compaction:${id}`,
      compactionId: id,
      reason: 'compaction',
      source: 'system',
      text,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      ...(position.turn === undefined ? {} : { expiresTurn: position.turn + CHECKPOINT_EXPIRY_TURNS }),
      ...(position.step === undefined ? {} : { expiresStep: position.step + CHECKPOINT_EXPIRY_STEPS }),
      renders: 0,
    })
  }

  /** 任务完成：除了切任务边界，还要提醒写“本阶段结论、证据、未决问题”。 */
  observeTaskCompleted(
    sessionId: string,
    observation: TaskCompletionObservation,
    position: MemoryPosition = {},
  ): void {
    if (observation.taskId.trim().length === 0) return
    this.hydrateLater(sessionId)
    const state = this.stateOf(sessionId)
    state.seq += 1
    const detail = excerpt(observation.text)
    // goal/change 的目标用“目标”而不是“任务”，避免把长期目标说成一次性任务。
    const subject = observation.taskId.startsWith('goal:')
      ? `目标 ${observation.taskId.slice('goal:'.length)}`
      : `任务 ${observation.taskId}`
    const text = detail.length === 0
      ? `${subject} 已完成。请写本阶段结论、证据（测试/命令/文件）与未决问题；并判断是否出现稳定的工作区约定（架构/目录/命令/流程）或可复用的用户偏好。`
      : `${subject} 已完成：${detail}。请写本阶段结论、证据（测试/命令/文件）与未决问题；并判断是否出现稳定的工作区约定（架构/目录/命令/流程）或可复用的用户偏好。`
    this.pushForced(state, {
      key: `task:${observation.taskId}:${state.seq}`,
      reason: 'task-completed',
      source: 'task',
      text,
      matchText: `${observation.taskId} ${detail}`,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      ...(position.turn === undefined ? {} : { expiresTurn: position.turn + CHECKPOINT_EXPIRY_TURNS }),
      ...(position.step === undefined ? {} : { expiresStep: position.step + CHECKPOINT_EXPIRY_STEPS }),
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
    this.hydrateLater(sessionId)
    const state = this.stateOf(sessionId)
    if (state.seenSettlements.includes(key)) return
    state.seenSettlements.push(key)
    while (state.seenSettlements.length > SEEN_SETTLEMENT_LIMIT) state.seenSettlements.shift()
    state.seq += 1
    const stop = observation.stopReason === undefined ? '' : `（${observation.stopReason}）`
    const body = [
      `${who} 已结束${stop}${detail.length === 0 ? '' : `：${detail}`}`,
      '子代理会话没有 omb_* 工具，请父会话代写结论、证据与未决问题。',
    ].join(' ')
    this.pushForced(state, {
      key: `subagent:${state.seq}`,
      reason: 'subagent-settled',
      source: 'subagent',
      text: body,
      matchText: `${observation.childSessionId ?? ''} ${detail}`,
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      ...(position.turn === undefined ? {} : { expiresTurn: position.turn + CHECKPOINT_EXPIRY_TURNS }),
      ...(position.step === undefined ? {} : { expiresStep: position.step + CHECKPOINT_EXPIRY_STEPS }),
      renders: 0,
    })
  }

  /**
   * 同步销账入口（兼容旧调用方/单测）。
   *
   * 没有 `write.text` 时**只更新 lastWriteTurn，不销账**：从“有一次成功写入”本身
   * 无法证明它处理了哪条检查点，直接清空会让无关小写入吞掉未处理的提醒。
   */
  noteWrite(sessionId: string, position: MemoryPosition = {}, write?: WrittenMemory): NoteWriteResult {
    if (this.disposed) {
      return { matchedSignals: 0, matchedForced: 0, remainingSignals: 0, remainingForced: 0 }
    }
    this.hydrateLater(sessionId)
    return this.applyWrite(this.stateOf(sessionId), position, write)
  }

  /** 生产入口：先恢复该会话的持久化检查点，再按写入正文选择性销账。 */
  async noteWriteAsync(
    sessionId: string,
    position: MemoryPosition = {},
    write?: WrittenMemory,
  ): Promise<NoteWriteResult> {
    if (this.disposed) {
      return { matchedSignals: 0, matchedForced: 0, remainingSignals: 0, remainingForced: 0 }
    }
    const state = this.stateOf(sessionId)
    await this.hydrateWithin(sessionId)
    if (this.disposed || this.sessions.get(sessionId) !== state) {
      return { matchedSignals: 0, matchedForced: 0, remainingSignals: 0, remainingForced: 0 }
    }
    return this.applyWrite(state, position, write)
  }

  /**
   * 生成本次 pre-step 的检查点文本；空串表示不显示，并应覆盖写空以清掉旧文本。
   *
   * 显示策略：每个检查点只展示一次；过期只清理未展示项，不做二次催促。
   * 强制检查点（压缩/任务完成/子代理结算）首次立即显示，最多再显示一次。
   *
   * 同步版本不等待持久化恢复；生产 pre-step 用 `renderAsync`。
   */
  render(sessionId: string, position: MemoryPosition = {}): string {
    return this.disposed ? '' : this.renderNow(sessionId, position)
  }

  /** 生产入口：先恢复该会话的持久化检查点，再生成文本。 */
  async renderAsync(sessionId: string, position: MemoryPosition = {}): Promise<string> {
    if (this.disposed) return ''
    await this.hydrateWithin(sessionId)
    return this.disposed ? '' : this.renderNow(sessionId, position)
  }

  /** 当前未记录信号数；`omb_status`/诊断可读。 */
  pendingCount(sessionId: string): number {
    return this.disposed ? 0 : this.sessions.get(sessionId)?.pending.length ?? 0
  }

  /** 当前未销账的强制检查点数（压缩/任务完成/子代理结算）；测试与诊断可读。 */
  forcedCount(sessionId: string): number {
    return this.disposed ? 0 : this.sessions.get(sessionId)?.forced.length ?? 0
  }

  /** 清掉一个 session 的全部会话态；待办/强制项按“过期未处理”记事件。 */
  clear(sessionId: string, expire = true): void {
    const state = this.sessions.get(sessionId)
    if (state !== undefined && expire) {
      // 清空时也要把未处理项记成 expired；先阻止新保存链，最终由 clear 的保存统一落库。
      this.clearing.add(sessionId)
      for (const item of state.pending) this.emitExpired(state, item, 'signal')
      for (const item of state.forced) this.emitExpired(state, item, 'forced')
    }
    // 先抓住当前保存链：清空状态必须排在它后面，否则在途保存可能在清空后又写回旧状态。
    const previous = this.savePromises.get(sessionId)
    this.sessions.delete(sessionId)
    this.loaded.delete(sessionId)
    this.loadPromises.delete(sessionId)
    this.dirty.delete(sessionId)
    if (this.journal === undefined) {
      this.pendingEvents.delete(sessionId)
      this.clearing.delete(sessionId)
      return
    }
    const key = `${sessionId}\u0000clear`
    const task = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        // 在途保存可能已经带走了部分事件；只补剩余，避免同一条 detected/expired 写两次。
        const events = this.pendingEvents.get(sessionId) ?? []
        this.pendingEvents.delete(sessionId)
        await this.journal?.save(sessionId, this.emptySnapshot(), events)
        await this.journal?.clear?.(sessionId)
      })
      .catch(error => this.reportError('清空检查点状态失败', error))
      .finally(() => this.clearing.delete(sessionId))
    this.savePromises.set(key, task)
    void task.finally(() => this.savePromises.delete(key))
  }

  /** 等待该会话的持久化恢复完成（供测试/诊断显式同步，不是轮询）。 */
  async ready(sessionId: string): Promise<void> {
    await this.ensureHydrated(sessionId)
  }

  /** 等待所有已排队的状态/事件写入落库。 */
  async flush(): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const loads = [...this.loadPromises.values()]
      if (loads.length > 0) await Promise.all(loads.map(promise => promise.catch(() => undefined)))
      for (const sessionId of this.sessions.keys()) this.scheduleSave(sessionId)
      const saves = [...this.savePromises.values()]
      if (saves.length === 0) return
      await Promise.all(saves.map(promise => promise.catch(() => undefined)))
      if (this.savePromises.size === 0 && this.dirty.size === 0) return
    }
  }

  dispose(): void {
    // 同步入口立即停止展示/销账，但把已排队的状态/事件留给 disposeAsync 落库；
    // 否则热重载时最后一批检查点事件会随 Map 清空丢失。
    this.disposed = true
    void this.disposeAsync()
  }

  /** 卸载时等待写入完成；调用方必须在 `store.close()` 之前 await。 */
  async disposeAsync(): Promise<void> {
    await this.flush()
    this.sessions.clear()
    this.loaded.clear()
    this.loadPromises.clear()
    this.savePromises.clear()
    this.dirty.clear()
    this.pendingEvents.clear()
  }

  /** 入队一批信号：按 key 去重，限制总量，并刷新展示状态。 */
  private pushSignals(
    state: SessionMemory,
    signals: readonly DurableSignal[],
    position: MemoryPosition,
    originText?: string,
  ): void {
    for (const signal of signals) {
      const key = signalKey(signal)
      if (state.pending.some(item => item.key === key)) continue
      state.seq += 1
      const eventKey = `${key}:${state.seq}`
      const item: PendingSignal = {
        ...signal,
        key,
        eventKey,
        source: signal.source ?? 'user',
        ...(originText === undefined ? {} : { originText }),
        ...(position.turn === undefined ? {} : { turn: position.turn }),
        ...(position.step === undefined ? {} : { step: position.step }),
        ...(position.turn === undefined ? {} : { expiresTurn: position.turn + CHECKPOINT_EXPIRY_TURNS }),
        ...(position.step === undefined ? {} : { expiresStep: position.step + CHECKPOINT_EXPIRY_STEPS }),
        seq: state.seq,
        renders: 0,
      }
      state.pending.push(item)
      this.emit(state, {
        checkpointKey: eventKey,
        itemClass: 'signal',
        kind: signal.kind,
        source: item.source,
        event: 'detected',
        ...(position.turn === undefined ? {} : { turn: position.turn }),
        ...(position.step === undefined ? {} : { step: position.step }),
        seq: state.seq,
        excerpt: excerpt(signal.text),
        excerptHash: hash(compact(signal.text)),
      })
    }
    while (state.pending.length > PENDING_LIMIT) {
      const dropped = state.pending.shift()
      if (dropped !== undefined) this.emitExpired(state, dropped, 'signal')
    }
  }

  private pushForced(state: SessionMemory, entry: ForcedCheckpoint): void {
    const existing = state.forced.find(item => item.key === entry.key)
    if (existing !== undefined) return
    state.forced.push(entry)
    this.emit(state, {
      checkpointKey: entry.key,
      itemClass: 'forced',
      kind: entry.reason,
      source: entry.source,
      event: 'detected',
      ...(entry.turn === undefined ? {} : { turn: entry.turn }),
      ...(entry.step === undefined ? {} : { step: entry.step }),
      excerpt: excerpt(entry.matchText ?? entry.text),
      excerptHash: hash(compact(entry.matchText ?? entry.text)),
    })
    while (state.forced.length > FORCED_LIMIT) {
      const dropped = state.forced.shift()
      if (dropped !== undefined) this.emitExpired(state, dropped, 'forced')
    }
    this.scheduleSave(state.sessionId)
  }

  private applyWrite(
    state: SessionMemory,
    position: MemoryPosition,
    write?: WrittenMemory,
  ): NoteWriteResult {
    const writeTurn = position.turn ?? state.lastUserTurn
    state.lastWriteTurn = writeTurn
    const writeText = write?.text.trim() ?? ''
    if (writeText.length === 0) {
      return {
        matchedSignals: 0,
        matchedForced: 0,
        remainingSignals: state.pending.length,
        remainingForced: state.forced.length,
      }
    }
    this.expireBefore(state, position)
    if (position.turn !== undefined || position.step !== undefined) {
      state.recentWrites.push({ ...position, text: writeText.slice(0, MAX_ORIGIN_CHARS) })
      while (state.recentWrites.length > RECENT_WRITE_LIMIT) state.recentWrites.shift()
    }
    const writtenEntityId = write?.entityIds?.[0]
    let matchedSignals = 0
    const keptSignals: PendingSignal[] = []
    for (const item of state.pending) {
      const match = matchWrittenSignal(item.text, writeText, item.originText)
      if (match.via === undefined) {
        keptSignals.push(item)
        continue
      }
      matchedSignals += 1
      this.emitWrite(state, item, 'signal', writeTurn, writtenEntityId, match.score)
    }
    state.pending.splice(0, state.pending.length, ...keptSignals)

    let matchedForced = 0
    const keptForced: ForcedCheckpoint[] = []
    for (const item of state.forced) {
      const match = this.matchForced(item, writeText)
      if (!match.matched) {
        keptForced.push(item)
        continue
      }
      matchedForced += 1
      this.emitWrite(state, item, 'forced', writeTurn, writtenEntityId, match.score)
    }
    state.forced.splice(0, state.forced.length, ...keptForced)
    this.scheduleSave(state.sessionId)
    return {
      matchedSignals,
      matchedForced,
      remainingSignals: state.pending.length,
      remainingForced: state.forced.length,
    }
  }

  private emitWrite(
    state: SessionMemory,
    item: PendingSignal | ForcedCheckpoint,
    itemClass: 'signal' | 'forced',
    writeTurn: number | undefined,
    writtenEntityId: string | undefined,
    score: number,
  ): void {
    const same = sameTurn(item.turn, writeTurn)
    const base = {
      checkpointKey: itemClass === 'signal' ? (item as PendingSignal).eventKey : item.key,
      itemClass,
      kind: itemClass === 'signal' ? (item as PendingSignal).kind : (item as ForcedCheckpoint).reason,
      source: item.source,
      ...(writeTurn === undefined ? {} : { turn: writeTurn }),
      excerpt: excerpt('matchText' in item ? (item.matchText ?? item.text) : item.text),
      excerptHash: hash(compact(item.text)),
      ...(writtenEntityId === undefined ? {} : { writtenEntityId }),
      matchScore: score,
    } as const
    this.emit(state, {
      ...base,
      event: same ? 'written_same_turn' : 'written_cross_turn',
    })
    // 从没展示过就写进去了：这是模型自己补的，不应算“检查点促成”。
    if (item.renders === 0) this.emit(state, { ...base, event: 'fallback' })
  }

  private matchForced(item: ForcedCheckpoint, writeText: string): { matched: boolean; score: number } {
    if (item.reason === 'compaction') {
      // 压缩检查点没有具体正文；只有足够长的“结论/证据”写入才可能覆盖它。
      // 短小无关写入不再销账，避免吞掉子代理/阶段结论提醒。
      if (compact(writeText).length < COMPACTION_SUBSTANTIVE_CHARS) return { matched: false, score: 0 }
      const categories = /(结论|证据|测试|命令|文件|未决|根因|commit|版本|链接|错误|失败|修复|发布|tag)/iu
      return categories.test(writeText) ? { matched: true, score: 1 } : { matched: false, score: 0 }
    }
    // matchText 首段是宿主路由 ID，不是结论的一部分。只有 ID 而没有正文不能销账。
    const target = item.matchText ?? ''
    const detail = target.slice(target.indexOf(' ') + 1).trim()
    const match = matchWrittenSignal(detail, writeText)
    return { matched: match.via !== undefined, score: match.score }
  }

  private emitExpired(
    state: SessionMemory,
    item: PendingSignal | ForcedCheckpoint,
    itemClass: 'signal' | 'forced',
  ): void {
    this.emit(state, {
      checkpointKey: itemClass === 'signal' ? (item as PendingSignal).eventKey : item.key,
      itemClass,
      kind: itemClass === 'signal' ? (item as PendingSignal).kind : (item as ForcedCheckpoint).reason,
      source: item.source,
      event: 'expired',
      ...(item.turn === undefined ? {} : { turn: item.turn }),
      ...(item.step === undefined ? {} : { step: item.step }),
      excerpt: excerpt('matchText' in item ? (item.matchText ?? item.text) : item.text),
      excerptHash: hash(compact(item.text)),
    })
  }

  private expireBefore(state: SessionMemory, position: MemoryPosition): void {
    // 展示、销账、合并压缩事件用同一轮次/步数时限，不引入墙钟。
    const expired = (item: PendingSignal | ForcedCheckpoint): boolean =>
      (item.expiresTurn !== undefined && position.turn !== undefined && position.turn >= item.expiresTurn)
      || (item.expiresStep !== undefined && position.step !== undefined && position.step >= item.expiresStep)
    const keptPending: PendingSignal[] = []
    for (const item of state.pending) {
      if (expired(item)) this.emitExpired(state, item, 'signal')
      else keptPending.push(item)
    }
    state.pending.splice(0, state.pending.length, ...keptPending)
    const keptForced: ForcedCheckpoint[] = []
    for (const item of state.forced) {
      if (expired(item)) this.emitExpired(state, item, 'forced')
      else keptForced.push(item)
    }
    state.forced.splice(0, state.forced.length, ...keptForced)
    state.recentWrites = state.recentWrites.filter(write => isRecent(write, position))
  }

  private renderNow(sessionId: string, position: MemoryPosition): string {
    // 即使这个会话还没有任何信号，首次 pre-step 也要拿到能力卡。
    const state = this.stateOf(sessionId)
    this.expireBefore(state, position)
    const card = state.onboarded === true ? '' : ONBOARDING_TEXT
    if (card.length > 0) state.onboarded = true
    const pendingText = this.pendingText(state, position)
    const forcedText = this.forcedText(state, position)
    this.scheduleSave(sessionId)
    return [card, pendingText, forcedText].filter(part => part.length > 0).join('\n\n')
  }

  private forcedText(state: SessionMemory, position: MemoryPosition): string {
    const lines: string[] = []
    for (const entry of state.forced) {
      // 每个强制检查点只展示一次；不再隔步/跨轮二次提醒。
      if (lines.length >= 4) break
      if (entry.renders > 0) continue
      entry.renders += 1
      entry.lastRenderTurn = position.turn
      entry.lastRenderStep = position.step
      this.emit(state, {
        checkpointKey: entry.key,
        itemClass: 'forced',
        kind: entry.reason,
        source: entry.source,
        event: 'shown',
        ...(position.turn === undefined ? {} : { turn: position.turn }),
        ...(position.step === undefined ? {} : { step: position.step }),
        excerpt: excerpt(entry.text),
        excerptHash: hash(compact(entry.text)),
      })
      lines.push(`[OMB 记忆检查点｜${forcedLabel(entry.reason)}]`, entry.text)
    }
    return lines.join('\n')
  }

  /**
   * 待记录信号：只展示从未展示过的项。
   *
   * 这样同一轮不重复、跨轮不重复；新信号到达时只补报新增项，不重播旧项。
   * 过期后由 `renderNow` 记 expired，不再催促。
   */
  private pendingText(state: SessionMemory, position: MemoryPosition): string {
    // 纠正优先于待核实的旧说法；未选中的项不记 shown，仍可在有效期内补位。
    const priority = (item: PendingSignal): number => item.kind === 'correction' ? 2 : item.kind === 'constraint' ? 1 : 0
    const fresh = state.pending.filter(item => item.renders === 0)
      .sort((a, b) => priority(b) - priority(a)).slice(0, 3)
    if (fresh.length === 0) return ''
    for (const item of fresh) {
      item.renders += 1
      this.emit(state, {
        checkpointKey: item.eventKey,
        itemClass: 'signal',
        kind: item.kind,
        source: item.source,
        event: 'shown',
        ...(position.turn === undefined ? {} : { turn: position.turn }),
        ...(position.step === undefined ? {} : { step: position.step }),
        excerpt: excerpt(item.text),
        excerptHash: hash(compact(item.text)),
      })
    }
    return this.textOf(fresh)
  }

  private textOf(items: readonly PendingSignal[]): string {
    const kinds = new Set(items.map(item => item.kind))
    const followup = kinds.has('stage') || kinds.has('finding') || kinds.has('project-state')
      ? '用 omb_remember 写结论/证据/未决；施工中先把当前链骨架建好并追加，不要留到最后再补。同时检查：稳定的项目约定/工作方式 → 更新工作区画像；项目事实/决定写普通 memory；反复出现的用户选择 → 偏好（带证据）。'
      : kinds.has('profile')
        ? '画像写进绑定的画像链；工作区画像只放当前项目的稳定约定，项目事实/决定不要混入任何画像（用户/工作区）。'
        : kinds.has('preference')
          ? '偏好用 tags=["偏好"] 并写推断证据；偏好跨项目读取，只对当前项目有效的规则写项目 memory，不要加偏好标签。'
          : kinds.has('constraint') || kinds.has('correction')
            ? '稳定的写记忆或链成员；只适用当前项目的写 project。'
            : '问题记问题，过程边做边记；有结论再写结论+证据。'
    const lines = [
      '[OMB 记忆检查点]',
      `新增 ${items.length} 条可记录内容（问题也算，不只写事实）：`,
      ...items.map((item, index) => `${index + 1}. ${kindLabel(item.kind)}：${excerpt(item.text)}`),
      followup,
    ]
    const text = lines.join('\n')
    return text.length <= CHECKPOINT_BUDGET_CHARS
      ? text
      : `${text.slice(0, CHECKPOINT_BUDGET_CHARS - 1)}…`
  }

  private stateOf(sessionId: string): SessionMemory {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const state: SessionMemory = {
      sessionId,
      pending: [],
      recentWrites: [],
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
      this.loaded.delete(oldest)
    }
    return state
  }

  /**
   * 等待恢复但设上限：数据库连接慢/不可达时，pre-step 不能等满 5s 连接超时。
   * 超时后按当前本地状态渲染；后台的 ensureHydrated 仍会完成并合并/保存。
   */
  private async hydrateWithin(sessionId: string, timeoutMs = HYDRATE_WAIT_MS): Promise<void> {
    if (this.journal === undefined || this.loaded.has(sessionId)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(1, timeoutMs))
      timer.unref?.()
    })
    try {
      await Promise.race([this.ensureHydrated(sessionId), timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private hydrateLater(sessionId: string): void {
    if (this.journal === undefined) {
      this.loaded.add(sessionId)
      return
    }
    void this.ensureHydrated(sessionId)
  }

  private async ensureHydrated(sessionId: string): Promise<void> {
    if (this.journal === undefined || this.loaded.has(sessionId)) return
    const existing = this.loadPromises.get(sessionId)
    if (existing !== undefined) {
      await existing
      return
    }
    const local = this.stateOf(sessionId)
    const promise = (async (): Promise<void> => {
      try {
        const raw = await this.journal?.load(sessionId)
        // 加载期间会话被 clear：不要把它重新塞回来。
        if (this.sessions.get(sessionId) !== local) return
        const persisted = this.parsePersisted(raw)
        if (persisted !== undefined) this.merge(local, persisted)
        this.loaded.add(sessionId)
        this.scheduleSave(sessionId)
      } catch (error) {
        // 恢复失败不阻塞提醒：保留本地状态，下一次写入再尝试；错误可见。
        this.loaded.add(sessionId)
        this.reportError('恢复检查点状态失败', error)
      }
    })()
    this.loadPromises.set(sessionId, promise)
    try {
      await promise
    } finally {
      this.loadPromises.delete(sessionId)
    }
  }

  private parsePersisted(raw: unknown): PersistedSession | undefined {
    if (!isRecord(raw)) return undefined
    return raw as PersistedSession
  }

  private merge(local: SessionMemory, saved: PersistedSession): void {
    const pendingByKey = new Map<string, PendingSignal>()
    for (const raw of saved.pending ?? []) {
      const item = this.pendingOf(raw)
      if (item !== undefined) pendingByKey.set(item.key, item)
    }
    for (const item of local.pending) pendingByKey.set(item.key, item)
    local.pending.splice(0, local.pending.length, ...[...pendingByKey.values()]
      .sort((left, right) => left.seq - right.seq)
      .slice(-PENDING_LIMIT))
    const forcedByKey = new Map<string, ForcedCheckpoint>()
    for (const raw of saved.forced ?? []) {
      const item = this.forcedOf(raw)
      if (item !== undefined) forcedByKey.set(item.key, item)
    }
    for (const item of local.forced) forcedByKey.set(item.key, item)
    local.forced.splice(0, local.forced.length, ...[...forcedByKey.values()]
      .sort((left, right) => (left.turn ?? 0) - (right.turn ?? 0))
      .slice(-FORCED_LIMIT))
    local.seq = Math.max(local.seq, typeof saved.seq === 'number' ? saved.seq : 0)
    local.lastUserHash ??= stringOrUndefined(saved.lastUserHash)
    local.lastUserTurn ??= numberOrUndefined(saved.lastUserTurn)
    local.lastWriteTurn ??= numberOrUndefined(saved.lastWriteTurn)
    local.lastAssistantText ??= stringOrUndefined(saved.lastAssistantText)
    local.assistantHash ??= stringOrUndefined(saved.assistantHash)
    if (local.onboarded === undefined) local.onboarded = saved.onboarded === true
    for (const value of saved.seenAssistant ?? []) {
      if (typeof value === 'string' && !local.seenAssistant.includes(value)) local.seenAssistant.push(value)
    }
    while (local.seenAssistant.length > SEEN_ASSISTANT_LIMIT) local.seenAssistant.shift()
    for (const value of saved.seenSettlements ?? []) {
      if (typeof value === 'string' && !local.seenSettlements.includes(value)) local.seenSettlements.push(value)
    }
    while (local.seenSettlements.length > SEEN_SETTLEMENT_LIMIT) local.seenSettlements.shift()
  }

  private pendingOf(raw: unknown): PendingSignal | undefined {
    if (!isRecord(raw) || !isDurableKind(raw.kind) || typeof raw.text !== 'string') return undefined
    const key = stringOrUndefined(raw.key) ?? signalKey({ kind: raw.kind, text: raw.text, strength: 'strong' })
    return {
      kind: raw.kind,
      text: raw.text.slice(0, MAX_EXCERPT + 1),
      strength: raw.strength === 'weak' ? 'weak' : 'strong',
      source: isSource(raw.source) ? raw.source : 'user',
      key,
      eventKey: stringOrUndefined(raw.eventKey) ?? key,
      ...(numberOrUndefined(raw.turn) === undefined ? {} : { turn: numberOrUndefined(raw.turn) }),
      ...(numberOrUndefined(raw.step) === undefined ? {} : { step: numberOrUndefined(raw.step) }),
      ...(numberOrUndefined(raw.expiresTurn) === undefined ? {} : { expiresTurn: numberOrUndefined(raw.expiresTurn) }),
      ...(numberOrUndefined(raw.expiresStep) === undefined ? {} : { expiresStep: numberOrUndefined(raw.expiresStep) }),
      seq: numberOrUndefined(raw.seq) ?? 0,
      renders: typeof raw.renders === 'number' ? Math.max(0, Math.trunc(raw.renders)) : 0,
      ...(typeof raw.originText === 'string' && raw.originText.length > 0
        ? { originText: raw.originText.slice(0, MAX_ORIGIN_CHARS) }
        : {}),
    }
  }

  private forcedOf(raw: unknown): ForcedCheckpoint | undefined {
    if (!isRecord(raw) || typeof raw.key !== 'string' || typeof raw.text !== 'string') return undefined
    const reason = raw.reason
    if (reason !== 'compaction' && reason !== 'task-completed' && reason !== 'subagent-settled') return undefined
    return {
      key: raw.key,
      reason,
      compactionId: stringOrUndefined(raw.compactionId) ?? (raw.key.startsWith('compaction:') ? raw.key.slice('compaction:'.length) : undefined),
      source: isSource(raw.source) ? raw.source : reason === 'compaction' ? 'system' : 'task',
      text: raw.text,
      ...(stringOrUndefined(raw.matchText) === undefined ? {} : { matchText: stringOrUndefined(raw.matchText) }),
      ...(numberOrUndefined(raw.turn) === undefined ? {} : { turn: numberOrUndefined(raw.turn) }),
      ...(numberOrUndefined(raw.step) === undefined ? {} : { step: numberOrUndefined(raw.step) }),
      ...(numberOrUndefined(raw.expiresTurn) === undefined ? {} : { expiresTurn: numberOrUndefined(raw.expiresTurn) }),
      ...(numberOrUndefined(raw.expiresStep) === undefined ? {} : { expiresStep: numberOrUndefined(raw.expiresStep) }),
      renders: typeof raw.renders === 'number' ? Math.max(0, Math.trunc(raw.renders)) : 0,
      ...(numberOrUndefined(raw.lastRenderTurn) === undefined ? {} : { lastRenderTurn: numberOrUndefined(raw.lastRenderTurn) }),
      ...(numberOrUndefined(raw.lastRenderStep) === undefined ? {} : { lastRenderStep: numberOrUndefined(raw.lastRenderStep) }),
    }
  }

  private snapshot(sessionId: string): PersistedSession {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return this.emptySnapshot()
    return {
      version: 1,
      pending: state.pending,
      forced: state.forced,
      seq: state.seq,
      ...(state.lastUserHash === undefined ? {} : { lastUserHash: state.lastUserHash }),
      ...(state.lastUserTurn === undefined ? {} : { lastUserTurn: state.lastUserTurn }),
      ...(state.lastWriteTurn === undefined ? {} : { lastWriteTurn: state.lastWriteTurn }),
      ...(state.onboarded === undefined ? {} : { onboarded: state.onboarded }),
      ...(state.lastAssistantText === undefined ? {} : { lastAssistantText: state.lastAssistantText }),
      ...(state.assistantHash === undefined ? {} : { assistantHash: state.assistantHash }),
      seenAssistant: state.seenAssistant,
      seenSettlements: state.seenSettlements,
    }
  }

  private emptySnapshot(): PersistedSession {
    return { version: 1, pending: [], forced: [], seq: 0, seenAssistant: [], seenSettlements: [] }
  }

  private emit(
    state: SessionMemory,
    event: Omit<CheckpointEventInput, 'sessionId'>,
  ): void {
    if (this.journal === undefined) return
    const list = this.pendingEvents.get(state.sessionId) ?? []
    list.push({ ...event, sessionId: state.sessionId })
    if (list.length > PENDING_EVENT_LIMIT) list.splice(0, list.length - PENDING_EVENT_LIMIT)
    this.pendingEvents.set(state.sessionId, list)
    this.scheduleSave(state.sessionId)
  }

  private scheduleSave(sessionId: string): void {
    if (this.journal === undefined || !this.loaded.has(sessionId)) return
    if (this.clearing.has(sessionId)) return
    if (!this.sessions.has(sessionId)) return
    this.dirty.add(sessionId)
    if (this.savePromises.has(sessionId)) return
    const run = (async (): Promise<void> => {
      while (this.dirty.has(sessionId)) {
        this.dirty.delete(sessionId)
        const state = this.snapshot(sessionId)
        const events = this.pendingEvents.get(sessionId) ?? []
        const batch = events.slice()
        try {
          await this.journal?.save(sessionId, state, batch)
        } catch (error) {
          // 保存失败不清事件；下一次状态变化会重试。转化率缺失比静默丢提醒更可接受。
          this.dirty.add(sessionId)
          this.reportError('保存检查点状态失败', error)
          break
        }
        const remaining = this.pendingEvents.get(sessionId) ?? []
        this.pendingEvents.set(sessionId, remaining.slice(batch.length))
      }
    })()
    const tracked = run.finally(() => {
      this.savePromises.delete(sessionId)
    })
    this.savePromises.set(sessionId, tracked)
  }
}
