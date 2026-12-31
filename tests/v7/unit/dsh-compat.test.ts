import { describe, expect, it, vi } from 'vitest'
import type { HostContextLike } from '../../../packages/v7/src/adapters/dsh/host.js'
import { readDshAgentActivity, readDshWorkspaceInventory, watchDshMigrationEvents } from '../../../plugin/v7/dsh-compat.js'
import { transferRouteDenial } from '../../../plugin/v7/web-transfer.js'

function host(services: Record<string, unknown>): HostContextLike {
  return { get: name => services[name] }
}

describe('DSH 工作区与空闲信号', () => {
  it('读取 workspaceRegistry 快照，不把宿主注册 ID 当成 OMB 项目身份', () => {
    class Workspace {
      constructor(readonly id: string, readonly path: string) {}
      get title(): string { return this.id.toUpperCase() }
    }
    const entries = [new Workspace('b', '/fixture/b'), new Workspace('a', '/fixture/a')]
    const registry = { entries, list() { return this.entries } }
    const first = readDshWorkspaceInventory(host({ workspaceRegistry: registry }))
    expect(first).toEqual([
      { id: 'b', path: '/fixture/b', title: 'B' },
      { id: 'a', path: '/fixture/a', title: 'A' },
    ])
    entries.pop()
    expect(first).toHaveLength(2)
  })

  it('用默认环境的主目录生成快照，切换目录后只更新新快照', () => {
    const workspace = { id: 'ws', title: 'Project', defaultEnvironmentId: 'env', path: '/stale' }
    const environments = {
      paths: new Map([['env', '/fixture/a']]),
      mainDirectory(id: string) { return this.paths.get(id) },
    }
    const ctx = host({ workspaceRegistry: { list: () => [workspace], environments } })
    const first = readDshWorkspaceInventory(ctx)
    environments.paths.set('env', '/fixture/b')
    expect(first).toEqual([{ id: 'ws', title: 'Project', path: '/fixture/a' }])
    expect(readDshWorkspaceInventory(ctx)).toEqual([{ id: 'ws', title: 'Project', path: '/fixture/b' }])
  })

  it('默认环境无法核验时拒绝整份清单，避免旧路径或不完整清单导致误分配', () => {
    const list = () => [
      { id: 'a', title: 'A', defaultEnvironmentId: 'env-a', path: '/old' },
      { id: 'b', title: 'B', defaultEnvironmentId: 'env-b', path: '/stale' },
    ]
    for (const environments of [undefined, {}, {
      mainDirectory: (id: string) => id === 'env-a' ? '/fixture/a' : ' ',
    }, {
      mainDirectory() { throw new Error('unknown environment') },
    }]) {
      expect(readDshWorkspaceInventory(host({ workspaceRegistry: { list, environments } }))).toBeUndefined()
    }
  })

  it('只有成功读取空清单才得到 []，缺失、报错或无效清单均不可用', () => {
    expect(readDshWorkspaceInventory(undefined)).toBeUndefined()
    expect(readDshWorkspaceInventory(host({ workspaceRegistry: { list: () => [] } }))).toEqual([])
    expect(readDshWorkspaceInventory(host({ workspaceRegistry: { list() { throw new Error('not ready') } } }))).toBeUndefined()
    expect(readDshWorkspaceInventory(host({ workspaceRegistry: { list: () => [null] } }))).toBeUndefined()
    const repeated = { id: 'same', path: '/fixture/a', title: 'A' }
    expect(readDshWorkspaceInventory(host({ workspaceRegistry: { list: () => [repeated, repeated] } }))).toBeUndefined()
  })

  it('只在明确所有 Agent 空闲（或实时清单为空）时返回 idle', () => {
    const live: { status?: string }[] = []
    const ctx = host({ agents: { list: () => [...live] } })
    expect(readDshAgentActivity(ctx)).toBe('idle')
    live.push({ status: 'idle' })
    expect(readDshAgentActivity(ctx)).toBe('idle')
    live.push({})
    expect(readDshAgentActivity(ctx)).toBe('unavailable')
    live.push({ status: 'running' })
    expect(readDshAgentActivity(ctx)).toBe('busy')
    expect(readDshAgentActivity(host({}))).toBe('unavailable')
  })

  it('全局订阅 Agent 活动，仅匹配工作区持久化事件，卸载后不再触发', () => {
    const listeners = new Map<string, (payload: never) => unknown>()
    const ctx: HostContextLike = {
      on(name, handler, options) {
        expect(options).toEqual({ global: true })
        listeners.set(name, handler)
        return () => listeners.delete(name)
      },
    }
    const agentChanged = vi.fn()
    const workspaceChanged = vi.fn()
    const dispose = watchDshMigrationEvents(ctx, { workspaceChanged, agentChanged })
    const emit = (name: string, payload: unknown): void => { listeners.get(name)?.(payload as never) }
    expect([...listeners.keys()]).toEqual(['domain/changed', 'agent/status', 'agent/created', 'agent/disposed'])
    emit('domain/changed', { domain: 'unrelated', table: '', operation: 'put' })
    emit('domain/changed', { domain: 'workspace', table: 'other', operation: 'put' })
    expect(workspaceChanged).not.toHaveBeenCalled()
    emit('domain/changed', { domain: 'workspace', table: '', operation: 'put' })
    emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'deleted' })
    emit('domain/changed', { domain: 'workspace', table: 'environments', operation: 'put' })
    emit('domain/changed', { domain: 'workspace', table: 'environments', operation: 'deleted' })
    emit('agent/status', { status: 'running' })
    emit('agent/status', { status: 'idle' })
    emit('agent/created', {})
    emit('agent/disposed', {})
    expect(workspaceChanged).toHaveBeenCalledTimes(4)
    expect(agentChanged).toHaveBeenCalledTimes(4)
    const stale = listeners.get('agent/status')
    dispose()
    dispose()
    stale?.({ status: 'idle' } as never)
    expect(listeners.size).toBe(0)
    expect(agentChanged).toHaveBeenCalledTimes(4)
  })
})

