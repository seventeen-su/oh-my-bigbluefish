/**
 * T1（事件驱动召回）的纯判定层：步键、强触发闸门、去重指纹与聚焦查询计划。
 *
 * 这些函数不读宿主、不查库、不保存状态，装配层只负责把它们的结论落到
 * additionalContexts / systemPrompt。把「何时召回」从事件处理里抽出来，
 * 才能用单测锁住：普通成功工具不召回、同一步只召回一次、普通文件名不触发。
 *
 * 收紧口径（7.4）：
 * - 回忆意图只认明确的回忆/排障短语，不再用“问题/错误/状态/继续/为什么/之前/error/continue”
 *   这类日常词；
 * - 强标识符必须有上下文（路径、错误码、带引号/命名空间/ID 前缀的精确标识），
 *   普通文件名、变量名、camelCase 不单独触发；
 * - 工具失败优先 isError 与结构化退出码；`0 errors`/`no error` 不算失败；
 * - pre-step 的查询拆成 fulltext（精确信号）与 vector（自然语言意图），
 *   不再把最近两轮 + 工具输出 + 标识符拼成一个大 blob。检索 API 目前只接受
 *   单 query，所以 `query` 是聚焦字段的兼容回退，而不是历史上下文。
 *
 * 收紧策略：
 * - **成功工具**只有在结果里出现精确锚点（错误码/版本/commit/ID/显式引用）时才召回；
 *   参数里的路径不算新信息，普通成功工具不再触发（否则每次读文件都查一次库）；
 * - 派发前预取同样只认精确锚点；
 * - 召回结果还要过检索层的多切面严格门（retrieval/strict.ts），这里只决定「要不要查」。
 */
import { createHash } from 'node:crypto'
import { extractQuerySignals, memoryRequestTopic } from '../../packages/v7/src/domain/text.js'

export interface StepPosition {
  readonly turn?: number
  readonly step?: number
}

/** 步键 = `turn:step`；只有 agent/pre-step 能拿到真实步号。 */
export function stepKeyOf(position: StepPosition): string | undefined {
  const { turn, step } = position
  if (turn === undefined || step === undefined) return undefined
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return undefined
  if (turn < 0 || step < 0) return undefined
  return `${turn}:${step}`
}

/**
 * 用户的明确回忆意图。只认显式线索（上次/之前说/继续上次/排障/报错…），
 * 不做语义猜测：普通指令（列目录、读 README）不触发 T1。
 *
 * 单独出现“问题/错误/状态/继续/为什么/之前/error/continue”都不再算意图；
 * 必须带回忆或排障上下文。
 */
const RECALL_INTENT = /(?:上次|上回|上一次|此前(?:说|记录|约定|提到|的)|之前(?:说|记录|约定|提到|的)|以前(?:说|记录|做过|的)|原来(?:说|记录|是|的)|早先|先前|刚才|刚刚|还记得|记得(?:上次|之前|我们|那时)|忘了|继续(?:上次|之前|原来|那个)|接着(?:上次|之前|做|来)|回到(?:上次|之前)|恢复(?:上次|之前|原|到)|重试|报错|失败|异常|排查|怎么修|怎么改|定位(?:到|一下)?|根因|回归|回滚|进度|进展|做到哪|到哪了|last\s+time|previously|earlier|remember|continue\s+from|resume|pick\s+up\s+where)/i

export function hasRecallIntent(text: string): boolean {
  const request = text.trim()
  return request.length > 0 && (RECALL_INTENT.test(request) || !!memoryRequestTopic(request))
}

/** 命令词/框架词不算「代码样式标识符」，否则每个工具调用都会触发 T1。 */
const COMMON_WORDS = new Set([
  'api', 'app', 'args', 'bash', 'build', 'cat', 'cd', 'cli', 'config', 'css', 'curl',
  'data', 'dev', 'dir', 'dist', 'docker', 'doc', 'docs', 'dom', 'echo', 'entry',
  'export', 'file', 'find', 'git', 'glob', 'grep', 'html', 'http', 'https', 'id',
  'import', 'index', 'json', 'js', 'lib', 'lint', 'list', 'log', 'main', 'master',
  'node', 'npm', 'ok', 'omb', 'packages', 'path', 'plugin', 'pnpm', 'read', 'rg',
  'run', 'sdk', 'sed', 'set', 'sql', 'ssh', 'src', 'status', 'test', 'tests', 'todo',
  'ts', 'tsc', 'tsx', 'typecheck', 'url', 'vitest', 'web', 'yaml', 'yml',
])

