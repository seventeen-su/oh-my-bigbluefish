import { describe, expect, it } from 'vitest'
import {
  detectAssistantSignals,
  detectConfirmationSignal,
  detectDurableSignals,
  isShortConfirmation,
  looksLikeAssistantProposal,
  matchWrittenSignal,
  writtenSignalMatches,
} from '../../../packages/v7/src/domain/memory-signal.js'

describe('主动记忆信号识别', () => {
  it('识别以后/不要再这类跨会话偏好', () => {
    const signals = detectDurableSignals('以后不要在我电脑生产端做实验')
    expect(signals[0]).toMatchObject({ kind: 'preference', strength: 'strong' })
    expect(signals[0]?.text).toContain('不要在我电脑生产端做实验')
  })

  it('识别第一人称环境事实为用户画像，而不是项目事实', () => {
    expect(detectDurableSignals('我本机有 GitHub CLI，可以直接用 gh')[0]).toMatchObject({
      kind: 'profile',
      strength: 'strong',
    })
  })

  it('识别项目事实断言', () => {
    expect(detectDurableSignals('这个仓库用的是 pnpm，端口是 5432')[0]).toMatchObject({
      kind: 'fact',
      strength: 'strong',
    })
  })

  it('识别明确决定与纠正', () => {
    expect(detectDurableSignals('我们决定采用方案 B')[0]).toMatchObject({ kind: 'decision', strength: 'strong' })
    expect(detectDurableSignals('不是 A，而是 B')[0]).toMatchObject({ kind: 'correction', strength: 'strong' })
  })

  it.each(['你还记得我的偏好吗？', '我的项目用的是哪个版本？', '上次仓库用的是 pnpm 还是 npm？',
    '为什么自动召回会重复注入我的偏好', 'Do you remember my project settings?'])('询问既有信息不作为新要求：%s', text => {
    expect(detectDurableSignals(text)).toEqual([])
  })

  it('保留带问句的明确约束和后续更正', () => {
    expect(detectDurableSignals('我还是喜欢使用 pnpm。')[0]?.kind).toBe('preference')
    expect(detectDurableSignals('以后不要重复提醒，记住了吗？')[0]?.kind).toBe('preference')
    expect(detectDurableSignals('还记得我用什么吗？更正：改用 pnpm。').map(item => item.kind)).toEqual(['correction'])
  })

  it('弱约束只返回 weak，供上层过滤掉，不主动提醒', () => {
    expect(detectDurableSignals('确保提醒机制和频率合理，时间线默认的是每24步')[0]).toMatchObject({
      strength: 'weak',
      kind: 'constraint',
    })
  })

  it('普通请求、代码修改指令和一次性任务细节不触发', () => {
    expect(detectDurableSignals('帮我看下这个报错')).toEqual([])
    expect(detectDurableSignals('这个函数要改成 async')).toEqual([])
    expect(detectDurableSignals('完成任务1后执行任务2')).toEqual([])
    expect(detectDurableSignals('我需要彻底高效优质的解决该问题')).toEqual([])
  })

  it('弱要求不挤掉后面的纠正；行内代码只作为内容保留，不作为分类依据', () => {
    const signals = detectDurableSignals('必须完成；务必检查；默认配置；更正：端口不是 `8080`，而是 `8181`')
    expect(signals).toContainEqual(expect.objectContaining({ kind: 'correction', text: '更正：端口不是 `8080`，而是 `8181`' }))
    expect(detectDurableSignals('检查 `remember()` 的参数')).toEqual([])
  })

  it('忽略代码块里的记忆措辞', () => {
    expect(detectDurableSignals('```ts\n// 以后不要这样写\nconst remember = true\n```\n帮我检查这段')).toEqual([])
  })

  it('同一句只返回一次并限制条数', () => {
    const signals = detectDurableSignals('以后用 pnpm；以后用 pnpm；我本机有 gh；我们决定采用方案 B；端口是 5432')
    expect(signals).toHaveLength(3)
    expect(new Set(signals.map(signal => signal.text)).size).toBe(signals.length)
  })
})

