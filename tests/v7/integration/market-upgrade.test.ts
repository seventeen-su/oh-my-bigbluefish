import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HostContextLike, HostToolDefinition } from '../../../packages/v7/src/adapters/dsh/host.js'
import { migrateDatabase } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import { assertDestructiveAllowed } from '../../../packages/v7/src/security/trust.js'
import { OMB_VERSION } from '../../../packages/v7/src/version.js'
import { apply } from '../../../plugin/v7/index.js'
import { loadMigrationFiles, runSchemaMigrations } from '../../../scripts/v7-schema.mjs'
import { TEST_DATABASE_URL } from './helpers.js'

const admin = process.env.OMB_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres'
const suffix = randomBytes(5).toString('hex')
const migratorRole = `omb_test_migrator_${suffix}`
const runtimeRole = `omb_test_runtime_${suffix}`
const migratorPassword = randomBytes(24).toString('hex')
const runtimePassword = randomBytes(24).toString('hex')
const sql = loadMigrationFiles(fileURLToPath(new URL('../../../packages/v7/src/adapters/postgres/migrations/', import.meta.url)))
const prefix = sql.filter(file => file.name < '028_')
const missing = sql.slice(prefix.length).map(file => file.name)
const fixtures = new Set<string>()
const apps = new Set<() => Promise<void>>()

async function withClient<T>(url: string, use: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 })
  await client.connect()
  try { return await use(client) } finally { await client.end() }
}

function databaseUrl(source: string, database: string, role?: string, password?: string): string {
  const url = new URL(source)
  url.pathname = `/${database}`
  if (role !== undefined) {
    url.username = role
    url.password = password ?? ''
    url.searchParams.delete('user')
    url.searchParams.delete('password')
    url.searchParams.delete('options')
  }
  return url.href
}

async function oldDatabase(label: string, { ledger = true }: { ledger?: boolean } = {}) {
  const database = `omb_market_${label}_${suffix}_test`
  const runtime = databaseUrl(TEST_DATABASE_URL, database, runtimeRole, runtimePassword)
  const migrator = databaseUrl(TEST_DATABASE_URL, database, migratorRole, migratorPassword)
  const observer = databaseUrl(admin, database)
  assertDestructiveAllowed(runtime)
  await withClient(admin, client => client.query(`create database "${database}" owner "${migratorRole}"`))
  fixtures.add(database)
  await withClient(observer, client => client.query('create extension vector; create extension pg_trgm'))
  if (ledger) await withClient(migrator, async client => {
    await runSchemaMigrations(client, prefix)
    // 真实独立登录；运行角色不能创建对象，新表继承由迁移者预先设置的默认权限。
    await client.query(`grant usage on schema omb to "${runtimeRole}";
      grant select, insert, update, delete on all tables in schema omb to "${runtimeRole}";
      grant usage, select on all sequences in schema omb to "${runtimeRole}";
      alter default privileges in schema omb grant select, insert, update, delete on tables to "${runtimeRole}";
      alter default privileges in schema omb grant usage, select on sequences to "${runtimeRole}"`)
    await client.query("insert into omb.entity (id, kind, origin) values ('market-original', 'memory', 'user')")
    await client.query("insert into omb.attribute (entity_id, name, value_kind, value) values ('market-original', 'body', 'static', '\"原来的记忆保留\"'::jsonb)")
  })
  return { runtime, migrator, observer, database }
}

async function ledger(url: string) {
  return withClient(url, async client => (await client.query<{ name: string; checksum: string; at: string }>(
    'select name, checksum, applied_at::text as at from omb.schema_migrations order by name',
  )).rows)
}

async function original(url: string) {
  return withClient(url, async client => (await client.query(`select to_jsonb(e) as entity, to_jsonb(a) as attribute
    from omb.entity e join omb.attribute a on a.entity_id = e.id where e.id = 'market-original'`)).rows)
}

type WebRoute = {
  readonly path: string
  handler(req: object, res: object, peer: object): Promise<void>
}

