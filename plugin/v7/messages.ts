/**
 * 组合根的消息/文本工具：从 DSH 消息与工具结果里提取可检索文本，格式化工具返回值。
 *
 * 这些函数不读宿主、不查库、不保存状态；宿主形状的解析集中在 `asRecord` 与这里的
 * 提取函数，钩子层只负责把结果拼进注入消息与工具返回值。
 */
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

export function lastUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const source = typeof message['source'] === 'object' && message['source'] !== null ? message['source'] as Record<string, unknown> : undefined
    const kind = source?.['kind']
    // 只认真实用户消息：plugin:*（OMB 自己的 T1 注入）、tool、subagent-settled 都不是用户原话，
    // 否则检索/注入文本会反过来触发记忆检查点，形成自激。
    if (kind !== undefined ? kind !== 'user' : message['role'] !== 'user') continue
    const text = visibleText(message['content'])
    if (text.trim().length > 0) return text.trim()
  }
  return undefined
}

export function lastToolText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const source = typeof message['source'] === 'object' && message['source'] !== null ? message['source'] as Record<string, unknown> : undefined
    if (source?.['kind'] !== 'tool' && message['role'] !== 'tool') continue
    // 最新工具是 OMB 时不回退到更早的工具；兼容缺少工具名的宿主回显。
    if ([source?.['name'], source?.['toolName'], message['name'], message['toolName']]
      .some(name => typeof name === 'string' && name.startsWith('omb_'))) return undefined
    const text = visibleText(message['content']).trim()
    if (/^(?:\[OMB |已(?:写入|更新) (?:memory|chain|state) |命中 \d+ 条（trace |无强相关记忆)/u.test(text)) return undefined
    if (text) return text
  }
  return undefined
}

/** 取最近 N 条非空消息文本；用于 T1 查询的“最近几轮”，而不是只看最后一条。 */
export function lastRoundsText(messages: unknown, rounds: number): string | undefined {
  if (!Array.isArray(messages) || rounds <= 0) return undefined
  const texts: string[] = []
  for (let index = messages.length - 1; index >= 0 && texts.length < rounds; index -= 1) {
    const message = typeof messages[index] === 'object' && messages[index] !== null ? messages[index] as Record<string, unknown> : undefined
    if (message === undefined) continue
    const content = message['content']
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(block => {
            if (typeof block === 'string') return block
            const record = typeof block === 'object' && block !== null ? block as Record<string, unknown> : undefined
            return typeof record?.['text'] === 'string' ? record['text'] as string : ''
          }).filter(Boolean).join('\n')
        : ''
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
    lines.push(`相似属性：${written.similarAttributes.slice(0, 8).map(item => `${item.name}(${item.usageCount})`).join('、')}`)
  }
  if (written.similarEntities.length > 0) {
    lines.push(`相似记忆：${written.similarEntities.slice(0, 5).map(item => `${item.title ?? item.id}(${item.id})`).join('；')}`)
  }
  if (written.archivedMatches.length > 0) {
    lines.push(`已归档冲突：${written.archivedMatches.slice(0, 3).map(item => `${item.title ?? item.id}(${item.id})`).join('；')}`)
  }
  return lines.join('\n')
}

export function formatPatch(result: Awaited<ReturnType<UpdateService['update']>>): string {
  if (!result.ok) return ''
  const patched = result.value
  return `已更新 ${patched.entity.kind} ${patched.entity.id}（revision ${patched.entity.revision}）` +
    (patched.history === undefined ? '' : `；历史 ${patched.history.id}`)
}

/** 只接收格式化成功回执的首个实体。相似建议、历史 ID、分组成员和表达式不是写入正文。 */
export function memoryWriteReceipt(result: unknown, args: unknown): { id: string; text: string } | undefined {
  const id = /^已(?:写入|更新) (?:memory|state|chain) ((?:mem|st|ch|chn|grp)_[0-9a-f-]{36})（revision \d+/u.exec(toolResultText(result))?.[1]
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
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).filter(part => part.length > 0).join('\n')
  const record = asRecord(value)
  if (record === undefined) return ''
  if (typeof record['text'] === 'string') return record['text']
  if (typeof record['content'] === 'string') return record['content']
  return ''
}

/**
 * 模型可见的正文：只取 `text`/`output_text` 块。
 *
 * `assistant/message` 的 content 同时包含 `reasoning`（思维链）与可见回答；检查点只能
 * 观察后者。把推理当助手结论会高频命中“根因/结论/版本”等词，制造大量低价值提醒。
 * 不认识的新块类型也跳过，宁可漏记一次，也不把内部推理写进长期记忆提醒。
 */
export function visibleText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(visibleText).filter(part => part.length > 0).join('\n')
  const record = asRecord(value)
  if (record === undefined) return ''
  const type = record['type']
  if (type === 'text' || type === 'output_text') {
    return typeof record['text'] === 'string' ? record['text'] : ''
  }
  // 旧宿主/测试可能传裸 { text } 块（没有 type）；这里仍视为可见文本。
  if (type === undefined && typeof record['text'] === 'string') return record['text']
  return ''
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
