import { describe, expect, it } from 'vitest'
import {
  assistantSignalAlreadyWritten,
  detectAssistantSignals,
  detectDurableSignals,
  writtenSignalMatches,
} from '../../../packages/v7/src/domain/memory-signal.js'
import type { CheckpointEventInput } from '../../../packages/v7/src/ports/checkpoints.js'
import { CHECKPOINT_BUDGET_CHARS, scheduleCheckpoints } from '../../../plugin/v7/checkpoint-policy.js'
import { MemoryCheckpointLedger } from '../../../plugin/v7/memory-check.js'

class Journal {
  state: unknown
  readonly events: CheckpointEventInput[] = []
  async load() { return structuredClone(this.state) }
  async save(_id: string, state: unknown, events: readonly CheckpointEventInput[]) {
    this.state = structuredClone(state)
    this.events.push(...events)
  }
}

const start = { turn: 1, step: 1 }
const next = { turn: 1, step: 2 }

describe('检查点：事实与计划的边界', () => {
  it.each([
    '我会先用当前版本做对照，找出哪些机制会漏掉证据、制造误关联或反复打断模型，再决定用什么算法。',
    '接下来核对旧版本 1.2.3，再排查哪些入口未覆盖。',
    '如果测试失败，我会记录未决问题。', '先找出会导致测试失败的分支，再补测试。',
    '准备排查漏掉回执的原因。', '测试通过后再发布。', '为什么构建失败？',
    '需要用 omb_remember 写结论、证据与未决问题。', '未决问题：暂时没有。',
    'I will check whether the regression caused by this change is real.',
  ])('不把计划、假设和自我提醒记成证据：%s', text => {
    expect(detectAssistantSignals(text)).toEqual([])
  })

  it.each([
    ['我先检查日志，实际测试失败。', '实际测试失败'],
    ['已定位到缓存过期，接下来排查回归。', '已定位到缓存过期'],
    ['我会先修复缓存，另一个问题尚未确认。', '另一个问题尚未确认'],
    ['我先核对测试，缓存重试仍然构建失败。', '缓存重试仍然构建失败'],
    ['版本 2.1.0 仍未部署。', '版本 2.1.0 仍未部署'],
    ['数据导入验证未通过。', '数据导入验证未通过'],
    ['我先核对版本，旧节点已确认部署失败。', '旧节点已确认部署失败'],
  ])('保留独立结果，不把计划一起摘录：%s', (text, asserted) => {
    expect(detectAssistantSignals(text).map(item => item.text)).toEqual([asserted])
  })

  it('简短反证不被前三句摘要挤掉', () => {
    const items = detectAssistantSignals('第一阶段完成。第二阶段完成。第三阶段完成。构建失败。')
    expect(items[0]).toMatchObject({ kind: 'project-state', text: '构建失败' })
    expect(items).toHaveLength(3)
  })

  it('用户查状态和临时请求不触发，后置更正与边界不被前三句挤掉', () => {
    for (const text of ['请查看我的项目配置', '帮我在本机检查项目版本', '这次我希望输出表格']) {
      expect(detectDurableSignals(text)).toEqual([])
    }
    const items = detectDurableSignals('仓库用 pnpm；项目版本是 1.2.3；端口是 8080；禁止写实际环境；更正：端口是 8081')
    expect(items.map(item => item.kind)).toEqual(['correction', 'constraint', 'fact'])
  })

  it('助手提议只允许相邻用户消息确认，不跨过其他用户问题或压缩', () => {
    for (const split of ['user', 'compaction']) {
      const ledger = new MemoryCheckpointLedger()
      ledger.observeAssistantMessage('s', '建议先改命令，再补对应测试。', start)
      if (split === 'user') ledger.observeUserMessage('s', '还要多久？', next)
      else ledger.observeCompaction('s', 'compaction/start', 'cycle', next)
      ledger.observeUserMessage('s', '好', { turn: 2, step: 1 })
      expect(ledger.render('s')).not.toContain('确认上一条助手方案')
    }
  })

  it('模板复述折叠，不合并反证、不同版本或用户纠正', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage('s', '本轮版本 `2.3.0` 已发布。', start)
    expect(ledger.render('s', start)).toContain('助手自述')
    ledger.observeAssistantMessage('s', '再次：版本 **2.3.0** 已发布。', next)
    expect(ledger.render('s', next)).toBe('')
    ledger.observeAssistantMessage('s', '版本 2.3.0 未发布。版本 2.3.1 已发布。', next)
    ledger.observeUserMessage('s', '更正：版本 2.3.0 未发布。', next)
    const text = ledger.render('s', next)
    expect(text).toContain('纠正/更正')
    expect(text).toContain('助手自述·项目状态/证据：版本 2.3.0 未发布')
    expect(text).toContain('版本 2.3.1 已发布')
    expect(ledger.render('s', next)).toBe('')
  })

  it('不以长前缀去重；超长输入只在受限窗口内检查近期写入', () => {
    const prefix = `根因是${'缓存'.repeat(130)}`
    const samePrefix = detectAssistantSignals(`${prefix}/api/one。${prefix}/api/two。`)
    expect(samePrefix.map(item => item.text.slice(-8))).toEqual(['/api/one', '/api/two'])
    let comparisons = 0
    const noise = Array.from({ length: 50_000 }, (_, i) => `第一阶段完成，报告 ${i}。`).join('')
    const result = detectAssistantSignals(`${noise}实际验证未通过。`, 3, signal => {
      comparisons += 1
      return signal.kind === 'stage'
    })
    expect(comparisons).toBeLessThanOrEqual(16)
    expect(result[0]?.text).toContain('未通过')
  })
})

