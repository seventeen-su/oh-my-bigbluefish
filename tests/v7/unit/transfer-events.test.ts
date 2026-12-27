import { EventEmitter, getEventListeners } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HostContextLike } from '../../../packages/v7/src/adapters/dsh/host.js'
import type { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import * as schema from '../../../packages/v7/src/adapters/postgres/migrate.js'
import * as waiting from '../../../packages/v7/src/transfer/waiting.js'
import { createBoot, createSchemaMonitor, type BootDeps } from '../../../plugin/v7/boot.js'
import { createMigrationRuntime } from '../../../plugin/v7/migration-runtime.js'
import * as upgrade from '../../../plugin/v7/schema-upgrade.js'
import { createTransferRoutes } from '../../../plugin/v7/transfer-routes.js'

const prefix = '/omb/transfer/'
const sameOrigin = { origin: 'https://dsh.example', host: 'dsh.example', 'sec-fetch-site': 'same-origin' }
const owner = { principal: { kind: 'owner' } }
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

class Response extends EventEmitter {
  statusCode = 0
  readonly headers: Record<string, string> = {}
  setHeader(name: string, value: string) { this.headers[name] = value }
  readonly flushHeaders = vi.fn()
  readonly write = vi.fn((_frame: string) => true)
  readonly end = vi.fn((_json?: string) => {})
  readonly destroy = vi.fn()
  get frames() { return this.write.mock.calls.map(([text]) => text) }
  get body(): unknown { return JSON.parse(this.end.mock.calls[0]?.[0] ?? 'null') }
}

type Options = Parameters<typeof createTransferRoutes>[1]
type Route = { path: string; handler(request: object, response: Response, peer: unknown): Promise<void> | void }

function fixture(options: Partial<Options> = {}) {
  const routes = new Map<string, Route>()
  const webServer = { register(route: Route) { routes.set(route.path, route); return () => routes.delete(route.path) } }
  const query = vi.fn(async () => ({ rows: [] }))
  const ready = vi.fn(async () => true)
  const databaseStatus = vi.fn(async () => ({ state: 'ready' as const, pending: [] }))
  const controller = new AbortController()
  const handle = createTransferRoutes({ get: name => name === 'webServer' ? webServer : undefined }, {
    db: { queryWithin: query } as unknown as PostgresDb, logger, ready, databaseStatus, ...options,
  })
  onTestFinished(() => handle.dispose())
  async function call(path = 'events', request: object = {}, peer: unknown = { ...owner, signal: controller.signal }) {
    const route = routes.get(prefix + path.split('?')[0])
    if (!route) throw new Error(`missing route: ${path}`)
    const response = new Response()
    await route.handler({ method: 'GET', headers: sameOrigin, url: prefix + path, ...request }, response, peer)
    return response
  }
  return { handle, routes, query, ready, databaseStatus, controller, call }
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('管理页只读事件', () => {
  it('同源 owner 的有效 Peer 才能订阅；立即发头与注释，不访问数据库、不启动、不发送宿主 payload', async () => {
    const web = fixture()
    expect(web.routes.get(prefix + 'events')).toMatchObject({ auth: 'required', kind: 'exact' })
    expect((await web.call('events', {}, null)).statusCode).toBe(403)
    expect((await web.call('events', {}, { principal: { kind: 'guest' } })).statusCode).toBe(403)
    expect((await web.call('events', {}, { ...owner, signal: AbortSignal.abort() })).statusCode).toBe(401)
    expect((await web.call('events', {}, owner)).statusCode).toBe(503)
    expect((await web.call('events', { headers: { ...sameOrigin, origin: 'https://other.example' } })).statusCode).toBe(403)
    expect(await web.call('events', { method: 'POST' })).toMatchObject({ statusCode: 405, headers: { allow: 'GET' } })
    expect(web.handle.watching).toBe(false)
    const stream = await web.call()
    expect(stream).toMatchObject({ statusCode: 200, headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
    } })
    expect(stream.flushHeaders).toHaveBeenCalledOnce()
    expect(stream.frames).toEqual([': connected\n\n'])
    expect(stream.end).not.toHaveBeenCalled()
    web.handle.notify?.('database')
    web.handle.notify?.('waiting')
    web.handle.notify?.('private\ndata: other' as never)
    expect(stream.frames.slice(1)).toEqual(['data: database\n\n', 'data: waiting\n\n'])
    expect(web.ready).not.toHaveBeenCalled()
    expect(web.query).not.toHaveBeenCalled()
    expect(web.databaseStatus).not.toHaveBeenCalled()
    expect((await web.call('waiting')).statusCode).toBe(200)
  })

  it('慢连接、错误、正常结束各自释放；共享 Peer 中止或路由卸载会释放所有监听器', async () => {
    const { call, handle, controller } = fixture()
    const slow = await call(), failed = await call(), closed = await call(), finished = await call(), healthy = await call()
    slow.write.mockReturnValueOnce(false)
    failed.emit('error', new Error('closed'))
    closed.emit('close')
    finished.emit('finish')
    handle.notify?.('waiting')
    expect(slow.destroy).toHaveBeenCalledOnce()
    expect(healthy.frames.at(-1)).toBe('data: waiting\n\n')
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    controller.abort()
    expect(healthy.end).toHaveBeenCalledOnce()
    expect(handle.watching).toBe(false)
    const another = new AbortController()
    const open = () => call('events', {}, { ...owner, signal: another.signal })
    const streams = await Promise.all(Array.from({ length: 16 }, open))
    expect((await open()).statusCode).toBe(429)
    handle.dispose()
    await handle.drain?.()
    expect(streams.every(stream => stream.end.mock.calls.length === 1 && stream.eventNames().length === 0)).toBe(true)
    expect(getEventListeners(another.signal, 'abort')).toHaveLength(0)
  })

  it('等待区合并同代读取、鉴权在先，省略目标时不查 Git；失效后尚未结束的旧读不阻塞新读', async () => {
    let resolve!: () => void
    const old = new Promise<void>(done => { resolve = done })
    const display = { workspaceId: 'ws', projectId: 'id', rootHint: 'root', title: 'current' }
    const targets = vi.fn(async () => [{ ...display, legacyKeys: ['private'] }])
      .mockImplementationOnce(async () => { await old; return [] })
    const web = fixture({ targets })
    web.query.mockImplementationOnce(async () => { await old; return { rows: [] } })
    const reads = [web.call('waiting'), web.call('waiting'), web.call('waiting?targets=0')]
    expect((await web.call('waiting', {}, null)).statusCode).toBe(403)
    await nextTurn()
    expect(web.query).toHaveBeenCalledTimes(1)
    expect(targets).toHaveBeenCalledTimes(1)
    expect(web.ready).toHaveBeenCalledTimes(3)
    web.handle.notify?.('waiting')
    web.handle.notify?.('targets')
    expect((await web.call('waiting')).body).toEqual({ ok: true, groups: [], targetProjects: [display] })
    expect(targets).toHaveBeenCalledTimes(2)
    resolve()
    expect((await Promise.all(reads)).map(reply => reply.statusCode)).toEqual([200, 200, 200])
    expect(web.query).toHaveBeenCalledTimes(4) // 每代各一次等待组、旧库资格查询
    expect((await web.call('waiting?targets=0')).body).toEqual({ ok: true, groups: [], targetsOmitted: true })
    expect(targets).toHaveBeenCalledTimes(2)
    expect((await web.call('waiting')).body).toMatchObject({ targetProjects: [display] })
    expect(targets).toHaveBeenCalledTimes(3)
  })

  it('只核对目标清单时不查询等待组和旧库资格，仍要求同源 owner，且只发显示字段', async () => {
    const display = { workspaceId: 'ws', projectId: 'id', rootHint: 'root', title: 'current' }
    const targets = vi.fn(async () => [{ ...display, legacyKeys: ['private'] }])
    const web = fixture({ targets })
    expect((await web.call('waiting?targets=only', {}, null)).statusCode).toBe(403)
    expect(targets).not.toHaveBeenCalled()
    expect((await web.call('waiting?targets=only')).body).toEqual({ ok: true, targetProjects: [display] })
    expect(web.query).not.toHaveBeenCalled()
    expect(targets).toHaveBeenCalledOnce()
  })

  it('等待列表与写入可并发；写入仍互斥，既不复用展示清单也不跳过就绪检查', async () => {
    let release!: () => void
    const pending = new Promise<[]>(resolve => { release = () => resolve([]) })
    const targets = vi.fn(() => pending)
    const web = fixture({ targets })
    const reading = web.call('waiting')
    const writing = web.call('waiting', {
      method: 'POST', headers: { ...sameOrigin, 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ groupId: 'a'.repeat(40), workspaceId: 'absent', expected: { destination: null, entities: 1 } }))
      },
    })
    await nextTurn()
    expect(targets).toHaveBeenCalledTimes(2)
    expect((await web.call('export')).statusCode).toBe(429)
    expect((await web.call('waiting?targets=0')).statusCode).toBe(200)
    web.ready.mockResolvedValueOnce(false)
    expect((await web.call('waiting')).statusCode).toBe(503)
    release()
    expect((await reading).statusCode).toBe(200)
    expect((await writing).body).toMatchObject({ code: 'invalid-mapping' })
  })
})

