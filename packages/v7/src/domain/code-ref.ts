export interface CodeRef {
  readonly entityId: string
  readonly attr?: string
}

/**
 * 预扫描动态代码里的 `ctx.ref("entityId", "attr")` / `ref("entityId")` 字面量调用。
 *
 * 为什么需要掩码：代码里的字符串/注释也可能出现 `ref("mem_x")`，直接正则会产生假依赖边；
 * 假 id 还会让 reference 外键失败，把一次正常写入变成 500。这里保留原始下标，只把
 * 注释/字符串内容替换成空格，正则只在“仍然可能是代码”的位置命中。
 *
 * 变量参数（`ctx.ref(id)`）无法静态得知目标，扫描器不猜；沙箱运行时会明确报
 * “未预加载”，不会静默读到空值。
 */
export function scanCodeRefs(source: string): CodeRef[] {
  const masked = maskNonCode(source)
  const pattern = /(?:\bctx\s*\.\s*ref|\bref)\s*\(/g
  const refs: CodeRef[] = []
  const seen = new Set<string>()
  for (;;) {
    const match = pattern.exec(masked)
    if (match === null) break
    const parsed = readCallArguments(source, pattern.lastIndex)
    if (parsed === undefined) continue
    const key = `${parsed.entityId}\u0000${parsed.attr ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(parsed)
  }
  return refs
}

/** 将注释与字符串字面量抹成空格；换行保留，保证下标与原文一致。 */
export function maskNonCode(source: string): string {
  const chars = source.split('')
  let index = 0
  const blank = (from: number, to: number): void => {
    for (let at = from; at < to; at += 1) {
      if (chars[at] !== '\n' && chars[at] !== '\r') chars[at] = ' '
    }
  }
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index + 2)
      const stop = end < 0 ? source.length : end
      blank(index, stop)
      index = stop
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end < 0 ? source.length : end + 2
      blank(index, stop)
      index = stop
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char
      let at = index + 1
      while (at < source.length) {
        if (source[at] === '\\') {
          at += 2
          continue
        }
        if (source[at] === quote) {
          at += 1
          break
        }
        at += 1
      }
      blank(index, at)
      index = at
      continue
    }
    index += 1
  }
  return chars.join('')
}

function readCallArguments(source: string, start: number): CodeRef | undefined {
  let index = skipWhitespace(source, start)
  const firstQuote = source[index]
  if (firstQuote !== '"' && firstQuote !== "'") return undefined
  const first = readStringLiteral(source, index)
  if (first === undefined) return undefined
  index = skipWhitespace(source, first.end)
  if (source[index] === ')') return { entityId: first.value }
  if (source[index] !== ',') return undefined
  index = skipWhitespace(source, index + 1)
  const secondQuote = source[index]
  if (secondQuote === '"' || secondQuote === "'") {
    const second = readStringLiteral(source, index)
    if (second === undefined) return undefined
    index = skipWhitespace(source, second.end)
    if (source[index] !== ')') return undefined
    return { entityId: first.value, attr: second.value }
  }
  return undefined
}

function skipWhitespace(source: string, start: number): number {
  let index = start
  while (index < source.length && /\s/.test(source[index] as string)) index += 1
  return index
}

function readStringLiteral(source: string, start: number): { value: string; end: number } | undefined {
  const quote = source[start]
  let index = start + 1
  let value = ''
  while (index < source.length) {
    const char = source[index] as string
    if (char === '\\') {
      const escaped = source[index + 1]
      if (escaped === undefined) return undefined
      if (escaped === 'n') value += '\n'
      else if (escaped === 't') value += '\t'
      else if (escaped === 'r') value += '\r'
      else value += escaped
      index += 2
      continue
    }
    if (char === quote) return { value, end: index + 1 }
    value += char
    index += 1
  }
  return undefined
}