describe('助手侧结论信号', () => {
  it('识别根因/排障结论与阶段完成', () => {
    expect(detectAssistantSignals('根因是 requestHeader 快照早于 pre-step。')[0]).toMatchObject({
      kind: 'finding',
      strength: 'strong',
      source: 'assistant',
    })
    expect(detectAssistantSignals('第二阶段完成了，验收通过。')[0]).toMatchObject({
      kind: 'stage',
      strength: 'strong',
    })
  })

  it('识别项目错误与遗漏，但 0 errors/no error 不算', () => {
    expect(detectAssistantSignals('这里有一个回归：未覆盖 compaction/start。')[0]).toMatchObject({
      kind: 'project-state',
    })
    expect(detectAssistantSignals('构建通过，0 errors，0 warnings。')).toEqual([])
    expect(detectAssistantSignals('测试结果 no error。')).toEqual([])
    expect(detectAssistantSignals('没有错误，也没有遗漏。')).toEqual([])
  })

  it('识别版本/commit/GitHub 链接', () => {
    expect(detectAssistantSignals('OMB 7.4.0 已发布。')[0]).toMatchObject({ kind: 'project-state' })
    expect(detectAssistantSignals('commit 8459bab.')[0]).toMatchObject({ kind: 'project-state' })
    expect(detectAssistantSignals('见 https://github.com/example/repo/pull/42 。')[0]).toMatchObject({
      kind: 'project-state',
    })
  })

  it('识别未决问题', () => {
    expect(detectAssistantSignals('压缩钩子尚未确认，留待下一轮。')[0]).toMatchObject({
      kind: 'open-question',
    })
  })

  it('普通解释、代码修改过程和寒暄不触发', () => {
    expect(detectAssistantSignals('我先读一下文件，然后改函数。')).toEqual([])
    expect(detectAssistantSignals('这个函数的返回值是数组。')).toEqual([])
    expect(detectAssistantSignals('好的，继续。')).toEqual([])
  })

  it.each([
    '升级迁移会把识别出旧版本和能证明某条记录的归属分开：版本只触发检查，证据不足时不自动搬动数据。',
    '我会先排查根因，再补回归测试。',
    '接下来先确认是否会导致数据丢失。',
    '本轮已完成可验证问题的修复和架构改进，但不把测试通过等同于所有功能绝对无遗漏。',
    '| `abc1234` | 同步组件 2.1.1 协议与安装产物 |',
    '未决问题：无。',
  ])('不把计划、免责声明、提交索引或空未决当结论：%s', text => {
    expect(detectAssistantSignals(text)).toEqual([])
  })

  it.each([
    ['新配置触发了死锁，连接池耗尽。', 'finding'],
    ['排查发现根因是租约过期。', 'finding'],
    ['重试后仍然构建失败。', 'project-state'],
    ['| `abc1234` | 新版本 2.1.2 已部署 |', 'project-state'],
    ['已定位到生产端缓存失效，接下来补回归测试。', 'finding'],
    ['测试通过，新增 42 条用例。', 'finding'],
    ['回归测试未覆盖批量导入。', 'project-state'],
    ['| 保存失败 | 根因是连接池耗尽 |', 'finding'],
    ['| `abc1234` | 未解决：上传仍不兼容 |', 'project-state'],
    ['我会先修复缓存，另一个问题尚未确认。', 'open-question'],
  ])('保留已观察的结果、问题和未决：%s', (text, kind) => {
    expect(detectAssistantSignals(text)[0]?.kind).toBe(kind)
  })

  it('忽略围栏代码里的内容，但保留行内代码中的版本/链接', () => {
    expect(detectAssistantSignals('```ts\n// 根因是这里\n```')).toEqual([])
    expect(detectAssistantSignals('升级到 `7.4.0` 了。')[0]).toMatchObject({ kind: 'project-state' })
  })

  it('超长回答只看首尾各 6k，结尾的结论仍能识别', () => {
    const filler = '这里是普通说明。'.repeat(1_600)
    expect(filler.length).toBeGreaterThan(12_000)
    const signals = detectAssistantSignals(`${filler}结论是 T1 查询需要拆成 fulltext 与 vector。`)
    expect(signals[0]).toMatchObject({ kind: 'finding' })
  })
})

describe('短确认与方案上下文', () => {
  it.each([
    ['好', true],
    ['好的！', true],
    ['可以', true],
    ['行', true],
    ['就这样', true],
    ['没问题', true],
    ['OK', true],
    ['对', true],
    ['嗯', true],
    ['好，那我们开始改 hooks 和 t1', false],
    ['继续', false],
    ['这个函数改成 async', false],
  ])('给定 %s 当判断短确认则 %s', (text, expected) => {
    expect(isShortConfirmation(text)).toBe(expected)
  })

  it('识别助手在提方案/计划/步骤', () => {
    expect(looksLikeAssistantProposal('我的计划是：先改 hooks，再补测试。')).toBe(true)
    expect(looksLikeAssistantProposal('建议按以下步骤执行：1. 改代码 2. 跑测试')).toBe(true)
    expect(looksLikeAssistantProposal('当前目录里有两个文件。')).toBe(false)
    expect(looksLikeAssistantProposal('好的')).toBe(false)
  })

  it('短确认 + 上一条助手在提方案 = 决定信号', () => {
    const signal = detectConfirmationSignal('就这样', '我的计划是：先改 hooks，再补测试，最后跑 typecheck。')
    expect(signal).toMatchObject({ kind: 'decision', strength: 'strong' })
    expect(signal?.text).toContain('就这样')
    expect(signal?.text).toContain('确认上一条助手方案')
  })

  it('短确认没有方案上下文/没有助手消息不触发', () => {
    expect(detectConfirmationSignal('好', undefined)).toBeUndefined()
    expect(detectConfirmationSignal('好', '当前目录里有两个文件。')).toBeUndefined()
    expect(detectConfirmationSignal('继续', '我的计划是：先改 hooks，再补测试。')).toBeUndefined()
  })
})

