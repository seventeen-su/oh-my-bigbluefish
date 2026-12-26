import { normalizeText, tokenize } from '../domain/text.js'
import type { StrictRecallConfig } from './config.js'
import type { RecallQueryFocus } from './types.js'

/**
 * 严格自动召回：把「本轮排序最相关」换成「多条独立切面同时命中」。
 *
 * 为什么需要它：T1 自动注入没有用户在场确认，向量余弦/全文分只能说明「语义相近」，
 * 说明不了「这一步需要这条记忆」。实测里同一个项目名（xxx）就能让整批项目记忆
 * 通过绝对门控——这不叫相关，只是同项目。严格模式要求候选在**本步聚焦文本**的
 * 多个切面上同时命中，并且至少有一条具体锚点（路径/错误码/版本/commit/ID/引号短语）
 * 或三条非项目内容切面；项目名/项目路径本身不进入切面，永远不能单独作证据。
 *
 * 切面从两个地方来，二者都是纯函数、可写进计划审计：
 * - 锚点：路径、错误码、版本号、commit、OMB/Timeline ID、引号短语；
 * - 内容：CJK 短语（按标点/空白切段，长短语按 bigram 覆盖匹配）与拉丁词
 *   （≥3 字符；`t1`/`v7` 这类 2 字符但带数字的也保留）。
 *
 * 匹配用候选的 title + snippet（适配器提供 `searchText` 时再加上
 * `entity_view.search_text` 的完整词袋，见 ports/search.ts）：CJK 用 bigram 覆盖率
 * 与连续子串，拉丁用词边界，路径/错误码等锚点用整段或完整 token 命中。
 * 匹配不到足够切面时返回证据（命中/缺失/需要几个），交给 explain 组装 whyNot，
 * 不静默返回空结果。
 */

export const FACET_KINDS = ['path', 'error-code', 'version', 'commit', 'id', 'quoted', 'content'] as const
export type FacetKind = (typeof FACET_KINDS)[number]

export const FACET_SOURCES = ['intent', 'error', 'tool', 'context', 'query'] as const
export type FacetSource = (typeof FACET_SOURCES)[number]

/** 计划里可序列化的一个切面；`anchor` 决定它是否算「具体锚点」。 */
export interface RecallFacet {
  readonly text: string
  readonly kind: FacetKind
  readonly source: FacetSource
  readonly anchor: boolean
}

export interface FacetExtractionInput {
  readonly focus?: RecallQueryFocus
  readonly query: string
  /** 项目身份（projectId 或 cwd 路径）；它的名字/路径片段不进入切面。 */
  readonly projectKey?: string
  readonly projectRoot?: string
  readonly config: StrictRecallConfig
}

export interface FacetExtraction {
  readonly facets: readonly RecallFacet[]
  /** 被识别成项目名并从切面里剔除的 token（审计用）。 */
  readonly projectTokens: readonly string[]
  /** 被停用词/泛词/长度规则丢弃的候选（有界，审计用）。 */
  readonly dropped: readonly string[]
}

/** 候选的可匹配文本：title+snippet（原文）与可选 searchText（词袋）。 */
export interface CandidateSearchText {
  readonly title?: string
  readonly snippet: string
  readonly searchText?: string
}

export interface FacetMatch {
  readonly facet: RecallFacet
  /** 1 = 整段/完整 token 命中；0..1 = 短语的部分覆盖。 */
  readonly score: number
  readonly via: 'text' | 'tokens'
}

export type AspectRejectReason = 'no-facets' | 'below-coverage' | 'no-anchor'

export interface AspectAssessment {
  readonly passed: boolean
  readonly required: number
  readonly matched: readonly FacetMatch[]
  readonly missing: readonly RecallFacet[]
  readonly anchors: number
  readonly contents: number
  readonly reason?: AspectRejectReason
}

