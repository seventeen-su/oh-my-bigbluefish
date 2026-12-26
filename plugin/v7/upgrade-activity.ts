import { asRecord, methodOf, readService, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'

export type UpgradeAgentActivity = 'idle' | 'busy' | 'unavailable'

export interface UpgradeActivity {
  status(): UpgradeAgentActivity
  watch(onChange: () => void): () => void
}

interface IdleProbe {
  failed?: true
  finish?: (idle: boolean) => void
}

interface ActivityBinding {
  readonly scope: HostContextLike
  readonly probes: Map<object, IdleProbe>
  readonly off: (() => void)[]
  discover?(agent: unknown): void
  coreReady: boolean
  notificationQueued: boolean
}

const CORE_EVENTS = ['agent/status', 'agent/created', 'agent/disposed'] as const
const INBOX_EVENTS = ['agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded'] as const

function readAgents(ctx: HostContextLike): readonly unknown[] | undefined {
  try {
    const list = methodOf(readService(ctx, 'agents'), 'list')?.()
    return Array.isArray(list) ? list : undefined
  } catch {
    return undefined
  }
}

function activityOf(agent: unknown, probes: ReadonlyMap<object, IdleProbe> | undefined): UpgradeAgentActivity {
  try {
    const row = asRecord(agent)
    const status = row?.['status']
    if (status === 'running') return 'busy'
    if (row === undefined || status !== 'idle') return 'unavailable'
    const probe = probes?.get(row)
    if (probe !== undefined) return probe.failed === true ? 'unavailable' : 'busy'
    const inbox = row['inbox']
    // 老宿主可能只提供实时 status；已提供但结构无效的收件箱不能证明空闲。
    if (inbox === undefined) return 'idle'
    const turns = asRecord(inbox)?.['nextTurn']
    if (!Array.isArray(turns)) return 'unavailable'
    // nextStep 还包含 inject() 的非唤醒上下文，可能在 idle 中永久保留。
    return turns.length === 0 ? 'idle' : 'busy'
  } catch {
    return 'unavailable'
  }
}

/** 回调可能处于串行的 agent/created；不返回等待其他 Agent 的 Promise，也不抛宿主。 */
function detachCall(callback: () => unknown): void {
  try { void Promise.resolve(callback()).catch(() => {}) } catch { /* 宿主卸载和事件通知彼此独立。 */ }
}

function followIdle(whenIdle: () => unknown, probe: IdleProbe): void {
  // Promise 不可取消；只持有可断开的探针，不在长时间运行的 Agent 上保留 OMB 实例。
  const fulfilled = (): void => { probe.finish?.(true) }
  const rejected = (): void => { probe.finish?.(false) }
  try { void Promise.resolve(whenIdle()).then(fulfilled, rejected) } catch { queueMicrotask(rejected) }
}

function forgetProbe(binding: ActivityBinding, agent: object): void {
  const probe = binding.probes.get(agent)
  if (probe === undefined) return
  probe.finish = undefined
  binding.probes.delete(agent)
}

/** 只读同一宿主的实时 Agent；监听仅在待升级期间启用。 */
export function createUpgradeActivity(ctx: HostContextLike): UpgradeActivity {
  let binding: ActivityBinding | undefined
  let generation = 0
  let offInject: (() => void) | undefined
  const listeners = new Set<{ readonly callback: () => void }>()
  const notify = (): void => {
    for (const entry of [...listeners]) {
      if (listeners.has(entry)) detachCall(entry.callback)
    }
  }

  const retire = (current: ActivityBinding): void => {
    if (binding !== current) return
    binding = undefined
    for (const agent of current.probes.keys()) forgetProbe(current, agent)
    for (const off of current.off.splice(0)) detachCall(off)
  }

  const bind = (scope: HostContextLike, owner: number): (() => void) | undefined => {
    if (generation !== owner || listeners.size === 0) return undefined
    if (binding !== undefined) retire(binding)
    const current: ActivityBinding = { scope, probes: new Map(), off: [], coreReady: false, notificationQueued: false }
    binding = current
    const notifyLater = (): void => {
      if (binding !== current || current.notificationQueued) return
      current.notificationQueued = true
      queueMicrotask(() => {
        current.notificationQueued = false
        if (binding === current) notify()
      })
    }
    const observed = new WeakSet<object>()
    const observeIdle = (value: unknown, discovered = false): void => {
      const agent = asRecord(value)
      if (agent === undefined || current.probes.has(agent) || (discovered && observed.has(agent))) return
      try {
        // running 已有 status 唤醒；idle 可能是 AgentLoop 创建或排队时的维护阶段。
        if (agent['status'] !== 'idle') return
        observed.add(agent)
        const whenIdle = methodOf(agent, 'whenIdle')
        if (whenIdle === undefined) return
        const probe: IdleProbe = { finish: idle => {
          if (idle) forgetProbe(current, agent)
          else {
            // 通知与读状态不自发重试；真实状态变化或重新绑定后才再核对。
            probe.failed = true
            probe.finish = undefined
          }
          notifyLater()
        } }
        current.probes.set(agent, probe)
        followIdle(whenIdle, probe)
      } catch {
        current.probes.set(agent, { failed: true })
        notifyLater()
      }
    }
    // 注册早于串行 created。前置监听器尚未放行时，读到新句柄本身也得启动一次观察。
    current.discover = agent => observeIdle(agent, true)
    const eventHost = typeof scope.on === 'function' ? scope : ctx
    const subscribe = (event: typeof CORE_EVENTS[number] | typeof INBOX_EVENTS[number]): boolean => {
      try {
        const off = eventHost.on?.(event, payload => {
          if (binding !== current) return
          try {
            const eventPayload = asRecord(payload)
            const agent = asRecord(eventPayload?.['agent'])
            if (agent !== undefined && (event === 'agent/disposed'
              || (event === 'agent/status' && eventPayload?.['status'] === 'running' && current.probes.get(agent)?.failed === true))) {
              forgetProbe(current, agent)
            }
            if (event === 'agent/created' || event === 'agent/inbox/inserted'
              || (event === 'agent/status' && eventPayload?.['status'] === 'idle')) observeIdle(agent)
          } catch {
            // 只观察通知，宿主传来的异常数据不能破坏生命周期。
          } finally {
            // 同步通知抢占，但不使用事件携带的状态作为清单快照。
            notify()
          }
        }, { global: true, ...(event === 'agent/created' ? { prepend: true } : {}) })
        if (typeof off !== 'function') return false
        current.off.push(off as () => void)
        return true
      } catch {
        return false
      }
    }
    current.coreReady = CORE_EVENTS.every(subscribe)
    if (current.coreReady) {
      for (const event of INBOX_EVENTS) subscribe(event)
      for (const agent of readAgents(scope) ?? []) observeIdle(agent)
    } else {
      for (const off of current.off.splice(0)) detachCall(off)
    }
    notifyLater()
    return () => {
      if (binding !== current) return
      retire(current)
      notify()
    }
  }

  return {
    status() {
      const current = binding
      if (listeners.size > 0 && current?.coreReady !== true) return 'unavailable'
      const agents = readAgents(current?.scope ?? ctx)
      if (agents === undefined) return 'unavailable'
      try {
        let incomplete = false
        for (const agent of agents) {
          current?.discover?.(agent)
          const state = activityOf(agent, current?.probes)
          if (state === 'busy') return state
          if (state === 'unavailable') incomplete = true
        }
        return incomplete || binding !== current ? 'unavailable' : 'idle'
      } catch {
        return 'unavailable'
      }
    },
    watch(callback) {
      const listener = { callback }
      listeners.add(listener)
      if (listeners.size === 1) {
        const owner = ++generation
        if (typeof ctx.inject === 'function') {
          try {
            const injection = ctx.inject(['agents'], scope => bind(scope, owner))
            offInject = typeof injection === 'function' ? () => injection() : methodOf(injection, 'dispose')
          } catch {
            bind(ctx, owner)
          }
        } else bind(ctx, owner)
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size !== 0) return
        generation += 1
        if (binding !== undefined) retire(binding)
        const dispose = offInject
        offInject = undefined
        if (dispose !== undefined) detachCall(dispose)
      }
    },
  }
}
