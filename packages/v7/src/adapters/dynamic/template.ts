import { MAX_ATTRIBUTE_BYTES } from '../../domain/dynamic-spec.js'
import { fail, invalid } from '../../domain/errors.js'

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

/**
 * 渲染 `{{name}}` 模板。
 * - `values` 里有的名字替换成字符串值；
 * - 没有对应 ref 的占位符原样保留（不静默丢信息，写错名字一眼可见）；
 * - ref 存在但取不到值时，调用方把空字符串放进 `values`。
 */
export function renderTemplate(template: string, values: ReadonlyMap<string, string>): string {
  // 先累计 UTF-8 大小再拼接，避免重复占位符把小模板展开成巨型字符串。
  const parts: string[] = []
  let bytes = 0
  let offset = 0
  const append = (part: string): void => {
    bytes += Buffer.byteLength(part)
    if (bytes > MAX_ATTRIBUTE_BYTES) throw fail(invalid(`模板结果超过 ${MAX_ATTRIBUTE_BYTES} 字节上限`))
    parts.push(part)
  }
  for (const match of template.matchAll(PLACEHOLDER)) {
    append(template.slice(offset, match.index))
    append(values.get(match[1]!.trim()) ?? match[0])
    offset = match.index + match[0].length
  }
  append(template.slice(offset))
  return parts.join('')
}
