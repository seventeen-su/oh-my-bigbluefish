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
/** 识别、风险检测和哈希看同一首尾窗，不把不受控的全文交给正则。 */
export function checkpointWindow(input: string): string {
  if (input.length <= 12_000) return input
  const head = input.slice(0, 6000).replace(/[\ud800-\udbff]$/u, '')
  const tail = input.slice(-5999).replace(/^[\udc00-\udfff]/u, '')
  return `${head}\n${tail}`
}
const MAX_ASSISTANT_SIGNALS = 3

const CODE_FENCE = /```[\s\S]*?(?:```|$)/g
const INLINE_CODE = /`[^`\n]*`/g

/** 明确的记忆/偏好措辞：出现即可认为用户希望跨会话保留。 */
const PREFERENCE = /(?:记住|记一下|记下|别忘|不要忘|以后|今后|下次|往后|每次|总是|永远|千万别|不要再|别再|偏好|我(?:还是|仍然|一直|更)?不?喜欢|我习惯|我要求|我希望|我倾向|我更(?:喜欢|愿意)|prefer|from\s+now\s+on|\balways\b|\bnever\b|\bremember\b)/i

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
const ROOT_CAUSE = /(?:(?:根因|根本原因)\s*(?:是|在|为|[:：])|原因是|问题出在|问题在于|定位到|定位在|导致|触发了|触发(?:异常|故障|错误|死锁|超时|崩溃|回滚)|root\s+cause\s*(?:is|was|:)|caused\s+by|the\s+(?:issue|problem|bug)\s+(?:is|was))/i
/** 先剔除待验证的因果词和假设中的成功措辞，保留同句中其它已经发生的结果。 */
const HYPOTHETICAL = /(?:是否|可能|如果|假如|避免|防止|看看|接下来|打算|准备|计划|我会先)[^，,：:]{0,18}?(?:导致|触发|根因|原因是|定位到|测试通过|验证通过)|(?:不把|不能把|不应把|不要把|即使|即便|假设)\s*(?:测试|验证|验收)通过|(?:测试|验证|验收)通过\s*(?:不等于|不意味着|不代表|并非)/gu

/** 助手侧：明确结论/验证结果，而不是普通解释。 */
const CONCLUSION = /(?:结论(?:是|为|：|:)|排障结论|已确认|确认(?:了|为)|验证(?:通过|成功)|测试通过|修复(?:了|完成)|已修复|解决(?:了|完成)|已解决|最终(?:结论|方案))/i

/** 助手侧：阶段/任务完成。 */
const STAGE_DONE = /(?:阶段(?:完成|收尾|结束)|第[0-9一二三四五六七八九十]+阶段(?:完成|结束)|第[0-9一二三四五六七八九十]+步(?:完成|结束|做完)|已完成(?:第[0-9一二三四五六七八九十]+阶段|阶段|任务|全部)|任务(?:完成|结束)|全部完成|收尾完成|验收通过|里程碑|phase\s*\d+\s*(?:done|complete)|stage\s+\d+\s+(?:done|complete))/i

/** 助手侧：项目里的错误、回归、缺失与未覆盖项。 */
const PROJECT_ISSUE = /(?:遗漏|漏掉|漏了|缺少|缺失|未覆盖|未实现|未处理|没有覆盖|缺陷|回归(?!测试|用例|验证|检查)|regression(?!\s+tests?)|失败原因|(?:构建|测试|部署|启动|安装|运行|加载|验证|验收|重试)失败|无法(?:运行|解析|启动|加载)|不兼容|破坏性|已知限制)/i

/** “0 errors”“no error”“没有错误”不能算项目错误。 */
const NEGATED_ISSUE = /(?:\b(?:no|zero|without)\b\s+(?:obvious\s+)?(?:errors?|failures?|bugs?|issues?)|0\s*(?:errors?|failures?|bugs?)|(?:没有|无|未发现|不存在)(?:明显)?(?:的)?(?:错误|失败|缺陷|遗漏|问题))/gi

/** 版本只依赖语义上下文，不以产品名作判断依据。 */
const VERSION_CONTEXT = /(?:版本|\bversion\b|发布|\brelease\b|升级|\bbump\b|\btag\b|部署|上线|回滚|已提交|已完成|验收|安装了|当前使用)/i
const SEMVER = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/i
const COMMIT_INDEX = /^\|?\s*`?[0-9a-f]{7,40}`?\s*\|/iu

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

/** 行内代码里的版本/提交/链接往往正是要记的证据；用户侧在分类时另行遮蔽。 */
function withoutFencedCode(input: string): string {
  return input.replace(CODE_FENCE, ' ')
}

function compact(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

export function signalExcerpt(input: string, limit = MAX_SIGNAL_TEXT): string {
  const text = compact(input)
  if (text.length <= limit) return text
  // 句首保留主语，句尾保留结论/版本号；不同结果不能因相同长前缀共用检查点。
  const head = Math.floor(limit / 2)
  const tail = text.length - (limit - head - 1)
  return `${text.slice(0, head).replace(/[\ud800-\udbff]$/u, '')}…${text.slice(tail).replace(/^[\udc00-\udfff]/u, '')}`
}

function sentences(input: string, keepQuestion = false): string[] {
  // 中文标点和换行是可靠边界；英文句点不切，避免把路径/版本号切碎。
  return withoutFencedCode(input)
    .split(keepQuestion ? /[。！!；;\n]+|(?<=[?？])/u : /[。！？!?；;\n]+/u)
    .map(part => part.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '').trim())
    .filter(part => part.length > 0)
}

/** 查已有偏好或环境不是新断言；问句后另起的纠正和明确指令仍独立判定。 */
const LOOKUP_QUESTION = /^(?:(?:请问|你还记得|还记得|你记得|为什么|怎么|如何|是否|有没有|能否|能不能)|(?:我的?|上次|之前|这个|当前|项目|仓库|本机|环境|数据库|端口|版本|偏好)[^，,]{0,80}(?:哪个|哪些|是什么|是多少|在哪里|在哪儿|是否|[吗呢?？]$)|(?:do you remember|what (?:is|are|was|were)|which|why|how)\b)/iu
const EXPLICIT_RULE = /(?:请记住|记一下|我决定|我们决定|以后(?:不要|必须|统一)|每次(?:都|必须)|不要再|禁止|不允许|更正[：:]|纠正[：:])/u

function classify(sentence: string): { kind: DurableSignalKind; strength: 'strong' | 'weak' } | undefined {
  const explicit = EXPLICIT_RULE.test(sentence)
  if (LOOKUP_QUESTION.test(sentence.trim()) && !explicit) return undefined
  if (CORRECTION.test(sentence)) return { kind: 'correction', strength: 'strong' }
  // 查状态、操作当前项目或本轮临时要求，不因含有“我的/项目/我希望”就进入长期记忆。
  if (!explicit && !CONSTRAINT_STRONG.test(sentence) && !DECISION.test(sentence)
    && (/[?？]$/u.test(sentence) || /^(?:(?:我希望|我要求)?(?:请|帮我|麻烦|你先|这次|本轮|本次)|(?:检查|查看|确认|列出|告诉我|查一下)(?:一下)?(?:我的|当前|这个|项目|仓库|本机))/u.test(sentence))) return undefined
  if (PREFERENCE.test(sentence)) return { kind: 'preference', strength: 'strong' }
  if (DECISION.test(sentence) || /发布[^，,]{0,16}只(?:加|增|升)[^，,]{0,10}(?:patch|minor|major)/iu.test(sentence)) {
    return { kind: 'decision', strength: 'strong' }
  }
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

/** 计划的作用域可以跨逗号。仅当后续分句有独立的结果断言时重新开放，不能拿“漏掉”等词证明计划已执行。 */
const PROSPECTIVE = /(?:我(?:们)?(?:会|将|打算|准备|计划|先|来)|接下来|下一步|会先|^先(?:查|看|找|排查|检查|确认|验证|核对)|准备(?:去|先|把|检查|验证|发布|排查)|计划(?:先|在|将|是|中|发布|验证|检查|[:：])|打算|预计|拟(?:先|将|用)|待(?:测试|验证)通过|(?:测试|验证|验收)通过后再|如果|假如|假设|是否|可能(?:会|漏掉|缺少|遗漏|导致|触发)|避免|防止|排查(?:一下)?(?:有无|哪些)|\b(?:i|we)(?:'ll| will| plan to)|\b(?:if|whether)\b)/iu
const INDEPENDENT_RESULT = /(?:已(?:经)?(?:确认|发现|复现|定位|完成|修复|通过|发布|部署|验证|提交)|实测|实际|发现根因|仍(?:然)?(?:未|不|有|无法|(?:测试|构建|验证|部署|运行)失败)|尚未|未决问题|(?:^|但|而)(?:根因是|(?:测试|构建|验证)(?:失败|通过)))/u
const META_REMINDER = /(?:(?:按|根据|触发)(?:记忆协议|检查点)|(?:请|需要|记得|应该|先)(?:调用|用)?\s*omb_(?:remember|update)|(?:补写|写入|保存|记录)(?:结论|证据|记忆)|结论[、/]证据[、/](?:与)?未决问题|未决(?:问题)?(?:暂无|没有|为空)|^(?:暂无|没有|无)(?:其他|新的)?未决)/iu

export function assistantAssertion(sentence: string): string {
  if (/[?？]$/u.test(sentence)) return ''
  if (!PROSPECTIVE.test(sentence) && !META_REMINDER.test(sentence)) return sentence
  let planned = false
  return sentence.split(/[，,]/u).filter(part => {
    if (PROSPECTIVE.test(part) || META_REMINDER.test(part)) planned = true
    else if (INDEPENDENT_RESULT.test(part.trim()) && !/(?:哪些|哪个|能否|有无|如何|什么)/u.test(part)) planned = false
    return !planned
  }).join('，').trim()
}

/** 助手侧分类：顺序即优先级，证据类（链接/版本/提交）先于泛化的结论。 */
function classifyAssistant(sentence: string): DurableSignalKind | undefined {
  if (GITHUB_LINK.test(sentence)) return 'project-state'
  // 提交索引里的版本和短哈希只是索引，仍检查该行是否另有实质结论、风险或遗留问题。
  if (!COMMIT_INDEX.test(sentence) || /(?:已|未)(?:发布|部署|上线|回滚|升级|提交)/u.test(sentence)) {
    if (VERSION_CONTEXT.test(sentence) && SEMVER.test(sentence)) return 'project-state'
    if (COMMIT_CONTEXT.test(sentence) && COMMIT_HASH.test(sentence)) return 'project-state'
  }
  const asserted = sentence.replace(HYPOTHETICAL, ' ')
  if (ROOT_CAUSE.test(asserted) || CONCLUSION.test(asserted)) return 'finding'
  if (STAGE_DONE.test(asserted)) return 'stage'
  if (hasProjectIssue(sentence) || /(?:测试|构建|验收|验证|部署)(?:仍|尚)?(?:未通过|未完成)|(?:已|仍|尚)?未(?:部署|发布|修复)|(?:没有|并未)(?:部署|发布|通过|修复)/u.test(sentence)) return 'project-state'
  if (OPEN_QUESTION.test(sentence.replace(/(?:未决|遗留)(?:问题|事项)?\s*[:：]\s*(?:暂时?|目前)?(?:无|没有)(?=$|[，,])/gu, ' '))) return 'open-question'
  return undefined
}

/** 入队前的证据等级，同时供展示调度使用。用户纠正与反证不能被消息开头的普通摘要挤掉。 */
export function signalValue(signal: DurableSignal): number {
  if (signal.kind === 'correction') return 12
  if (signal.kind === 'constraint' || PROHIBITION.test(signal.text)) return 8
  if (NEGATIVE_RESULT.test(signal.text)) return 7
  if (signal.source === 'user') return 6
  if (signal.kind === 'finding' || signal.kind === 'open-question') return 5
  if (signal.kind === 'project-state') return 4
  return 3
}

/** 固定容量插入，等分保序；不按句数做全排序或对每个候选反复比对近期写入。 */
function admit(pool: DurableSignal[], signal: DurableSignal, capacity: number): void {
  const value = signalValue(signal)
  const last = pool[capacity - 1]
  if (last && signalValue(last) >= value) return
  const index = pool.findIndex(item => signalValue(item) < value)
  pool.splice(index < 0 ? pool.length : index, 0, signal)
  if (pool.length > capacity) pool.pop()
}

/**
 * 从一条用户消息中识别值得长期保存的信号。
 *
 * 规则刻意保守：只认明确偏好、决定、纠正、边界、第一人称/项目事实；普通问题、代码修改指令、
 * 一次性任务细节都不返回。结果按句子去重，最多 3 条。
 */
export function detectDurableSignals(input: string, limit = MAX_SIGNALS): DurableSignal[] {
  const scoped = checkpointWindow(input)
  const limitValue = Number.isSafeInteger(limit) ? Math.max(1, Math.min(MAX_SIGNALS, limit)) : MAX_SIGNALS
  const seen = new Set<string>()
  const signals: DurableSignal[] = []
  const weak: DurableSignal[] = []
  for (const sentence of sentences(scoped, true)) {
    const text = signalExcerpt(sentence.replace(/[?？]$/u, ''))
    if (text.length === 0 || seen.has(text)) continue
    const classified = classify(sentence.replace(INLINE_CODE, ' '))
    if (classified === undefined || (classified.strength === 'weak' && weak.length >= limitValue)) continue
    seen.add(text)
    const group = classified.strength === 'strong' ? signals : weak
    admit(group, { ...classified, text, source: 'user' }, limitValue)
  }
  return [...signals, ...weak].slice(0, limitValue)
}

/**
 * 从助手自己产出的一段文本里识别值得落库的结论。
 *
 * 只返回 strong：根因/排障结论、阶段完成、项目错误与遗漏、版本/commit/GitHub 链接、未决问题。
 * 普通解释、代码修改过程、工具调用前言都不返回；调用方还必须按内容哈希去重，避免每步刷屏。
 */
export function detectAssistantSignals(
  input: string,
  limit = MAX_ASSISTANT_SIGNALS,
  alreadyCovered?: (signal: DurableSignal) => boolean,
): DurableSignal[] {
  const limitValue = Number.isSafeInteger(limit)
    ? Math.max(1, Math.min(MAX_ASSISTANT_SIGNALS, limit))
    : MAX_ASSISTANT_SIGNALS
  const pool: DurableSignal[] = []
  const seen = new Set<string>()
  for (const sentence of sentences(checkpointWindow(input), true)) {
    if (sentence.length < 6 && !/^(?:测试|构建|部署|验证|验收)(?:失败|未通过)$/u.test(sentence)) continue
    const asserted = assistantAssertion(sentence)
    if (!asserted) continue
    const kind = classifyAssistant(asserted)
    if (kind === undefined) continue
    const text = signalExcerpt(asserted)
    const key = assistantIdentity(text)
    if (seen.has(key)) continue
    seen.add(key)
    admit(pool, { kind, strength: 'strong', text, source: 'assistant' }, alreadyCovered ? 16 : limitValue)
  }
  if (!alreadyCovered) return pool
  const signals: DurableSignal[] = []
  for (const signal of pool) {
    if (!alreadyCovered(signal)) signals.push(signal)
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
  const confirmation = signalExcerpt(userText, 40)
  const proposal = signalExcerpt(lastAssistantText, 120)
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

const RULE = /(?:决定|规则|统一|以后|今后|不再|必须|禁止|采用|定为|默认|偏好|改用|约定|不要)/u
const PROHIBITION = /(?:不用|不要|不得|不许|禁止|不再|不允许|不能|严禁)/u
const NEGATIVE_RESULT = /(?:失败|错误|异常|(?:尚未|未|并未|没有)(?:通过|完成|解决|修复|部署|发布|覆盖|实现|确认)|不兼容|缺失|遗漏|无法|\b(?:failed|failure|not|never)\b)/iu
const POSITIVE_RESULT = /(?:成功|已(?:经)?(?:通过|完成|修复|解决|部署|发布)|(?:验证|测试|验收)通过|\b(?:passed|success)\b)/iu
const DENIAL = /(?:不是|并非|不再是|否认|否定|证伪|说错|不成立)/u
const ENABLED = /(?:开启|启用|打开|允许|\benabled\b)/iu
const DISABLED = /(?:关闭|禁用|停用|禁止|\bdisabled\b)/iu

/** 仅折叠排版和复述前缀，不折叠大小写、数字、否定或不同路径。 */
export function assistantIdentity(text: string): string {
  return compact(text).replace(/\*\*|`/gu, '')
    .replace(/^(?:(?:本轮|本次|这次|再次|重新|经核对|经复核|补充说明|总结)[，,：:\s]*)+/u, '')
    .replace(/[：:]/gu, ':').replace(/[，,]/gu, ',')
}
const RELEASE_DONE = /(?:已完成|验收通过|已升级|升级完成|已交付|已发布)/u
const RELEASE_TARGET = /(?:升级|更新|提升|变更)(?:到|至|为)\s*(v?\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?)\b/iu

