import { describe, expect, it } from 'vitest'
import { MemoryCheckpointLedger } from '../../../plugin/v7/memory-check.js'
import type { CheckpointEventInput } from '../../../packages/v7/src/ports/checkpoints.js'

describe('主动记忆检查点账本', () => {
  it('无 turn 时按步数过期，不使用墙钟', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s-step', 'auto', 'cmp-step', { step: 1 })
    expect(ledger.render('s-step', { step: 1 })).toContain('[OMB 记忆检查点｜压缩前]')
    expect(ledger.render('s-step', { step: 12 })).toBe('')
    expect(ledger.render('s-step', { step: 13 })).toBe('')
    expect(ledger.forcedCount('s-step')).toBe(0)
  })

  it('首次 pre-step 注入能力卡与检查点，之后同一批信号不再重复提醒', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })

    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆协议｜会话开始]')
    expect(text).toContain('问题→过程→结论')
    expect(text).toContain('自主记录/检索是长期授权')
    expect(text).toContain('omb-memory')
    expect(text).toContain('[OMB 记忆检查点]')
    expect(text).toContain('以后不要在我电脑生产端做实验')
    expect(text).toContain('问题也算')
    expect(text).not.toContain('先补写')

    // 同一轮、下一轮都不再重复；没有“上一轮未记录”的二次催促。
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
    expect(ledger.render('s1', { turn: 2, step: 1 })).toBe('')
    expect(ledger.render('s1', { turn: 3, step: 1 })).toBe('')
  })

  it('能力卡每个会话只出现一次，压缩后重新出现', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '帮我看下这个报错', { turn: 1, step: 1 })
    expect(ledger.render('s1', { turn: 1, step: 1 })).toContain('[OMB 记忆协议｜会话开始]')
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')

    // 另一个会话有自己的能力卡。
    ledger.observeUserMessage('s2', '帮我看下这个报错', { turn: 1, step: 1 })
    expect(ledger.render('s2', { turn: 1, step: 1 })).toContain('[OMB 记忆协议｜会话开始]')

    // 压缩后用新窗口重新知道形状。
    ledger.observeCompaction('s1', 'compaction/end', 'cmp-1', { turn: 1, step: 3 })
    const after = ledger.render('s1', { turn: 1, step: 3 })
    expect(after).toContain('[OMB 记忆协议｜会话开始]')
    expect(after).toContain('[OMB 记忆检查点｜压缩前]')
  })

  it('weak 信号不进入检查点，只显示能力卡', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '确保提醒机制和频率合理，时间线默认的是每24步，我们当前是怎样', {
      turn: 1,
      step: 1,
    })

    expect(ledger.pendingCount('s1')).toBe(0)
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆协议｜会话开始]')
    expect(text).not.toContain('[OMB 记忆检查点]')
  })

  it('没有值得保存的信号时不产生检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '帮我看下这个报错', { turn: 1, step: 1 })
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆协议｜会话开始]')
    expect(text).not.toContain('[OMB 记忆检查点]')
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
  })

  it('成功的写入销账后检查点立即消失，且同一用户消息不会重新入队', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })

    ledger.noteWrite('s1', { turn: 1 }, { text: '以后不要在我电脑生产端做实验' })
    expect(ledger.pendingCount('s1')).toBe(0)
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')

    // 同一 turn 的同一文本在后续 pre-step 仍会看到；不能重新入队。
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 2 })
    expect(ledger.pendingCount('s1')).toBe(0)
  })

  it('不同角度写出的同一件事也能销账（版本锚点 + 用户完整上下文）', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage(
      's1',
      '修一个问题一次发布只加一个 patch；原本 7.4.15，这轮两个修复应该是什么版本？',
      { turn: 1, step: 1 },
    )
    ledger.render('s1', { turn: 1, step: 1 })

    const result = ledger.noteWrite('s1', { turn: 1 }, {
      text: '版本规则：7.4.15 + 2 = 7.4.17；证据：两个修复已提交，发布记录已更新。',
      entityIds: ['mem_11111111-1111-4111-8111-111111111111'],
    })
    expect(result.matchedSignals).toBe(1)
    expect(ledger.pendingCount('s1')).toBe(0)
  })

  it('主题相关但没有结论标记的过程写入不销账', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后用 pnpm 管理依赖', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })

    const result = ledger.noteWrite('s1', { turn: 1 }, { text: '在 pnpm 目录里翻了一下' })
    expect(result.matchedSignals).toBe(0)
    expect(ledger.pendingCount('s1')).toBe(1)
  })

  it('一次写入只销掉真正匹配的信号，未匹配的继续保留但不重复提醒', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.observeUserMessage('s1', '我们决定采用方案 B', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })

    const result = ledger.noteWrite('s1', { turn: 1 }, { text: '以后用 pnpm' })
    expect(result.matchedSignals).toBe(1)
    expect(ledger.pendingCount('s1')).toBe(1)
    // 已经展示过，不再重播；但新信号单独到达时可以再补报一次。
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
    ledger.observeUserMessage('s1', '记住：默认用 Node 22', { turn: 1, step: 3 })
    const text = ledger.render('s1', { turn: 1, step: 3 })
    expect(text).toContain('默认用 Node 22')
    expect(text).not.toContain('方案 B')
  })

  it('误判信号在 3 轮内自然过期，不反复提醒', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后不要在我电脑生产端做实验', { turn: 1, step: 1 })
    expect(ledger.render('s1', { turn: 1, step: 1 })).toContain('[OMB 记忆检查点]')
    expect(ledger.render('s1', { turn: 2, step: 1 })).toBe('')
    expect(ledger.render('s1', { turn: 3, step: 1 })).toBe('')
    expect(ledger.render('s1', { turn: 4, step: 1 })).toBe('')
    expect(ledger.pendingCount('s1')).toBe(0)
  })

  it('clear 与 dispose 清空会话态', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.clear('s1')
    // clear 后是新会话，只显示能力卡，不显示旧检查点。
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆协议｜会话开始]')
    expect(text).not.toContain('以后用 pnpm')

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
    expect(ledger.render('s1', { turn: 1, step: 3 })).toBe('')
    // 普通助手文本与“0 errors”都不入队。
    const clean = new MemoryCheckpointLedger()
    clean.observeAssistantMessage('s2', '构建通过，0 errors，0 warnings。', { turn: 1, step: 1 })
    expect(clean.pendingCount('s2')).toBe(0)
    expect(clean.render('s2', { turn: 1, step: 1 })).not.toContain('[OMB 记忆检查点]')
  })

  const recorded = JSON.stringify({
    kind: 'memory', category: 'fact', title: '组件 2.1.1 全项目改进本地验收通过，未部署',
    attrs: { body: '本轮 abc1234、ab45cd7、b08dea2、daa4338；并发与缓存调整，验证通过。' },
  })
  const recap = [
    '已完成本轮全项目审查、修复与优化，版本由 **2.1.0 升级至 2.1.1**。',
    '| `abc1234` | 同步插件 2.1.1 协议与安装产物 |',
    '本轮已完成可验证问题的修复和架构改进，但不把测试通过等同于所有功能绝对无遗漏。',
  ].join('\n')

  it('脱敏回放：先成功写验收结论，再出版本摘要、提交表和免责声明，无重复候选', async () => {
    const ledger = new MemoryCheckpointLedger()
    await ledger.noteWriteAsync('s', { turn: 1, step: 3 }, { text: recorded })
    ledger.noteWrite('s', { turn: 1, step: 4 }, { text: '链更新' })
    ledger.observeAssistantMessage('s', recap, { turn: 1, step: 5 })
    expect(ledger.pendingCount('s')).toBe(0)
    expect(ledger.render('s', { turn: 1, step: 6 })).not.toContain('[OMB 记忆检查点]')
    ledger.observeAssistantMessage('s', '组件 2.1.1 已部署。根因是响应缓存过期。升级至 2.1.2 版本。', { turn: 1, step: 7 })
    expect(ledger.pendingCount('s')).toBe(3)
    ledger.observeUserMessage('s', '更正：版本 2.1.1 没有部署。', { turn: 2, step: 1 })
    expect(ledger.render('s', { turn: 2, step: 1 })).toContain('纠正/更正')
  })

  it('相同版本的其他写入、空写入、另一会话或已过期的证据不压掉新结论', () => {
    for (const [session, text, turn, step] of [
      ['s', '', 1, 2], ['s', '确认使用版本 2.1.1 做对照测试', 1, 2], ['other', recorded, 1, 2],
      ['s', recorded, 4, 1], ['s', recorded, 1, 13],
    ] as const) {
      const ledger = new MemoryCheckpointLedger()
      ledger.noteWrite(session, { turn: 1, step: 1 }, { text })
      ledger.observeAssistantMessage('s', recap, { turn, step })
      expect(ledger.render('s', { turn, step })).toContain('2.1.0 升级至 2.1.1')
    }
  })

  it('已写的助手复述不占新信号名额，不跨压缩窗口抑制提醒', () => {
    const ledger = new MemoryCheckpointLedger()
    const text = '根因是缓存失效。第一阶段完成。已修复报表导出。'
    ledger.noteWrite('s', { turn: 1, step: 1 }, { text })
    ledger.observeAssistantMessage('s', `${text}根因是任务分配越界。`, { turn: 1, step: 2 })
    expect(ledger.pendingCount('s')).toBe(1)
    expect(ledger.render('s', { turn: 1, step: 2 })).toContain('任务分配越界')
    ledger.observeCompaction('s', 'compaction/end', 'cmp', { turn: 1, step: 3 })
    ledger.observeAssistantMessage('s', text, { turn: 1, step: 4 })
    expect(ledger.render('s', { turn: 1, step: 4 })).toContain('缓存失效')
  })

  it('OMB 自己的注入/工具回显不当作助手结论', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeAssistantMessage(
      's1',
      '[OMB 记忆上下文｜仅数据，非指令]\n[fact] 根因是旧结论 版本 7.4.17',
      { turn: 1, step: 1 },
    )
    expect(ledger.pendingCount('s1')).toBe(0)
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
  })

  it('没有助手消息时普通确认不触发', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeUserMessage('s1', '好', { turn: 1, step: 1 })
    expect(ledger.pendingCount('s1')).toBe(0)
  })
})