interface Searchable {
  /** 原文（title+snippet），NFKC + 小写 + 反斜杠归一成 `/`。 */
  readonly raw: string
  /** 原文 token + searchText 词袋；用于不依赖语序的完整 token 命中。 */
  readonly tokens: ReadonlySet<string>
}

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,40}/gu
const LATIN_WORD = /[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu
/** 显式引号（反引号/中文引号/单引号）：用户明确指向的一段文本。 */
const QUOTED_EXPLICIT = /`([^`]{2,80})`|“([^”]{2,80})”|'([^']{2,80})'/gu
/** 双引号：也可能是 JSON 语法（工具参数），单独判定后再决定是否算用户引用。 */
const QUOTED_DOUBLE = /"([^"]{2,80})"/gu
/** 版本号：`1.2.3` / `v1.2.3-rc.1` 是精确事实。 */
const VERSION_TOKEN = /\bv?\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?\b/gi
const COMMIT_TOKEN = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi
const ENTITY_ID = /\b(?:mem|st|sv|ch|lnk|trc|art|evd)_[0-9a-z]{6,}\b/gi
const TIMELINE_ID = /\b(?:tree-[a-z0-9]{8,}|task-\d+|run-[a-z0-9]{8,})\b/gi
/**
 * 双引号只有「不像 JSON 语法」时才算用户引用：`"key":` / `:"value"` / `,"value"` /
 * `["value"]` / `{"key"}` 都是工具参数 JSON，不是用户点名。
 */
function isJsonQuoted(text: string, start: number, end: number): boolean {
  let before = start - 1
  while (before >= 0 && /\s/u.test(text[before] as string)) before -= 1
  let after = end
  while (after < text.length && /\s/u.test(text[after] as string)) after += 1
  const beforeChar = before >= 0 ? text[before] : undefined
  const afterChar = after < text.length ? text[after] : undefined
  if (afterChar === ':') return true
  return beforeChar === ':' || beforeChar === ',' || beforeChar === '[' || beforeChar === '{'
}

/** 显式引用：反引号/中文引号/单引号总是锚点；双引号排除 JSON 语法。 */
function explicitQuotes(text: string): string[] {
  const values: string[] = []
  for (const match of text.matchAll(QUOTED_EXPLICIT)) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value !== undefined) values.push(value)
  }
  for (const match of text.matchAll(QUOTED_DOUBLE)) {
    const value = match[1]
    if (value === undefined) continue
    const start = match.index
    if (start === undefined || isJsonQuoted(text, start, start + match[0].length)) continue
    values.push(value)
  }
  return values
}
/** 相对路径（至少两段 + 扩展名）；绝对路径由 `extractQuerySignals` 的另一条规则覆盖。 */
const RELATIVE_PATH = /[A-Za-z0-9_.@+-]+[\\/](?:[A-Za-z0-9_.@+-]+[\\/])*[A-Za-z0-9_.@+-]+\.[A-Za-z0-9]{1,12}/g
const ABSOLUTE_PATH = /(?:[A-Za-z]:\\[^\s"'`]+|\/(?:[\w.@-]+\/)+[\w.@-]+)/g
const ERRNO_CODE = /\b(?:E[A-Z0-9_]{3,}|[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}|TS\d{4,5}|[45]\d{2})\b/g
const PROJECT_LOCATOR_PREFIX = /^git-(?:remote|common|workspace):/i
const PURE_FINGERPRINT = /^[0-9a-f]{8,}$/i

