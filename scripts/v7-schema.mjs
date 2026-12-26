import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import pg from 'pg'

const CONNECT_TIMEOUT_MS = 5_000
const PROBE_STATEMENT_MS = 2_000
const PROBE_DEADLINE_MS = 6_000
const LOCK_TIMEOUT_MS = 3_000
const UPGRADE_STATEMENT_MS = 60_000
const EXTENSIONS = ['pg_trgm', 'vector']
const LEDGER = 'schema_migrations'
const MIGRATION_FILE = /^\d{3,}_[a-z0-9_]+\.sql$/u

// 011 收缩并删除旧列；后台仅在该已发布契约完成后执行后续迁移。
export const AUTO_UPGRADE_MINIMUM = '011_contract_legacy_columns.sql'
export const AUTO_UPGRADE_MINIMUM_REASON = `自动升级要求账本已应用 ${AUTO_UPGRADE_MINIMUM}；更早的旧库须由维护者显式核对后迁移`

// 持久对象哨兵与引入它的账本记录配对。不是全量 schema 审计，也不查询业务行。
// 错误只引用随包内置的对象/迁移名；不回显账本中未知的值。
const SENTINELS = {
  '001_init.sql': { r: ['meta', 'entity', 'attribute', 'entity_view', 'attr_registry', 'link', 'chain_member', 'trigger_key', 'reference', 'embedding', 'recall_event', 'audit_log', 'artifact', 'conflict_suppression'] },
  '002_view_snippet.sql': { i: ['entity_view_snippet_trgm'] },
  '003_view_chars.sql': { i: ['entity_view_chars'] },
  '004_link_readd.sql': { i: ['link_active_unique'] },
  '005_job_failure.sql': { i: ['audit_log_job_failure'] },
  '006_resident_trace.sql': { r: ['resident_trace'] },
  '007_job_recovery.sql': { i: ['audit_log_job_recovered'] },
  '008_v7_expand.sql': { r: ['outbox', 'projection_task', 'projection_watermark', 'workflow_run', 'workflow_step', 'timer', 'preference_board', 'state_board', 'adoption_stat', 'co_recall_pair', 'similar_cache'] },
  '010_outbox_dead.sql': { i: ['outbox_dead_lookup'] },
  '012_project_identity.sql': { r: ['project_identity'] },
  '013_adoption_metrics.sql': { r: ['usage_opportunity', 'adoption_metric'] },
  '014_state_concurrency.sql': { i: ['audit_log_source_created', 'audit_log_concurrency_skipped'] },
  '015_dynamic_dependencies.sql': { r: ['dynamic_dependency', 'dynamic_stale'] },
  '016_evidence.sql': { r: ['evidence'] },
  '017_supersession.sql': { i: ['entity_view_active_current'] },
  '019_adoption_receipts.sql': { r: ['adoption_receipt', 'adoption_receipt_hit', 'adoption_exposure'] },
  '020_recall_channel_error.sql': { r: ['recall_channel_error'] },
  '021_recall_cooldown.sql': { r: ['recall_cooldown'] },
  '022_checkpoint_events.sql': { r: ['checkpoint_session', 'checkpoint_event'] },
  '023_resident_profile.sql': { i: ['preference_board_resident'] },
  '024_resident_board_indexes.sql': { i: ['preference_board_global_order', 'preference_board_project_order'] },
  '025_chain_nesting.sql': { i: ['chain_member_chain_position', 'entity_view_profile_binding'] },
  '027_resident_preference_order.sql': { i: ['entity_resident_order'] },
  '028_transfer_waiting.sql': { r: ['transfer_group', 'transfer_binding'], v: ['available_entity_view'], i: ['transfer_binding_waiting'] },
  '029_recall_fabric.sql': { r: ['recall_fragment', 'fragment_pending'], v: ['recall_arc'], i: ['recall_fragment_terms', 'entity_trajectory'] },
  '030_association_window.sql': { i: ['adoption_receipt_association_window', 'link_co_recalled_history'] },
  '031_recall_frontier.sql': { i: ['entity_view_recall_frontier'] },
}
const REQUIRED_SHIPPED_FILES = [...Object.keys(SENTINELS), '009_contract.sql', AUTO_UPGRADE_MINIMUM, '026_chain_dependency_edges.sql']
const WATCHED_RELATIONS = [LEDGER, ...Object.values(SENTINELS).flatMap(kinds => Object.values(kinds).flat())]

