import { normalizeText, tokenize } from './text.js'

/**
 * 主动记忆的“可写信号”识别：只做保守的正则/结构判断，不调用 LLM。
 *
 * 为什么放在 domain：它是纯文本规则，不依赖宿主、数据库或插件状态；单元测试可以直接锁住
 * “哪些话值得写长期记忆”。识别结果只用于**提醒**，不自动写库；模型仍要自己调用
 * `omb_remember`，因此误判只会多一次可见检查点，不会污染记忆。
 *
 * 两类来源分开识别，避免把用户话的规则套到模型长文上：
 * - `detectDurableSignals`：用户消息里的偏好/决定/事实/边界/纠正；
 * - `detectAssistantSignals`：助手自己产出的根因、排障结论、阶段完成、项目错误与遗漏、
 *   版本/commit/GitHub 链接、未决问题。助手文本远比用户话长，规则必须更精确，且只返回
 *   strong；同一句最多一条，调用方再按会话和内容去重。
 */

export const DURABLE_SIGNAL_KINDS = [
  'preference',
  'profile',
  'decision',
  'fact',
  'constraint',
  'correction',
  'finding',
  'stage',
  'project-state',
  'open-question',
] as const

export type DurableSignalKind = (typeof DURABLE_SIGNAL_KINDS)[number]

export const DURABLE_SIGNAL_LABELS: Record<DurableSignalKind, string> = {
  preference: '偏好/习惯',
  profile: '用户画像/环境',
  decision: '决定/结论',
  fact: '事实',
  constraint: '约束/边界',
  correction: '纠正/更正',
  finding: '根因/排障结论',
  stage: '阶段完成',
  'project-state': '项目状态/证据',
  'open-question': '未决问题',
}

/** 信号来源：用户话、助手自述、任务完成事件、子代理结算。 */
export type DurableSignalSource = 'user' | 'assistant' | 'task' | 'subagent'

export interface DurableSignal {
  readonly kind: DurableSignalKind
  /** 原文中的一个完整短句，已压缩空白并限长；用于检查点展示，不替代原文。 */
  readonly text: string
  /** strong 才进入提醒队列；weak 保留给诊断/测试，避免任务指令被当成长期偏好。 */
  readonly strength: 'strong' | 'weak'
  /** 缺省表示旧调用方（用户消息）没有标注来源。 */
  readonly source?: DurableSignalSource
}

const MAX_SIGNAL_TEXT = 180
const MAX_SIGNALS = 3
/** 助手消息的扫描上限：长回答只取前 12k 字符，避免正则扫整段会话。 */
const MAX_ASSISTANT_INPUT = 12_000
const MAX_ASSISTANT_SIGNALS = 3

