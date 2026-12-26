import { describe, expect, it } from 'vitest'
import {
  buildT1QueryPlan,
  hasRecallIntent,
  hasStrongSignal,
  isRecallTriggerEvent,
  prefetchAnchorsMatch,
  recallContentFingerprint,
  scenarioForT1,
  shouldRecallOnPreStep,
  shouldRecallToolResult,
  stepKeyOf,
  toolFailed,
} from '../../../plugin/v7/t1.js'

describe('T1 步键', () => {
  it('给定 turn 与 step 当取步键则拼成 turn:step', () => {
    expect(stepKeyOf({ turn: 2, step: 3 })).toBe('2:3')
    expect(stepKeyOf({ turn: 0, step: 0 })).toBe('0:0')
  })

  it('给定缺 step 或非安全整数当取步键则返回 undefined', () => {
    expect(stepKeyOf({ turn: 2 })).toBeUndefined()
    expect(stepKeyOf({ step: 2 })).toBeUndefined()
    expect(stepKeyOf({ turn: 1.5, step: 1 })).toBeUndefined()
    expect(stepKeyOf({ turn: Number.NaN, step: 1 })).toBeUndefined()
    expect(stepKeyOf({ turn: -1, step: 1 })).toBeUndefined()
  })
})

describe('T1 跨 step 内容指纹', () => {
  const base = {
    sessionId: 'session-fp',
    query: 'ENOENT 工具失败 排查',
    result: 'ENOENT missing-file',
  }

  it('给定同一 session+query+result 当取内容指纹则稳定', () => {
    const first = recallContentFingerprint(base)
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(recallContentFingerprint({ ...base })).toBe(first)
  })

  it('给定 session/query/result 任一不同当取内容指纹则不同', () => {
    const first = recallContentFingerprint(base)
    expect(recallContentFingerprint({ ...base, sessionId: 'session-other' })).not.toBe(first)
    expect(recallContentFingerprint({ ...base, query: 'EACCES 工具失败 排查' })).not.toBe(first)
    expect(recallContentFingerprint({ ...base, result: 'EACCES' })).not.toBe(first)
  })
})

describe('T1 回忆意图', () => {
  it.each([
    ['上次那个报错怎么修的', true],
    ['1.根据现有数据和记忆继续优化自动召回和记忆提醒的逻辑和准确性', true],
    ['结合已有记忆核对默认工作区的归属', true],
    ['参考记忆模块的样式', false],
    ['根据现有数据继续优化', false],
    ['继续之前的状态机改造', true],
    ['现在进度到哪了', true],
    ['重启后服务正常吗，之前失败过', true],
    ['continue from where we left off', true],
    ['还记得我们之前的约定吗', true],
    ['定位到根因了吗', true],
    ['列出当前目录', false],
    ['请在 README 里补一段说明', false],
    ['hello world', false],
    // 过宽单词单独出现不再算回忆意图。
    ['继续', false],
    ['继续做', false],
    ['当前状态', false],
    ['为什么', false],
    ['之前', false],
    ['error', false],
    ['这个怎么解决', false],
  ])('给定 %s 当判断回忆意图则 %s', (text, expected) => {
    expect(hasRecallIntent(text)).toBe(expected)
  })
})

describe('T1 强信号', () => {
  it.each([
    ['cat E:\\Program\\Oh-My-BigBlueFish\\docs\\v7\\SPEC.md', true],
    ['plugin/v7/index.ts', true],
    ['docs/ARCHITECTURE.md', true],
    ['ENOENT', true],
    ['TS2345', true],
    ['OMB_DATABASE_URL', true],
    ['`sessionProjections`', true],
    ['mem_0123abcd-0000-4000-8000-000000000000', true],
    ['task-76', true],
    ['tree-db87b6c8e520ae19', true],
    ['HTTP 500', true],
    // 普通文件名/变量/camelCase/kebab 不再单独触发。
    ['missing-file', false],
    ['sessionProjections', false],
    ['ES2023', false],
    ['cat missing-file', false],
    ['spec.md', false],
    ['git status', false],
    ['npm test', false],
    ['v7:typecheck', false],
    ['ls', false],
    ['hello world', false],
    ['404 原因', false],
  ])('给定 %s 当判断强信号则 %s', (text, expected) => {
    expect(hasStrongSignal(text)).toBe(expected)
  })
})