export function findPackageMigrations(root) {
  const source = join(root, 'packages/v7/src/adapters/postgres/migrations')
  if (existsSync(source)) return source
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const entry = manifest.exports?.['./v7']
  if (typeof entry !== 'string' || !/^\.\/lib-gen\/v7-g[1-9]\d*\/plugin\/v7\/index\.js$/u.test(entry)) {
    throw schemaError('安装包未声明有效的 v7 构建入口')
  }
  return join(dirname(resolve(root, entry)), 'migrations')
}

export function loadMigrationFiles(directory) {
  const files = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.name.endsWith('.sql'))
  if (files.some(entry => !entry.isFile() || !MIGRATION_FILE.test(entry.name))) throw schemaError('迁移目录内容无效')
  const names = files.map(entry => entry.name).sort()
  const shipped = new Set(names)
  if (!REQUIRED_SHIPPED_FILES.every(name => shipped.has(name))) throw schemaError('安装包迁移文件不完整')
  return names.map(name => {
    const sql = readFileSync(join(directory, name), 'utf8')
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
  })
}

class SchemaError extends Error {}

/** 市场升级的结构前提不成立；说明仅来自包内已知迁移名或固定文本。 */
export class SchemaAutoUpgradeRefused extends SchemaError {}

function schemaError(message) { return new SchemaError(message) }

export function sqlState(error) {
  return typeof error?.code === 'string' ? error.code : undefined
}

/** CLI 不回显 PG 错误原文，包含连接参数、SQL 和运维私有数据的错误也不用特殊正则处理。 */
export function describeSchemaFailure(error) {
  if (error instanceof SchemaError) return error.message
  switch (sqlState(error)) {
    case '3D000': return '目标数据库不存在；请确认库名，由管理角色建库或显式执行初始化'
    case '42501': return '权限不足，无法验证或迁移；请检查运行角色对 omb.schema_migrations 的 SELECT 权限及迁移角色授权'
    case '28P01': case '28000': return '数据库认证失败；请核对连接配置与角色权限'
    case '57014': case '55P03': return '数据库查询或锁等待超时；请在维护窗口重试'
    case '42P01': case '42703': return '迁移账本或数据库对象不完整；请先核对备份及 schema，不要重写账本'
    default: return error?.name === 'TimeoutError' ? '数据库就绪检查超时' : '无法完成数据库检查或迁移；请核对连接、权限与数据库日志'
  }
}

function parsePostgresUrl(connectionString) {
  let url
  try { url = new URL(connectionString) } catch { throw schemaError('连接串不是合法的 PostgreSQL URL') }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw schemaError('连接串必须使用 postgres:// 或 postgresql://')
  if (url.pathname.length <= 1 || !url.hostname && !url.searchParams.getAll('host').at(-1)) {
    throw schemaError('连接串必须显式指定主机（或 Unix socket）和数据库名')
  }
  // pg 会按 URL 参数覆盖若干连接选项。不要让 DSN 在迁移前打开 pipeline 或复制协议。
  if (url.searchParams.has('pipeline') || url.searchParams.has('replication')) throw schemaError('迁移连接不支持 pipeline 或 replication 参数')
  return url
}

function createClient(connectionString) {
  parsePostgresUrl(connectionString)
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS })
  if (!client.database?.trim() || !client.host || !Number.isInteger(client.port) || client.port < 1 || client.port > 65535) {
    throw schemaError('连接串的实际主机、端口或数据库名无效')
  }
  return client
}

/** 使用 pg 自己解析出的地址，保留 Unix socket 路径大小写；角色和 TLS 配置不是库身份。 */
function targetOf(client) {
  const host = client.host.startsWith('/') ? client.host : client.host.toLowerCase()
  return [host, client.port, client.database]
}

export function assertSameDatabase(first, second) {
  const a = targetOf(createClient(first))
  const b = targetOf(createClient(second))
  if (a.some((value, index) => value !== b[index])) {
    throw schemaError('OMB_INSTALL_DATABASE_URL 与 OMB_DATABASE_URL 的目标不同；未执行自动迁移，请核对指向同一数据库')
  }
}

export async function withSchemaClient(connectionString, work, signal) {
  signal?.throwIfAborted()
  const client = createClient(connectionString)
  const consumeError = () => {}
  client.on('error', consumeError)
  let stopping
  const stop = () => stopping ??= client.end().catch(() => {})
  const cancel = () => { void stop() }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    await client.connect()
    signal?.throwIfAborted()
    return await work(client)
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
    await stop()
    client.removeListener('error', consumeError)
  }
}