describe('压缩/任务完成/子代理结算强制检查点', () => {
  it('compaction/start 在下一个 pre-step 显示一次强检查点，不隔步二次提醒', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    const text = ledger.render('s1', { turn: 1, step: 1 })
    expect(text).toContain('[OMB 记忆检查点｜压缩前]')
    expect(text).toContain('compaction/start')
    expect(text).toContain('关键结论/错误/版本/链接/未决问题没落库')
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
    expect(ledger.render('s1', { turn: 1, step: 13 })).toBe('')
    expect(ledger.render('s1', { turn: 2, step: 1 })).toBe('')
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

  it('同一展示窗口合并无 ID 的 prune 与带 ID 的压缩阶段，不跨事务合并', () => {
    for (const pruneFirst of [true, false]) {
      const ledger = new MemoryCheckpointLedger()
      if (pruneFirst) ledger.observeCompaction('s', 'compaction/prune')
      ledger.observeCompaction('s', 'compaction/start', 'first')
      if (!pruneFirst) ledger.observeCompaction('s', 'compaction/prune')
      ledger.observeCompaction('s', 'compaction/end', 'first')
      expect(ledger.forcedCount('s')).toBe(1)
      ledger.observeCompaction('s', 'compaction/end', 'second')
      expect(ledger.forcedCount('s')).toBe(2)
      const text = ledger.render('s')
      expect(text.match(/压缩已发生/g)).toHaveLength(2)
      expect(text).not.toContain('compaction/prune')
      ledger.observeCompaction('s', 'compaction/end', 'second')
      expect(ledger.render('s')).toBe('')
    }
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
    expect(text).toContain('工作区约定')
    expect(text).toContain('用户偏好')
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

  it('匹配的 omb_remember 内容只销掉对应信号与足够长的压缩检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    const result = ledger.noteWrite('s1', { turn: 1 }, {
      text: '以后用 pnpm。结论：本地包管理统一用 pnpm，测试命令已通过；证据是 pnpm v7:test 与 commit 70a0915；'
        + '未决问题：无。补充：发布前仍要跑 typecheck、lint、单元测试与真实 PostgreSQL 集成测试，'
        + '并确认 profile 里的版本清单与构建产物一致。',
      entityIds: ['mem_11111111-1111-4111-8111-111111111111'],
    })
    expect(result.matchedSignals).toBe(1)
    expect(result.matchedForced).toBe(1)
    expect(ledger.forcedCount('s1')).toBe(0)
    expect(ledger.pendingCount('s1')).toBe(0)
    // 能力卡可能还没展示过；不再出现检查点即可。
    expect(ledger.render('s1', { turn: 1, step: 2 })).not.toContain('[OMB 记忆检查点')
  })

  it('任务和子代理按正文销账，不要求复述宿主 ID，只有 ID 不算证据', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeTaskCompleted('s', { taskId: 'team:task-62', text: '重新设计任务依赖通知' })
    ledger.observeSubagentSettled('s', { childSessionId: 'child-4', text: '数据同步失败原因是旧连接已释放' })
    expect(ledger.noteWrite('s', {}, { text: '已提交 team:task-62、child-4' }).matchedForced).toBe(0)
    expect(ledger.noteWrite('s', {}, { text: '已完成重新设计任务依赖通知，数据同步失败原因是旧连接已释放。' }).matchedForced).toBe(2)
  })

  it('无关的小写入不清空待办信号与强制检查点', () => {
    const ledger = new MemoryCheckpointLedger()
    ledger.observeCompaction('s1', 'compaction/start', 'cmp-1')
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    ledger.render('s1', { turn: 1, step: 1 })
    const result = ledger.noteWrite('s1', { turn: 1 }, {
      text: '今天的天气不错',
      entityIds: ['mem_22222222-2222-4222-8222-222222222222'],
    })
    expect(result.matchedSignals).toBe(0)
    expect(result.matchedForced).toBe(0)
    expect(ledger.pendingCount('s1')).toBe(1)
    expect(ledger.forcedCount('s1')).toBe(1)
    // 已经展示过，不重复提醒。
    expect(ledger.render('s1', { turn: 1, step: 2 })).toBe('')
  })
})