describe('检查点：边际预算与逐项回执', () => {
  it('等价值优先新鲜及短项，覆盖后优先新主题，相似项仍可补位', () => {
    const item = (text: string, step = 3) => ({ text, kind: 'finding', source: 'assistant', strength: 'strong', renders: 0, step } as const)
    const first = item('根因是缓存过期')
    const similar = item('根因是缓存失效')
    const recent = item('根因是租约换代')
    const stale = item('根因是旧端口', 1)
    const long = item('根因是缓存过期导致重复加载')
    expect(scheduleCheckpoints([stale, first], { step: 12 }, '').selected[0]).toBe(first)
    expect(scheduleCheckpoints([long, first], { step: 3 }, '').selected[0]).toBe(first)
    const result = scheduleCheckpoints([first, similar, recent], { step: 3 }, '')
    expect(result.selected).toEqual([first, recent, similar])
  })

  it('过载时保住用户纠正，首次和恢复后均只给完整展示项记 shown，最多一次', async () => {
    const journal = new Journal()
    const ledger = new MemoryCheckpointLedger({ journal })
    const full = '边界'.repeat(60)
    ledger.observeUserMessage('s', `更正：端口为 8181，${full}`, start)
    for (let i = 0; i < 5; i += 1) {
      ledger.observeAssistantMessage('s', `已定位到 ${i} 号缓存失效，${full}`, start)
    }
    for (let i = 0; i < 4; i += 1) ledger.observeTaskCompleted('s', { taskId: `job-${i}`, text: `导入 ${i} ${full}` }, start)
    const rendered = await ledger.renderAsync('s', start)
    await ledger.flush()
    expect(rendered.length).toBeLessThanOrEqual(CHECKPOINT_BUDGET_CHARS)
    expect(rendered).toContain('端口为 8181')
    expect(rendered.match(/工作区约定/gu)?.length ?? 0).toBeLessThanOrEqual(1)
    const shown = () => journal.events.filter(event => event.event === 'shown')
    expect(shown().length).toBeLessThan(8)
    for (const event of shown()) expect(rendered).toContain(event.excerpt)
    const restored = new MemoryCheckpointLedger({ journal })
    for (let step = 2; step <= 5; step += 1) {
      const offset = shown().length
      const text = await restored.renderAsync('s', { turn: 1, step })
      await restored.flush()
      expect(text.length).toBeLessThanOrEqual(CHECKPOINT_BUDGET_CHARS)
      for (const event of shown().slice(offset)) expect(text).toContain(event.excerpt)
    }
    expect(shown()).toHaveLength(8)
    expect(new Set(shown().map(event => event.checkpointKey)).size).toBe(8)
    expect(journal.events.filter(event => event.event === 'expired')).toHaveLength(2)
    expect(await restored.renderAsync('s', { turn: 1, step: 6 })).toBe('')
  })

  it('首次 pre-step 观察早于恢复，不复活已展示或已销账项，并恢复上一条方案', async () => {
    const journal = new Journal()
    const first = new MemoryCheckpointLedger({ journal })
    const user = '以后统一用 pnpm'
    const result = '根因是缓存过期'
    first.observeUserMessage('s', user, start)
    first.observeAssistantMessage('s', result, start)
    first.observeAssistantMessage('s', '建议先改命令，再补对应测试。', start)
    await first.renderAsync('s', start)
    await first.noteWriteAsync('s', start, { text: user })
    await first.flush()
    const second = new MemoryCheckpointLedger({ journal })
    second.observeUserMessage('s', user, next)
    second.observeUserMessage('s', '好', { turn: 2, step: 1 })
    second.observeAssistantMessage('s', result, next)
    const text = await second.renderAsync('s', { turn: 2, step: 1 })
    expect(text).toContain('确认上一条助手方案')
    expect(text).not.toContain('pnpm')
    expect(text).not.toContain(result)
    await second.flush()
    expect(journal.events.filter(event => event.event === 'detected')).toHaveLength(3)
    expect(journal.events.filter(event => event.event === 'shown')).toHaveLength(3)
  })

  it('旧快照中的纯计划过期，不能借恢复重新提示或充当销账证据', async () => {
    const journal = new Journal()
    const text = '我会先核对版本，再排查哪些入口未覆盖'
    journal.state = { version: 1, onboarded: true, pending: [
      { kind: 'project-state', text, source: 'assistant', eventKey: 'plan:1', seq: 1, renders: 0 },
    ] }
    const ledger = new MemoryCheckpointLedger({ journal })
    expect(await ledger.renderAsync('s', start)).toBe('')
    expect((await ledger.noteWriteAsync('s', next, { text })).matchedSignals).toBe(0)
    await ledger.flush()
    expect(journal.events).toEqual([expect.objectContaining({ checkpointKey: 'plan:1', event: 'expired' })])
  })

  it('未展示但先写的项只记兜底，空写入也执行 12 步过期', async () => {
    const journal = new Journal()
    const ledger = new MemoryCheckpointLedger({ journal })
    ledger.observeUserMessage('s', '以后用 pnpm；端口是 5432', start)
    await ledger.noteWriteAsync('s', next, { text: '以后用 pnpm' })
    const result = await ledger.noteWriteAsync('s', { turn: 1, step: 13 }, { text: '' })
    expect(result.remainingSignals).toBe(0)
    await ledger.flush()
    expect(journal.events.map(event => event.event)).toEqual(['detected', 'detected', 'written_same_turn', 'fallback', 'expired'])
    expect(journal.events.map(event => event.step)).toEqual([1, 1, 2, 2, 13])
  })

  it('纯文件清单和隔离占位符不能销掉强制检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s', 'compaction/end', 'cycle', start)
    ledger.observeTaskCompleted('s', { taskId: 'job', text: 'password=mock-only' }, start)
    const result = ledger.noteWrite('s', next, { text: `[已隔离] 文件清单：${'a.txt，'.repeat(32)}` })
    expect(result).toMatchObject({ matchedForced: 0, remainingForced: 2 })
    expect(ledger.render('s', next)).not.toContain('mock-only')
  })
})