/** 在已打开的事务读取；调用者决定它是只读快照还是持有迁移锁的写事务。 */
async function readSchema(client, migrations) {
  const latest = migrations.at(-1).name
  const conflict = reason => ({ state: 'conflict', pending: [], reason, latest, initialized: false, orderedPrefix: false, missingExtensions: [] })
  const { rows: relations } = await client.query(`select c.relname as name, c.relkind::text as kind,
      coalesce(i.indisready and i.indisvalid, false) as valid_index,
      c.relpersistence = 'p' and not c.relrowsecurity as durable, c.oid
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    left join pg_catalog.pg_index i on i.indexrelid = c.oid
    where n.nspname = 'omb' and c.relname = any($1::text[])`, [WATCHED_RELATIONS])
  const byRelation = new Map(relations.map(row => [row.name, row]))
  const ledger = byRelation.get(LEDGER)
  if (ledger !== undefined && (ledger.kind !== 'r' || ledger.durable !== true)) {
    return conflict('迁移账本不是普通持久表，或存在行级权限过滤')
  }
  if (ledger !== undefined) {
    const { rows: [shape] } = await client.query(`select count(*)::int as columns from pg_catalog.pg_attribute
      where attrelid = $1::oid and attnum > 0 and not attisdropped and attnotnull and (
        (attname in ('name', 'checksum') and atttypid = 'pg_catalog.text'::pg_catalog.regtype)
        or (attname = 'applied_at' and atttypid = 'pg_catalog.timestamptz'::pg_catalog.regtype)
      )`, [ledger.oid])
    if (shape?.columns !== 3) return conflict('迁移账本列结构不完整')
  }
  const applied = ledger === undefined ? [] : (await client.query(
    'select name, checksum from omb.schema_migrations limit $1', [migrations.length + 1],
  )).rows
  const shipped = new Map(migrations.map(file => [file.name, file.checksum]))
  const matched = new Set()
  for (const row of applied) {
    if (!shipped.has(row.name)) return conflict('迁移账本包含此安装包未知的记录；可能来自更新或不同的构建')
    if (matched.has(row.name)) return conflict('迁移账本存在重复记录')
    if (shipped.get(row.name) !== row.checksum) return conflict(`迁移 ${row.name} 的校验和不一致`)
    matched.add(row.name)
  }
  if (matched.size === 0) {
    const { rows: [objects] } = await client.query(`select exists (
      select 1 from pg_catalog.pg_depend d
      join pg_catalog.pg_namespace n on n.oid = d.refobjid
      where d.refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass and n.nspname = 'omb'
        and not (d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = $1::oid)
    ) as orphan`, [ledger?.oid ?? 0])
    if (objects?.orphan !== false) return conflict('存在没有迁移记录的 OMB 对象；请核对备份及账本')
  }
  if (matched.size > 0 && !matched.has('001_init.sql')) return conflict('迁移账本缺少 OMB 初始化记录')
  const { rows: extensions } = await client.query(`select extname, extversion from pg_catalog.pg_extension
    where extname = any($1::text[])`, [EXTENSIONS])
  const missingExtensions = EXTENSIONS.filter(name => !extensions.some(row => row.extname === name))
  if (matched.size > 0 && missingExtensions.length > 0) return conflict(`已初始化的数据库缺少扩展：${missingExtensions.join('、')}`)
  for (const [name, kinds] of Object.entries(SENTINELS)) {
    for (const [kind, names] of Object.entries(kinds)) {
      for (const relation of names) {
        const row = byRelation.get(relation)
        if (matched.has(name)) {
          if (row?.kind !== kind || kind === 'i' && row.valid_index !== true) {
            return conflict(`迁移 ${name} 已记录，但缺少有效的 omb.${relation}`)
          }
        } else if (row !== undefined) {
          return conflict(`omb.${relation} 已存在，但迁移 ${name} 未记录`)
        }
      }
    }
  }
  const pending = migrations.filter(file => !matched.has(file.name)).map(file => file.name)
  const orderedPrefix = migrations.slice(0, matched.size).every(file => matched.has(file.name))
  const reason = missingExtensions.length > 0 ? `初始化前需要扩展：${missingExtensions.join('、')}`
    : !orderedPrefix ? '迁移账本存在历史缺口；仅可由迁移角色显式核对并修复' : undefined
  return {
    state: pending.length === 0 ? 'ready' : 'pending', pending, latest, initialized: matched.size > 0, orderedPrefix, missingExtensions,
    ...(reason === undefined ? {} : { reason }),
    vectorVersion: extensions.find(row => row.extname === 'vector')?.extversion,
  }
}