/** 折叠常见 Markdown 强调，不丢失版本、目录、数字和标识符的边界。 */
function comparable(text: string): string {
  return normalizeText(compact(text).replace(/\*\*|`/gu, ''))
}

function containsSignal(signal: string, written: string): boolean {
  if (signal.length < 2) return false
  // 端口、版本、包名等不能在更长的标识符中间命中。
  for (let index = written.indexOf(signal); index !== -1; index = written.indexOf(signal, index + 1)) {
    const suffix = written.slice(index + signal.length)
    if (/^[\w]/u.test(signal) && /\w/u.test(written[index - 1] ?? '')) continue
    if (/\w$/u.test(signal) && /^(?:\w|[.+-]\w)/u.test(suffix)) continue
    // 否定/撤回引用、假设中的原句不是成功写入的结论。
    const prefix = written.slice(Math.max(0, index - 24), index)
    if (/(?:并非|不是|没有|并未|不再|拒绝|否认|错误说法|假设|如果|计划|尚未|未|不|not|never)[\s「“"':]*$/iu.test(prefix)
      || /^[”」"']?(?:是错的|不成立|已被证伪|尚未证实)/u.test(suffix)) continue
    return true
  }
  return false
}

/**
 * 在生成提醒前，只有原句或带相同目标版本、完成断言和工作内容的摘要才视为复述。
 * 例如验收结论常只记新版本，不含升级前版本。新增部署、风险、提交等不能只靠版本被吸收。
 */
export function assistantSignalAlreadyWritten(signal: DurableSignal, write: string): boolean {
  const text = comparable(signal.text)
  const written = comparable(write)
  if (containsSignal(text, written)) return true
  if (signal.kind !== 'project-state' || !RELEASE_DONE.test(text)) return false
  const target = RELEASE_TARGET.exec(text)?.[1]
  if (target === undefined || NEGATIVE_RESULT.test(text) || OPEN_QUESTION.test(text) || hasProjectIssue(text)) return false
  // 只略去摘要框架和源版本。保留的工作对象、额外数字、提交等必须全部出现在同一条验收记录。
  const work = text.replace(RELEASE_TARGET, ' ').replace(/(?:由|从)\s*v?\d+\.\d+\.\d+\b/u, ' ')
    .replace(/(?:本轮|本次|已完成|版本|审查|优化|修复|改进)/gu, ' ')
    .match(/[\p{L}\p{N}]{2,}|\d/gu)
  if (!work) return false
  return written.split(/[。！？!?；;\n]/u).some(part =>
    RELEASE_DONE.test(part) && anchorTokens(part).includes(target) && work.every(token => part.includes(token)))
}

/**
 * 判断一次成功写入是否处理了某条检查点。
 *
 * 不是只看“候选短句有没有被原样写进去”。实际写入常常是同一件事的另一个角度：
 * - 原文包含 → 直接命中；
 * - 数字、版本和具体锚点需一致；仅共有一个项目、工具或版本不是同一事实；
 * - 短句证据优先，完整用户消息只作佐证，不能用另一句的高重合跨条目销账；
 * - 极短偏好改写需要用词一致且写入本身包含决定或规则。
 *
 * 宁可漏销账（下一次新信号还会提醒），也不让无关小写入吞掉提醒；但不再要求逐字复述。
 */
export function matchWrittenSignal(
  signalText: string,
  writtenText: string,
  originText?: string,
): WrittenSignalMatch {
  const signal = compact(signalText).replace(/…$/u, '')
  const scoped = checkpointWindow(writtenText)
  const written = compact(scoped)
  if (signal.length === 0 || written.length === 0) {
    return { score: 0, matched: 0, required: 1, contains: false }
  }
  const normalizedSignal = comparable(signal)
  const normalizedWritten = comparable(written)
  if (containsSignal(normalizedSignal, normalizedWritten)) {
    return { score: 1, matched: 1, required: 1, contains: true, via: 'contains' }
  }
  const miss = { score: 0, matched: 0, required: 1, contains: false }
  // 已拒绝的原句（否定、标识符子串等）不可通过主题覆盖再销账。
  if (normalizedWritten.includes(normalizedSignal)) return miss
  // 不能从互相矛盾的两句中分别借用结果与锚点。原文已在整个窗口查过；
  // 改写只逐句核对，限制昂贵的分词次数。版本规则可额外引用用户给出的算例。
  if (/[。！？!?；;\n]/u.test(scoped) && !/(?:patch|minor|major)/iu.test(signal)) {
    let best: WrittenSignalMatch = miss
    for (const part of scoped.split(/[。！？!?；;\n]+/u, 32)) {
      if (!part.trim()) continue
      const match = matchStatement(signal, compact(part), originText)
      if (match.via) return match
      if (match.score > best.score) best = match
    }
    return best
  }
  return matchStatement(signal, written, originText)
}

function matchStatement(signal: string, written: string, originText?: string): WrittenSignalMatch {
  const miss = { score: 0, matched: 0, required: 1, contains: false }
  if (PROHIBITION.test(signal) !== PROHIBITION.test(written) || DENIAL.test(signal) !== DENIAL.test(written)) return miss
  if ((ENABLED.test(signal) && DISABLED.test(written)) || (DISABLED.test(signal) && ENABLED.test(written))) return miss
  // 肯定、否定、混合结果分别核对；只在写入旁句出现过失败或成功，不能替代当前命题。
  if ((NEGATIVE_RESULT.test(signal) || POSITIVE_RESULT.test(signal))
    && (NEGATIVE_RESULT.test(signal) !== NEGATIVE_RESULT.test(written)
      || POSITIVE_RESULT.test(signal) !== POSITIVE_RESULT.test(written))) return miss
  const normalizedSignal = comparable(signal)
  const normalizedWritten = comparable(written)
  const writtenTokens = new Set(tokenize(written, 2048))
  const anchors = anchorTokens(signal)
  if (anchors.some(anchor => !containsSignal(anchor, normalizedWritten))) return miss
  const concrete = normalizedSignal.match(/[a-z0-9]+/gu) ?? []
  const missing = concrete.filter(token => !writtenTokens.has(token))
  if (/^(?:以后|今后|不要再|禁止)/u.test(signal) && !RULE.test(written)) return miss
  const conclusion = WRITE_CONCLUSION.test(written)
  // 规则和具体示例有时分两句给出：要求原话的精确版本、示例细节和本句主题同时被覆盖。
  if (originText && RULE.test(written) && VERSION_CONTEXT.test(signal) && VERSION_CONTEXT.test(written)
    && missing.every(token => /^(?:patch|minor|major)$/u.test(token))) {
    const version = SEMVER.exec(originText)?.[0]
    const details = topicTokens(originText).filter(token => !/\d/u.test(token) && writtenTokens.has(token))
    if (version && containsSignal(normalizeText(version), normalizedWritten) && details.length >= 2) {
      return { score: 1, matched: 1, required: 1, contains: false, via: 'anchor' }
    }
  }
  if (missing.length > 0) return miss
  // 同一个版本的主/次/补丁号、路径各段等不可再次充当多个独立的主题证据。
  const anchorParts = new Set(anchors.filter(anchor => /[.\\/_-]/u.test(anchor)).flatMap(anchor => tokenize(anchor)))
  const signalTokens = topicTokens(signal.replace(/(?:已完成|已确认|已修复|已解决)/gu, ' '))
    .filter(token => !anchorParts.has(token))
  if (signalTokens.length === 0) return miss
  const matchedSignal = signalTokens.reduce((count, token) => count + (writtenTokens.has(token) ? 1 : 0), 0)
  const signalCoverage = matchedSignal / signalTokens.length
  const required = signalTokens.length <= 4 ? 2 : Math.max(3, Math.ceil(signalTokens.length * 0.3))
  if (matchedSignal >= required) {
    return { score: signalCoverage, matched: matchedSignal, required, contains: false, via: 'coverage' }
  }
  // 只有本句也命中多个主题时，才允许完整消息补足覆盖。
  if (conclusion && originText && matchedSignal >= 2) {
    const originTokens = topicTokens(originText)
    const matchedOrigin = originTokens.filter(token => writtenTokens.has(token)).length
    if (matchedOrigin >= 3 && matchedOrigin >= originTokens.length * 0.3) {
      return { score: matchedOrigin / originTokens.length, matched: matchedOrigin, required: 3, contains: false, via: 'topic' }
    }
  }
  if (signalTokens.length <= 2 && matchedSignal === 1 && concrete.some(token => token.length >= 3)
    && RULE.test(signal) && RULE.test(written)) {
    return { score: signalCoverage, matched: matchedSignal, required: 1, contains: false, via: 'topic' }
  }
  return { score: signalCoverage, matched: matchedSignal, required, contains: false }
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