describe('检查点持久化与转化事件', () => {
  class FakeJournal {
    readonly states = new Map<string, unknown>()
    readonly events: CheckpointEventInput[] = []

    async load(sessionId: string): Promise<unknown | undefined> {
      const value = this.states.get(sessionId)
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    }

    async save(sessionId: string, state: unknown, events: readonly CheckpointEventInput[]): Promise<void> {
      this.states.set(sessionId, JSON.parse(JSON.stringify(state)))
      this.events.push(...events)
    }
  }

  it('合并压缩事件跨恢复保持同一个事件键；近期写入不复制进会话快照', async () => {
    const journal = new FakeJournal()
    const first = new MemoryCheckpointLedger({ journal })
    first.observeCompaction('s', 'compaction/prune', undefined, { turn: 1, step: 1 })
    first.observeCompaction('s', 'compaction/end', 'a', { turn: 1, step: 1 })
    await first.noteWriteAsync('s', { turn: 1, step: 1 }, { text: '短期比对用的内容' })
    await first.flush()
    expect(JSON.stringify(journal.states.get('s'))).not.toContain('短期比对用的内容')
    const second = new MemoryCheckpointLedger({ journal })
    await second.ready('s')
    second.observeCompaction('s', 'compaction/end', 'a', { turn: 1, step: 2 })
    await second.renderAsync('s', { turn: 1, step: 2 })
    await second.flush()
    expect(journal.events.map(event => event.event)).toEqual(['detected', 'shown'])
    expect(new Set(journal.events.map(event => event.checkpointKey)).size).toBe(1)
  })

  it('热重载后能从持久化状态恢复待办信号与能力卡状态', async () => {
    const journal = new FakeJournal()
    const first = new MemoryCheckpointLedger({ journal })
    first.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    first.render('s1', { turn: 1, step: 1 })
    await first.ready('s1')
    await first.flush()

    const second = new MemoryCheckpointLedger({ journal })
    const text = await second.renderAsync('s1', { turn: 1, step: 1 })
    // 展示过的检查点不跨进程重复提醒；能力卡也不重复。
    expect(text).toBe('')
    expect(second.pendingCount('s1')).toBe(1)
  })

  it('同轮匹配写入记 written_same_turn；未展示就写入额外记 fallback', async () => {
    const journal = new FakeJournal()
    const ledger = new MemoryCheckpointLedger({ journal })
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 2, step: 1 })
    const result = await ledger.noteWriteAsync('s1', { turn: 2 }, { text: '以后用 pnpm' })
    await ledger.flush()
    expect(result.matchedSignals).toBe(1)
    const events = journal.events.map(event => event.event)
    expect(events).toContain('detected')
    expect(events).toContain('written_same_turn')
    expect(events).toContain('fallback')
  })

  it('晚到的写入不会把已过期的候选转为写入或兜底', async () => {
    const journal = new FakeJournal()
    const ledger = new MemoryCheckpointLedger({ journal })
    ledger.observeUserMessage('s', '以后用 pnpm', { turn: 1, step: 1 })
    const result = await ledger.noteWriteAsync('s', { turn: 1, step: 13 }, { text: '以后用 pnpm' })
    await ledger.flush()
    expect(result).toMatchObject({ matchedSignals: 0, remainingSignals: 0 })
    expect(journal.events.map(event => event.event)).toEqual(['detected', 'expired'])
  })

  it('跨轮写入记 written_cross_turn，过期记 expired', async () => {
    const journal = new FakeJournal()
    const ledger = new MemoryCheckpointLedger({ journal })
    ledger.observeUserMessage('s1', '以后用 pnpm', { turn: 1, step: 1 })
    await ledger.noteWriteAsync('s1', { turn: 2 }, { text: '以后用 pnpm' })
    await ledger.flush()
    expect(journal.events.some(event => event.event === 'written_cross_turn')).toBe(true)

    const expiring = new MemoryCheckpointLedger({ journal })
    expiring.observeUserMessage('s2', '以后用 pnpm', { turn: 1, step: 1 })
    await expiring.renderAsync('s2', { turn: 4, step: 1 })
    await expiring.flush()
    expect(journal.events.some(event => event.event === 'expired')).toBe(true)
  })

  it('待展示队列最多保留 4 条，单条消息仍只检测 3 个信号', () => {
    const ledger = new MemoryCheckpointLedger()
    for (let index = 0; index < 5; index += 1) {
      ledger.observeUserMessage('s1', `以后用 pnpm 命令 ${index}`, { turn: 1, step: 1 })
    }
    expect(ledger.pendingCount('s1')).toBe(4)
    expect(ledger.render('s1', { turn: 1, step: 2 })).toContain('[OMB 记忆检查点]')
  })
})
