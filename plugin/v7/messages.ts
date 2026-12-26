/**
 * 组合根的消息/文本工具：从 DSH 消息与工具结果里提取可检索文本，格式化工具返回值。
 *
 * 这些函数不读宿主、不查库、不保存状态；宿主形状的解析集中在 `asRecord` 与这里的
 * 提取函数，钩子层只负责把结果拼进注入消息与工具返回值。
 */
import { scanInjectionRisk } from '../../packages/v7/src/security/trust.js'
import { asRecord } from '../../packages/v7/src/adapters/dsh/host.js'
import { OmbFailure, err, type Result } from '../../packages/v7/src/domain/errors.js'
import type { RememberService } from '../../packages/v7/src/app/remember.js'
import type { UpdateService } from '../../packages/v7/src/app/update.js'

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function resultError(error: unknown): Result<never> {
  if (error instanceof OmbFailure) return err(error.error)
  return err({ code: 'internal', message: messageOf(error) })
}

/** billion-context 原生清单、代理别名及旧 DSH 适配层：压缩/解压不是新证据。 */
const CONTEXT_TOOLS = /^(?:(?:bili_)?(?:compress|decompress|search_context|absorb)|acp_(?:cache|delegate(?:_cancel|_wait)?|read_original_image|restore|retire|retrieve|rewrite|rule|status|summary))$/u
export function contextTool(name: unknown): boolean {
  return typeof name === 'string' && CONTEXT_TOOLS.test(name)
}

/** 兼容传递完整历史而非本步 inbox 的宿主；只观察有界尾窗，不反查压缩存档。 */
export function inboxTail(messages: unknown): unknown[] {
  return Array.isArray(messages) ? messages.slice(-64) : []
}

export function contextReplay(text: string, message?: Record<string, unknown>): boolean {
  if ([message?.['id'], message?.['msgId'], message?.['messageId']]
    .some(id => typeof id === 'string' && /^acp_(?:summary|retrieved|turn_sep)_/u.test(id))) return true
  return /^(?:\[Compressed conversation section\]|<acp_(?:summary|retrieved)(?:[ _>]|$)|\[ACP(?:\]|[ :])|This is an automatically generated checkpoint condensing an earlier span of the conversation)/iu.test(text.trimStart())
}

export function lastUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - 64); index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const source = typeof message['source'] === 'object' && message['source'] !== null ? message['source'] as Record<string, unknown> : undefined
    const kind = source?.['kind']
    // 只认真实用户消息：plugin:*（OMB 自己的 T1 注入）、tool、subagent-settled 都不是用户原话，
    // 否则检索/注入文本会反过来触发记忆检查点，形成自激。
    if (kind !== undefined ? kind !== 'user' : message['role'] !== 'user') continue
    const text = visibleText(message['content'])
    if (contextReplay(text, message)) return undefined
    if (text.trim().length > 0) return text.trim()
  }
  return undefined
}

export function lastToolText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - 64); index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const source = typeof message['source'] === 'object' && message['source'] !== null ? message['source'] as Record<string, unknown> : undefined
    if (source?.['kind'] !== 'tool' && message['role'] !== 'tool') continue
    // 最新工具是 OMB 时不回退到更早的工具；兼容缺少工具名的宿主回显。
    if ([source?.['name'], source?.['toolName'], message['name'], message['toolName']]
      .some(name => contextTool(name) || (typeof name === 'string' && name.startsWith('omb_')))) return undefined
    const text = visibleText(message['content']).trim()
    if (contextReplay(text, message)) return undefined
    if (/^(?:\[OMB |已(?:写入|更新) (?:memory|chain|state) |命中 \d+ 条（trace |无强相关记忆)/u.test(text)) return undefined
    if (text) return text
  }
  return undefined
}

/** 取最近 N 条非空消息文本；用于 T1 查询的“最近几轮”，而不是只看最后一条。 */
export function lastRoundsText(messages: unknown, rounds: number): string | undefined {
  if (!Array.isArray(messages) || rounds <= 0) return undefined
  const texts: string[] = []
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - 64) && texts.length < rounds; index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const source = asRecord(message['source'])
    if ([source?.['name'], source?.['toolName'], message['name'], message['toolName']].some(contextTool)) continue
    const text = visibleText(message['content'])
    if (contextReplay(text, message)) continue
    if (text.trim().length > 0) texts.push(text.trim())
  }
  return texts.length === 0 ? undefined : texts.reverse().join('\n')
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs)
    timer.unref?.()
    promise.then(value => {
      clearTimeout(timer)
      resolve(value)
    }).catch(() => {
      clearTimeout(timer)
      resolve(undefined)
    })
  })
}

/** 建议来自库中的其它实体，不能借成功回执注入多行指令或凭据。 */
function suggestion(text: string): string {
  const value = text.slice(0, 512).replace(/\s+/gu, ' ').trim()
  if (scanInjectionRisk(value).risk === 'high') return '[已隔离]'
  const chars = Array.from(value)
  return chars.length > 64 ? `${chars.slice(0, 63).join('')}…` : value
}

