import { describe, expect, it, vi } from 'vitest'
import type { HostContextLike } from '../../../packages/v7/src/adapters/dsh/host.js'
import { createUpgradeActivity } from '../../../plugin/v7/upgrade-activity.js'

function host(initial: unknown = []) {
  const registry = { entries: initial, list() { return this.entries } }
  const events = new Map<string, (payload: never) => unknown>()
  const ctx: HostContextLike = {
    get: name => name === 'agents' ? registry : undefined,
    on(name, callback, options) {
      expect(options).toEqual({ global: true, ...(name === 'agent/created' ? { prepend: true } : {}) })
      events.set(name, callback)
      return () => events.delete(name)
    },
  }
  return {
    ctx, registry, events,
    emit: (event: string, agent: unknown): unknown => events.get(event)?.({ agent, status: (agent as { status?: unknown })?.status } as never),
  }
}

async function flushNotifications(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => { throw new Error('尚未建好 Promise') }
  const promise = new Promise<void>(finish => { resolve = finish })
  return { promise, resolve }
}

describe('自主升级的 Agent 活动监视', () => {
  it('每次都读实时清单；缺失或无效与空清单不同，旧宿主明确 idle 可用', () => {
    const { ctx, registry, events } = host()
    const activity = createUpgradeActivity(ctx)
    expect(activity.status()).toBe('idle')
    registry.entries = [{ status: 'idle' }]
    expect(activity.status()).toBe('idle')
    registry.entries = [null, { status: 'queued' }]
    expect(activity.status()).toBe('unavailable')
    registry.entries = [null, { status: 'running' }]
    expect(activity.status()).toBe('busy')
    registry.entries = [{ status: 'idle', inbox: {} }]
    expect(activity.status()).toBe('unavailable')
    registry.entries = {}
    expect(activity.status()).toBe('unavailable')
    expect(createUpgradeActivity({ get() { throw new Error('服务未启动') } }).status()).toBe('unavailable')
    expect(createUpgradeActivity({}).status()).toBe('unavailable')
    expect(events.size).toBe(0)
  })

  it('空闲 Agent 存留的 nextStep 上下文不阻滞；nextTurn 待处理，清空时唤醒', async () => {
    const nextTurn: object[] = []
    const agent = { status: 'idle', inbox: { nextTurn, nextStep: [{ source: { kind: 'plugin:injected' } }] } }
    const { ctx, emit } = host([agent])
    const activity = createUpgradeActivity(ctx)
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    await flushNotifications()
    expect(activity.status()).toBe('idle')
    changes.length = 0
    nextTurn.push({ id: 'queued' })
    emit('agent/inbox/inserted', agent)
    expect(changes).toEqual(['busy'])
    nextTurn.pop()
    emit('agent/inbox/discarded', agent)
    expect(changes).toEqual(['busy', 'idle'])
    off()
  })

  it('父子一并计数；忙事件立即通知，只有最后一个自然 idle 才就绪', async () => {
    const parent = { id: 'parent', status: 'running' }
    const child = { id: 'child', status: 'running' }
    const { ctx, emit, events, registry } = host([parent, child])
    const activity = createUpgradeActivity(ctx)
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    await flushNotifications()
    expect(changes).toEqual(['busy'])
    parent.status = 'idle'
    emit('agent/status', parent)
    expect(changes.at(-1)).toBe('busy')
    child.status = 'idle'
    emit('agent/status', child)
    expect(changes.at(-1)).toBe('idle')
    child.status = 'running'
    emit('agent/status', child)
    expect(changes.at(-1)).toBe('busy')
    registry.entries = [parent]
    emit('agent/disposed', child)
    expect(changes).toEqual(['busy', 'busy', 'idle', 'busy', 'idle'])
    const stale = events.get('agent/status')
    off(); off()
    expect(events.size).toBe(0)
    stale?.({ agent: parent } as never)
    expect(changes).toHaveLength(5)
  })

  it('串行 created 回调不等 Agent；已看见的维护结束时即使没有 status 也会通知', async () => {
    const opening = deferred()
    const child = { id: 'child', status: 'idle', whenIdle: vi.fn(() => opening.promise) }
    const { ctx, emit, registry } = host()
    const activity = createUpgradeActivity(ctx)
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    await flushNotifications()
    registry.entries = [child]
    expect(emit('agent/created', child)).toBeUndefined()
    emit('agent/inbox/inserted', child)
    expect(child.whenIdle).toHaveBeenCalledOnce()
    expect(activity.status()).toBe('busy')
    opening.resolve()
    await flushNotifications()
    expect(changes.at(-1)).toBe('idle')
    off()
  })

  it('串行创建较早的监听者还没放行时，快照仍能看出新句柄没完成', async () => {
    const opening = deferred()
    const { ctx, registry } = host()
    const activity = createUpgradeActivity(ctx)
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    await flushNotifications()
    const child = { id: 'child', status: 'idle', whenIdle: vi.fn(() => opening.promise) }
    registry.entries = [child]
    // 注册表已进入，串行 agent/created 尚未轮到本监听者。
    expect(activity.status()).toBe('busy')
    expect(activity.status()).toBe('busy')
    opening.resolve()
    await flushNotifications()
    expect(changes.at(-1)).toBe('idle')
    expect(activity.status()).toBe('idle')
    expect(child.whenIdle).toHaveBeenCalledOnce()
    off()
  })

  it('观察不到关键生命周期时不在 watch 中证明空闲', async () => {
    const base = host()
    const activity = createUpgradeActivity({
      ...base.ctx,
      on(name, callback, options) {
        if (name === 'agent/disposed') throw new Error('本宿主无此信号')
        return base.ctx.on?.(name, callback, options)
      },
    })
    expect(activity.status()).toBe('idle')
    const changed = vi.fn()
    const off = activity.watch(changed)
    expect(activity.status()).toBe('unavailable')
    await flushNotifications()
    expect(changed).toHaveBeenCalledOnce()
    off()
    expect(base.events.size).toBe(0)
  })

  it('whenIdle 拒绝后视作不明，不自发重试；真实状态变化可重新核对', async () => {
    const whenIdle = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('不确定的活动'))
      .mockResolvedValue(undefined)
    const agent = { status: 'idle', whenIdle }
    const { ctx, emit } = host([agent])
    const activity = createUpgradeActivity(ctx)
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    await flushNotifications()
    expect(activity.status()).toBe('unavailable')
    expect(changes).toEqual(['unavailable'])
    emit('agent/inbox/inserted', agent)
    expect(whenIdle).toHaveBeenCalledOnce()
    agent.status = 'running'
    emit('agent/status', agent)
    expect(changes.at(-1)).toBe('busy')
    agent.status = 'idle'
    emit('agent/status', agent)
    await flushNotifications()
    expect(changes.at(-1)).toBe('idle')
    expect(whenIdle).toHaveBeenCalledTimes(2)
    off()
  })

  it('支持晚到的注入作用域；旧作用域和未结的探针在离开后不能唤醒新一代', async () => {
    const oldWork = deferred()
    const replacementWork = deferred()
    const oldAgent = { id: 'same', status: 'idle', whenIdle: () => oldWork.promise }
    const replacement = { id: 'same', status: 'idle', whenIdle: () => replacementWork.promise }
    const first = host([oldAgent])
    const second = host([replacement])
    let activate: (scope: HostContextLike) => unknown = () => { throw new Error('未注册注入') }
    const dependency = { dispose: vi.fn() }
    const activity = createUpgradeActivity({ inject(names, callback) {
      expect(names).toEqual(['agents'])
      activate = callback
      return dependency
    } })
    const changes: string[] = []
    const off = activity.watch(() => { changes.push(activity.status()) })
    expect(activity.status()).toBe('unavailable')
    const offFirst = activate(first.ctx) as () => void
    await flushNotifications()
    expect(changes).toEqual(['busy'])
    offFirst()
    expect(first.events.size).toBe(0)
    expect(activity.status()).toBe('unavailable')
    const offSecond = activate(second.ctx) as () => void
    await flushNotifications()
    expect(activity.status()).toBe('busy')
    expect(changes).toEqual(['busy', 'unavailable', 'busy'])
    oldWork.resolve()
    await flushNotifications()
    expect(changes).toHaveLength(3)
    off()
    expect(activate(first.ctx)).toBeUndefined()
    replacementWork.resolve()
    await flushNotifications()
    offSecond()
    expect(second.events.size).toBe(0)
    expect(dependency.dispose).toHaveBeenCalledOnce()
    expect(changes).toHaveLength(3)
  })
})