/** 泛词/停用词：既不构成锚点，也不能计数为内容切面。 */
const STOPWORDS = new Set([
  // 中文：请求/泛化词
  '项目', '工作', '任务', '状态', '问题', '错误', '失败', '报错', '代码', '文件', '测试', '系统',
  '记忆', '召回', '检索', '版本', '更新', '功能', '实现', '修复', '情况', '记录', '说明', '内容',
  '东西', '时候', '现在', '今天', '昨天', '最近', '上次', '上回', '之前', '以前', '继续', '如何',
  '怎么', '什么', '为什么', '是否', '需要', '应该', '可以', '帮忙', '看看', '帮我', '其它', '其他',
  '别的', '一些', '一下', '相关', '这个', '那个', '这样', '那样', '我们', '你们', '他们', '以及',
  '因为', '所以', '但是', '然后', '已经', '一直', '还是', '就是', '没有', '不是', '可能', '处理',
  '完成', '开始', '结束', '位置', '方法', '方式', '流程', '结果', '原因', '目标', '计划', '阶段',
  '要求', '建议', '决定', '部分', '目前', '当前', '出现', '发生', '导致', '进行', '使用', '支持',
  '所有', '每个', '有些', '很多', '比较', '非常', '真的', '大概', '可能', '并且', '或者', '如果',
  // 英文：请求/泛化词
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'about', 'there', 'here', 'when',
  'what', 'which', 'where', 'while', 'would', 'could', 'should', 'please', 'help', 'need',
  'needs', 'want', 'wants', 'just', 'like', 'also', 'still', 'more', 'most', 'some', 'any',
  'all', 'not', 'now', 'new', 'old', 'one', 'two', 'way', 'thing', 'things', 'stuff', 'look',
  'check', 'code', 'file', 'files', 'test', 'tests', 'testing', 'error', 'errors', 'issue',
  'issues', 'fix', 'fixes', 'fixed', 'work', 'works', 'working', 'project', 'projects', 'current',
  'status', 'task', 'tasks', 'problem', 'problems', 'failed', 'failure', 'failures', 'use',
  'using', 'used', 'user', 'users', 'system', 'version', 'update', 'changes', 'change',
  'does', 'did', 'done', 'make', 'made', 'get', 'got', 'has', 'have', 'had', 'was', 'were',
  'are', 'you', 'your', 'our', 'their', 'its', 'it', 'is', 'of', 'to', 'in', 'on', 'at', 'by',
  'or', 'as', 'be', 'can', 'will', 'than', 'then', 'so', 'if', 'over', 'again', 'very',
  // 工具名/命令名：工具调用每天大量出现，不是内容切面。
  'bash', 'cat', 'ls', 'rg', 'grep', 'git', 'pnpm', 'npm', 'node', 'curl', 'sed', 'echo',
  'find', 'glob', 'read', 'write', 'patch', 'docker', 'sql', 'psql', 'command', 'cmd',
  'shell', 'script', 'scripts', 'run', 'build', 'install', 'args', 'stdout', 'stderr',
])

const CJK_STOPWORDS = [...STOPWORDS].filter(word => /[\u3400-\u4dbf\u4e00-\u9fff]/u.test(word))
  .sort((left, right) => right.length - left.length)

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (value.length === 0) continue
    const key = normalizeText(value)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/** 路径比较统一成 `/`（Windows 反斜杠与 POSIX 斜杠是同一个路径语义）。 */