describe('T1 工具失败', () => {
  it('给定 isError 当判断失败则为 true', () => {
    expect(toolFailed(true, '')).toBe(true)
    // 结构化 isError 优先于文本：即使文本写着“0 errors”也是失败。
    expect(toolFailed(true, '0 errors')).toBe(true)
  })

  it.each([
    ['exit code 1', true],
    ['Process exited with code 1', true],
    ['构建失败：类型错误', true],
    ['TypeError: x is not a function', true],
    ['EACCES permission denied', true],
    ['"ok": false', true],
    ['all good', false],
    ['total 0', false],
    ['0 errors from 0 warnings', false],
    ['no error', false],
    ['没有错误', false],
    ['0 failures', false],
  ])('给定输出 %s 当判断失败则 %s', (text, expected) => {
    expect(toolFailed(false, text)).toBe(expected)
  })
})

describe('T1 事件触发', () => {
  it.each([
    ['compaction/start', true],
    ['compaction/summary', true],
    ['compaction/end', true],
    ['team/task', true],
    ['goal/change', true],
    // subagent/start|end 是 Cordis 生命周期事件，不是 session/event。
    ['subagent/end', false],
    ['subagent/catalog', false],
    ['task/changed', false],
    ['tool/result', false],
    ['session/title', false],
  ])('给定事件 %s 当判断触发则 %s', (type, expected) => {
    expect(isRecallTriggerEvent(type)).toBe(expected)
  })
})

describe('T1 pre-step 闸门', () => {
  it('给定待消费事件当判断 pre-step 召回则为 true', () => {
    expect(shouldRecallOnPreStep({ pending: true, text: '' })).toBe(true)
  })

  it('给定明确回忆意图当判断 pre-step 召回则为 true', () => {
    expect(shouldRecallOnPreStep({ pending: false, text: '上次的失败日志在哪' })).toBe(true)
  })

  it('给定用户消息含路径当判断 pre-step 召回则为 true', () => {
    expect(shouldRecallOnPreStep({ pending: false, text: '看下 docs/ARCHITECTURE.md' })).toBe(true)
  })

  it('给定普通用户消息/裸文件名当判断 pre-step 召回则为 false', () => {
    expect(shouldRecallOnPreStep({ pending: false, text: '列出当前目录' })).toBe(false)
    expect(shouldRecallOnPreStep({ pending: false, text: '看下 README.md' })).toBe(false)
    expect(shouldRecallOnPreStep({ pending: false, text: '' })).toBe(false)
  })
})

describe('T1 工具结果闸门', () => {
  it('给定工具失败当判断工具结果召回则为 true', () => {
    expect(shouldRecallToolResult({ failed: true, argumentsText: '', resultText: '' })).toBe(true)
  })

  it('给定成功工具但参数含路径当判断工具结果召回则为 false（参数不是新信息）', () => {
    expect(shouldRecallToolResult({
      failed: false,
      argumentsText: 'cat ./docs/missing-file.md',
      resultText: 'ok',
    })).toBe(false)
  })

  it('给定成功工具但结果含错误码当判断工具结果召回则为 true', () => {
    expect(shouldRecallToolResult({
      failed: false,
      argumentsText: '',
      resultText: 'EACCES 拒绝访问',
    })).toBe(true)
  })

  it('给定成功 grep 结果只有路径当判断工具结果召回则为 false', () => {
    expect(shouldRecallToolResult({
      failed: false,
      argumentsText: 'rg "strict" packages/v7',
      resultText: 'packages/v7/src/retrieval/engine.ts:120: strict',
    })).toBe(false)
  })

  it('给定成功工具结果含版本号/commit 当判断工具结果召回则为 true', () => {
    expect(shouldRecallToolResult({
      failed: false,
      argumentsText: '',
      resultText: '当前版本 v7.4.0，提交 53ddf00a1b2c',
    })).toBe(true)
  })

  it('给定无关成功工具当判断工具结果召回则为 false', () => {
    expect(shouldRecallToolResult({ failed: false, argumentsText: 'ls', resultText: 'total 0' })).toBe(false)
  })

  it('给定裸文件名参数当判断工具结果召回则为 false', () => {
    expect(shouldRecallToolResult({ failed: false, argumentsText: 'cat missing-file', resultText: 'ok' })).toBe(false)
  })
})

