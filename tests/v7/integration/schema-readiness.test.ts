import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import { ensureDatabase, inspectDatabaseSchema, migrateDatabase } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import { assertDestructiveAllowed, databaseNameOf, isDisposableDatabaseName } from '../../../packages/v7/src/security/trust.js'
import { assertSameDatabase, quoteIdentifier, withSchemaClient } from '../../../scripts/v7-schema.mjs'
import { TEST_DATABASE_URL } from './helpers.js'

const runId = randomUUID().replaceAll('-', '').slice(0, 12)
const adminUrl = process.env.OMB_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres'
const LAST_FILE = '031_recall_frontier.sql'
const GAP_FILE = '030_association_window.sql'

function isolatedUrl(suffix: string): string {
  // 无论实际环境变量是什么，都只创建和删除本套件自选的 test 数据库。
  const original = databaseNameOf(TEST_DATABASE_URL)
  if (original === undefined || !isDisposableDatabaseName(original)) throw new Error('测试环境必须使用 test 数据库')
  const url = new URL(TEST_DATABASE_URL)
  url.pathname = `/omb_${suffix}_test_${runId}`
  return url.toString()
}

const readyUrl = isolatedUrl('schema')
const otherUrl = isolatedUrl('schema_other')
const noAccessRole = `omb_probe_${runId}`
let readyDb: PostgresDb
let otherDb: PostgresDb
let createdRole = false

function roleUrl(url: string): string {
  const target = new URL(url)
  const options = target.searchParams.get('options') ?? ''
  target.searchParams.set('options', `${options} -c role=${noAccessRole}`.trim())
  return target.toString()
}

function runCli(script: 'v7-install' | 'v7-db-setup', args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; out: string }>((resolve, reject) => {
    execFile(process.execPath, [`scripts/${script}.mjs`, ...args], {
      timeout: 15_000,
      env: { ...process.env, OMB_DATABASE_URL: '', OMB_INSTALL_DATABASE_URL: '', OMB_INSTALL_SETUP: '',
        OMB_RUNTIME_ROLE: '', OMB_INSTALL_STRICT: '1', OMB_ADMIN_DATABASE_URL: adminUrl, ...env },
    }, (error, stdout, stderr) => {
      const code = error?.code ?? 0
      if (typeof code !== 'number') reject(new Error('数据库 CLI 未返回退出码'))
      else resolve({ code, out: stdout + stderr })
    })
  })
}

async function removeLatest(db: PostgresDb): Promise<void> {
  await db.transaction(async client => {
    await client.query('drop index omb.entity_view_recall_frontier')
    await client.query('delete from omb.schema_migrations where name = $1', [LAST_FILE])
  })
}

