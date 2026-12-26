#!/usr/bin/env node
/**
 * OMB v7 数据库初始化/迁移。
 *
 * 只做三件事：确保数据库存在、按文件名顺序执行 migrations、记录校验和。
 * 迁移在单事务里执行；并发进程用 advisory lock 串行化。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 源码仓库用 packages/...；安装包用 lib-gen 里随包的 migrations。 */
function resolveMigrations() {
  const source = join(ROOT, 'packages/v7/src/adapters/postgres/migrations')
  if (existsSync(source)) return source
  const generations = existsSync(join(ROOT, 'lib-gen'))
    ? readdirSync(join(ROOT, 'lib-gen'))
      .filter(name => /^v7-g\d+$/.test(name))
      .sort((left, right) => Number(right.slice(4)) - Number(left.slice(4)))
    : []
  for (const generation of generations) {
    const candidate = join(ROOT, 'lib-gen', generation, 'plugin/v7/migrations')
    if (existsSync(candidate)) return candidate
  }
  throw new Error('找不到数据库迁移目录：请从源码仓库运行，或确认包内 lib-gen 已包含 migrations')
}

const MIGRATIONS = resolveMigrations()

const url = process.env.OMB_INSTALL_DATABASE_URL ?? process.env.OMB_DATABASE_URL
if (url === undefined || url.trim().length === 0) {
  console.error('缺少 OMB_INSTALL_DATABASE_URL / OMB_DATABASE_URL：请显式提供迁移角色连接串；不再回退到公开的 omb:omb 默认连接。')
  process.exitCode = 2
  process.exit()
}
const parsed = new URL(url)
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
if (!database) throw new Error('OMB_DATABASE_URL 缺少数据库名')

/** 只输出 user@host:port/db，绝不把口令写进 stdout/CI 日志。 */
function maskTarget(target) {
  const user = target.username.length === 0 ? '' : `${encodeURIComponent(decodeURIComponent(target.username))}@`
  return `postgres://${user}${target.host}/${target.pathname.replace(/^\//, '')}`
}

// 默认 omb:omb 只是本机 loopback 开发配置。这里不阻止初始化（本地开发仍要能跑），
// 但把生产风险直接打印出来；真正阻断由 v7-db-security-check 的 FAIL/WARN 与部署清单负责。
if (parsed.username === 'omb' && parsed.password === 'omb') {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  console.warn(
    `[v7:db:setup] 安全提醒：正在使用默认口令 omb:omb（${loopback ? 'loopback 本机开发' : '非 loopback 目标'}）。`
    + '生产环境必须改用独立迁移/运行角色、受限监听与 TLS；见 docs/SECURITY.md。',
  )
}

async function ensureDatabase() {
  const client = new pg.Client({ connectionString: url })
  try {
    await client.connect()
    const extensions = await client.query("select 1 from pg_extension where extname in ('vector','pg_trgm')")
    if (extensions.rowCount === 2) return
  } catch (error) {
    if (error?.code !== '3D000') throw error
  } finally {
    await client.end().catch(() => {})
  }

  const adminConnection = process.env.OMB_ADMIN_DATABASE_URL
  if (adminConnection === undefined || adminConnection.trim().length === 0) {
    throw new Error(
      '数据库不存在或缺少 vector/pg_trgm 扩展，且未配置 OMB_ADMIN_DATABASE_URL；'
      + '请用独立管理角色执行初始化，不要用插件运行角色自动建库',
    )
  }
  const admin = new pg.Client({ connectionString: adminConnection })
  await admin.connect()
  try {
    const found = await admin.query('select 1 from pg_database where datname = $1', [database])
    if (found.rowCount === 0) {
      const safe = database.replaceAll('"', '""')
      const owner = decodeURIComponent(parsed.username)
      const ownerClause = owner.length === 0 ? '' : ` owner "${owner.replaceAll('"', '""')}"`
      await admin.query(`create database "${safe}"${ownerClause}`)
    }
    const target = new URL(adminConnection)
    target.pathname = `/${database}`
    const targetClient = new pg.Client({ connectionString: target.toString() })
    await targetClient.connect()
    try {
      await targetClient.query('create extension if not exists vector')
      await targetClient.query('create extension if not exists pg_trgm')
    } finally {
      await targetClient.end()
    }
  } finally {
    await admin.end()
  }
}

function migrationFiles() {
  return readdirSync(MIGRATIONS)
    .filter(name => name.endsWith('.sql'))
    .sort()
    .map(name => {
      const sql = readFileSync(join(MIGRATIONS, name), 'utf8')
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
    })
}

function quoteIdent(value) {
  return `"${value.replaceAll('"', '""')}"`
}

