import { describe, expect, it } from 'vitest'
import { MemoryCheckpointLedger } from '../../../plugin/v7/memory-check.js'

describe('主动记忆检查点账本', () => {
  it('给定值得保存的用户话当首次 pre-step 则立即显示检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })

    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆检查点]')
    expect(text).toContain('以后不要在我电脑生产端做实验')
    expect(text).toContain('omb_remember')
    expect(text).toContain('不要只说“我会记住”')
  })

  it('同一轮最多显示两次，第二次至少隔 12 步', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '我们决定采用方案 B', { turn: 1, step: 1 })
    expect(ledger.render('s1', { turn: 1, step: 1 })).not.toBe('')
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
    expect(ledger.render('s1', { turn: 1, step: 12 })).toBe('')
    expect(ledger.render('s1', { turn: 1, step: 13 })).toContain('已连续多步未记录')
    expect(ledger.render('s1', { turn: 1, step: 24 })).toBe('')
  })

  it('给定 weak 信号当观察用户消息则不进入检查点，避免误报', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '确保提醒机制和频率合理，时间线默认的是每24步，我们当前是怎样', {
      turn: 1,
      step: 1,
    })

    expect(ledger.pendingCount('s1')).toBe(0)
    expect(ledger.render('s1', { turn: 1, step: 1 })).toBe('')
  })

  it('跨轮仍未写则升级为上一轮未记录', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '我本机有 GitHub CLI', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })

    const nextTurn = ledger.render('s1', { turn: 2, step: 1 })
    expect(nextTurn).toContain('上一轮未记录')
    expect(nextTurn).toContain('先补写')
  })

  it('成功的写入销账后检查点立即消失，且同一用户消息不会重新入队', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })

    ledger.noteWrite('s1', { turn: 1 })
    expect(ledger.pendingCount('s1')).toBe(0)
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')

    // 同一 turn 的同一文本在后续 pre-step 仍会看到；不能重新入队。
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 2 })
    expect(ledger.pendingCount('s1')).toBe(0)
  })

  it('没有值得保存的信号时不产生检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '帮我看下这个报错', { turn: 1, step: 1 })
    expect(ledger.render('s1', { turn: 1, step: 1 })).toBe('')
  })

  it('误判信号最多提醒三轮，之后过期，避免永久刷屏', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })
    expect(ledger.render('s1', { turn: 1, step: 1 })).not.toBe('')
    expect(ledger.render('s1', { turn: 2, step: 1 })).toContain('上一轮未记录')
    expect(ledger.render('s1', { turn: 3, step: 1 })).toContain('上一轮未记录')
    expect(ledger.render('s1', { turn: 4, step: 1 })).toBe('')
    expect(ledger.pendingCount('s1')).toBe(0)
  })

  it('clear 与 dispose 清空会话态', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.clear('s1')
    expect(ledger.render('s1', { turn: 1, step: 1 })).toBe('')

    ledger.observeUserMessage('s2', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.dispose()
    expect(ledger.render('s2', { turn: 1, step: 1 })).toBe('')
  })
})

describe('助手侧结论检查点', () => {
  it('助手产出根因/阶段完成/项目错误/版本/链接/未决问题都进入检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage(
      's1',
      '根因是 requestHeader 快照早于 pre-step。第一步完成了。还缺一个回归用例，未覆盖边界。',
      { turn: 1, step: 1 },
    )
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('根因/排障结论')
    expect(text).toContain('阶段完成')
    expect(text).toContain('项目状态/证据')
    expect(text).toContain('omb_remember')

    // 未决问题单独一条消息也能识别（每类结论不要求同一段文本）。
    const pending = new MemoryCheckpointLedger()
    pending.observeAssistantMessage('s2', '还有一个未决问题：OMB 的压缩钩子尚未确认。', { turn: 1, step: 1 })
    expect(pending.render('s2', { turn: 1, step: 1 })).toContain('未决问题')
  })

  it('版本/commit/GitHub 链接按项目状态记录', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage(
      's1',
      'OMB 7.4.0 已提交，commit 8459bab；发布链接 https://github.com/example/repo/releases/tag/v7.4.0',
      { turn: 1, step: 1 },
    )
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('项目状态/证据')
    expect(text).toContain('7.4.0')
  })

  it('同一助手内容重复出现只入队一次，0 errors 不算项目错误', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage('s1', '根因是缓存没有失效。', { turn: 1, step: 1 })
    ledger.observeAssistantMessage('s1', '根因是缓存没有失效。', { turn: 1, step: 2 })
    expect(ledger.pendingCount('s1')).toBe(1)
    ledger.render('s1', { turn: 1, step: 2 })
    // 已展示且内容相同：同轮下一步不再刷屏。
    expect(ledger.render('s1', { turn: 1, step: 3 })).toBe('')
    // 普通助手文本与“0 errors”都不入队。
    const clean = new MemoryCheckpointLedger()
    clean.observeAssistantMessage('s2', '构建通过，0 errors，0 warnings。', { turn: 1, step: 1 })
    expect(clean.pendingCount('s2')).toBe(0)
    expect(clean.render('s2', { turn: 1, step: 1 })).toBe('')
  })
})