describe('检查点：不以反证或跨句拼接销账', () => {
  it.each([
    ['版本 1.2.3 的缓存回归测试通过', '版本 1.2.3 的缓存回归测试失败'],
    ['发布 1.2.3 验证通过', '并非发布 1.2.3 验证通过'],
    ['版本 2.1.0 已发布', '之前版本 2.1.0 已发布是错的'],
    ['更正：项目默认端口是 8080', '项目默认端口不是 8080'],
    ['根因是缓存过期', '根因不是缓存过期'],
    ['用户要求默认开启自动清理', '用户要求默认关闭自动清理'],
    ['版本 2.1.1 缓存加载失败', '版本 2.1.1 导出失败，缓存加载成功'],
    ['数据同步已修复', '数据同步尚未修复'],
    ['测试通过', '如果测试通过就发布'],
    ['以后用 pnpm', '用户否认以后用 pnpm'],
    ['版本 2.1.1 数据导入失败', '版本 2.1.1 已发布。版本 2.1.2 数据导入失败。'],
  ])('反证不销账：%s / %s', (signal, written) => {
    expect(writtenSignalMatches(signal, written)).toBe(false)
    expect(assistantSignalAlreadyWritten({ kind: 'finding', text: signal, strength: 'strong' }, written)).toBe(false)
  })
})