/**
 * 可选：把 OMB 表的最小 DML/序列权限授给运行角色。
 *
 * 迁移角色拥有 schema/表；运行角色不执行 DDL。安装器在 OMB_RUNTIME_ROLE 存在时
 * 一次性补齐权限，避免用户再手写一串 grant。角色本身必须事先由管理角色创建。
 */
async function grantRuntimeRole(client) {
  const runtimeRole = process.env.OMB_RUNTIME_ROLE?.trim()
  if (runtimeRole === undefined || runtimeRole.length === 0) return
  const found = await client.query('select 1 from pg_roles where rolname = $1', [runtimeRole])
  if (found.rowCount === 0) {
    throw new Error(`OMB_RUNTIME_ROLE=${runtimeRole} 不存在；请先用管理角色创建运行角色`)
  }
  const role = quoteIdent(runtimeRole)
  await client.query(`grant usage on schema omb to ${role}`)
  await client.query(`grant select, insert, update, delete on all tables in schema omb to ${role}`)
  await client.query(`grant usage, select on all sequences in schema omb to ${role}`)
  await client.query(`grant execute on all functions in schema omb to ${role}`)
  await client.query(`alter default privileges in schema omb grant select, insert, update, delete on tables to ${role}`)
  await client.query(`alter default privileges in schema omb grant usage, select on sequences to ${role}`)
  await client.query(`alter default privileges in schema omb grant execute on functions to ${role}`)
  console.log(`[v7:db] 已授予运行角色 ${runtimeRole} 的 omb DML/序列权限`)
}

async function migrate() {
  await ensureDatabase()
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', ['omb-v7-migrations'])
    await client.query('begin')
    await client.query('create schema if not exists omb')
    await client.query(`
      create table if not exists omb.schema_migrations (
        name text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `)

    const applied = await client.query('select name, checksum from omb.schema_migrations order by name')
    const byName = new Map(applied.rows.map(row => [row.name, row.checksum]))
    const files = migrationFiles()
    const pending = []
    for (const file of files) {
      const previous = byName.get(file.name)
      if (previous !== undefined) {
        if (previous !== file.checksum) {
          throw new Error(`迁移 ${file.name} 的校验和变了（已应用 ${previous.slice(0, 12)}，当前 ${file.checksum.slice(0, 12)}）`)
        }
        continue
      }
      pending.push(file)
    }

    for (const file of pending) {
      await client.query(file.sql)
      await client.query('insert into omb.schema_migrations (name, checksum) values ($1, $2)', [file.name, file.checksum])
    }
    await grantRuntimeRole(client)
    await client.query('commit')
    await client.query('select pg_advisory_unlock(hashtext($1))', ['omb-v7-migrations'])

    const exts = await client.query(`
      select extname, extversion from pg_extension where extname in ('vector', 'pg_trgm') order by extname
    `)
    const tables = await client.query(`
      select table_name from information_schema.tables
      where table_schema = 'omb' and table_type = 'BASE TABLE' order by table_name
    `)
    console.log(`[v7:db] ${maskTarget(parsed)}`)
    console.log(`[v7:db] 已应用 ${pending.length} 个迁移；总计 ${files.length} 个`)
    if (byName.size > 0 && pending.some(file => file.name === '028_transfer_waiting.sql')) {
      console.log('[v7:db] 已从旧迁移库升级；曾导入默认工作区的记忆可在“等待迁移”中核对，本次未改变归属。')
    }
    console.log(`[v7:db] extensions: ${exts.rows.map(row => `${row.extname}@${row.extversion}`).join(', ')}`)
    console.log(`[v7:db] tables: ${tables.rows.map(row => row.table_name).join(', ')}`)
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    await client.end().catch(() => {})
  }
}

/** 只读检测：不建库、不装扩展、不加迁移锁、不触碰业务行。 */
async function check() {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 })
  await client.connect()
  try {
    const { rows: [probe] } = await client.query("select to_regclass('omb.schema_migrations') is not null as exists")
    const applied = probe?.exists
      ? (await client.query('select name, checksum from omb.schema_migrations')).rows : []
    const byName = new Map(applied.map(row => [row.name, row.checksum]))
    const pending = []
    for (const file of migrationFiles()) {
      const previous = byName.get(file.name)
      if (previous === undefined) pending.push(file.name)
      else if (previous !== file.checksum) throw new Error(`迁移 ${file.name} 的校验和不一致；未写入数据`)
    }
    if (pending.length === 0) console.log('[v7:db] 数据库迁移已就绪；本次未写入')
    else {
      console.log(`[v7:db] 待应用：${pending.join(', ')}；本次未写入`)
      process.exitCode = 2
    }
  } finally {
    await client.end()
  }
}

const operation = process.argv.includes('--check') ? check : migrate
operation().catch(error => {
  console.error(`[v7:db] 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