describe('短确认判定', () => {
  it('上一条助手在提方案时，“好/可以/行/就这样/没问题/OK”算决定', () => {
    for (const confirmation of ['好', '可以', '行', '就这样', '没问题', 'OK', '对', '嗯']) {
      const ledger = new MemoryCheckpointLedger()
      ledger.observeAssistantMessage('s1', '我的计划是：先改 hooks.ts，再补测试，最后跑 typecheck。', {
        turn: 1,
        step: 1,
      })
      ledger.observeUserMessage('s1', confirmation, { turn: 2, step: 1 })
      expect(ledger.pendingCount('s1')).toBe(1)
      expect(ledger.render('s1', { turn: 2, step: 1 })).toContain('决定/结论')
    }
  })

  it('普通“好”没有方案上下文不触发', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage('s1', '当前目录里有两个文件。', { turn: 1, step: 1 })
    ledger.observeUserMessage('s1', '好', { turn: 2, step: 1 })
    expect(ledger.pendingCount('s1')).toBe(0)
    expect(ledger.render('s1', { turn: 2, step: 1 })).toBe('')
  })

  it('没有助手消息时普通确认不触发', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '好', { turn: 1, step: 1 })
    expect(ledger.pendingCount('s1')).toBe(0)
  })
})

describe('压缩/任务完成/子代理结算强制检查点', () => {
  it('compaction/start 在下一个 pre-step 显示强检查点，要求先落库', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆检查点｜压缩前]')
    expect(text).toContain('compaction/start')
    expect(text).toContain('未写结论')
    expect(text).toContain('版本/commit/GitHub 链接')
    // 保留到下一次 pre-step 后不每步刷屏；隔 12 步同轮再升级一次。
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
    expect(ledger.render('s1', { turn: 1, step: 13 })).toContain('压缩前')
    expect(ledger.render('s1', { turn: 1, step: 24 })).toBe('')
  })

  it('同一压缩事务的 start/summary/end 只显示一条检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    ledger.observeCompaction('s1', 'compaction/summary', 'cmp-1')
    ledger.observeCompaction('s1', 'compaction/end', 'cmp-1')
    expect(ledger.forcedCount('s1')).toBe(1)
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text.match(/\[OMB 记忆检查点｜压缩前\]/g)).toHaveLength(1)
    expect(text).toContain('compaction/end')
  })

  it('任务完成用真实 task 字段（subject/description）提醒写结论/证据/未决问题', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeTaskCompleted('s1', {
      taskId: 'team:task-76',
      text: '记忆触发扩展与主动冲刷 实现 hooks 与检查点',
      eventType: 'team/task',
    }, { turn: 1, step: 1 })
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆检查点｜阶段完成]')
    expect(text).toContain('team:task-76')
    expect(text).toContain('记忆触发扩展与主动冲刷')
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
  })

  it('子代理结算提醒父会话代写，并说明子代理没有 omb_* 工具', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeSubagentSettled('s1', {
      childSessionId: 'child-1',
      stopReason: 'completed',
      // 真实 DSH settlement 文本：管理器摘要在前，收尾消息在后。
      text: 'Background subagent memo finished. It cannot receive follow-up messages. '
        + 'Its closing message: 子代理发现 T1 去重窗口过宽',
    }, { turn: 1, step: 1 })
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆检查点｜子代理完成]')
    expect(text).toContain('child-1')
    expect(text).toContain('子代理发现 T1 去重窗口过宽')
    expect(text).toContain('子代理会话没有 omb_* 工具')
    expect(text).toContain('代写')
    // 同一结算从 pre-step 与 session/event 双通道到达只入队一次。
    ledger.observeSubagentSettled('s1', {
      childSessionId: 'child-1',
      stopReason: 'completed',
      text: 'Background subagent memo finished. Its closing message: 子代理发现 T1 去重窗口过宽',
    }, { turn: 1, step: 1 })
    expect(ledger.forcedCount('s1')).toBe(1)
  })

  it('goal/change 完成用“目标”称呼，并提醒写结论/证据/未决', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeTaskCompleted('s1', {
      taskId: 'goal:goal-abc',
      text: '完成 OMB 7.4.0 记忆触发扩展',
      eventType: 'goal/change',
    }, { turn: 1, step: 1 })
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('目标 goal-abc 已完成')
    expect(text).toContain('未决问题')
  })

  it('omb_remember 成功后强制检查点与待记录信号一起销账（含未渲染项；已知限制：不校验写入内容）', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.noteWrite('s1', { turn: 1 })
    expect(ledger.forcedCount('s1')).toBe(0)
    expect(ledger.pendingCount('s1')).toBe(0)
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
  })
})