/**
 * 路径 token（至少两个路径段 + 文件扩展名）。
 *
 * `extractQuerySignals.paths` 只认带前导 `/` 或盘符的路径，会漏掉
 * `docs/ARCHITECTURE.md`、`plugin/v7/index.ts` 这类仓库内相对路径；这里补一层。
 * 单独的文件名（`spec.md`）不匹配，符合“普通文件名不单独触发”。
 */
const PATH_TOKEN = /[A-Za-z0-9_.@+-]+[\\/](?:[A-Za-z0-9_.@+-]+[\\/])*[A-Za-z0-9_.@+-]+\.[A-Za-z0-9]{1,12}/g

/** 路径 token：同一条文本里可能有多段路径；用于 strong signal 与 fulltext 查询。 */
function pathTokens(text: string): string[] {
  return [...text.matchAll(PATH_TOKEN)].map(match => match[0]).slice(0, 12)
}

/** errno / TypeScript / SCREAMING_SNAKE 常量或环境变量：都是精确标识。 */
const ERRNO_CODE = /^E[A-Z]{3,}$/
const TYPESCRIPT_CODE = /^TS\d{4,5}$/
const CONSTANT_CODE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}$/

function isErrorCode(text: string, code: string): boolean {
  if (ERRNO_CODE.test(code) || TYPESCRIPT_CODE.test(code) || CONSTANT_CODE.test(code)) return true
  // HTTP 状态码单独出现太容易误判，必须有状态/响应码上下文。
  if (/^[45]\d{2}$/.test(code)) {
    return new RegExp(`(?:HTTP|status(?:\\s+code)?|响应码|状态码|code)[^\\n]{0,12}${code}\\b`, 'i').test(text)
  }
  return false
}

/** OMB/Timeline 的稳定 ID 前缀：精确标识，可以单独触发。 */
const ENTITY_ID = /^(?:mem|st|sv|ch|lnk|trc|art|evd)_[0-9a-f]{8,}/i
const TIMELINE_ID = /^(?:tree-[a-z0-9]{8,}|task-\d+|run-[a-z0-9]{8,})$/i
/** 提交哈希：至少 12 位且含字母，避免把纯数字当哈希。 */
const COMMIT_HASH = /^(?=[0-9a-f]{12,40}$)(?=[0-9a-f]*[a-f])[0-9a-f]+$/i

/**
 * 带引号/反引号的显式引用。
 *
 * 反引号/单引号按用户明确引用处理；双引号还要排除 JSON 的键/值语法
 * （`"key":`、`:"value"`），否则每个工具参数 JSON 都会被当成“精确标识”。
 */
function isQuotedIdentifier(text: string, identifier: string): boolean {
  if (text.includes(`\`${identifier}\``)) return true
  if (text.includes(`'${identifier}'`)) return true
  const quoted = `"${identifier}"`
  let from = 0
  while (from <= text.length - quoted.length) {
    const index = text.indexOf(quoted, from)
    if (index < 0) return false
    let before = index - 1
    while (before >= 0 && /\s/.test(text[before] as string)) before -= 1
    let after = index + quoted.length
    while (after < text.length && /\s/.test(text[after] as string)) after += 1
    const beforeChar = before >= 0 ? text[before] : undefined
    const afterChar = after < text.length ? text[after] : undefined
    const jsonKey = afterChar === ':'
    const jsonValue = beforeChar === ':' || beforeChar === ',' || beforeChar === '[' || beforeChar === '{'
    if (!jsonKey && !jsonValue) return true
    from = index + 1
  }
  return false
}

/**
 * 带上下文的精确标识：带引号/反引号、命名空间（`::`/`#`）、函数调用、OMB ID、
 * SCREAMING_SNAKE、提交哈希。普通文件名、变量、camelCase/kebab/snake 不满足。
 */
function isContextualIdentifier(text: string, identifier: string): boolean {
  if (identifier.length < 3 || identifier.length > 80) return false
  if (COMMON_WORDS.has(identifier.toLowerCase())) return false
  if (ENTITY_ID.test(identifier) || TIMELINE_ID.test(identifier)) return true
  if (ERRNO_CODE.test(identifier) || TYPESCRIPT_CODE.test(identifier)) return true
  if (identifier.includes('::') || identifier.includes('#') || identifier.endsWith('()')) return true
  if (COMMIT_HASH.test(identifier)) return true
  if (CONSTANT_CODE.test(identifier)) return true
  // 带引号/反引号就是“用户明确指向这个标识”，比裸词可靠。
  return isQuotedIdentifier(text, identifier)
}