export function formatWrite(result: Awaited<ReturnType<RememberService['remember']>>): string {
  if (!result.ok) return ''
  const written = result.value
  const reused = written.deduped === 'content'
    ? '；内容相同，已复用原实体并并入新证据'
    : written.deduped === 'command'
      ? '；同一调用重试，已返回首次写入结果'
      : ''
  const lines = [`已写入 ${written.entity.kind} ${written.entity.id}（revision ${written.entity.revision}，嵌入 ${written.embedding}${reused}）`]
  if (written.suggestionsUnavailable) lines.push('相似建议暂不可用，写入已提交，无需重试。')
  if (written.similarAttributes.length > 0) {
    lines.push(`相似属性：${written.similarAttributes.slice(0, 8).map(item => `${suggestion(item.name)}(${item.usageCount})`).join('、')}`)
  }
  if (written.similarEntities.length > 0) {
    lines.push(`相似记忆：${written.similarEntities.slice(0, 5).map(item => `${suggestion(item.title ?? item.id)}(${item.id})`).join('；')}`)
  }
  if (written.archivedMatches.length > 0) {
    lines.push(`已归档冲突：${written.archivedMatches.slice(0, 3).map(item => `${suggestion(item.title ?? item.id)}(${item.id})`).join('；')}`)
  }
  return lines.join('\n')
}

const PATCH_REPLAY_NOTE = '；同一调用重试，已返回首次更新结果'

export function formatPatch(result: Awaited<ReturnType<UpdateService['update']>>): string {
  if (!result.ok) return ''
  const patched = result.value
  return `已更新 ${patched.entity.kind} ${patched.entity.id}（revision ${patched.entity.revision}）` +
    (patched.history === undefined ? '' : `；历史 ${patched.history.id}`) +
    (patched.deduped === 'command' ? PATCH_REPLAY_NOTE : '')
}

/** 只认首行的实际写入；更新回放、相似建议、历史 ID 和成员引用不产生新写入证据。 */
export function memoryWriteReceipt(result: unknown, args: unknown): { id: string; text: string } | undefined {
  const [firstLine = ''] = toolResultText(result).split('\n', 1)
  if (firstLine.endsWith(PATCH_REPLAY_NOTE)) return undefined
  const id = /^已(?:写入|更新) (?:memory|state|chain) ((?:mem|st|ch|chn|grp)_[0-9a-f-]{36})（revision \d+/u.exec(firstLine)?.[1]
  if (!id) return undefined
  const input = asRecord(args)
  const attrs = asRecord(input?.['attrs'])
  const parts = [input?.['title'], input?.['status'], input?.['time']]
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (['group', 'tags', '标签', 'tag'].includes(key) || value === null || value === undefined || asRecord(value)?.['$dynamic']) continue
    parts.push(typeof value === 'string' ? value : eventText(value))
  }
  return { id, text: parts.filter(part => typeof part === 'string').join('\n') }
}

/** 从 DSH content block 数组提取可检索文本；图片等非文本块跳过。 */
export function contentText(value: unknown): string {
  // 部分宿主使用 {content: string} 传递工具结果。迭代读取，避免深递归和整个归档的拼接。
  const stack: unknown[] = [value]
  const parts: string[] = []
  let remaining = 16_384
  for (let n = 0; n <= 128 && stack.length && remaining > 0; n++) {
    const block = stack.pop()
    if (Array.isArray(block)) {
      for (let i = Math.min(block.length, 128 - n) - 1; i >= 0; i--) stack.push(block[i])
      continue
    }
    const record = asRecord(block)
    const text = typeof block === 'string' ? block : record?.['text'] ?? record?.['content']
    if (typeof text !== 'string' || !text || record?.['type'] === 'reasoning') continue
    const part = text.slice(0, remaining)
    parts.push(part)
    remaining -= part.length + 1
  }
  return parts.join('\n')
}

/**
 * 模型可见的正文：只取 `text`/`output_text` 块。
 *
 * `assistant/message` 的 content 同时包含 `reasoning`（思维链）与可见回答；检查点只能
 * 观察后者。把推理当助手结论会高频命中“根因/结论/版本”等词，制造大量低价值提醒。
 * 不认识的新块类型也跳过，宁可漏记一次，也不把内部推理写进长期记忆提醒。
 */
export function visibleText(value: unknown): string {
  // 只读可见文本，且不先对压缩回放的百万块 map/join 再截断。
  const parts: string[] = []
  let remaining = 16_384
  const blocks = Array.isArray(value) ? value : [value]
  for (let i = 0; i < Math.min(128, blocks.length) && remaining > 0; i++) {
    const block: unknown = blocks[i]
    const record = asRecord(block)
    const type = record?.['type']
    if (type !== undefined && type !== 'text' && type !== 'output_text') continue
    const text = typeof block === 'string' ? block : record?.['text']
    if (typeof text !== 'string' || !text) continue
    const piece = text.slice(0, remaining)
    parts.push(piece)
    remaining -= piece.length + 1
  }
  return parts.join('\n')
}

export function toolResultText(result: unknown): string {
  const record = asRecord(result)
  if (record === undefined) return ''
  const parts = [contentText(record['content']), contentText(record['value'])]
  const error = asRecord(record['error'])
  if (error !== undefined) {
    parts.push([error['name'], error['code'], error['reason']]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' '))
  }
  return parts.filter(part => part.length > 0).join('\n')
}

/** 事件载荷的可检索文本：字符串原样，对象尽力 JSON 序列化（失败按空串）。 */
export function eventText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}