describe('DSH Web 迁移路由的请求准入', () => {
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const allowed = { headers: { host: 'dsh.example', origin: 'https://dsh.example' } }

  it('现代 WebServer 只接受已准入的非撤销 owner，缺 Peer 时绝不尝试现代 Connection', () => {
    const modern = { admit: vi.fn(), browserPeer: owner }
    const ctx = host({ connection: modern })
    expect(transferRouteDenial(ctx, {}, allowed, owner)).toBeUndefined()
    expect(transferRouteDenial(ctx, {}, allowed, { principal: { kind: 'viewer' } })).toMatchObject({ status: 403, code: 'owner-required' })
    expect(transferRouteDenial(ctx, {}, allowed, { ...owner, signal: AbortSignal.abort() })).toMatchObject({ status: 401 })
    expect(transferRouteDenial(ctx, {}, allowed)).toMatchObject({ status: 403 })
    expect(modern.admit).not.toHaveBeenCalled()
  })

  it('旧 WebServer 不附第三参；逐请求委托旧 Connection，保留 this，拒绝无权和无凭据', () => {
    const legacy = {
      next: { peer: owner } as unknown,
      requestRejection: vi.fn(),
      admit: vi.fn(function (this: { next: unknown }) { return this.next }),
    }
    const ctx = host({ connection: legacy })
    expect(transferRouteDenial(ctx, {}, allowed)).toBeUndefined()
    expect(legacy.admit).toHaveBeenCalledWith(allowed)
    expect(legacy.requestRejection).not.toHaveBeenCalled()
    legacy.next = { rejection: 401 }
    expect(transferRouteDenial(ctx, {}, allowed)).toMatchObject({ status: 401, code: 'authentication-required' })
    legacy.next = { rejection: 403 }
    expect(transferRouteDenial(ctx, {}, allowed)).toMatchObject({ status: 403, code: 'origin-mismatch' })
    legacy.next = { peer: { principal: { kind: 'viewer' } } }
    expect(transferRouteDenial(ctx, {}, allowed)).toMatchObject({ status: 403, code: 'owner-required' })
    legacy.next = { peer: owner, rejection: 503 }
    expect(transferRouteDenial(ctx, {}, allowed)).toMatchObject({ status: 503 })
    legacy.admit.mockClear()
    expect(transferRouteDenial(ctx, {}, allowed, { principal: { kind: 'viewer' } })).toMatchObject({ status: 403 })
    expect(legacy.admit).not.toHaveBeenCalled()
  })

  it('跨站与不匹配 Origin 即便有 owner 也拒绝；必要时调用真实形状的 getOrigin()', () => {
    const webServer = { bound: 'https://dsh.example', getOrigin() { return this.bound } }
    expect(transferRouteDenial(undefined, webServer, { headers: { 'sec-fetch-site': 'same-site' } }, owner)).toMatchObject({ status: 403 })
    expect(transferRouteDenial(undefined, webServer, { headers: { origin: ['https://dsh.example'] } }, owner)).toMatchObject({ status: 403 })
    expect(transferRouteDenial(undefined, webServer, { headers: { origin: 'https://dsh.example' } }, owner)).toBeUndefined()
    expect(transferRouteDenial(undefined, webServer, {
      headers: { ...allowed.headers, host: 'dsh.example:443' },
    }, owner)).toBeUndefined()
    expect(transferRouteDenial(undefined, webServer, {
      headers: { ...allowed.headers, origin: 'https://dsh.example/improper-path' },
    }, owner)).toMatchObject({ status: 403, code: 'origin-mismatch' })
    expect(transferRouteDenial(undefined, webServer, {
      headers: { ...allowed.headers, 'sec-fetch-site': 'cross-site' },
    }, owner)).toMatchObject({ status: 403, code: 'origin-mismatch' })
    expect(transferRouteDenial(undefined, webServer, {
      headers: { ...allowed.headers, host: 'other.example' },
    }, owner)).toMatchObject({ status: 403, code: 'origin-mismatch' })
  })
})
