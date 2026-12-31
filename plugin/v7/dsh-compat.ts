import { asRecord, methodOf, readService, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'

export interface DshWorkspace {
  readonly id: string
  readonly path: string
  readonly title: string
}

export type DshAgentActivity = 'idle' | 'busy' | 'unavailable'

/** 读工作区注册表的快照。服务未就绪或返回无效数据不等于空清单。 */
export function readDshWorkspaceInventory(ctx: HostContextLike | undefined): readonly DshWorkspace[] | undefined {
  try {
    const registry = asRecord(readService(ctx, 'workspaceRegistry'))
    const entries = methodOf(registry, 'list')?.()
    if (!Array.isArray(entries)) return undefined
    const environments = registry?.['environments']
    const mainDirectory = methodOf(environments, 'mainDirectory') as ((id: string) => unknown) | undefined
    const workspaces: DshWorkspace[] = []
    const ids = new Set<string>()
    for (const entry of entries) {
      const record = asRecord(entry)
      if (record === undefined) return undefined
      const id = record['id']
      const title = record['title']
      if (typeof id !== 'string' || id.trim().length === 0 || ids.has(id) || typeof title !== 'string') return undefined
      // 默认环境的主目录可变。只有旧宿主直接提供工作区路径，解析失败时不能沿用旧路径。
      let path: unknown
      if (environments !== undefined || 'defaultEnvironmentId' in record) {
        const environmentId = record['defaultEnvironmentId']
        if (typeof environmentId !== 'string' || environmentId.trim().length === 0) return undefined
        path = mainDirectory?.(environmentId)
      } else {
        path = record['path']
      }
      if (typeof path !== 'string' || path.trim().length === 0) return undefined
      ids.add(id)
      workspaces.push({ id, path, title })
    }
    return workspaces
  } catch {
    return undefined
  }
}

/** 只有明确读到实时 Agent 清单且所有状态都为 idle，才能启动要求空闲的作业。 */
export function readDshAgentActivity(ctx: HostContextLike | undefined): DshAgentActivity {
  try {
    const agents = methodOf(readService(ctx, 'agents'), 'list')?.()
    if (!Array.isArray(agents)) return 'unavailable'
    let incomplete = false
    for (const agent of agents) {
      const status = asRecord(agent)?.['status']
      if (status === 'running') return 'busy'
      if (status !== 'idle') incomplete = true
    }
    return incomplete ? 'unavailable' : 'idle'
  } catch {
    return 'unavailable'
  }
}

/** 事件只唤醒调度器；工作区的内存清单可能在持久化事件后才更新。 */
export function watchDshMigrationEvents(ctx: HostContextLike | undefined, options: {
  readonly workspaceChanged: () => void
  readonly agentChanged?: () => void
}): () => void {
  const disposers: (() => void)[] = []
  let closed = false
  const observe = (name: string, callback: (payload: unknown) => void): void => {
    try {
      const off = ctx?.on?.(name, payload => {
        if (closed) return
        try {
          callback(payload)
        } catch {
          // 调度器的唤醒失败不影响宿主的持久化或 Agent 生命周期。
        }
      }, { global: true })
      if (typeof off === 'function') disposers.push(off as () => void)
    } catch {
      // 缺少单个可选事件时不阻断其余的订阅。
    }
  }
  observe('domain/changed', payload => {
    const change = asRecord(payload)
    if (change?.['domain'] === 'workspace'
      && (change['table'] === '' || change['table'] === 'workspaces' || change['table'] === 'environments')
      && (change['operation'] === 'put' || change['operation'] === 'deleted')) options.workspaceChanged()
  })
  if (options.agentChanged !== undefined) {
    observe('agent/status', options.agentChanged)
    observe('agent/created', options.agentChanged)
    observe('agent/disposed', options.agentChanged)
  }
  return () => {
    closed = true
    for (const off of disposers.splice(0)) {
      try {
        off()
      } catch {
        // 某个宿主监听器已被卸载时，继续清理其余订阅。
      }
    }
  }
}