describe('写入正文与信号摘录的重合判定', () => {
  it('原文直接包含视为已写', () => {
    const match = matchWrittenSignal('以后用 pnpm', '结论：以后用 pnpm，测试已通过')
    expect(match.contains).toBe(true)
    expect(match.score).toBe(1)
    expect(writtenSignalMatches('以后用 pnpm', '结论：以后用 pnpm，测试已通过')).toBe(true)
  })

  it('无关的小写入不匹配', () => {
    expect(writtenSignalMatches('以后用 pnpm', '今天的天气不错')).toBe(false)
    expect(writtenSignalMatches('子代理发现 T1 去重窗口过宽', '修复了一个按钮样式')).toBe(false)
  })

  it('长信号达到 3 个 token/30% 覆盖才算已写', () => {
    const signal = '根因是 requestHeader 快照早于 pre-step，导致注入上下文过期'
    expect(writtenSignalMatches(signal, '修复 requestHeader 与 pre-step 的时序，注入上下文已更新')).toBe(true)
    expect(writtenSignalMatches(signal, '更新了 requestHeader 的注释')).toBe(false)
  })

  it('没有原文包含时，具体英文词+结论也能销账', () => {
    expect(writtenSignalMatches('以后用 pnpm', '结论：包管理统一 pnpm，测试已通过')).toBe(true)
    expect(writtenSignalMatches('以后用 pnpm', '在 pnpm 目录里翻了一下')).toBe(false)
  })

  it('不同角度写同一件事：完整用户消息里的版本锚点可销账', () => {
    const origin = '修一个问题一次发布只加一个 patch；原本 7.4.15，这轮两个修复应该是什么版本？'
    const written = '版本规则：7.4.15 + 2 = 7.4.17；证据：两个修复已提交，发布记录已更新。'
    const match = matchWrittenSignal('修一个问题一次发布只加一个 patch', written, origin)
    expect(match.via).toBe('anchor')
    expect(writtenSignalMatches('修一个问题一次发布只加一个 patch', written, origin)).toBe(true)
  })

  it('只有共享主题词但没有结论标记时不销账', () => {
    const origin = '以后用 pnpm 管理依赖'
    expect(writtenSignalMatches('以后用 pnpm 管理依赖', '在 pnpm 目录里翻了一下', origin)).toBe(false)
  })

  it.each([
    ['以后用 pnpm', '结论：pnpm 测试通过'],
    ['以后用 pnpm', '以后不用 pnpm'],
    ['以后用 pnpm 管理依赖', '尝试用 pnpm 管理依赖，待确认'],
    ['版本 12.13.14 已完成导入', '版本 12.13.14 已完成导出'],
    ['以后用 pnpm 管理依赖', '以后用 npm 管理依赖'],
    ['端口是 5432', '端口是 54321'],
    ['默认 Node 22', '已确认默认 Node 24'],
    ['版本 2.1.1', '已升级到版本 2.1.10'],
    ['版本 2.1.1 导入失败', '版本 2.1.1 导入成功'],
    ['commit abc1234 修复缓存未刷新', 'commit abc1234 更新许可证'],
    ['版本 2.1.1 已升级至 2.1.2', '版本 2.1.1 已完成测试'],
    ['不是 A，而是 B', '不是 A，而是 C'],
  ])('不是同一事实就不销账：%s / %s', (signal, write) => {
    expect(writtenSignalMatches(signal, write)).toBe(false)
  })

  it('同一消息其他句子的锚点和高覆盖不能代替该句的证据', () => {
    const origin = '以后用 pnpm 管理依赖；本机数据库版本是 2.1.1，已完成测试和配置'
    const write = '本机数据库版本是 2.1.1，已完成测试和配置'
    expect(writtenSignalMatches('以后用 pnpm 管理依赖', write, origin)).toBe(false)
    expect(writtenSignalMatches('本机数据库版本是 2.1.1，已完成测试和配置', write, origin)).toBe(true)
  })

  it('空信号/空写入永不匹配，避免无内容销账', () => {
    expect(writtenSignalMatches('', '任意内容')).toBe(false)
    expect(writtenSignalMatches('以后用 pnpm', '')).toBe(false)
  })
})
