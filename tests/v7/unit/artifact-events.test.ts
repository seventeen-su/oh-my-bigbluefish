import { describe, expect, it, vi } from 'vitest'
import { createEventCapture } from '../../../packages/v7/src/adapters/dsh/events.js'
import type { JobQueue } from '../../../packages/v7/src/ports/jobs.js'
import type { Store } from '../../../packages/v7/src/ports/store.js'

function capture(onArtifact?: () => void) {
  const recordArtifact = vi.fn<Store['recordArtifact']>().mockResolvedValue(undefined)
  const enqueue = vi.fn<JobQueue['enqueue']>().mockResolvedValue(null)
  let listener: (session: unknown, event: unknown) => unknown
  const handle = createEventCapture({
    ctx: { on: (_type, sink) => { listener = sink as typeof listener } },
    store: { recordArtifact } as unknown as Store,
    queue: { enqueue } as unknown as JobQueue,
    resolveIdentity: async () => undefined,
    ...(onArtifact === undefined ? {} : { onArtifact }),
  })
  const emit = (seq: number, type: string, data: unknown) => listener({ id: 's', header: { cwd: '/fixture' } }, { seq, type, data })
  return { emit, handle, recordArtifact, enqueue }
}

describe('宿主事件捕获与抽取投递', () => {
  it('没装观察者也按 artifact 投递，重复事件复用键，不同事件不互相吞掉', async () => {
    const { emit, handle, recordArtifact, enqueue } = capture()
    for (const seq of [1, 2, 1]) emit(seq, 'goal/change', { objective: 'finish' })
    handle.dispose()
    emit(3, 'goal/change', { objective: 'late' })
    await handle.drain()
    expect(handle.captured).toBe(3)
    const ids = recordArtifact.mock.calls.map(([data]) => data.id)
    expect(ids[0]).not.toBe(ids[1])
    expect(ids[0]).toBe(ids[2])
    expect(enqueue.mock.calls).toEqual(ids.map(artifactId => [
      'omb.extract', { trigger: 'artifact-event', artifactId }, { singletonKey: `extract:artifact:${artifactId}`, retryLimit: 3 },
    ]))
  })

  it('大载荷保留可解析的抽取字段，观察者失败不阻断入队', async () => {
    const { emit, handle, recordArtifact, enqueue } = capture(() => { throw new Error('observer failed') })
    const text = '🧪\\\n"'.repeat(10_000)
    emit(1, 'subagent/end', { lastAssistantMessage: text })
    emit(2, 'team/task', { task: { id: 'task-6', subject: '抽取', status: 'blocked', description: text } })
    handle.dispose()
    await handle.drain()
    expect(enqueue).toHaveBeenCalledTimes(2)
    for (const [event] of recordArtifact.mock.calls) {
      expect(event.content.length).toBeLessThanOrEqual(16_384)
      expect(event.metadata).toMatchObject({ truncated: true, seq: expect.any(Number) })
      const compact = JSON.parse(event.content) as Record<string, unknown>
      if (event.kind === 'team/task') expect(compact).toMatchObject({ taskId: 'task-6', status: 'blocked', title: '抽取' })
      else expect(compact['content']).toEqual(expect.stringContaining('🧪'))
    }
  })

  it('不可序列化的事件只计入失败，不向宿主抛错或投递空任务', async () => {
    const { emit, handle, enqueue } = capture()
    expect(() => emit(1, 'job/settled', { result: 1n })).not.toThrow()
    handle.dispose()
    await handle.drain()
    expect(handle.errors).toBe(1)
    expect(enqueue).not.toHaveBeenCalled()
  })
})