function mount(databaseUrl: string, config: Record<string, unknown> = {}) {
  const tools = new Map<string, HostToolDefinition>()
  const routes = new Map<string, WebRoute>()
  const ctx: HostContextLike = {
    get: name => name === 'tools' ? { register(tool: HostToolDefinition) {
      tools.set(tool.name, tool)
      return () => { tools.delete(tool.name) }
    } } : name === 'webServer' ? { register(route: WebRoute) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    } } : undefined,
  }
  const stop = apply(ctx, { databaseUrl, jobs: false, ...config })
  const dispose = async () => { apps.delete(dispose); await stop() }
  apps.add(dispose)
  return {
    dispose,
    async status() { return (await tools.get('omb_status')?.execute({}, {}))?.text },
    async recall() {
      return tools.get('omb_recall')?.execute({ query: '原来的记忆保留' }, {
        agent: { session: { id: 'market-upgrade-test', header: { cwd: process.cwd() } } },
      })
    },
    async database() {
      const route = routes.get('/omb/transfer/database')
      if (route === undefined) throw new Error('数据库结构路由未注册')
      let json: unknown
      const response = { statusCode: 0, setHeader() {}, end(text: string) { json = JSON.parse(text) as unknown } }
      await route.handler({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } }, response, { principal: { kind: 'owner' } })
      expect(response.statusCode).toBe(200)
      return json
    },
  }
}

async function migrationConnections(client: pg.Client, database: string, waiting: boolean): Promise<number> {
  const result = await client.query<{ n: number }>(`select count(*)::int as n from pg_catalog.pg_stat_activity
    where datname = $1 and application_name = 'omb-market-cancellation' and (not $2::boolean or wait_event_type = 'Lock')`, [database, waiting])
  return result.rows[0]?.n ?? 0
}