function host(enabled: boolean) {
  const agent = { status: 'running' }
  const workspace = { id: 'id', title: 'title', path: 'fixture' }
  const workspaces = vi.fn(() => [workspace])
  const services = new EventEmitter()
  const ctx: HostContextLike = {
    get: key => key === 'agents' ? { list: () => [agent] } : key === 'workspaceRegistry' ? { list: workspaces } : undefined,
    on(name, listener) {
      const callback = (payload: unknown) => Reflect.apply(listener, undefined, [payload])
      services.on(name, callback)
      return () => services.off(name, callback)
    },
  }
  const ready = vi.fn(async () => true)
  const migration = createMigrationRuntime(ctx, {
    enabled, db: {} as PostgresDb, logger, ready,
    watching: () => web.handle.watching === true, notify: change => web.handle.notify?.(change),
  })
  const web = fixture({ targetsSignature: migration.targetsSignature, activity: migration.status })
  onTestFinished(() => migration.stop())
  return { services, agent, workspace, workspaces, migration, ready, web }
}

describe('管理页失效信号来源', () => {
  it('非 Web 探测发现实际结构变化才通知，旧代迟到不污染新代，页面查询不自激', async () => {
    const ready = { state: 'ready' as const, pending: [], latest: '031', initialized: true, orderedPrefix: true }
    const pending = { ...ready, state: 'pending' as const, pending: ['031_recall_frontier.sql'] }
    let release!: () => void
    const old = new Promise<typeof pending>(resolve => { release = () => resolve(pending) })
    const probe = vi.spyOn(schema, 'inspectDatabaseSchema').mockReturnValueOnce(old).mockResolvedValue(ready)
    const changed = vi.fn()
    const monitor = createSchemaMonitor({} as PostgresDb, changed)
    const first = monitor.observe()
    monitor.onChange(true)
    await expect(Promise.all([monitor.observe(), monitor.read()])).resolves.toEqual([ready, ready])
    expect(probe).toHaveBeenCalledTimes(2)
    release()
    await expect(first).resolves.toEqual(ready)
    probe.mockResolvedValue(pending)
    await monitor.read()
    expect(changed).toHaveBeenCalledTimes(1)
    await Promise.all([monitor.observe(), monitor.observe()])
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('关闭后台任务时仍在持久化事件后观察清单；合并同轮变化、忽略会话挂接和无订阅时的变化', async () => {
    const { services, workspaces, workspace, ready, migration, web } = host(false)
    const changed = () => services.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'put' })
    expect(services.eventNames()).toEqual(['domain/changed'])
    changed()
    await nextTurn()
    expect(workspaces).not.toHaveBeenCalled()
    const stream = await web.call()
    changed()
    await nextTurn()
    expect(stream.frames).toHaveLength(1)
    changed(); changed()
    workspace.title = 'renamed'
    await nextTurn()
    expect(workspaces).toHaveBeenCalledTimes(3)
    expect(stream.frames.slice(1)).toEqual(['data: targets\n\n'])
    expect(ready).not.toHaveBeenCalled()
    changed()
    await migration.stop()
    await nextTurn()
    expect(workspaces).toHaveBeenCalledTimes(3)
    expect(services.eventNames()).toEqual([])
  })

  it('忙闲只推送变化，不解析清单；后台分配只在实际迁出后推送 waiting', async () => {
    vi.useFakeTimers()
    const { agent, services, workspaces, web, migration } = host(true)
    const stream = await web.call()
    for (const status of ['running', 'idle', 'idle', 'running', 'paused', 'idle']) {
      agent.status = status
      services.emit('agent/status', { status, session: 'private' })
    }
    expect(stream.frames.slice(1)).toEqual(['idle', 'busy', 'unavailable', 'idle'].map(value => `data: activity:${value}\n\n`))
    expect(workspaces).toHaveBeenCalledOnce() // 订阅初始清单
    vi.spyOn(waiting, 'waitingCount').mockResolvedValue(2)
    const move = vi.spyOn(waiting, 'assignWaitingBatch').mockResolvedValueOnce({ moved: 0, more: false })
      .mockResolvedValueOnce({ moved: 2, more: false })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stream.frames).toHaveLength(5)
    migration.request()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(move).toHaveBeenCalledTimes(2)
    expect(stream.frames.slice(5)).toEqual(['data: waiting\n\n'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('升级状态和权限核验只通知变化；提交时明确要求丢弃此前的探测', async () => {
    const applied = ['031_recall_frontier.sql']
    let status = 'busy'
    let changed!: () => void
    const migrate = vi.spyOn(upgrade, 'upgradeExistingSchema').mockResolvedValue({ applied, total: 31 })
    vi.spyOn(schema, 'runtimeSchemaPermissionsReady').mockResolvedValueOnce(false).mockResolvedValue(true)
    const updates: string[] = []
    const boot = createBoot({
      config: { jobs: false, installDatabaseUrl: 'fixture' }, store: { db: {} }, logger, projection: { started: true },
      upgradeActivity: { status: () => status, watch(listener: () => void) { changed = listener; return () => {} } },
      databaseStatus: async () => migrate.mock.calls.length ? { state: 'ready', pending: [] }
        : { state: 'pending', pending: applied, initialized: true, orderedPrefix: true },
      onDatabaseChange(committed: boolean) { updates.push(`${boot.upgradeStatus().state}:${boot.runtimePermissions()}:${!!committed}`) },
    } as unknown as BootDeps)
    onTestFinished(() => boot.dispose())
    await boot.startup.whenIdle()
    changed()
    expect(updates).toEqual(['waiting-agents:unknown:false'])
    status = 'idle'
    changed()
    await nextTurn()
    expect(updates.slice(1)).toEqual(['running:unknown:false', 'applied:unknown:true', 'applied:missing:false'])
    expect(await boot.startup.ensureReady({ force: true })).toBe(true)
    expect(updates.at(-1)).toBe('applied:ready:false')
  })
})
