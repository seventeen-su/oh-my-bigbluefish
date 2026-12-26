import { describe, expect, it } from 'vitest'
import { lastToolText, lastUserText, memoryWriteReceipt, visibleText } from '../../../plugin/v7/messages.js'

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

  it('没有来源时仍按角色区分用户与工具，OMB 回显不回退到旧错误', () => {
    const messages = [{ role: 'user', content: '开始' }, { role: 'tool', content: 'EACCES' },
      { role: 'tool', name: 'omb_recall', content: 'ENOENT' }]
    expect(lastUserText(messages)).toBe('开始')
    expect(lastToolText(messages)).toBeUndefined()
    expect(lastToolText([{ role: 'tool', content: '命中 3 条（trace trc_2）' }])).toBeUndefined()
    expect(lastToolText([{ role: 'tool', content: [{ type: 'reasoning', text: 'ENOENT' }] }])).toBeUndefined()
  })

  it('实际写入的链才进入冷却，建议、标签、动态代码和成员引用都不销账', () => {
    const id = 'ch_0123abcd-4567-4123-8123-123456abcdef'
    const ref = 'mem_0123abcd-4567-4123-8123-123456abcdef'
    const content = `已写入 chain ${id}（revision 1，嵌入 queued）\n相似记忆：根因是缓存错误(${ref})`
    const args = { title: '构建记录', group: [ref], attrs: { tags: ['测试'], eval: { $dynamic: { source: '失败' } }, body: '完成' } }
    expect(memoryWriteReceipt({ content }, args)).toEqual({ id, text: '构建记录\n完成' })
    expect(memoryWriteReceipt({ content: `写入失败\n${content}` }, args)).toBeUndefined()
  })

  it('更新重试回包保留首次修订和历史，但不是新的写入证据', () => {
    const id = 'st_0123abcd-4567-4123-8123-123456abcdef'
    const content = `已更新 state ${id}（revision 2）；历史 stv_0123abcd-4567-4123-8123-123456abcdef`
    const args = { status: 'completed' }
    expect(memoryWriteReceipt({ content }, args)).toEqual({ id, text: 'completed' })
    expect(memoryWriteReceipt({ content: `${content}；同一调用重试，已返回首次更新结果` }, args)).toBeUndefined()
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