describe('安装与运行共享的数据库迁移预检', () => {
  beforeAll(async () => {
    await ensureDatabase(readyUrl, adminUrl)
    await ensureDatabase(otherUrl, adminUrl)
    readyDb = new PostgresDb({ connectionString: readyUrl })
    otherDb = new PostgresDb({ connectionString: otherUrl })
    await migrateDatabase(readyUrl, adminUrl)
  })

  afterAll(async () => {
    await readyDb?.close()
    await otherDb?.close()
    const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 })
    await admin.connect()
    try {
      for (const url of [readyUrl, otherUrl]) {
        const name = databaseNameOf(url)
        if (name === undefined || !name.endsWith(runId) || !isDisposableDatabaseName(name)) throw new Error('拒绝清理非本套件测试库')
        await admin.query(`drop database if exists ${quoteIdentifier(name)} with (force)`)
      }
      if (createdRole) await admin.query(`drop role ${quoteIdentifier(noAccessRole)}`)
    } finally {
      await admin.end()
    }
  })

  it('空库查询只读；strict 区分待迁移，自动升级不为首次安装创建 schema', async () => {
    const fresh = await inspectDatabaseSchema(otherDb)
    expect(fresh).toMatchObject({ state: 'pending', latest: LAST_FILE })
    expect(fresh.pending[0]).toBe('001_init.sql')
    expect(fresh.pending).not.toContainEqual(expect.stringMatching(/^018/u))
    const env = { OMB_DATABASE_URL: otherUrl }
    expect(await runCli('v7-install', [], env)).toMatchObject({ code: 2, out: expect.stringContaining('未授权执行迁移') })
    expect(await runCli('v7-install', [], { ...env, OMB_INSTALL_STRICT: '' })).toMatchObject({ code: 0, out: expect.stringContaining('待应用迁移') })
    await expect(migrateDatabase(otherUrl, 'not-an-admin-connection', { existingOnly: true })).rejects.toThrow('首次初始化')
    expect((await otherDb.query("select to_regnamespace('omb') as schema")).rows[0]?.['schema']).toBeNull()
  })

  it('空库缺扩展仍为待初始化；检查只读，管理端点不匹配则显式 setup 也不写', async () => {
    // 扩展由管理角色安装；只用该角色准备缺扩展的夹具，检查仍走原迁移连接。
    const adminTarget = new URL(adminUrl)
    adminTarget.pathname = new URL(otherUrl).pathname
    assertSameDatabase(otherUrl, adminTarget.href)
    const name = assertDestructiveAllowed(adminTarget.href)
    await withSchemaClient(adminTarget.href, async client => {
      const check = await client.query('select 1 where current_database() = $1', [name])
      if (!name.endsWith(runId) || check.rowCount !== 1) throw new Error('拒绝修改非本套件测试库')
      await client.query('drop extension pg_trgm')
    })
    try {
      expect(await inspectDatabaseSchema(otherDb)).toMatchObject({ state: 'pending', reason: expect.stringContaining('需要扩展：pg_trgm') })
      const checked = await runCli('v7-db-setup', ['--check'], { OMB_INSTALL_DATABASE_URL: otherUrl })
      expect(checked).toMatchObject({ code: 2, out: expect.stringContaining('本次未写入') })
      const wrongAdmin = new URL(adminUrl)
      const port = Number(wrongAdmin.searchParams.get('port') ?? (wrongAdmin.port || '5432'))
      wrongAdmin.searchParams.set('port', port === 65535 ? '65534' : String(port + 1))
      expect(await runCli('v7-db-setup', [], {
        OMB_INSTALL_DATABASE_URL: otherUrl, OMB_ADMIN_DATABASE_URL: wrongAdmin.toString(),
      })).toMatchObject({ code: 1, out: expect.stringContaining('不在同一主机和端口') })
      expect((await otherDb.query("select 1 from pg_catalog.pg_extension where extname = 'pg_trgm'")).rowCount).toBe(0)
      expect((await otherDb.query("select to_regnamespace('omb') as schema")).rows[0]?.['schema']).toBeNull()
    } finally {
      await ensureDatabase(otherUrl, adminUrl)
    }
  })

  it('账本无记录但存在孤立对象时拒绝推断 pending，空的标准账本仍可显式初始化', async () => {
    await otherDb.query('create schema omb; create function omb.orphan() returns int language sql as $$select 1$$')
    try {
      expect(await inspectDatabaseSchema(otherDb)).toMatchObject({ state: 'conflict', reason: expect.stringContaining('没有迁移记录') })
      expect(await runCli('v7-db-setup', ['--check'], { OMB_DATABASE_URL: otherUrl })).toMatchObject({ code: 1, out: expect.stringContaining('本次未写入') })
      expect(await runCli('v7-db-setup', [], { OMB_INSTALL_DATABASE_URL: otherUrl })).toMatchObject({ code: 1 })
      await otherDb.query(`drop function omb.orphan(); create table omb.schema_migrations (
        name text primary key, checksum text not null, applied_at timestamptz not null default now())`)
      expect(await inspectDatabaseSchema(otherDb)).toMatchObject({ state: 'pending' })
    } finally {
      await otherDb.query('drop schema omb cascade')
    }
  })

  it('未知账本、已记录对象缺失及校验和漂移不是普通待迁移', async () => {
    const secretValue = 'future-migration-private-name'
    await readyDb.query('insert into omb.schema_migrations (name, checksum) values ($1, $2)', [secretValue, '0'.repeat(64)])
    try {
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'conflict', pending: [], reason: expect.stringContaining('未知') })
      const checked = await runCli('v7-db-setup', ['--check'], { OMB_DATABASE_URL: readyUrl })
      expect(checked).toMatchObject({ code: 1 })
      expect(checked.out).not.toContain(secretValue)
      await expect(migrateDatabase(readyUrl, adminUrl, { existingOnly: true })).rejects.toThrow('未知')
    } finally {
      await readyDb.query('delete from omb.schema_migrations where name = $1', [secretValue])
    }
    const checksum = (await readyDb.query<{ checksum: string }>('select checksum from omb.schema_migrations where name = $1', [LAST_FILE])).rows[0]!.checksum
    await readyDb.query('update omb.schema_migrations set checksum = $2 where name = $1', [LAST_FILE, 'f'.repeat(64)])
    try {
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'conflict', reason: expect.stringContaining('校验和不一致') })
    } finally {
      await readyDb.query('update omb.schema_migrations set checksum = $2 where name = $1', [LAST_FILE, checksum])
    }
    await readyDb.query('drop index omb.entity_view_recall_frontier')
    try {
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'conflict', reason: expect.stringContaining(`迁移 ${LAST_FILE} 已记录`) })
      await expect(migrateDatabase(readyUrl, adminUrl)).rejects.toThrow('缺少有效的')
    } finally {
      await readyDb.query('delete from omb.schema_migrations where name = $1', [LAST_FILE])
      await migrateDatabase(readyUrl, adminUrl)
    }
  })

  it('只做 OMB 元数据只读检查；无账本 SELECT 权限拒绝就绪，不回显连接或角色', async () => {
    const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 })
    await admin.connect()
    try {
      await admin.query(`create role ${quoteIdentifier(noAccessRole)} nologin`)
      createdRole = true
      // 非超管迁移角色也可以经角色成员关系使用这个受限测试角色。
      const current = (await readyDb.query<{ name: string }>('select current_user as name')).rows[0]!.name
      await admin.query(`grant ${quoteIdentifier(noAccessRole)} to ${quoteIdentifier(current)}`)
    } finally {
      await admin.end()
    }
    await readyDb.query(`grant usage on schema omb to ${quoteIdentifier(noAccessRole)}`)
    const url = roleUrl(readyUrl)
    const restricted = new PostgresDb({ connectionString: url })
    try {
      await expect(inspectDatabaseSchema(restricted)).rejects.toMatchObject({ code: '42501' })
      const check = await runCli('v7-db-setup', ['--check'], { OMB_DATABASE_URL: url })
      expect(check).toMatchObject({ code: 1, out: expect.stringContaining('权限不足') })
      expect(check.out).not.toMatch(/postgres:\/\//u)
      expect(check.out).not.toContain(noAccessRole)
    } finally {
      await restricted.close()
    }
  })

  it('自动升级拒绝非前缀的已知缺口，显式旧库修复仍只应用缺项', async () => {
    await readyDb.transaction(async client => {
      await client.query('drop index omb.adoption_receipt_association_window, omb.link_co_recalled_history')
      await client.query('delete from omb.schema_migrations where name = $1', [GAP_FILE])
    })
    try {
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'pending', pending: [GAP_FILE], reason: expect.stringContaining('历史缺口') })
      await expect(migrateDatabase(readyUrl, adminUrl, { existingOnly: true })).rejects.toThrow('历史缺口')
      expect((await readyDb.query("select to_regclass('omb.link_co_recalled_history') as present")).rows[0]?.['present']).toBeNull()
      expect(await runCli('v7-db-setup', [], { OMB_INSTALL_DATABASE_URL: readyUrl })).toMatchObject({ code: 0, out: expect.stringContaining('已应用 1 个迁移') })
    } finally {
      await migrateDatabase(readyUrl, adminUrl)
    }
  })

  it('目标证明在迁移事务内、迁移锁和写入之前；拒绝及取消均不应用迁移', async () => {
    await removeLatest(readyDb)
    try {
      await expect(migrateDatabase(readyUrl, 'unused-admin', {
        existingOnly: true,
        beforeWrite: async client => {
          expect(client.getTransactionStatus()).toBe('T')
          const locks = await client.query<{ count: number }>(`select count(*)::int as count from pg_catalog.pg_locks
            where pid = pg_catalog.pg_backend_pid() and locktype = 'advisory'`)
          expect(locks.rows[0]?.count).toBe(0)
          throw new Error('target proof refused')
        },
      })).rejects.toThrow('target proof refused')
      const controller = new AbortController()
      let callbackStarted!: () => void
      const entered = new Promise<void>(resolve => { callbackStarted = resolve })
      const migrating = migrateDatabase(readyUrl, 'unused-admin', {
        existingOnly: true, signal: controller.signal,
        beforeWrite: async client => {
          callbackStarted()
          await client.query('select pg_sleep(20)')
        },
      })
      try {
        await Promise.race([entered, migrating])
        controller.abort(new Error('migration cancelled by disposer'))
        await expect(migrating).rejects.toThrow('migration cancelled by disposer')
      } finally {
        controller.abort()
        await migrating.catch(() => {})
      }
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'pending', pending: [LAST_FILE] })
      expect((await migrateDatabase(readyUrl, 'unused-admin', { existingOnly: true })).applied).toEqual([LAST_FILE])
    } finally {
      await migrateDatabase(readyUrl, adminUrl)
    }
  })

  it('运行与安装 URL 不同则不修改任一库；显式授权同目标才迁移并复核', async () => {
    await removeLatest(readyDb)
    try {
      const mismatch = await runCli('v7-install', [], { OMB_DATABASE_URL: otherUrl, OMB_INSTALL_DATABASE_URL: readyUrl })
      expect(mismatch).toMatchObject({ code: 1, out: expect.stringContaining('目标不同；未执行自动迁移') })
      expect(await inspectDatabaseSchema(readyDb)).toMatchObject({ state: 'pending', pending: [LAST_FILE] })
      expect((await otherDb.query("select to_regnamespace('omb') as schema")).rows[0]?.['schema']).toBeNull()
      const allowed = await runCli('v7-install', [], { OMB_DATABASE_URL: readyUrl, OMB_INSTALL_DATABASE_URL: readyUrl })
      expect(allowed).toMatchObject({ code: 0, out: expect.stringContaining('数据库迁移已就绪；本次未写入') })
      expect(allowed.out).toContain('已应用 1 个迁移')
      expect(await runCli('v7-install', [], { OMB_DATABASE_URL: readyUrl })).toMatchObject({ code: 0, out: expect.stringContaining('未授权执行迁移') })
    } finally {
      await migrateDatabase(readyUrl, adminUrl)
    }
  })
})