/** 路径 / 错误码 / 带上下文的精确标识；普通英文词、命令名、文件名都不算。 */
export function hasStrongSignal(text: string): boolean {
  if (text.trim().length === 0) return false
  const signals = extractQuerySignals(text)
  if (signals.paths.length > 0 || pathTokens(text).length > 0) return true
  if (signals.errorCodes.some(code => isErrorCode(text, code))) return true
  return signals.identifiers.some(identifier => isContextualIdentifier(text, identifier))
}

/** 显式引号（反引号/中文引号）里的内容：用户明确指向的一段文本。 */
const QUOTED_ANCHOR = /`([^`]{2,80})`|“([^”]{2,80})”/g
/** 版本号：`1.2.3` / `v1.2.3-rc.1` 是精确事实。 */
const VERSION_ANCHOR = /\bv?\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?\b/gi
/** commit：≥7 位十六进制且至少一个数字，避免把 `defaced` 这类纯字母词当哈希。 */
const COMMIT_ANCHOR = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi

/**
 * 只认**精确锚点**：错误码、版本号、commit、OMB/Timeline ID、带引号/命名空间标识。
 *
 * 与 `hasStrongSignal` 的区别：普通路径/文件名不算。工具成功读一个文件时参数里
 * 总有路径，但那是「要读什么」而不是「读到了什么」；用它触发 T1 会让每一次文件
 * 操作都查一次库（用户反馈的 90% 不必要召回）。成功工具只在结果里出现锚点时召回，
 * 失败工具仍由 isError/失败特征触发，不因收紧而漏掉真实报错。
 */
export function hasPreciseAnchor(text: string): boolean {
  if (text.trim().length === 0) return false
  const signals = extractQuerySignals(text)
  if (signals.errorCodes.some(code => isErrorCode(text, code))) return true
  if (signals.identifiers.some(identifier => isContextualIdentifier(text, identifier))) return true
  for (const match of text.matchAll(QUOTED_ANCHOR)) {
    const value = match[1] ?? match[2] ?? ''
    if (value.trim().length >= 2) return true
  }
  for (const match of text.matchAll(VERSION_ANCHOR)) {
    if (match[0].length >= 4) return true
  }
  for (const match of text.matchAll(COMMIT_ANCHOR)) {
    if (match[0].length >= 7) return true
  }
  return false
}

/**
 * 工具失败判定：优先结构化 isError/退出码/结构化错误字段；文本特征必须排除
 * “0 errors / no error / 没有错误”这类否定表述。不用裸 `/error|failed/` 子串。
 */
const NEGATED_FAILURE = /(?:\b(?:no|zero|without)\b\s+(?:obvious\s+)?(?:errors?|failures?|bugs?|issues?)|0\s*(?:errors?|failures?|bugs?|issues?)|(?:没有|无|未发现|不存在)(?:明显)?(?:的)?(?:错误|报错|失败|异常))/gi
const FAILURE_SIGNATURE = /(?:\b[A-Za-z]*(?:Error|Exception)\b|\b(?:fatal|failure)\b|失败|报错|错误|异常|\bexit(?:ed)?(?:\s+with)?\s*(?:code|status)\s*[:=]?\s*[1-9]\b|退出码\s*[:=]?\s*[1-9]\b|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|EEXIST|ETIMEDOUT|EADDRINUSE|ENOSPC)\b|"isError"\s*:\s*true|"success"\s*:\s*false|"ok"\s*:\s*false)/i

/** 工具失败：isError 或输出里出现未被否定的、可辨识的失败特征。 */
export function toolFailed(isError: boolean, text: string): boolean {
  if (isError) return true
  if (text.trim().length === 0) return false
  const cleaned = text.replace(NEGATED_FAILURE, ' ')
  if (cleaned.trim().length === 0) return false
  return FAILURE_SIGNATURE.test(cleaned)
}

/**
 * 真实 DSH 会话事件里能作为任务/上下文边界的类型。
 *
 * `subagent/start|end` 是 subagent 服务的 Cordis 生命周期事件，不是 `session/event`
 * 的会话事件；父会话可见的是 `user/message` 且 `source.kind='subagent-settled'`。
 * 因此这里不保留 `subagent/`、也不保留 DSH 0.2.2 不存在的 `task/` 前缀。
 */
const TRIGGER_PREFIXES = ['compaction/'] as const
const TRIGGER_TYPES = new Set(['team/task', 'goal/change'])

/** 压缩/团队任务/目标切换必须重建 T1；其它事件不在此处触发。 */
export function isRecallTriggerEvent(type: string): boolean {
  return TRIGGER_PREFIXES.some(prefix => type.startsWith(prefix)) || TRIGGER_TYPES.has(type)
}

export interface RecallFingerprintInput {
  readonly sessionId: string
  readonly query: string
  readonly result?: string
}

/**
 * 跨 step 的内容指纹：session + query + result，**不含 turn/step**。
 *
 * 同一步最多一次 T1 由装配层的步键配额（t1Step）负责；这里只回答
 * 「这段召回内容是否已经投递过」。把 turn/step 放进哈希会让同一个工具报错
 * 结果在下一步的 pre-step 因步号变化再次命中，所以内容指纹必须跨 step 稳定。
 */
export function recallContentFingerprint(input: RecallFingerprintInput): string {
  const digest = createHash('sha256')
  digest.update(input.sessionId)
  digest.update('\u0000')
  digest.update(input.query)
  digest.update('\u0000')
  digest.update(input.result ?? '')
  return digest.digest('hex').slice(0, 32)
}

/** 同一段注入文本在该步数/轮数窗口内不再重复进入上下文。 */
// 长任务常见 40–50 步；90 步 / 7 轮覆盖两轮长任务。压缩事件会 clear 后重计，
// 所以压缩后的首轮仍能立即重新注入（见 hooks.observeEvent）。
const T1_DEDUP_WINDOW_STEPS = 90
const T1_DEDUP_WINDOW_TURNS = 7

interface T1ContentEntry {
  readonly hash: string
  readonly entityIds: readonly string[]
  readonly turn?: number
  readonly step?: number
  readonly seq: number
}

/** 两个命中集合是否“基本是同一批内容”：Jaccard ≥ 0.5 且共享 ≥2。 */
function overlapsRecent(previous: readonly string[], next: readonly string[]): boolean {
  if (previous.length === 0 || next.length === 0) return false
  const previousSet = new Set(previous)
  const shared = next.filter(id => previousSet.has(id)).length
  if (shared < 2) return false
  const union = new Set([...previous, ...next]).size
  return shared / union >= 0.5
}

/** 注入文本的稳定哈希；只看内容，不把本步查询/工具结果差异带进键。 */
function t1TextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/**
 * 最近注入内容的窗口（按会话键控）。
 *
 * 只记“已经投递出去”的文本哈希；同一内容在 T1_DEDUP_WINDOW_STEPS 步或
 * T1_DEDUP_WINDOW_TURNS 轮内再次出现时不注入。模型有上下文记忆，重复注入
 * 只会挤占预算；窗口过后上下文可能已压缩，再允许一次。
 */
export class T1ContentWindow {
  private readonly entries = new Map<string, T1ContentEntry[]>()

  isDuplicate(
    sessionId: string,
    text: string,
    position: StepPosition = {},
    entityIds: readonly string[] = [],
  ): boolean {
    if (text.trim().length === 0) return false
    const hash = t1TextHash(text)
    const list = this.entries.get(sessionId)
    if (list === undefined) return false
    const seq = list.at(-1)?.seq ?? 0
    return list.some(entry => this.withinWindow(entry, position, seq)
      && (entry.hash === hash || overlapsRecent(entry.entityIds, entityIds)))
  }

  remember(
    sessionId: string,
    text: string,
    position: StepPosition = {},
    entityIds: readonly string[] = [],
  ): void {
    if (text.trim().length === 0) return
    const list = this.entries.get(sessionId) ?? []
    const seq = (list.at(-1)?.seq ?? 0) + 1
    list.push({
      hash: t1TextHash(text),
      entityIds: [...new Set(entityIds)],
      ...(position.turn === undefined ? {} : { turn: position.turn }),
      ...(position.step === undefined ? {} : { step: position.step }),
      seq,
    })
    // 窗口包含当前位置及之前 90 步；无位置信息时按本会话注入序号退化。
    const pruned = list.filter(entry => this.withinWindow(entry, position, seq)).slice(-T1_DEDUP_WINDOW_STEPS - 1)
    this.entries.set(sessionId, pruned)
    while (this.entries.size > 256) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /** 窗口内已经展示过的实体 id；召回装配时过滤掉，避免同一批记忆换顺序重复出现。 */
  recentEntityIds(sessionId: string, position: StepPosition = {}): ReadonlySet<string> {
    const list = this.entries.get(sessionId) ?? []
    const seq = list.at(-1)?.seq ?? 0
    return new Set(list.filter(entry => this.withinWindow(entry, position, seq)).flatMap(entry => entry.entityIds))
  }

  clear(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  clearAll(): void {
    this.entries.clear()
  }

  private withinWindow(entry: T1ContentEntry, position: StepPosition, seq: number): boolean {
    const turn = position.turn
    const step = position.step
    if (turn === undefined || entry.turn === undefined) {
      return seq - entry.seq <= T1_DEDUP_WINDOW_STEPS
    }
    if (turn === entry.turn) {
      if (step === undefined || entry.step === undefined) return true
      return step - entry.step <= T1_DEDUP_WINDOW_STEPS
    }
    return turn - entry.turn <= T1_DEDUP_WINDOW_TURNS
  }
}

export interface PreStepGateInput {
  /** compaction/team task/goal 等事件排队的召回。 */
  readonly pending: boolean
  readonly text: string
}

/** pre-step 只在待消费事件、明确回忆意图或路径/错误码/上下文标识时召回。 */
export function shouldRecallOnPreStep(input: PreStepGateInput): boolean {
  if (input.pending) return true
  if (input.text.trim().length === 0) return false
  return hasRecallIntent(input.text) || hasStrongSignal(input.text)
}

export interface ToolResultGateInput {
  readonly failed: boolean
  readonly argumentsText: string
  readonly resultText: string
}

/**
 * 工具结果闸门：失败必召回；成功工具只在**结果**里出现精确锚点时召回。
 *
 * 当前收紧：`argumentsText` 不再参与判定。参数里的路径只说明「这次要读哪个文件」，
 * 不是新信息；用它触发会让每次读文件都查一次库。真正的报错、错误码、版本、commit、
 * ID、显式引用仍能从结果里触发召回，所以不是靠放弃覆盖换安静。
 */
export function shouldRecallToolResult(input: ToolResultGateInput): boolean {
  if (input.failed) return true
  if (input.resultText.trim().length === 0) return false
  return hasPreciseAnchor(input.resultText)
}

/**
 * T1 聚焦查询计划的输入。
 *
 * 只接受“本步当前”的聚焦来源：一个事件文本、一条用户消息、一次工具调用的参数/结果。
 * 明确没有“最近 N 轮”字段：历史上下文不再拼进查询。
 */
export interface T1QueryPlanInput {
  /** compaction summary、team task、goal 等事件的聚焦文本（不是 JSON 原文）。 */
  readonly eventText?: string
  /** 本步最后一条真实用户消息。 */
  readonly userText?: string
  readonly toolName?: string
  readonly toolArguments?: string
  readonly toolResult?: string
  /** 当前工具结果是否失败（isError/结构化退出码）；失败时向量查询聚焦错误。 */
  readonly failedTool?: boolean
}

/**
 * T1 查询计划：fulltext 只放精确信号，vector 放自然语言意图。
 *
 * 检索 API（RecallRequest）目前只有一个 `query` 字段；`query` 是两者的兼容回退：
 * 聚焦字段的拼接，不是最近两轮 + 工具输出的大 blob。等检索层支持分别传入
 * fulltext/vector 时，直接消费前两个字段即可，调用方不需要再改。
 */
export interface T1QueryPlan {
  /** 精确信号：路径、错误码、带上下文标识、版本/commit 哈希。 */
  readonly fulltext: string
  /** 自然语言意图：优先失败工具摘要，其次事件文本，再次用户消息。 */
  readonly vector: string
  /** 兼容单 query：vector + fulltext（去重），供当前 RecallRequest 使用。 */
  readonly query: string
}

const FULLTEXT_LIMIT = 600
const VECTOR_LIMIT = 400
const QUERY_LIMIT = 800
const VECTOR_EXCERPT = 240

const VERSION_TOKEN = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/g
const COMMIT_TOKEN = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi

function compactText(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

function truncate(input: string, limit: number): string {
  const text = compactText(input)
  if (text.length <= limit) return text
  let end = limit
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function uniqueTokens(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const value of values) {
    const token = compactText(value)
    if (token.length === 0 || seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
  }
  return tokens
}

/** 一段文本里的精确信号 token；不含普通词。 */
function exactTokens(text: string): string[] {
  if (text.trim().length === 0) return []
  const signals = extractQuerySignals(text)
  const tokens: string[] = []
  for (const path of signals.paths) tokens.push(path)
  // 保留完整相对路径（extractQuerySignals 会截掉前导目录/点）。
  tokens.push(...pathTokens(text))
  for (const code of signals.errorCodes) {
    if (isErrorCode(text, code)) tokens.push(code)
  }
  for (const identifier of signals.identifiers) {
    if (isContextualIdentifier(text, identifier)) tokens.push(identifier)
  }
  for (const match of text.matchAll(VERSION_TOKEN)) tokens.push(match[0])
  for (const match of text.matchAll(COMMIT_TOKEN)) tokens.push(match[0])
  return uniqueTokens(tokens)
}

/** 成功工具复用预取前核对锚点集合。部分重叠不够：同一路径并不代表输出版本仍和参数相同。 */
export function prefetchAnchorsMatch(argumentsText: string, resultText: string): boolean {
  const anchors = (text: string): Set<string> => new Set([
    ...exactTokens(text),
    ...[...text.matchAll(QUOTED_ANCHOR)].map(match => match[1] ?? match[2] ?? ''),
  ].map(value => value.replace(/\\/gu, '/').replace(/^\.\//u, '')))
  const requested = anchors(argumentsText)
  const returned = anchors(resultText)
  return requested.size > 0 && requested.size === returned.size && [...requested].every(value => returned.has(value))
}

/**
 * 把本步的聚焦来源编成 fulltext/vector 两个查询。
 *
 * - fulltext 只保留精确信号，避免把整段自然语言塞进全文查询；
 * - vector 只取一个聚焦来源，避免工具输出 + 最近两轮混在一起；
 * - 两者都为空时返回空计划，调用方不得注入空壳。
 */
export function buildT1QueryPlan(input: T1QueryPlanInput): T1QueryPlan {
  const eventText = input.eventText?.trim() ?? ''
  const userText = input.userText?.trim() ?? ''
  const argumentsText = input.toolArguments?.trim() ?? ''
  const resultText = input.toolResult?.trim() ?? ''
  const toolName = input.toolName?.trim() ?? ''
  // pre-step 不能让上一步成功输出里的路径/引用触发本轮；失败结果优先于参数。
  const failed = input.failedTool === true && resultText.length > 0
  const source = failed ? resultText : eventText || userText || resultText || argumentsText
  const fulltext = exactTokens(source).slice(0, 24).join(' ').slice(0, FULLTEXT_LIMIT)
  // 失败工具的错误信息比用户原话更接近要召回的目标；其次才是事件与用户意图。
  let vector = ''
  if (failed) {
    vector = `工具失败${toolName.length === 0 ? '' : ` ${toolName}`}：${truncate(resultText, VECTOR_EXCERPT)}`
  } else if (eventText || userText || resultText) {
    vector = truncate(source, VECTOR_EXCERPT)
  } else if (argumentsText.length > 0) {
    vector = truncate(`${toolName.length === 0 ? '' : `${toolName} `}${argumentsText}`, VECTOR_EXCERPT)
  }
  vector = vector.slice(0, VECTOR_LIMIT)
  const query = truncate(uniqueTokens([vector, fulltext]).join(' '), QUERY_LIMIT)
  return { fulltext, vector, query }
}

export interface ScenarioInput {
  readonly failedTool: boolean
  readonly userText?: string
  readonly turn?: number
  /** 明确回忆意图（“上次…”）在非失败步切到 last-time。 */
  readonly lastTime?: boolean
}

/**
 * T1 场景：失败工具只看当前工具结果/isError，不再用用户文本+最近轮次拼出的 blob 猜。
 * 真实 pending（compaction/team task/goal）由调用方优先给场景。
 */
export function scenarioForT1(input: ScenarioInput): 'tool-error' | 'last-time' | 'session-start' | 'manual' {
  if (input.failedTool) return 'tool-error'
  if (input.lastTime === true) return 'last-time'
  if (input.turn === 1) return 'session-start'
  return 'manual'
}
