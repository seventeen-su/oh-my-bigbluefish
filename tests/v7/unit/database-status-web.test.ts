import { describe, expect, it, vi } from 'vitest'
import type { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import { OMB_VERSION } from '../../../packages/v7/src/version.js'
import { DICT } from '../../../plugin/v7/client/copy.js'
import { createDatabaseCheck, databaseCheckLabel, readDatabaseStatus, type DatabaseCheck } from '../../../plugin/v7/client/database-status.js'
import type { DatabaseStatus } from '../../../plugin/v7/database-state.js'
import { createTransferRoutes } from '../../../plugin/v7/transfer-routes.js'

const PATH = '/omb/transfer/database'
const AHEAD = '031_recall_frontier.sql'
const owner = { principal: { kind: 'owner' } }
const sameOrigin = { origin: 'https://dsh.example', host: 'dsh.example', 'sec-fetch-site': 'same-origin' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakeWeb(databaseStatus?: () => Promise<DatabaseStatus>) {
  type Route = {
    kind: string; auth: string; path: string;
    handler(request: object, response: object, peer: unknown): Promise<void>;
  }
  const routes = new Map<string, Route>()
  const query = vi.fn(() => { throw new Error('transfer DB must not be consulted') })
  const ready = vi.fn(async () => false)
  const warn = vi.fn()
  const idle = vi.fn()
  const requestAssignment = vi.fn()
  const webServer = { register: (route: Route) => {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } }
  const handle = createTransferRoutes({ get: key => key === 'webServer' ? webServer : undefined }, {
    db: { query, queryWithin: query, transaction: query } as unknown as PostgresDb,
    logger: { debug: idle, info: idle, warn, error: idle }, ready, databaseStatus, requestAssignment,
  })
  async function call(path: string, options: { method?: string; peer?: unknown; headers?: Record<string, string> } = {}) {
    const route = routes.get(path)
    if (route === undefined) throw new Error('Expected a registered route')
    const headers: Record<string, string> = {}
    let body: unknown
    const response = {
      statusCode: 0,
      setHeader: (name: string, value: string) => { headers[name] = value },
      end: (text: string) => { body = JSON.parse(text) as unknown },
    }
    const readBody = vi.fn(() => { throw new Error('status does not read request bodies') })
    await route.handler({ method: options.method ?? 'GET', headers: options.headers ?? sameOrigin, [Symbol.asyncIterator]: readBody }, response,
      Object.hasOwn(options, 'peer') ? options.peer : owner)
    expect(readBody).not.toHaveBeenCalled()
    return { status: response.statusCode, headers, body }
  }
  return { handle, routes, call, query, ready, requestAssignment, warn }
}

describe('database schema status route', () => {
  it('is exact, owner-authenticated, uncacheable, and bypasses only the transfer readiness gate', async () => {
    const status = { state: 'pending' as const, pending: [AHEAD], reason: 'safe diagnostic', privateExtra: 'never serialize' }
    const probe = vi.fn(async () => status)
    const web = fakeWeb(probe)
    expect(web.handle.available).toBe(true)
    expect(web.routes.get(PATH)).toMatchObject({ kind: 'exact', auth: 'required' })
    expect(web.routes.has(`${PATH}/extra`)).toBe(false)
    const result = await web.call(PATH)
    expect(result).toEqual({
      status: 200,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-type': 'application/json; charset=utf-8' },
      body: { ok: true, version: OMB_VERSION, state: 'pending', pending: [AHEAD], reason: 'safe diagnostic' },
    })
    expect(probe).toHaveBeenCalledExactlyOnceWith()
    expect(web.ready).not.toHaveBeenCalled()
    expect(web.query).not.toHaveBeenCalled()
    expect(web.requestAssignment).not.toHaveBeenCalled()
    await expect(web.call('/omb/transfer/export')).resolves.toMatchObject({ status: 503, body: { code: 'database-not-ready' } })
    expect(web.ready).toHaveBeenCalledTimes(1)
    expect(web.query).not.toHaveBeenCalled()
  })

  it('rejects absent/non-owner/stale peers, cross-origin requests, and methods other than GET without a query', async () => {
    const probe = vi.fn(async (): Promise<DatabaseStatus> => ({ state: 'ready', pending: [] }))
    const web = fakeWeb(probe)
    for (const peer of [undefined, { principal: { kind: 'viewer' } }]) {
      await expect(web.call(PATH, { peer })).resolves.toMatchObject({ status: 403, body: { code: 'owner-required' } })
    }
    await expect(web.call(PATH, { peer: { ...owner, signal: AbortSignal.abort() } })).resolves.toMatchObject({ status: 401 })
    await expect(web.call(PATH, { headers: { ...sameOrigin, origin: 'https://other.example' } })).resolves.toMatchObject({ status: 403, body: { code: 'origin-mismatch' } })
    await expect(web.call(PATH, { headers: { ...sameOrigin, 'sec-fetch-site': 'cross-site' } })).resolves.toMatchObject({ status: 403 })
    for (const method of ['POST', 'HEAD']) {
      await expect(web.call(PATH, { method })).resolves.toMatchObject({ status: 405, headers: { allow: 'GET' }, body: { code: 'method-not-allowed' } })
    }
    expect(probe).not.toHaveBeenCalled()
    expect(web.ready).not.toHaveBeenCalled()
    expect(web.query).not.toHaveBeenCalled()
    expect(web.requestAssignment).not.toHaveBeenCalled()
  })

  it('keeps a legacy registration unchanged and contains unexpected probe failures', async () => {
    expect(fakeWeb().routes.has(PATH)).toBe(false)
    const hidden = 'internal connection diagnostics do not leave the probe'
    const web = fakeWeb(async () => { throw new Error(hidden) })
    const response = await web.call(PATH)
    expect(response).toMatchObject({ status: 503, body: { ok: false, code: 'database-status-unavailable' } })
    expect(JSON.stringify([response, web.warn.mock.calls])).not.toContain(hidden)
  })

  it('shares only current owner probes and never serves a pre-upgrade probe after invalidation', async () => {
    const old = deferred<DatabaseStatus>()
    const current = deferred<DatabaseStatus>()
    const probe = vi.fn<() => Promise<DatabaseStatus>>().mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise).mockResolvedValue({ state: 'ready', pending: [] })
    const web = fakeWeb(probe)
    const first = [web.call(PATH), web.call(PATH)]
    await expect(web.call(PATH, { peer: undefined })).resolves.toMatchObject({ status: 403 })
    expect(probe).toHaveBeenCalledTimes(1)
    web.handle.notify?.('database')
    const second = web.call(PATH)
    old.resolve({ state: 'pending', pending: [AHEAD] })
    for (const request of first) await expect(request).resolves.toMatchObject({ status: 200, body: { state: 'pending' } })
    const third = web.call(PATH)
    current.resolve({ state: 'ready', pending: [] })
    for (const request of [second, third]) await expect(request).resolves.toMatchObject({ status: 200, body: { state: 'ready' } })
    expect(probe).toHaveBeenCalledTimes(2)
    await web.call(PATH)
    expect(probe).toHaveBeenCalledTimes(3)
    web.handle.dispose()
  })

  it('does not block legacy transfer guards and drains accepted probes on disposal', async () => {
    const probe = deferred<DatabaseStatus>()
    const web = fakeWeb(() => probe.promise)
    const response = web.call(PATH)
    await expect(web.call('/omb/transfer/export')).resolves.toMatchObject({ status: 503, body: { code: 'database-not-ready' } })
    web.handle.dispose()
    expect(web.routes.size).toBe(0)
    const settled = vi.fn()
    const draining = web.handle.drain?.().then(settled)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    probe.resolve({ state: 'ready', pending: [] })
    await expect(response).resolves.toMatchObject({ status: 503, body: { code: 'closing' } })
    await draining
    expect(settled).toHaveBeenCalledTimes(1)
  })
})

describe('database schema status client', () => {
  const signal = new AbortController().signal
  const envelope = (state: string, pending: readonly unknown[], version: string = OMB_VERSION) => Response.json({ ok: true, version, state, pending })

  it('uses only a same-origin GET and keeps all four schema states distinct', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(envelope('ready', [])).mockResolvedValueOnce(envelope('pending', [AHEAD]))
      .mockResolvedValueOnce(envelope('conflict', [])).mockResolvedValueOnce(envelope('unavailable', []))
    const cases = [
      ['ready', [], 'databaseReady', 'good'], ['pending', [AHEAD], 'databasePending', 'wait'],
      ['conflict', [], 'databaseConflict', 'error'], ['unavailable', [], 'databaseUnavailable', 'wait'],
    ] as const
    for (const [state, pending, label, tone] of cases) {
      const result = await readDatabaseStatus(signal, send)
      expect(result).toEqual({ kind: 'verified', state, pending })
      expect(databaseCheckLabel(result)).toEqual({ label, tone })
      expect(DICT.en[label]).not.toBe(DICT.zh[label])
    }
    expect(send.mock.calls).toEqual(Array(4).fill([PATH, {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { accept: 'application/json' }, signal,
    }]))
  })

  it('reflects background Agent wait and permission verification without rendering raw reasons', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, version: OMB_VERSION, state: 'pending', pending: [AHEAD], upgrade: 'waiting-agents', reason: 'untrusted' }))
      .mockResolvedValueOnce(Response.json({ ok: true, version: OMB_VERSION, state: 'ready', pending: [], permissions: 'missing' }))
    const waiting = await readDatabaseStatus(signal, send)
    expect(waiting).toEqual({ kind: 'verified', state: 'pending', pending: [AHEAD], upgrade: 'waiting-agents' })
    expect(databaseCheckLabel(waiting)).toEqual({ label: 'databaseWaitingAgents', tone: 'wait' })
    expect(databaseCheckLabel(await readDatabaseStatus(signal, send))).toEqual({ label: 'databasePermissionsMissing', tone: 'error' })
  })

  it('never implies readiness for a missing route, an offline host, unsafe data, or a stale client', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response('<html>not mounted</html>'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(envelope('ready', [AHEAD]))
      .mockResolvedValueOnce(envelope('pending', ['untrusted response text']))
      .mockResolvedValueOnce(envelope('unknown-state', []))
      .mockResolvedValueOnce(envelope('ready', [], '0.0.0'))
    for (let attempt = 0; attempt < 6; attempt++) {
      const result = await readDatabaseStatus(signal, send)
      expect(result).toEqual({ kind: 'unknown' })
      expect(databaseCheckLabel(result)).toEqual({ label: 'databaseStatusUnknown', tone: 'wait' })
    }
    const stale = await readDatabaseStatus(signal, send)
    expect(stale).toEqual({ kind: 'version-mismatch' })
    expect(databaseCheckLabel(stale)).toEqual({ label: 'databaseVersionMismatch', tone: 'wait' })
  })

  it('aborts superseded and unloaded requests without publishing their results', async () => {
    type Reply = Awaited<ReturnType<typeof readDatabaseStatus>>
    const first = deferred<Reply>()
    const last = deferred<Reply>()
    const read = vi.fn<(abort: AbortSignal) => Promise<Reply>>()
      .mockReturnValueOnce(first.promise).mockResolvedValueOnce({ kind: 'verified', state: 'pending', pending: [AHEAD] }).mockReturnValueOnce(last.promise)
    const model = createDatabaseCheck(read)
    const seen: DatabaseCheck[] = []
    const unsubscribe = model.subscribe(() => { seen.push(model.getSnapshot()) })
    expect(read).not.toHaveBeenCalled()
    const initial = model.refresh()
    await model.refresh()
    expect(read.mock.calls[0]?.[0].aborted).toBe(true)
    first.resolve({ kind: 'verified', state: 'ready', pending: [] })
    await initial
    expect(model.getSnapshot()).toEqual({ kind: 'verified', state: 'pending', pending: [AHEAD] })
    const refresh = model.refresh()
    unsubscribe()
    model.dispose()
    expect(read.mock.calls[2]?.[0].aborted).toBe(true)
    last.resolve({ kind: 'verified', state: 'ready', pending: [] })
    await refresh
    expect(model.getSnapshot()).toEqual({ kind: 'checking' })
    expect(seen).toEqual([{ kind: 'verified', state: 'pending', pending: [AHEAD] }, { kind: 'checking' }])
    expect(read).toHaveBeenCalledTimes(3)
  })
})