function slash(value: string): string {
  return value.replace(/\\/gu, '/')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * 项目名投影：从 projectKey 取「项目名」的几种写法。
 *
 * - `D:\Program\xxx` / `/srv/xxx` → `xxx`；
 * - `git-remote:github.com/Org/Repo` → `Repo`（以及组织名 `Org`）；
 * - `git-common:<指纹>` / UUID → 没有可识别名字，返回空（宁可不筛，也不误杀）。
 *
 * 只取最后一段（仓库名）与远端组织名：祖先目录（Program、Users）不是项目名。
 */
export function projectNameAliases(projectKey: string | undefined): { aliases: string[]; tokens: string[] } {
  if (projectKey === undefined || projectKey.trim().length === 0) return { aliases: [], tokens: [] }
  const raw = projectKey.replace(PROJECT_LOCATOR_PREFIX, '').trim()
  const segments = raw.split(/[\\/]+/u).filter(segment => segment.length > 0)
  const candidates: string[] = []
  const last = segments.at(-1)
  if (last !== undefined) candidates.push(last)
  const aliases = new Set<string>()
  const tokens = new Set<string>()
  const add = (value: string): void => {
    const text = value.trim()
    if (text.length < 2 || PURE_FINGERPRINT.test(text)) return
    aliases.add(text.toLowerCase())
    const parts = text.split(/[^\p{L}\p{N}]+/u).filter(part => part.length >= 2)
    for (const part of parts) tokens.add(part.toLowerCase())
    const joined = parts.join('')
    if (joined.length >= 2) tokens.add(joined.toLowerCase())
    tokens.add(text.toLowerCase())
  }
  // 本地路径（`D:\Program\xxx`、`/srv/xxx`）只看最后一段；远端 locator（`host/org/repo`）
  // 才把第二段当组织名。否则 `D:\Program\...` 会把祖先目录 `Program` 当项目名。
  const localPath = /^(?:[a-z]:[\\/]|[\\/])/iu.test(raw)
  for (const candidate of candidates) add(candidate)
  if (!localPath && segments.length >= 2 && /[.:]/u.test(segments[0] ?? '')) {
    const org = segments[1]
    if (org !== undefined && org !== last) add(org)
  }
  return { aliases: [...aliases], tokens: [...tokens] }
}

/** 只用于「一句泛词」判定的单字虚词：不单独做切面，但计算覆盖比例时算泛词。 */
const SINGLE_STOPWORDS = new Set([
  '的', '了', '是', '在', '和', '与', '及', '就', '都', '也', '很', '被', '把', '让', '给',
  '对', '从', '到', '过', '着', '吗', '呢', '吧', '啊', '这', '那', '有', '没', '不', '我',
  '你', '他', '它', '们', '个', '会', '能', '要', '想', '说', '做', '去', '来', '上', '下',
  '中', '里', '时', '候', '样', '么', '什', '如', '何', '还', '又', '再', '更', '最', '先',
])

/**
 * 一段 CJK 文本有多大比例是泛词（停用词按最长匹配覆盖字符）。
 *
 * 用途：像「项目其它工作怎么样了」这种整段都是泛词的连续串不应该成为内容切面；
 * 而「自动召回」（召回是泛词但只占一半）保留——它仍然指向具体功能。
 */
function genericCoverage(text: string): number {
  const normalized = normalizeText(text)
  if (normalized.length === 0) return 0
  const covered = new Array<boolean>(normalized.length).fill(false)
  for (const word of CJK_STOPWORDS) {
    let from = 0
    while (from <= normalized.length - word.length) {
      const index = normalized.indexOf(word, from)
      if (index < 0) break
      for (let offset = 0; offset < word.length; offset += 1) covered[index + offset] = true
      from = index + word.length
    }
  }
  for (let index = 0; index < normalized.length; index += 1) {
    const ch = normalized[index] as string
    if (SINGLE_STOPWORDS.has(ch)) covered[index] = true
  }
  return covered.filter(Boolean).length / normalized.length
}

/** 泛词占比过高的 CJK 片段不构成内容切面（避免「其它工作怎么样了」这类伪切面）。 */
const GENERIC_COVERAGE_LIMIT = 0.6
function stripProjectNames(text: string, aliases: readonly string[]): string {
  let result = text
  for (const alias of aliases) {
    if (alias.length === 0) continue
    if (/^[\x00-\x7f]+$/u.test(alias)) {
      // 拉丁/数字别名按 ASCII 词边界剥离：`xxx版本` 里的 `xxx` 也算项目名（CJK 是边界），
      // 但不会把 `xxxversion` 拆坏。
      const pattern = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(alias)}(?=$|[^A-Za-z0-9_])`, 'giu')
      result = result.replace(pattern, '$1 ')
    } else {
      result = result.split(alias).join(' ')
    }
  }
  return result
}

function isStopword(text: string): boolean {
  return STOPWORDS.has(normalizeText(text))
}

/**
 * 切面提取。顺序：锚点（error → tool → intent → context）优先，内容切面按
 * intent → error → tool → context 取（用户意图最能代表「这一步要什么」）。
 * 总数有界（`maxFacets`），锚点最多 `maxAnchors` 个；不足时用内容补齐。
 */
export function extractRecallFacets(input: FacetExtractionInput): FacetExtraction {
  const { config } = input
  const identities = uniqueStrings([input.projectKey ?? '', input.projectRoot ?? ''])
  const names = identities.map(projectNameAliases)
  const aliases = uniqueStrings(names.flatMap(name => name.aliases))
  const projectTokens = uniqueStrings(names.flatMap(name => name.tokens))
  // 项目根与稳定身份不是路径/引号/commit 锚点。先剔除完整根，再提取根下的具体文件。
  const roots = identities.filter(value => value.includes(':') || slash(value).includes('/')).map(value =>
    slash(value).replace(/\/+$/u, ''),
  ).filter(value => value.length > 0).map(value => new RegExp(
    `(^|[^A-Za-z0-9_.-])${escapeRegExp(value)}(?=$|[^A-Za-z0-9_.-])`, 'giu',
  ))
  const parts: { text: string; source: FacetSource }[] = []
  const push = (text: string | undefined, source: FacetSource): void => {
    if (text === undefined || text.trim().length === 0) return
    let stripped = slash(text.trim())
    for (const root of roots) stripped = stripped.replace(root, '$1 ')
    if (stripped.trim().length > 0) parts.push({ text: stripped.trim(), source })
  }
  if (input.focus !== undefined) {
    push(input.focus.error, 'error')
    push(input.focus.tool, 'tool')
    push(input.focus.intent, 'intent')
    push(input.focus.context, 'context')
  }
  // `query` 是 T1 宿主装配的**聚焦兼容文本**（fulltext 精确信号 + 一句语义），不是
  // 最近 N 轮 blob；工具成功时结果里的锚点（错误码/commit/ID）只出现在这里，
  // 不并进来会让「结果里有精确锚点」的召回永远无切面可用。
  const trimmedQuery = input.query.trim()
  if (parts.length === 0) {
    push(trimmedQuery, 'query')
  } else if (trimmedQuery.length > 0 && !parts.some(part => part.text === trimmedQuery)) {
    push(trimmedQuery, 'query')
  }

  const anchors: RecallFacet[] = []
  const contents: RecallFacet[] = []
  const dropped: string[] = []
  const seen = new Set<string>()

  const acceptAnchor = (raw: string, kind: FacetKind, source: FacetSource): void => {
    const text = raw.trim()
    if (text.length < 2) return
    const key = normalizeText(text)
    if (seen.has(key) || projectTokens.includes(key)) return
    seen.add(key)
    anchors.push({ text, kind, source, anchor: true })
  }
  const acceptContent = (raw: string, source: FacetSource): void => {
    const stripped = stripProjectNames(raw, aliases)
    const text = stripped.replace(/\s+/gu, ' ').trim()
    const key = normalizeText(text)
    if (key.length === 0) return
    if (seen.has(key) || projectTokens.includes(key)) return
    if (text.length < config.minCjkLength) {
      dropped.push(raw)
      return
    }
    if (isStopword(text)) {
      dropped.push(raw)
      return
    }
    // 纯数字（含标点）不构成内容切面。
    if (!/[\p{L}]/u.test(text)) {
      dropped.push(raw)
      return
    }
    seen.add(key)
    contents.push({ text, kind: 'content', source, anchor: false })
  }

  for (const part of parts) {
    const text = part.text
    const paths = [...text.matchAll(ABSOLUTE_PATH), ...text.matchAll(RELATIVE_PATH)]
      .map(match => match[0])
      .filter(path => path.length >= 3)
    for (const path of uniqueStrings(paths)) acceptAnchor(path, 'path', part.source)
    for (const code of uniqueStrings([...text.matchAll(ERRNO_CODE)].map(match => match[0]))) {
      // 单独出现的 HTTP 状态码太容易误判，必须有状态/响应码上下文（与 t1.ts 同口径）。
      if (/^[45]\d{2}$/u.test(code) && !/(?:HTTP|status|响应码|状态码|code)[^\n]{0,12}\d{3}/iu.test(text)) continue
      acceptAnchor(code, 'error-code', part.source)
    }
    for (const version of uniqueStrings([...text.matchAll(VERSION_TOKEN)].map(match => match[0]))) {
      acceptAnchor(version, 'version', part.source)
    }
    for (const commit of uniqueStrings([...text.matchAll(COMMIT_TOKEN)].map(match => match[0]))) {
      acceptAnchor(commit, 'commit', part.source)
    }
    for (const id of uniqueStrings([
      ...[...text.matchAll(ENTITY_ID)].map(match => match[0]),
      ...[...text.matchAll(TIMELINE_ID)].map(match => match[0]),
    ])) {
      acceptAnchor(id, 'id', part.source)
    }
    for (const value of uniqueStrings(explicitQuotes(text))) acceptAnchor(value, 'quoted', part.source)
  }

  // 锚点去重：`packages/v7/src/x.ts` 与正则从中间截出的 `/v7/src/x.ts` 只保留更长的
  // 那一个（短的是同一段路径的后缀，重复计切面会把手里的名额浪费掉）。
  const distinctAnchors: RecallFacet[] = []
  for (const anchor of anchors) {
    const text = slash(normalizeText(anchor.text))
    const covered = anchors.some(other => other !== anchor && slash(normalizeText(other.text)).includes(text))
    if (!covered) distinctAnchors.push(anchor)
  }
  // 锚点只保留有界数量；顺序保持 error → tool → intent → context。
  const keptAnchors = distinctAnchors.slice(0, Math.min(config.maxAnchors, config.maxFacets))
  const anchorTexts = keptAnchors.map(anchor => slash(normalizeText(anchor.text)))
  const anchorTerms = new Set(keptAnchors.flatMap(anchor => tokenize(anchor.text)))
  const coveredByAnchor = (value: string): boolean => {
    const text = normalizeText(value)
    if (anchorTerms.has(text)) return true
    return anchorTexts.some(anchor => anchor.includes(slash(text)))
  }

  // 内容切面：每个聚焦片段先 CJK 短语，再拉丁词；重复文本（已在锚点里）跳过。
  // 工具参数（focus.tool）只贡献锚点：参数里的裸词多是文件名/flag，说明「在操作什么」
  // 而不是「要召回什么」；把它们算成内容切面会把工具调用变成噪声。错误文本（error）
  // 与用户意图（intent/context）仍然是内容切面的主要来源。
  for (const part of parts) {
    if (part.source === 'tool') continue
    const text = part.text
    for (const match of text.matchAll(CJK_RUN)) {
      if (coveredByAnchor(match[0])) continue
      // 整段都是泛词（「项目其它工作怎么样了」「别的部分」）不构成内容切面。
      if (match[0].length >= 4 && genericCoverage(match[0]) >= GENERIC_COVERAGE_LIMIT) {
        dropped.push(match[0])
        continue
      }
      acceptContent(match[0], part.source)
    }
    for (const match of text.matchAll(LATIN_WORD)) {
      const word = match[0]
      // `\p{L}` 也覆盖 CJK：CJK 片段已由 CJK_RUN 提取，混排词不重复计为拉丁内容切面。
      if (isCjkText(word)) continue
      const numeric = /^\d+$/u.test(word)
      if (numeric) continue
      if (word.length < config.minLatinLength && !(word.length === 2 && /\d/u.test(word))) {
        dropped.push(word)
        continue
      }
      // 路径/版本/错误码已经作为锚点存在时，它的片段不再单独占内容切面名额。
      if (coveredByAnchor(word)) continue
      acceptContent(word, part.source)
    }
  }

  const remaining = Math.max(0, config.maxFacets - keptAnchors.length)
  const facets = [...keptAnchors, ...contents.slice(0, remaining)]
  return {
    facets,
    projectTokens: [...new Set(projectTokens)].sort(),
    dropped: [...new Set(dropped)].slice(0, 24),
  }
}

/**
 * 严格模式的切面命中门槛：`max(3, ceil(n/2))`，但不要求超过实际切面数。
 *
 * 切面少于 `minFacets`（3）时按「缺一即可」放宽到 `n-1`（至少 1）：短错误文本常常只有
 * 2–3 个切面（错误码 + 一句错误描述），凑不满 3 个；此时要求 100% 会让 tool result 里
 * 一个顺带的 reason 字段（例如 `missing-file`）否决「精确错误码 + 错误描述」这种强匹配。
 * 放宽只作用在数量上：仍然必须至少 1 个锚点或 3 个非项目内容切面（见 assessAspects），
 * 而且项目名永远不是切面——不会退化成「项目名单独放行」。
 */
export function requiredFacetHits(facetCount: number, config: StrictRecallConfig): number {
  if (facetCount <= 0) return 0
  if (facetCount <= config.minFacets) return Math.max(1, facetCount - 1)
  return Math.min(facetCount, Math.max(config.minFacets, Math.ceil(facetCount * config.spanCoverage)))
}

function buildSearchable(candidate: CandidateSearchText): Searchable {
  const raw = slash(normalizeText([candidate.title ?? '', candidate.snippet].filter(part => part.length > 0).join(' ')))
  const tokens = new Set(tokenize(raw))
  const extra = candidate.searchText?.trim()
  if (extra !== undefined && extra.length > 0) {
    for (const token of extra.split(/\s+/u)) {
      if (token.length > 0) tokens.add(normalizeText(token))
    }
  }
  return { raw, tokens }
}

/** CJK bigram 集合（只保留 2 个 CJK 字的 token）。 */
function cjkBigrams(text: string): string[] {
  const bigrams: string[] = []
  for (const token of tokenize(text)) {
    if (token.length === 2 && /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2}$/u.test(token)) bigrams.push(token)
  }
  return bigrams
}

function isCjkText(text: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(text)
}

function isLatinWord(text: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(text) && !isCjkText(text)
}

/** 最长公共连续子串长度（只用于 facet ≤ 40 字符与 raw 原文，规模有界）。 */
function longestSharedRun(facet: readonly string[], raw: readonly string[]): number {
  let best = 0
  const previous = new Array<number>(raw.length + 1).fill(0)
  for (let i = 1; i <= facet.length; i += 1) {
    let diagonal = 0
    for (let j = 1; j <= raw.length; j += 1) {
      const saved = previous[j] ?? 0
      if (facet[i - 1] === raw[j - 1]) {
        previous[j] = diagonal + 1
        if ((previous[j] ?? 0) > best) best = previous[j] ?? 0
      } else {
        previous[j] = 0
      }
      diagonal = saved
    }
  }
  return best
}

function latinWordHit(raw: string, word: string): boolean {
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(word)}($|[^\\p{L}\\p{N}_])`, 'u')
  return pattern.test(raw)
}

function matchContent(facet: RecallFacet, searchable: Searchable, config: StrictRecallConfig): FacetMatch | undefined {
  const text = normalizeText(facet.text)
  if (text.length === 0) return undefined
  // 1) 原文整段命中（CJK 短语 / 拉丁词按词边界）。
  if (isLatinWord(text)) {
    if (latinWordHit(searchable.raw, text)) return { facet, score: 1, via: 'text' }
    if (searchable.tokens.has(text)) return { facet, score: 1, via: 'tokens' }
    return undefined
  }
  if (searchable.raw.includes(text)) return { facet, score: 1, via: 'text' }
  // 2) searchText 词袋：只认**连续 bigram 链**。
  // 不能把词袋里分散的 bigram 拼起来算命中：`连接池` 与 `泄漏` 会拼出一个假的
  // `连接泄漏`。链长 ≥2 且覆盖 facet 的 bigramRatio 才算短语实质出现。
  const bigrams = cjkBigrams(text)
  if (bigrams.length > 0) {
    let run = 0
    let best = 0
    for (const bigram of bigrams) {
      run = searchable.tokens.has(bigram) ? run + 1 : 0
      if (run > best) best = run
    }
    if (best === bigrams.length) return { facet, score: 1, via: 'tokens' }
    if (best >= 2 && best / bigrams.length >= config.bigramRatio) {
      return { facet, score: best / bigrams.length, via: 'tokens' }
    }
  }
  // 3) 长短语的连续子串兜底：共享 ≥4 个连续字（或短语长度的一半）也算命中。
  if (isCjkText(text) && text.length >= 4) {
    const shared = longestSharedRun([...text], [...searchable.raw])
    const need = Math.max(config.minSharedChars, Math.ceil(text.length / 2))
    if (shared >= need) return { facet, score: shared / text.length, via: 'text' }
  }
  return undefined
}

/** 锚点：整段原文命中，或切面的全部 token 都能在词袋里找到（路径要求 ≥2 段）。 */
function matchAnchor(facet: RecallFacet, searchable: Searchable): FacetMatch | undefined {
  const text = slash(normalizeText(facet.text))
  if (text.length < 2) return undefined
  if (searchable.raw.includes(text)) return { facet, score: 1, via: 'text' }
  const terms = [...new Set(tokenize(text))]
  if (terms.length === 0) return undefined
  if (facet.kind === 'path' && terms.length < 2) return undefined
  if (terms.every(term => searchable.tokens.has(term))) return { facet, score: 1, via: 'tokens' }
  return undefined
}

function matchFacet(
  facet: RecallFacet,
  searchable: Searchable,
  config: StrictRecallConfig,
): FacetMatch | undefined {
  return facet.anchor
    ? matchAnchor(facet, searchable)
    : matchContent(facet, searchable, config)
}

/**
 * 对单个候选做切面覆盖判定。
 *
 * `required` 由计划给出（编译时算好，重放不受当前配置影响）：通过条件是
 * `命中数 >= required` **且**（≥1 个锚点命中 **或** ≥2 个内容切面命中）。
 * 切面为空时任何候选都不通过（`no-facets`），因为「只有项目名」没有任何证据。
 */
export function assessAspects(
  facets: readonly RecallFacet[],
  candidate: CandidateSearchText,
  config: StrictRecallConfig,
  required: number,
): AspectAssessment {
  if (facets.length === 0) {
    return { passed: false, required: 0, matched: [], missing: [], anchors: 0, contents: 0, reason: 'no-facets' }
  }
  const searchable = buildSearchable(candidate)
  const matched: FacetMatch[] = []
  const missing: RecallFacet[] = []
  for (const facet of facets) {
    const found = matchFacet(facet, searchable, config)
    if (found === undefined) missing.push(facet)
    else matched.push(found)
  }
  const anchors = matched.filter(item => item.facet.anchor).length
  const contents = matched.length - anchors
  const threshold = Math.min(facets.length, Math.max(0, Math.trunc(required)))
  if (matched.length < threshold) {
    return { passed: false, required: threshold, matched, missing, anchors, contents, reason: 'below-coverage' }
  }
  if (anchors < 1 && contents < config.minContentFacets) {
    return { passed: false, required: threshold, matched, missing, anchors, contents, reason: 'no-anchor' }
  }
  return { passed: true, required: threshold, matched, missing, anchors, contents }
}

/** 审计标签：`anchor:path:plugin/v7/hooks.ts` / `content:content:连接池`。 */
export function facetLabel(facet: RecallFacet): string {
  return `${facet.anchor ? 'anchor' : 'content'}:${facet.kind}:${facet.text}`
}
