import { createHash } from 'node:crypto'
import type { Store } from '../../ports/store.js'
import type { JobQueue, Logger } from '../../ports/jobs.js'
import type { ProjectIdentity } from '../../domain/project-identity.js'
import { projectIdentityResolver } from '../git/identity.js'
import type { HostContextLike } from './host.js'
import { asRecord } from './host.js'

// DSH 没有 report 事件：报告来自 subagent/end.lastAssistantMessage、job/settled.result
// 或子会话最后一条 assistant/message；这里按事件前缀捕获，后台抽取再解释。
const CAPTURE_PREFIXES = ['goal/', 'team/', 'task/', 'subagent/', 'job/', 'compaction/', 'session/title']
const MAX_CONTENT = 16_384

export interface EventCaptureHandle {
  readonly events: number
  readonly captured: number
  readonly errors: number
  dispose(): void
  drain(): Promise<void>
}

function sessionIdOf(session: unknown): string | undefined {
  const record = asRecord(session)
  const id = record?.['id'] ?? record?.['sessionId']
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined
}

function eventId(sessionId: string, seq: number): string {
  return `art_${createHash('sha256').update(`${sessionId}:${seq}`).digest('hex').slice(0, 32)}`
}

/** 先缩减超长事件的可抽取字段，再序列化；截断 JSON 本身会使整条事件无法消费。 */
function compactContent(data: unknown, raw: string): string {
  const input = asRecord(data) ?? {}
  const goal = asRecord(input['goal']) ?? input
  const task = asRecord(input['task']) ?? input
  const report = input['lastAssistantMessage'] ?? input['result'] ?? input['content']
  const body = typeof report === 'string' ? report : JSON.stringify(report)
  // 不截断项目键和收敛键：截出同一前缀可能把两个任务错误合并。
  const identity = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
  for (let limit = MAX_CONTENT; limit >= 128; limit /= 2) {
    const clip = (value: unknown): string | undefined => typeof value === 'string'
      ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') : undefined
    const content = JSON.stringify({
      projectKey: identity(input['projectKey']), cwd: identity(input['cwd']),
      goalId: identity(input['goalId'] ?? goal['id']), objective: clip(goal['objective'] ?? input['objective']),
      taskId: identity(task['id'] ?? input['taskId']), status: identity(task['status'] ?? goal['status']),
      title: clip(task['title'] ?? task['subject'] ?? task['name']), description: clip(task['description'] ?? task['body']),
      content: clip(body),
      ...(body === undefined && goal['objective'] === undefined && task['title'] === undefined ? { preview: clip(raw) } : {}),
    })
    if (content.length <= MAX_CONTENT) return content
  }
  return JSON.stringify({ preview: raw.slice(0, 2_000) })
}

