/**
 * 中文 bigram 预切 + 英文/数字词。
 *
 * 写入时把同一份 token 存进 search_text，检索时用同样的规则生成查询词；
 * 这样 PostgreSQL 的 `simple` 全文配置不需要中文分词器。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** 请求查阅现有记忆是触发条件，不是所查事实。保留后面的实际主题。 */
const MEMORY_REQUEST = /^(?:\s*\d{1,2}[.、)]\s*)?(?:请|帮我)?(?:根据|结合|参考|基于|查阅|查找|查询|回顾)(?:现有|已有|之前的|过去的|保存的|历史|项目|长期)?(?:数据[与和、])?记忆(?!体|力|卡|模块|功能|系统|机制|提醒|插件|库)[，,：:\s]*/u

export function memoryRequestTopic(text: string): string | undefined {
  const prefix = MEMORY_REQUEST.exec(text)
  return prefix ? text.slice(prefix[0].length).trim() : undefined
}

export function normalizeText(input: string): string {
  return input.normalize('NFKC').trim().toLowerCase()
}

/** 把一段文本切成：CJK 单字 + 相邻 bigram + 非 CJK 词。 */
export function tokenize(input: string, maxTokens = 512): string[] {
  const text = normalizeText(input)
  if (text.length === 0) return []
  const tokens = new Set<string>()
  let start = -1
  const flushLatin = (end: number): void => {
    if (start < 0) return
    tokens.add(text.slice(start, end))
    start = -1
  }
  // 当场按首次出现去重；只在完整词边界停下，不为截断后的正文分配临时数组。
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (CJK.test(ch)) {
      flushLatin(i)
      if (tokens.size >= maxTokens && tokens.size > 0) break
      tokens.add(ch)
      if (tokens.size >= maxTokens) break
      const next = text[i + 1]
      if (next !== undefined && CJK.test(next)) tokens.add(ch + next)
    } else if (/[\p{L}\p{N}]/u.test(ch)) {
      if (start < 0) start = i
    } else {
      flushLatin(i)
    }
    if (tokens.size && tokens.size >= maxTokens) break
  }
  flushLatin(text.length)
  return [...tokens]
}

export function searchText(input: string, maxTokens = 2048): string {
  return tokenize(input, maxTokens).join(' ')
}

/** 粗略 token 估算：中文按 1.5 字/token，英文按 4 字符/token。 */
export function estimateTokens(input: string): number {
  if (input.length === 0) return 0
  let cjk = 0
  for (const ch of input) if (CJK.test(ch)) cjk += 1
  const other = Math.max(0, input.length - cjk)
  return Math.ceil(cjk / 1.5 + other / 4)
}

/** 从文本中抽取路径/标识符/错误码，供 T1 触发查询。 */
export function extractQuerySignals(input: string): {
  paths: string[]
  identifiers: string[]
  errorCodes: string[]
} {
  const paths = [...input.matchAll(/(?:[A-Za-z]:\\[^\s"'`]+|\/(?:[\w.-]+\/)+[\w.-]+)/g)]
    .map(match => match[0])
    .slice(0, 12)
  const identifiers = [...input.matchAll(/\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b/g)]
    .map(match => match[0])
    .filter(value => !/^(the|and|for|with|this|that|from|into)$/i.test(value))
    .slice(0, 24)
  const errorCodes = [...input.matchAll(/\b(?:E[A-Z0-9_]{3,}|[A-Z]+_[A-Z0-9_]{3,}|[45]\d{2})\b/g)]
    .map(match => match[0])
    .slice(0, 12)
  return { paths, identifiers, errorCodes }
}