/** 一次只读快照；逐条服务端超时和整个客户端预算都只覆盖元数据，不等待迁移锁。 */
export async function inspectSchema(client, migrations) {
  const expiresAt = performance.now() + PROBE_DEADLINE_MS
  const query = (text, values) => {
    const remaining = Math.ceil(expiresAt - performance.now())
    if (remaining <= 0) throw new DOMException('数据库就绪检查超时', 'TimeoutError')
    return client.query({ text, values, query_timeout: Math.min(remaining, PROBE_STATEMENT_MS + 250) })
  }
  const rollback = () => client.query({ text: 'rollback', query_timeout: PROBE_STATEMENT_MS + 250 })
  let report
  try {
    await query(`begin isolation level repeatable read read only;
      set local statement_timeout = '${PROBE_STATEMENT_MS}ms'; set local lock_timeout = '1000ms';
      set local idle_in_transaction_session_timeout = '${PROBE_DEADLINE_MS}ms'; set local row_security = off`)
    report = await readSchema({ query }, migrations)
  } catch (error) {
    await rollback().catch(() => {})
    throw error
  }
  // 回滚不复用已耗尽的探测预算；客户端读取同样有上界。
  await rollback()
  return report
}

function validateBeforeMigration(report, existingOnly) {
  if (report.state === 'conflict') throw schemaError(report.reason)
  if (existingOnly && !report.initialized) throw schemaError('自动升级只接受已有迁移账本的 OMB 数据库；首次初始化由维护者显式执行')
  if (existingOnly && !report.orderedPrefix) throw schemaError('迁移账本存在历史缺口；自动升级不会修改此数据库')
}

/** 显式 setup/开发模式才允许建库或补扩展。已有库先验证账本，冲突不进入管理连接。 */
export async function ensureMigrationTarget(connectionString, adminConnection, migrations) {
  let missingDatabase = false
  let missingExtensions = EXTENSIONS
  try {
    missingExtensions = await withSchemaClient(connectionString, async client => {
      if (migrations !== undefined) {
        const report = await inspectSchema(client, migrations)
        validateBeforeMigration(report, false)
        return report.missingExtensions
      }
      const { rows } = await client.query({
        text: 'select extname from pg_catalog.pg_extension where extname = any($1::text[])',
        values: [EXTENSIONS], query_timeout: PROBE_STATEMENT_MS,
      })
      return EXTENSIONS.filter(name => !rows.some(row => row.extname === name))
    })
    if (missingExtensions.length === 0) return
  } catch (error) {
    if (sqlState(error) !== '3D000') throw error
    missingDatabase = true
  }

  if (adminConnection === undefined || adminConnection.trim().length === 0) {
    throw schemaError('数据库不存在或缺少 vector/pg_trgm 扩展，且未配置独立管理连接 OMB_ADMIN_DATABASE_URL')
  }
  const migrator = createClient(connectionString)
  const admin = createClient(adminConnection)
  const [host, port, database] = targetOf(migrator)
  const [adminHost, adminPort] = targetOf(admin)
  if (adminHost !== host || adminPort !== port) throw schemaError('管理连接与迁移连接不在同一主机和端口；未执行建库或安装扩展')
  const adminTarget = parsePostgresUrl(adminConnection)
  adminTarget.pathname = parsePostgresUrl(connectionString).pathname
  const targetUrl = adminTarget.toString()
  if (targetOf(createClient(targetUrl))[2] !== database) throw schemaError('管理连接无法准确选择迁移目标库；未执行建库或安装扩展')

  if (missingDatabase) {
    await withSchemaClient(adminConnection, async client => {
      const found = await client.query({ text: 'select 1 from pg_catalog.pg_database where datname = $1', values: [database], query_timeout: PROBE_STATEMENT_MS })
      if (found.rowCount === 0) {
        try { await client.query(`create database ${quoteIdentifier(database)} owner ${quoteIdentifier(migrator.user)}`) }
        catch (error) { if (sqlState(error) !== '42P04') throw error }
      }
    })
  }
  await withSchemaClient(targetUrl, async client => {
    await client.query(`begin; set local lock_timeout = '${LOCK_TIMEOUT_MS}ms'`)
    try {
      for (const extension of missingExtensions) await client.query(`create extension if not exists ${quoteIdentifier(extension)}`)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    }
  })
}

