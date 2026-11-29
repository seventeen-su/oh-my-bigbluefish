import { describe, expect, it } from 'vitest'
import { lastUserText, visibleText } from '../../../plugin/v7/messages.js'

describe('消息可见正文提取', () => {
  it('assistant content 只取 text/output_text，不把 reasoning 当可见正文', () => {
    expect(visibleText([
      { type: 'reasoning', text: '根因是缓存失效，版本 7.4.17' },
      { type: 'text', text: '可见回答：已修复。' },
      { type: 'output_text', text: '补充证据。' },
    ])).toBe('可见回答：已修复。\n补充证据。')
  })

  it('未识别的块类型跳过，不递归读取任意 text 字段', () => {
    expect(visibleText([
      { type: 'tool-call', name: 'omb_recall', text: '工具参数里的文本' },
      { type: 'mystery', text: '未知块' },
      { type: 'text', text: '正常' },
    ])).toBe('正常')
  })

  it('兼容旧宿主的裸 text 块与字符串', () => {
    expect(visibleText('纯字符串')).toBe('纯字符串')
    expect(visibleText([{ text: '裸块' }])).toBe('裸块')
  })

  it('lastUserText 只认真实用户消息，跳过 OMB 注入与子代理结算', () => {
    expect(lastUserText([
      { source: { kind: 'user' }, content: [{ type: 'text', text: '真实用户' }] },
      { source: { kind: 'plugin:oh-my-bigbluefish/v7' }, content: [{ type: 'text', text: 'OMB 注入' }] },
      { source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: '子代理结算' }] },
    ])).toBe('真实用户')
    expect(lastUserText([
      { source: { kind: 'plugin:oh-my-bigbluefish/v7' }, content: [{ type: 'text', text: '只有 OMB 注入' }] },
    ])).toBeUndefined()
  })
})