describe('市场包加载后的真实数据库升级边界', () => {
  beforeAll(async () => {
    assertDestructiveAllowed(TEST_DATABASE_URL)
    await withClient(admin, client => client.query(`create role "${migratorRole}" login password '${migratorPassword}';
      create role "${runtimeRole}" login password '${runtimePassword}'`))
  })
  afterEach(async () => {
    try { await Promise.all([...apps].map(stop => stop())) } finally { vi.unstubAllEnvs() }
  })
  afterAll(async () => withClient(admin, async client => {
    for (const database of fixtures) {
      assertDestructiveAllowed(databaseUrl(TEST_DATABASE_URL, database))
      await client.query(`drop database "${database}" with (force)`)
    }
    await client.query(`drop role if exists "${runtimeRole}"; drop role if exists "${migratorRole}"`)
  }))

  it('默认仅报告待迁移；手动迁移后原插件无需重载即可恢复', async () => {
    const db = await oldDatabase('manual')
    vi.stubEnv('OMB_AUTO_UPGRADE', '0')
    // 仅有迁移凭据不等于授权热更新执行 DDL。
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', db.migrator)
    const saved = await ledger(db.runtime)
    const rows = await original(db.runtime)
    const plugin = mount(db.runtime)
    expect(await plugin.database()).toMatchObject({ version: OMB_VERSION, state: 'pending', pending: missing })
    expect(await plugin.status()).toContain('databaseSchema=pending')
    expect(await plugin.status()).toContain('autoUpgrade=disabled')
    expect(await plugin.recall()).toMatchObject({ ok: false, text: expect.stringContaining('031_recall_frontier.sql') })
    expect(await ledger(db.runtime)).toEqual(saved)
    expect(await original(db.runtime)).toEqual(rows)
    expect((await migrateDatabase(db.migrator, undefined, { existingOnly: true })).applied).toEqual(missing)
    expect(await plugin.database()).toMatchObject({ state: 'ready', pending: [] })
    expect(await plugin.status()).toContain('databaseSchema=ready')
    expect(await plugin.recall()).toMatchObject({ ok: true })
    expect((await ledger(db.runtime)).slice(0, saved.length)).toEqual(saved)
    expect(await original(db.runtime)).toEqual(rows)
  })

  it('用同库独立角色自动升级，保留原账本、业务行和权限', async () => {
    const db = await oldDatabase('automatic')
    const saved = await ledger(db.runtime)
    const rows = await original(db.runtime)
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', db.migrator)
    const plugin = mount(db.runtime, { autoUpgrade: true })
    expect(await plugin.recall()).toMatchObject({ ok: true })
    const status = await plugin.status()
    expect(status).toContain('databaseSchema=ready')
    expect(status).toContain('autoUpgrade=applied')
    expect(status).not.toContain(migratorPassword)
    const after = await ledger(db.runtime)
    expect(after.slice(0, saved.length)).toEqual(saved)
    expect(after.slice(saved.length).map(row => row.name)).toEqual(missing)
    expect(await original(db.runtime)).toEqual(rows)
    await withClient(db.runtime, async client => {
      expect((await client.query("select has_schema_privilege('omb','CREATE') as writes_ddl")).rows[0]).toEqual({ writes_ddl: false })
      expect((await client.query('select count(*)::int as n from omb.available_entity_view')).rows[0]).toEqual({ n: 0 })
    })
    expect(await plugin.database()).toEqual({ ok: true, version: OMB_VERSION, state: 'ready', pending: [] })
  })

  it('缺迁移连接、同一角色与另一数据库均不能触发 DDL', async () => {
    const db = await oldDatabase('refuse')
    const wrong = await oldDatabase('other')
    const saved = await ledger(db.runtime)
    const other = await ledger(wrong.runtime)
    const checks = [
      [undefined, 'autoUpgrade=not-configured'],
      [db.runtime, '自动升级必须使用独立的迁移角色'],
      [wrong.migrator, '迁移连接与 OMB 实际运行连接不是同一个数据库'],
    ] as const
    for (const [url, reason] of checks) {
      vi.stubEnv('OMB_INSTALL_DATABASE_URL', url)
      // autoMigrate 是旧开发入口；显式自动升级失败绝不能落到它使用运行连接尝试 DDL。
      const plugin = mount(db.runtime, { autoUpgrade: true, autoMigrate: true })
      try {
        expect(await plugin.recall()).toMatchObject({ ok: false })
        const text = await plugin.status()
        expect(text).toContain('databaseSchema=pending')
        expect(text).toContain(reason)
        expect(text).not.toContain(runtimePassword)
      } finally { await plugin.dispose() }
    }
    expect(await ledger(db.runtime)).toEqual(saved)
    expect(await ledger(wrong.runtime)).toEqual(other)
  })

  it('从不自动初始化空库或把历史冲突显示为待迁移', async () => {
    const blank = await oldDatabase('empty', { ledger: false })
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', blank.migrator)
    const initial = mount(blank.runtime, { autoUpgrade: true })
    expect(await initial.recall()).toMatchObject({ ok: false })
    expect(await initial.status()).toContain('autoUpgrade=failed')
    await withClient(blank.observer, async client => {
      expect((await client.query("select to_regnamespace('omb') as schema")).rows[0]).toEqual({ schema: null })
    })
    await initial.dispose()

    const db = await oldDatabase('conflict')
    await withClient(db.migrator, client => client.query("update omb.schema_migrations set checksum = 'corrupted' where name = '001_init.sql'"))
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', db.migrator)
    const plugin = mount(db.runtime, { autoUpgrade: true })
    expect(await plugin.recall()).toMatchObject({ ok: false })
    expect(await plugin.database()).toMatchObject({ state: 'conflict', pending: [] })
    expect(await plugin.status()).toContain('databaseSchema=conflict')
    expect((await ledger(db.runtime)).map(row => row.name)).toEqual(prefix.map(file => file.name))
  })

  it('等待迁移锁时读取状态不触发写入，卸载取消未提交的迁移', async () => {
    const db = await oldDatabase('cancel')
    const saved = await ledger(db.runtime)
    const url = new URL(db.migrator)
    url.searchParams.set('application_name', 'omb-market-cancellation')
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', url.href)
    await withClient(db.observer, holder => withClient(db.observer, async observer => {
      const detectsDisconnect = await observer.query("begin; set local client_connection_check_interval = '250ms'; rollback").then(
        () => true,
        async (error: unknown) => {
          await observer.query('rollback')
          if (error instanceof pg.DatabaseError && (error.code === '0A000' || error.code === '42704')) return false
          throw error
        },
      )
      await holder.query("begin; select pg_advisory_xact_lock(hashtext('omb-v7-migrations'))")
      const plugin = mount(db.runtime, { autoUpgrade: true })
      try {
        // 观察连接不和持锁者共用事务，否则会不断读到 pg_stat_activity 的旧快照。
        await expect.poll(() => migrationConnections(observer, db.database, true), { timeout: 2_000 }).toBe(1)
        expect(await plugin.status()).toContain('autoUpgrade=running')
        expect(await plugin.database()).toMatchObject({ state: 'pending', pending: missing })
        await plugin.dispose()
        // 不能等持锁者释放之后才取消迁移连接。
        await expect.poll(() => migrationConnections(observer, db.database, false), { timeout: detectsDisconnect ? 2_000 : 4_000 }).toBe(0)
        await holder.query('rollback')
        expect(await ledger(db.runtime)).toEqual(saved)
      } finally { await plugin.dispose() }
    }))
  })
})
