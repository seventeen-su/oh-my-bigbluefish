import type { JsonValue } from './json.js'

/**
 * 思维链的结构契约：链成员、画像绑定与多属性 Sheet。
 *
 * 关键边界：
 * - `group` 是**嵌套/包含**关系（chain_member），不是动态引用；嵌套允许环，由遍历端用
 *   visited + 深度上限截断，永不参与引用计算。
 * - `reference`/`link` 是另一套关系；引用必须靠解析栈检测环，嵌套不建立依赖边。
 * - 画像链是 `chain` 的一种显式元数据（chainRole=profile），不是新的实体 kind，也不靠
 *   标签/看板旁路存储。链本身可以初始为空（没有成员、没有正文）。
 */

export const PROFILE_CHAIN_ROLE = 'profile' as const
export const MAX_CHAIN_MEMBERS = 64
/** 嵌套链递归遍历的硬上限。环由 visited 截断，深度只是防脏数据的第二道闸。 */
export const MAX_CHAIN_DEPTH = 8

export type ProfileOwner = 'user' | 'workspace'

export interface ProfileBinding {
  readonly owner: ProfileOwner
  readonly key: string
}

export interface ChainSheet {
  readonly name: string
  readonly preview: string
}

/** 画像链元数据保留名；除这些之外的 chain 属性都可视为 Sheet。 */
const CHAIN_META_ATTRIBUTES: ReadonlySet<string> = new Set([
  'id',
  'scope',
  'title',
  'group',
  'chainRole',
  'profileOwner',
  'profileKey',
  'summary',
])

function staticString(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length === 0 ? undefined : text
}

/** 从属性表/写入 attrs 读取画像绑定；缺少 role 或字段非法时返回 undefined。 */
export function profileBindingOf(attrs: Readonly<Record<string, unknown>>): ProfileBinding | undefined {
  if (staticString(attrs['chainRole']) !== PROFILE_CHAIN_ROLE) return undefined
  const owner = staticString(attrs['profileOwner'])
  if (owner !== 'user' && owner !== 'workspace') return undefined
  const key = staticString(attrs['profileKey'])
  return key === undefined ? undefined : { owner, key }
}

/** 是否是画像链（只看显式 role，不从 tags/标题猜）。 */
export function isProfileChainAttrs(attrs: Readonly<Record<string, unknown>>): boolean {
  return staticString(attrs['chainRole']) === PROFILE_CHAIN_ROLE
}

/** 画像/偏好外，chain 的其它属性就是 Sheet；每个 Sheet 只给短预览，不注入全文。 */
export function chainSheetsOf(attrs: Readonly<Record<string, JsonValue>>, limit = 6): ChainSheet[] {
  const sheets: ChainSheet[] = []
  for (const [name, value] of Object.entries(attrs)) {
    if (sheets.length >= limit) break
    if (CHAIN_META_ATTRIBUTES.has(name)) continue
    const preview = previewOf(value)
    if (preview.length === 0) continue
    sheets.push({ name, preview })
  }
  return sheets
}

/** 画像链的一段摘要：优先 `summary`，其次 `body`，最后第一个 Sheet。 */
export function chainSummaryOf(attrs: Readonly<Record<string, JsonValue>>): string | undefined {
  const summary = staticString(attrs['summary'])
  if (summary !== undefined) return clip(summary, 240)
  const body = staticString(attrs['body'])
  if (body !== undefined) return clip(body, 240)
  return chainSheetsOf(attrs, 1)[0]?.preview
}

function previewOf(value: JsonValue): string {
  if (typeof value === 'string') return clip(value.replace(/\s+/g, ' ').trim(), 120)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return ''
  const text = JSON.stringify(value)
  return text === undefined ? '' : clip(text, 120)
}

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value
  let end = limit
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${value.slice(0, end)}…`
}