export function createEventCapture(options: {
  ctx: HostContextLike | undefined
  store: Store
  logger?: Logger
  /** 等待结构升级期间跳过 OMB 落库；宿主事件自身照常投递和持久化。 */
  ready?: () => boolean | Promise<boolean>
  /** 原始事件观察者：采用证据 / T1 触发用；不改变 artifact 捕获语义。 */
  onEvent?: (sessionId: string, type: string, data: unknown) => void | Promise<void>
  /**
   * 项目身份解析。组合根注入与工具上下文共用的解析器/缓存；缺省时捕获器自己建
   * 一个（仍然每个 cwd 只解析一次，绝不轮询）。
   */
  resolveIdentity?: (cwd: string, sessionId: string) => Promise<ProjectIdentity | undefined>
  /**
   * artifact 落库成功后的定向触发：只告诉下游“这个 artifact 可以抽取了”，
   * 不让后台等下一格 15 分钟兜底。失败只记日志，兜底 timer 仍会补跑。
   */
  onArtifact?: (artifact: { readonly id: string; readonly kind: string; readonly sessionId?: string }) => void
  /** 入队与可选观察者独立；组合根只传 queue 也会触发定向抽取。 */
  readonly queue?: JobQueue
}): EventCaptureHandle {
  let events = 0
  let captured = 0
  let errors = 0
  let disposed = false
  const pending = new Set<Promise<void>>()
  const track = (work: Promise<void>): Promise<void> => {
    pending.add(work)
    return work.finally(() => { pending.delete(work) })
  }
  let off: (() => void) | undefined
  const fallbackIdentity = options.resolveIdentity === undefined
    ? projectIdentityResolver()
    : undefined
  const resolveIdentity = options.resolveIdentity
    ?? ((cwd: string, sessionId: string) => fallbackIdentity?.resolve(cwd, sessionId) ?? Promise.resolve(undefined))

  const observe = (session: unknown, event: unknown): void | Promise<void> => {
    if (disposed) return
    events += 1
    const sessionId = sessionIdOf(session)
    const sessionRecord = asRecord(session)
    const header = asRecord(sessionRecord?.['header'])
    const cwd = typeof header?.['cwd'] === 'string' && header['cwd'].trim().length > 0 ? header['cwd'] : undefined
    const record = asRecord(event)
    if (record === undefined) return
    const type = typeof record['type'] === 'string' ? record['type'] : undefined
    const seq = typeof record?.['seq'] === 'number' && Number.isSafeInteger(record['seq']) ? record['seq'] : undefined
    if (sessionId === undefined || type === undefined || seq === undefined) return
    let observation: void | Promise<void> = undefined
    try {
      observation = options.onEvent?.(sessionId, type, record['data'])
    } catch (error) {
      options.logger?.warn('session/event 观察者失败', error instanceof Error ? error.message : String(error))
    }
    const observed = observation === undefined ? undefined : track(observation.catch(error => {
      options.logger?.warn('session/event 采用证据处理失败', error instanceof Error ? error.message : String(error))
    }))
    if (!CAPTURE_PREFIXES.some(prefix => type.startsWith(prefix))) return observed
    void track((async () => {
      const raw = JSON.stringify(record['data'] ?? null)
      const content = raw.length > MAX_CONTENT ? compactContent(record['data'], raw) : raw
      const artifactId = eventId(sessionId, seq)
      // 身份必须按「最近的」仓库解析（子模块/嵌套仓库不吞并父仓库），并写成稳定
      // projectId：T0 的当前项目查询和生活周期里的后台抽取都读同一个键。
      // 解析失败时退回旧语义（cwd），保证事件原文仍可检索。
      const identity = cwd === undefined
        ? undefined
        : await resolveIdentity(cwd, sessionId).catch(() => undefined)
      const projectKey = identity?.projectId ?? cwd
      await options.store.recordArtifact({
        id: artifactId,
        sessionId,
        kind: type,
        content,
        source: 'dsh-event',
        metadata: {
          seq,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(projectKey === undefined ? {} : { projectKey }),
          ...(identity === undefined
            ? {}
            : {
                projectId: identity.projectId,
                workspaceId: identity.workspaceId,
                ...(identity.repositoryId === undefined ? {} : { repositoryId: identity.repositoryId }),
                ...(identity.branchId === undefined ? {} : { branchId: identity.branchId }),
                identitySource: identity.source,
              }),
          ...(typeof record['time'] === 'number' ? { time: record['time'] } : {}),
          ...(raw.length > MAX_CONTENT ? { truncated: true, length: raw.length } : {}),
        },
      })
      try {
        options.onArtifact?.({ id: artifactId, kind: type, sessionId })
      } catch (error) {
        options.logger?.warn('artifact 观察者失败', error instanceof Error ? error.message : String(error))
      }
      try {
        if (options.queue !== undefined) {
          await options.queue.enqueue(
            'omb.extract',
            { trigger: 'artifact-event', artifactId },
            { singletonKey: `extract:artifact:${artifactId}`, retryLimit: 3 },
          )
        }
      } catch (error) {
        options.logger?.warn('artifact 抽取事件入队失败，等周期兜底', error instanceof Error ? error.message : String(error))
      }
    })().then(() => {
      captured += 1
    }).catch(error => {
      errors += 1
      options.logger?.warn('事件原文落盘失败', error instanceof Error ? error.message : String(error))
    }))
    return observed
  }

  const listener = (session: unknown, event: unknown): void | Promise<void> => {
    if (disposed) return
    const ready = options.ready?.() ?? true
    if (ready === true) return observe(session, event)
    if (ready === false || pending.size >= 64) return
    // 初次验证只在后台留一个短窗口和有界事件，不扣住宿主的分发。
    void track(ready.then(allowed => allowed ? observe(session, event) : undefined).catch(() => {}))
  }

  try {
    if (typeof options.ctx?.on === 'function') {
      const returned = options.ctx.on('session/event', listener as never)
      if (typeof returned === 'function') off = returned as () => void
    } else {
      options.logger?.warn('宿主没有 on()，事件原文捕获未接线')
    }
  } catch (error) {
    options.logger?.warn('订阅 session/event 失败', error instanceof Error ? error.message : String(error))
  }

  return {
    get events() {
      return events
    },
    get captured() {
      return captured
    },
    get errors() {
      return errors
    },
    async drain() {
      await Promise.allSettled(pending)
    },
    dispose() {
      if (disposed) return
      disposed = true
      try {
        off?.()
      } catch {
        // 注销失败不扩散。
      }
    },
  }
}