export function quoteIdentifier(value) { return `"${value.replaceAll('"', '""')}"` }

/** 支持的 PostgreSQL 可在执行/等待时发现已断开客户端；不支持时仍保留服务端超时。 */
async function checkClientDisconnects(client) {
  await client.query('savepoint omb_client_connection_check')
  try {
    await client.query("set local client_connection_check_interval = '250ms'")
  } catch (error) {
    if (!['42704', '0A000'].includes(sqlState(error))) throw error
    await client.query('rollback to savepoint omb_client_connection_check')
  }
  await client.query('release savepoint omb_client_connection_check')
}

/** 同一会话、同一事务：目标证明 → 有界串行锁 → 再验账本/对象 → DDL 和账本同提交。 */
export async function runSchemaMigrations(client, migrations, options = {}) {
  const { signal, existingOnly, beforeWrite, grant, marketUpgrade } = options
  if (marketUpgrade !== undefined && (existingOnly !== true || beforeWrite === undefined || grant !== undefined)) {
    throw new TypeError('marketUpgrade 要求既有库、同库证明且不重新授予权限')
  }
  const active = () => {
    signal?.throwIfAborted()
    marketUpgrade?.assertIdle()
    signal?.throwIfAborted()
  }
  active()
  try {
    await client.query(`begin isolation level read committed read write;
      set local lock_timeout = '${LOCK_TIMEOUT_MS}ms'; set local row_security = off`
      + (existingOnly ? `; set local statement_timeout = '${UPGRADE_STATEMENT_MS}ms'` : '')
      + (marketUpgrade !== undefined ? '; set local search_path = pg_catalog, pg_temp' : ''))
    active()
    if (existingOnly && signal !== undefined) await checkClientDisconnects(client)
    active()
    if (beforeWrite !== undefined) await beforeWrite(client)
    active()
    await client.query('select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext($1))', ['omb-v7-migrations'])
    active()
    const before = await readSchema(client, migrations)
    active()
    if (marketUpgrade !== undefined) {
      if (before.state === 'conflict') throw new SchemaAutoUpgradeRefused(before.reason ?? '数据库结构冲突；未执行 DDL')
      if (!before.initialized) throw new SchemaAutoUpgradeRefused('目标没有受支持的 OMB 迁移账本；未执行 DDL')
      if (!before.orderedPrefix) throw new SchemaAutoUpgradeRefused('迁移账本不是已发布迁移的有序前缀；未执行 DDL')
      if (!migrations.some(file => file.name === AUTO_UPGRADE_MINIMUM) || before.pending.includes(AUTO_UPGRADE_MINIMUM)) {
        throw new SchemaAutoUpgradeRefused(AUTO_UPGRADE_MINIMUM_REASON)
      }
    }
    validateBeforeMigration(before, existingOnly === true)
    if (before.missingExtensions.length > 0) throw schemaError(before.reason)
    const applied = []
    if (before.pending.length > 0 && !before.initialized) {
      active()
      await client.query('create schema if not exists omb')
      active()
      await client.query(`create table if not exists omb.schema_migrations (
        name text primary key, checksum text not null, applied_at timestamptz not null default now()
      )`)
    }
    const pending = new Set(before.pending)
    for (const file of migrations) {
      if (!pending.has(file.name)) continue
      active()
      await client.query(file.sql)
      active()
      await client.query('insert into omb.schema_migrations (name, checksum) values ($1, $2)', [file.name, file.checksum])
      applied.push(file.name)
    }
    active()
    if (grant !== undefined) await grant(client)
    active()
    // 在提交前检查当前事务可见的写入，避免成功迁移但账本/必要对象不完整。
    const after = applied.length > 0 ? await readSchema(client, migrations) : before
    if (after.state !== 'ready') throw schemaError(after.reason ?? '迁移后仍有未处理的结构更新')
    active()
    await client.query('commit')
    return { applied, total: migrations.length, upgrading: before.initialized, vectorVersion: after.vectorVersion }
  } catch (error) {
    if (signal?.aborted !== true) await client.query('rollback').catch(() => {})
    throw error
  }
}
