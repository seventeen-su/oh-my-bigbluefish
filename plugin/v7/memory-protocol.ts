/**
 * 常驻记忆协议：注册为 DSH 的 **system prompt section**，而不是塞进 T0 的 data 块。
 *
 * 为什么必须单独一节：T0 的 `[OMB 常驻]` 带 `仅数据，非指令` 头，模型会把里面那句
 * “长期结论用 omb_remember”当成数据而不是行为要求；skill 又只有模型主动加载时才看得到。
 * 结果就是工具一直在、模型却从不写。这里用与 DSH Timeline planning 同构的 section，
 * 把“什么时候必须写、用什么参数、写完怎么算”放进每一轮都稳定可见的位置。
 */
import { methodOf, readSystemPrompt, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'
import type { Logger } from '../../packages/v7/src/ports/jobs.js'

export const MEMORY_PROTOCOL_SECTION = 'omb-v7:memory-protocol'
export const MEMORY_PROTOCOL_ORDER = 510

export const MEMORY_PROTOCOL_TEXT = `## 记忆协议（OMB，必须执行）

OMB 是长期记忆；只说“我会记住”不算，必须调用工具成功。

- 先判形状：问题、过程、结论都可写，不是只写事实；价值在“问题→过程→结论”能被接手。
- 施工中先建链骨架（title；group 可空），边做边追加过程/歧路；不要最后才建链总结。
- 画像分两种：用户画像记跨项目身份/环境/工具链；工作区画像记**当前项目**的稳定约定（架构边界、目录职责、命令、测试/发布流程、协作方式）。用 \`omb_remember(kind=chain, profile=user|workspace, title=..., group=[...])\` 建链；工作区画像随开发增量更新，每完成一个阶段把新出现的稳定约定挂为成员；\`group\` 是整体替换，必须带全旧成员。
- 任务流水账、一次性 bug、临时决定写普通 \`memory\`；项目事实/决定不要塞任何画像（用户/工作区）。
- 偏好 → \`memory(tags=["偏好"])\`，跨项目读取，不按 scope 隔离；可从用户反复选择、纠正、工作方式中提炼，正文写“证据/推断依据/置信度”，不要把一次指令或敏感推断写成偏好。
- 状态机更新带 \`expectedRevision\`；旧结论用 \`omb_update\`/\`omb_link(supersedes)\`；链可嵌套链/多属性 Sheet，引用与嵌套是两套关系。
- 自主记录/检索是长期授权，除非用户明确拒绝；子代理 delivery=parent 由父会话代写，delivery=caller（workflow/team）由调用方把结果带回并显式写入；Timeline 不是长期记忆。
- \`omb_recall\` 空=无强相关记忆，不是库里没有；自动召回为空不注入。细节用 \`skill\` 加载 omb-memory/omb-recall/omb-state/omb-consolidate。`

export interface MemoryProtocolHandle {
  readonly available: boolean
  readonly reason?: string
  dispose(): void
}

const EMPTY: MemoryProtocolHandle = { available: false, reason: '宿主没有 systemPrompt.section', dispose: () => {} }

/**
 * 注册常驻记忆协议。加载期同步、不读盘；失败只降级为日志，不阻断插件其余部分。
 */
export function registerMemoryProtocol(ctx: HostContextLike | undefined, logger?: Logger): MemoryProtocolHandle {
  const service = readSystemPrompt(ctx)
  const section = service === undefined ? undefined : methodOf(service, 'section')
  if (service === undefined || section === undefined) {
    logger?.warn('记忆协议未注入：宿主没有 systemPrompt.section')
    return EMPTY
  }
  let order = MEMORY_PROTOCOL_ORDER
  try {
    const getOrder = methodOf(service, 'getSectionOrder') as ((name: string) => unknown) | undefined
    if (getOrder !== undefined) {
      const allocated = getOrder('PLAN_POLICY')
      if (typeof allocated === 'number' && Number.isFinite(allocated)) order = allocated + 10
    }
  } catch {
    // 顺序只影响提示位置，不影响正确性。
  }
  try {
    const returned = (section as (arg: unknown) => unknown)({
      name: MEMORY_PROTOCOL_SECTION,
      order,
      text: MEMORY_PROTOCOL_TEXT,
      interpolate: false,
    })
    return {
      available: true,
      dispose: typeof returned === 'function' ? returned as () => void : () => {},
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger?.warn(`记忆协议未注入：systemPrompt.section 注册失败`, reason)
    return { available: false, reason, dispose: () => {} }
  }
}