const CODE_FENCE = /```[\s\S]*?```/g
const INLINE_CODE = /`[^`\n]*`/g

/** 明确的记忆/偏好措辞：出现即可认为用户希望跨会话保留。 */
const PREFERENCE = /(?:记住|记一下|记下|别忘|不要忘|以后|今后|下次|往后|每次|总是|永远|千万别|不要再|别再|偏好|我喜欢|我不喜欢|我习惯|我要求|我希望|我倾向|我更(?:喜欢|愿意)|prefer|from\s+now\s+on|\balways\b|\bnever\b|\bremember\b)/i

/** 明确的决定/结论措辞：不把普通代码修改指令（“改成 async”）算进来。 */
const DECISION = /(?:我们决定|我决定|已经决定|决定(?:用|采用|选|改)|定稿|最终(?:方案|决定)|就用|采用|按这个来|结论是|定为|设为默认|we\s+decided|\bdecision\b|we(?:'ll|\s+will)\s+use|final\s+(?:plan|decision))/i

/** 纠正旧事实：优先于其它类型，检查点会提示用链接/更新而不是重复写。 */
const CORRECTION = /(?:纠正|更正|说错|收回|其实不是|不是[^。！？!?\n]{1,40}而是|更正一下|\bcorrection\b|\bactually\b)/i

/** 强边界：以后/不要再/禁止这类通常跨会话有效。 */
const CONSTRAINT_STRONG = /(?:以后|今后|每次|永远|千万不要|不要再|别再|禁止|不允许|只能|不要(?:再|在|把|让))/i

/** 弱边界：单独出现时可能只是当前任务指令，需要至少两个弱信号才提醒。 */
const CONSTRAINT_WEAK = /(?:必须|务必|一定要|只能|不要|不能|禁止|不允许|约束|限制|规则|标准|规范|约定|默认)/i

/**
 * 第一人称/本机事实：用户画像，不是项目事实。
 *
 * 刻意不含「这个项目/仓库/路径/端口/版本/环境/数据库」：这些是项目断言，
 * 由 PROJECT_FACT 判成 fact；否则“这个仓库用 pnpm”会被误写成跨项目画像。
 */
const SELF_FACT = /(?:我是|我的|我在|我用|我用的是|我们用的是|本机|这台|\bworkspace\b|\bmy\s+(?:machine|repo|project)\b|\bi\s+(?:use|am\s+using)\b)/i

/** 项目事实：需要“是/用/在/为”这类断言，避免“路径不对”“版本切换”这种普通描述。 */
const PROJECT_FACT = /(?:仓库|项目|路径|端口|版本|环境|数据库|生产|repo(?:sitory)?|\bpath\b|\bport\b|\bversion\b|\bdatabase\b|\benvironment\b)/i
const PROJECT_ASSERTION = /(?:是|用|在|为|：|:)/

/** 助手侧：根因/定位/触发点。 */
const ROOT_CAUSE = /(?:根因|根本原因|原因是|问题出在|问题在于|定位到|定位在|导致(?:了)?|触发(?:了)?|root\s+cause|caused\s+by|the\s+(?:issue|problem|bug)\s+(?:is|was))/i

/** 助手侧：明确结论/验证结果，而不是普通解释。 */
const CONCLUSION = /(?:结论(?:是|为|：|:)|排障结论|已确认|确认(?:了|为)|验证(?:通过|成功)|测试通过|修复(?:了|完成)|已修复|解决(?:了|完成)|已解决|最终(?:结论|方案))/i

/** 助手侧：阶段/任务完成。 */
const STAGE_DONE = /(?:阶段(?:完成|收尾|结束)|第[0-9一二三四五六七八九十]+阶段(?:完成|结束)|第[0-9一二三四五六七八九十]+步(?:完成|结束|做完)|已完成(?:第[0-9一二三四五六七八九十]+阶段|阶段|任务|全部)|任务(?:完成|结束)|全部完成|收尾完成|验收通过|里程碑|phase\s*\d+\s*(?:done|complete)|stage\s+\d+\s+(?:done|complete))/i

/** 助手侧：项目里的错误、回归、缺失与未覆盖项。 */
const PROJECT_ISSUE = /(?:遗漏|漏掉|漏了|缺少|缺失|未覆盖|未实现|未处理|没有覆盖|缺陷|回归|regression|失败原因|无法(?:运行|解析|启动|加载)|不兼容|破坏性|已知限制)/i

/** “0 errors”“no error”“没有错误”不能算项目错误。 */
const NEGATED_ISSUE = /(?:\b(?:no|zero|without)\b\s+(?:obvious\s+)?(?:errors?|failures?|bugs?|issues?)|0\s*(?:errors?|failures?|bugs?)|(?:没有|无|未发现|不存在)(?:明显)?(?:的)?(?:错误|失败|缺陷|遗漏|问题))/gi

/** 版本：只有语义化版本且有版本/发布上下文，或明确的 OMB/DSH 版本。 */
const VERSION_CONTEXT = /(?:版本|version|发布|release|升级|bump|tag)/i
const SEMVER = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/
const PRODUCT_VERSION = /(?:OMB|DSH|oh-my-bigbluefish|插件|包)\s*v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/i

/** commit：哈希必须有 commit/提交/sha/HEAD 上下文，避免把随机十六进制当提交。 */
const COMMIT_CONTEXT = /(?:commit|提交|sha|哈希|HEAD|revision)/i
const COMMIT_HASH = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i

/** GitHub issue/PR/release/commit 链接。 */
const GITHUB_LINK = /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull|releases|commit|actions|discussions|blob|tree)\/[^\s)）]+/i

/** 未决问题：明确的未完成/待确认措辞。 */
const OPEN_QUESTION = /(?:未决|待定|待确认|尚未(?:确认|实现|完成)|暂未|还需要(?:你)?确认|需要确认|留待|遗留(?:问题|事项)|open\s+question|\bTODO\b|\bFIXME\b|\bblocked\b|阻塞)/i

/** 短确认：只认“好/可以/行/就这样/没问题/OK/对”等独立短句。 */
const SHORT_CONFIRMATION = /^(?:好|好的|好啊|好滴|好呀|可以|可以的|行|行的|行吧|就这样|就这个|就按这个|没问题|没毛病|对|对的|没错|同意|准了|安排|干吧|开始吧|嗯|嗯嗯|ok|okay|yes|yep|yeah|sure|sounds good|go ahead|do it|lgtm)$/i

/** 助手上一条在提方案/计划/建议/步骤：短确认只有落在这种上下文里才算决定。 */
const PROPOSAL = /(?:方案|计划|步骤|建议|我准备|我打算|我计划|接下来(?:我)?(?:会|先|将)|下一步(?:我)?(?:会|先|将)|可以这样|按以下|执行计划|分[0-9一二三四五六七八九十]+步|先[^。！？!?\n]{0,40}再|proposal|\bplan\b|\bsteps?\b|i(?:'ll|\s+will)|let's|we\s+could)/i
const NUMBERED_PLAN = /(?:^|\n)\s*(?:1[.、)]|一[、.]|第一步)/

/** 去掉代码块，避免把代码里的 `以后`/`记住` 或路径当成用户长期信号。 */
function withoutCode(input: string): string {
  return input.replace(CODE_FENCE, ' ').replace(INLINE_CODE, ' ')
}

/** 助手文本只去掉围栏代码：行内代码里的版本/提交/链接往往正是要记的证据。 */
function withoutFencedCode(input: string): string {
  return input.replace(CODE_FENCE, ' ')
}

function compact(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

function excerpt(input: string, limit = MAX_SIGNAL_TEXT): string {
  const text = compact(input)
  if (text.length <= limit) return text
  // 不把代理对截成半个字符。
  let end = limit
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

function sentences(input: string): string[] {
  return withoutCode(input)
    // 中文标点和换行是可靠边界；英文句点不切，避免把路径/版本号切碎。
    .split(/[。！？!?；;\n]+/)
    .map(part => part.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '').trim())
    .filter(part => part.length > 0)
}

/** 助手侧分句：保留行内代码，只去掉围栏代码。 */
function assistantSentences(input: string): string[] {
  return withoutFencedCode(input)
    .split(/[。！？!?；;\n]+/)
    .map(part => part.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '').trim())
    .filter(part => part.length > 0)
}

function classify(sentence: string): { kind: DurableSignalKind; strength: 'strong' | 'weak' } | undefined {
  if (CORRECTION.test(sentence)) return { kind: 'correction', strength: 'strong' }
  if (PREFERENCE.test(sentence)) return { kind: 'preference', strength: 'strong' }
  if (DECISION.test(sentence)) return { kind: 'decision', strength: 'strong' }
  if (CONSTRAINT_STRONG.test(sentence)) return { kind: 'constraint', strength: 'strong' }
  // 第一人称/环境事实是用户画像，不是项目事实：提醒时写绑定用户的画像链（profile=user），
  // 不要混进项目记忆，也不要再用 tags=["画像"] 旁路。
  if (SELF_FACT.test(sentence)) return { kind: 'profile', strength: 'strong' }
  if (PROJECT_FACT.test(sentence) && PROJECT_ASSERTION.test(sentence)) return { kind: 'fact', strength: 'strong' }
  // 弱信号不进入主动提醒，但仍返回给诊断/测试；避免“必须完成这个任务”这类当前指令刷屏。
  if (CONSTRAINT_WEAK.test(sentence)) return { kind: 'constraint', strength: 'weak' }
  return undefined
}

/** “没有错误/0 errors”先剔掉，再判断是否真的报了项目问题。 */
function hasProjectIssue(sentence: string): boolean {
  const cleaned = sentence.replace(NEGATED_ISSUE, ' ')
  return PROJECT_ISSUE.test(cleaned)
}

/** 助手侧分类：顺序即优先级，证据类（链接/版本/提交）先于泛化的结论。 */
function classifyAssistant(sentence: string): DurableSignalKind | undefined {
  if (GITHUB_LINK.test(sentence)) return 'project-state'
  if ((VERSION_CONTEXT.test(sentence) && SEMVER.test(sentence)) || PRODUCT_VERSION.test(sentence)) return 'project-state'
  if (COMMIT_CONTEXT.test(sentence) && COMMIT_HASH.test(sentence)) return 'project-state'
  if (ROOT_CAUSE.test(sentence) || CONCLUSION.test(sentence)) return 'finding'
  if (STAGE_DONE.test(sentence)) return 'stage'
  if (hasProjectIssue(sentence)) return 'project-state'
  if (OPEN_QUESTION.test(sentence)) return 'open-question'
  return undefined
}

/**
 * 从一条用户消息中识别值得长期保存的信号。
 *
 * 规则刻意保守：只认明确偏好、决定、纠正、边界、第一人称/项目事实；普通问题、代码修改指令、
 * 一次性任务细节都不返回。结果按句子去重，最多 3 条。
 */
export function detectDurableSignals(input: string, limit = MAX_SIGNALS): DurableSignal[] {
  if (input.trim().length === 0) return []
  const limitValue = Number.isSafeInteger(limit) ? Math.max(1, Math.min(MAX_SIGNALS, limit)) : MAX_SIGNALS
  const seen = new Set<string>()
  const signals: DurableSignal[] = []
  for (const sentence of sentences(input)) {
    const text = excerpt(sentence)
    if (text.length === 0 || seen.has(text)) continue
    const classified = classify(sentence)
    if (classified === undefined) continue
    seen.add(text)
    signals.push({ ...classified, text, source: 'user' })
    if (signals.length >= limitValue) break
  }
  return signals
}

/**
 * 从助手自己产出的一段文本里识别值得落库的结论。
 *
 * 只返回 strong：根因/排障结论、阶段完成、项目错误与遗漏、版本/commit/GitHub 链接、未决问题。
 * 普通解释、代码修改过程、工具调用前言都不返回；调用方还必须按内容哈希去重，避免每步刷屏。
 */
export function detectAssistantSignals(input: string, limit = MAX_ASSISTANT_SIGNALS): DurableSignal[] {
  if (input.trim().length === 0) return []
  const limitValue = Number.isSafeInteger(limit)
    ? Math.max(1, Math.min(MAX_ASSISTANT_SIGNALS, limit))
    : MAX_ASSISTANT_SIGNALS
  // 长回答的结论既可能在开头也可能在结尾：只取首尾各 6k，避免扫描整段超长文本。
  const scoped = input.length > MAX_ASSISTANT_INPUT
    ? `${input.slice(0, MAX_ASSISTANT_INPUT / 2)}\n${input.slice(-MAX_ASSISTANT_INPUT / 2)}`
    : input
  const seen = new Set<string>()
  const signals: DurableSignal[] = []
  for (const sentence of assistantSentences(scoped)) {
    if (sentence.length < 6) continue
    const kind = classifyAssistant(sentence)
    if (kind === undefined) continue
    const text = excerpt(sentence)
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    signals.push({ kind, strength: 'strong', text, source: 'assistant' })
    if (signals.length >= limitValue) break
  }
  return signals
}

/** 归一化后的短确认判定：去掉尾部标点后整句必须就是一个确认词。 */
export function isShortConfirmation(input: string): boolean {
  const normalized = compact(input)
    .replace(/[。！!，,、~～\s]+$/u, '')
    .toLowerCase()
  if (normalized.length === 0 || normalized.length > 12) return false
  return SHORT_CONFIRMATION.test(normalized)
}

/** 上一条助手消息是否在提方案/计划/建议/步骤（短确认只有在此上下文里才算决定）。 */
export function looksLikeAssistantProposal(input: string): boolean {
  const text = input.trim()
  if (text.length < 12) return false
  return PROPOSAL.test(text) || NUMBERED_PLAN.test(text)
}

/**
 * 用户短确认 + 上一条助手在提方案 = 决定类信号。
 *
 * 普通“好”没有方案上下文时不返回；这样既不会把寒暄写成记忆，也不会漏掉“就这样”这种
 * 用户已经拍板的结论。
 */
export function detectConfirmationSignal(
  userText: string,
  lastAssistantText: string | undefined,
): DurableSignal | undefined {
  if (lastAssistantText === undefined || lastAssistantText.trim().length === 0) return undefined
  if (!isShortConfirmation(userText)) return undefined
  if (!looksLikeAssistantProposal(lastAssistantText)) return undefined
  const confirmation = excerpt(userText, 40)
  const proposal = excerpt(lastAssistantText, 120)
  return {
    kind: 'decision',
    strength: 'strong',
    source: 'user',
    text: `${confirmation}（确认上一条助手方案：${proposal}）`,
  }
}

/** 一次“检查点是否真的写进长期库”的机械重合判定。 */
export interface WrittenSignalMatch {
  /** 0..1；信号 token 被写入文本覆盖的比例。 */
  readonly score: number
  readonly matched: number
  readonly required: number
  /** 信号原文（去掉检查点省略号）直接出现在写入文本里。 */
  readonly contains: boolean
  /** 命中路径：原文包含 / 精确锚点 / 全文主题覆盖。 */
  readonly via?: 'contains' | 'anchor' | 'topic' | 'coverage'
}

/** 具体锚点：ID、版本、commit、路径、引号短语。 */
const ANCHOR_PATTERNS = [
  /\b(?:mem|st|chn|grp|trc|sv|lnk|art|evd)_[0-9a-z-]{6,}\b/giu,
  /\bv?\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?\b/giu,
  /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/giu,
  /(?:[A-Za-z]:\\[^\s"'`]+|\/(?:[\w.@-]+\/)+[\w.@-]+)/gu,
  /`([^`]{2,80})`|“([^”]{2,80})”/gu,
]

/** 写入侧结论/证据标记：没有这些词的纯过程记录不应靠主题覆盖销账。 */
const WRITE_CONCLUSION = /(?:结论|根因|决定|规则|统一|以后|不再|必须|已修复|验证|通过|发布|版本|commit|未决|证据|采用|定为|确认)/iu

/** 主题覆盖时忽略的泛词：它们出现在任何一条记忆里都不构成“同一件事”。 */
const TOPIC_STOPWORDS = new Set([
  '以后', '之后', '现在', '可以', '需要', '应该', '问题', '结论', '记忆', '记录', '这个', '那个',
  '我们', '你们', '因为', '所以', '但是', '以及', '还是', '就是', '没有', '不是', '可能', '已经',
  '进行', '使用', '支持', '功能', '实现', '修复', '测试', '发布', '版本', '错误', '失败', '文件',
  '项目', '任务', '状态', '工作', '内容', '提醒', '候选', '信号', '检查', '用户', '工具', '字段',
  'remember', 'update', 'memory', 'state', 'chain', 'attrs', 'title', 'category', 'fact',
])

function anchorTokens(text: string): string[] {
  const tokens: string[] = []
  for (const pattern of ANCHOR_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = (match[1] ?? match[2] ?? match[0]).trim().toLowerCase()
      if (value.length >= 3) tokens.push(value)
    }
  }
  return [...new Set(tokens)]
}

function topicTokens(text: string): string[] {
  return [...new Set(tokenize(text, 256).filter(token => (
    token.length >= 2 && !TOPIC_STOPWORDS.has(token)
  )))]
}

function latinConcrete(token: string): boolean {
  return /^[a-z0-9][a-z0-9_.-]{2,}$/iu.test(token)
}

/**
 * 判断一次成功写入是否处理了某条检查点。
 *
 * 不是只看“候选短句有没有被原样写进去”。实际写入常常是同一件事的另一个角度：
 * - 原文包含 → 直接命中；
 * - 具体锚点（ID/版本/commit/路径/引号短语）在写入里出现 → 命中；
 * - 候选短句覆盖不够时，用**完整用户消息**补足主题覆盖；写入带结论/证据标记才生效；
 * - 具体英文/数字词（如 pnpm、7.4.17）与结论同时出现，也视为处理了同一件事。
 *
 * 宁可漏销账（下一次新信号还会提醒），也不让无关小写入吞掉提醒；但不再要求逐字复述。
 */
export function matchWrittenSignal(
  signalText: string,
  writtenText: string,
  originText?: string,
): WrittenSignalMatch {
  const signal = compact(signalText).replace(/…$/u, '')
  const written = compact(writtenText)
  if (signal.length === 0 || written.length === 0) {
    return { score: 0, matched: 0, required: 1, contains: false }
  }
  const normalizedSignal = normalizeText(signal)
  const normalizedWritten = normalizeText(written)
  const contains = normalizedSignal.length >= 2 && normalizedWritten.includes(normalizedSignal)
  if (contains) {
    return { score: 1, matched: 1, required: 1, contains: true, via: 'contains' }
  }
  const writtenTokens = new Set(tokenize(written, 2048))
  const anchors = [...anchorTokens(signal), ...(originText === undefined ? [] : anchorTokens(originText))]
  if (anchors.some(anchor => normalizedWritten.includes(anchor))) {
    return { score: 1, matched: 1, required: 1, contains: false, via: 'anchor' }
  }
  const signalTokens = topicTokens(signal)
  if (signalTokens.length === 0) {
    return { score: 0, matched: 0, required: 1, contains: false }
  }
  const matchedSignal = signalTokens.reduce((count, token) => count + (writtenTokens.has(token) ? 1 : 0), 0)
  const signalCoverage = matchedSignal / signalTokens.length
  const conclusion = WRITE_CONCLUSION.test(written)
  const concreteShared = signalTokens.some(token => latinConcrete(token) && writtenTokens.has(token))
  const originTokens = originText === undefined ? [] : topicTokens(originText)
  const matchedOrigin = originTokens.reduce((count, token) => count + (writtenTokens.has(token) ? 1 : 0), 0)
  const originCoverage = originTokens.length === 0 ? 0 : matchedOrigin / originTokens.length
  const required = signalTokens.length <= 4
    ? Math.min(2, signalTokens.length)
    : Math.max(3, Math.ceil(signalTokens.length * 0.3))
  // 短句覆盖达到原门槛：和旧行为一致。
  if (matchedSignal >= required && signalCoverage >= (required <= 2 ? 0.5 : 0.3)) {
    return { score: signalCoverage, matched: matchedSignal, required, contains: false, via: 'coverage' }
  }
  // 同一件事的另一个角度：写入是结论/证据，且整段用户消息的主题被覆盖。
  // 长用户消息要求至少 3 个共同主题词，避免只共享两个泛词就销账。
  const minOriginTokens = originTokens.length > 8 ? 3 : 2
  if (conclusion && originCoverage >= 0.3 && matchedOrigin >= minOriginTokens) {
    return { score: originCoverage, matched: matchedOrigin, required: minOriginTokens, contains: false, via: 'topic' }
  }
  // 具体英文/数字词 + 结论：例如“以后用 pnpm”被写成“统一 pnpm，测试通过”。
  if (conclusion && concreteShared) {
    return { score: Math.max(signalCoverage, 0.5), matched: Math.max(matchedSignal, 1), required: 1, contains: false, via: 'topic' }
  }
  return { score: Math.max(signalCoverage, originCoverage), matched: matchedSignal, required, contains: false }
}

/** 一次写入是否足以销掉该信号：直接包含，或达到短/长信号的覆盖门槛。 */
export function writtenSignalMatches(
  signalText: string,
  writtenText: string,
  originText?: string,
): boolean {
  const match = matchWrittenSignal(signalText, writtenText, originText)
  return match.contains || match.via !== undefined
}