describe('T1 聚焦查询计划', () => {
  it('成功结果须与预取参数的锚点集合一致，同路径但版本变化不得复用', () => {
    const args = JSON.stringify({ command: 'cat ./docs/spec.md v2.3.4' })
    expect(prefetchAnchorsMatch(args, '已处理 v2.3.4 ./docs/spec.md')).toBe(true)
    expect(prefetchAnchorsMatch(args, '已处理 v2.3.40 ./docs/spec.md')).toBe(false)
    expect(prefetchAnchorsMatch(args, '已处理 v2.3.4 ./docs/spec.md 012345abcdef')).toBe(false)
    expect(prefetchAnchorsMatch('“回滚窗口”', '“部署清单”')).toBe(false)
    expect(prefetchAnchorsMatch('ls', 'ok')).toBe(false)
  })

  it('上一步成功工具和当前事件、用户消息不串联，普通请求不会因旧锚点触发', () => {
    const plan = buildT1QueryPlan({ userText: '列出目录', toolResult: 'mem_0123abcd ECONNRESET' })
    expect(plan.query).toBe('列出目录')
    expect(shouldRecallOnPreStep({ pending: false, text: plan.query })).toBe(false)
    const event = buildT1QueryPlan({ eventText: 'EACCES', userText: 'ENOENT', toolResult: 'ECONNRESET' })
    expect(event.query).toBe('EACCES')
    expect(buildT1QueryPlan({ toolArguments: 'cat v2.3.4', toolResult: 'v2.3.5' }).query).toBe('v2.3.5')
  })

  it('给定用户长句与错误工具结果当拆成聚焦 fulltext/vector', () => {
    const plan = buildT1QueryPlan({
      userText: '列出当前目录并解释为什么会这样',
      toolName: 'bash',
      toolArguments: 'cat ./docs/SPEC.md',
      toolResult: 'ENOENT: no such file, open ./docs/SPEC.md',
      failedTool: true,
    })
    // fulltext 只放精确信号：路径与 errno，不放“列出当前目录”这类自然语言。
    expect(plan.fulltext).toContain('ENOENT')
    expect(plan.fulltext).toContain('./docs/SPEC.md')
    expect(plan.fulltext).not.toContain('列出当前目录')
    // vector 只看当前失败工具，不混用户长句。
    expect(plan.vector).toContain('工具失败 bash')
    expect(plan.vector).toContain('ENOENT')
    expect(plan.vector).not.toContain('列出当前目录')
    // 兼容 query 是聚焦字段的拼接，不是历史轮次 blob。
    expect(plan.query).toContain('ENOENT')
    expect(plan.query).not.toContain('列出当前目录并解释为什么会这样')
  })

  it('给定 compaction 摘要事件当 vector 使用事件文本而不是 JSON', () => {
    const plan = buildT1QueryPlan({
      eventText: '压缩摘要：正在修 T1 触发频率',
      userText: '继续',
    })
    expect(plan.vector).toContain('压缩摘要')
    expect(plan.vector).not.toContain('{"')
    expect(plan.query).not.toContain('{"')
  })

  it('给定只有普通聊天当计划为空，调用方不得注入空壳', () => {
    const plan = buildT1QueryPlan({ userText: '你好' })
    expect(plan.fulltext).toBe('')
    expect(plan.vector).toBe('你好')
    expect(plan.query).toBe('你好')
    expect(buildT1QueryPlan({}).query).toBe('')
  })

  it('给定显式路径当 fulltext 保留路径 token', () => {
    const plan = buildT1QueryPlan({ userText: '看看 plugin/v7/hooks.ts 的历史原因' })
    expect(plan.fulltext).toContain('plugin/v7/hooks.ts')
    expect(plan.vector).toContain('看看')
  })
})

describe('T1 场景', () => {
  it('失败工具只看当前工具结果，优先 tool-error', () => {
    expect(scenarioForT1({ failedTool: true, userText: '上次是怎么修的', turn: 1 })).toBe('tool-error')
  })

  it('明确回忆意图切到 last-time；首轮为 session-start；其余 manual', () => {
    expect(scenarioForT1({ failedTool: false, lastTime: true })).toBe('last-time')
    expect(scenarioForT1({ failedTool: false, turn: 1 })).toBe('session-start')
    expect(scenarioForT1({ failedTool: false, turn: 3 })).toBe('manual')
  })
})
