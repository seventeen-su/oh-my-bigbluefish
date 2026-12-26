import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import {
  ensureMigrationTarget,
  inspectSchema,
  loadMigrationFiles,
  runSchemaMigrations,
  withSchemaClient,
  type DatabaseSchemaState,
} from '../../../../../scripts/v7-schema.mjs'
import { assertDestructiveAllowed } from '../../security/trust.js'
import { describePgvector, type PgvectorSupport } from './vector-support.js'
import type { PostgresDb } from './db.js'

export type { DatabaseSchemaState } from '../../../../../scripts/v7-schema.mjs'

let packagedMigrations: ReturnType<typeof loadMigrationFiles> | undefined

/** 发布代际用自己的不可变文件；源码和自定义路径每次读取，不跨构建或目录缓存。 */
function loadMigrations(): ReturnType<typeof loadMigrationFiles> {
  const here = dirname(fileURLToPath(import.meta.url))
  const adjacent = join(here, 'migrations')
  if (basename(here) === 'v7' && basename(dirname(here)) === 'plugin'
    && /^v7-g[1-9]\d*$/u.test(basename(dirname(dirname(here))))) {
    return packagedMigrations ??= loadMigrationFiles(adjacent)
  }
  const candidates = [
    adjacent,
    resolve(here, '../../../../packages/v7/src/adapters/postgres/migrations'),
    resolve(here, '../../../packages/v7/src/adapters/postgres/migrations'),
    process.env.OMB_MIGRATIONS_DIR ?? '',
  ]
  return loadMigrationFiles(candidates.find(candidate => candidate.length > 0 && existsSync(candidate)) ?? adjacent)
}

const CONNECT_TIMEOUT_MS = 5_000

export interface MigrationReport {
  readonly applied: readonly string[]
  readonly total: number
  /** 迁移完成后的 pgvector 能力；0.8 以下会明确标注降级。 */
  readonly vector?: PgvectorSupport
}

export interface MigrateDatabaseOptions {
  readonly existingOnly?: boolean
  /** 同一迁移事务、写入及迁移锁之前，核对实际连接的目标及角色。 */
  readonly beforeWrite?: (client: pg.Client) => Promise<void>
  readonly signal?: AbortSignal
}

export async function ensureDatabase(connectionString: string, adminConnectionString?: string): Promise<void> {
  await ensureMigrationTarget(connectionString, adminConnectionString ?? process.env.OMB_ADMIN_DATABASE_URL)
}

export async function inspectDatabaseSchema(db: PostgresDb): Promise<DatabaseSchemaState> {
  const migrations = loadMigrations()
  const client = await db.pool.connect()
  const consumeError = (): void => {}
  client.on('error', consumeError)
  let discard = false
  try {
    const { state, pending, latest, reason } = await inspectSchema(client, migrations)
    return { state, pending, latest, ...(reason === undefined ? {} : { reason }) }
  } catch (error) {
    discard = true
    throw error
  } finally {
    client.removeListener('error', consumeError)
    client.release(discard)
  }
}

export async function migrateDatabase(
  connectionString: string,
  adminConnectionString?: string,
  options: MigrateDatabaseOptions = {},
): Promise<MigrationReport> {
  if (options.existingOnly !== true && (options.beforeWrite !== undefined || options.signal !== undefined)) {
    throw new Error('beforeWrite 和 signal 仅适用于 existingOnly 迁移')
  }
  options.signal?.throwIfAborted()
  const migrations = loadMigrations()
  if (options.existingOnly !== true) {
    await ensureMigrationTarget(connectionString, adminConnectionString ?? process.env.OMB_ADMIN_DATABASE_URL, migrations)
  }
  const report = await withSchemaClient(
    connectionString,
    client => runSchemaMigrations(client, migrations, options),
    options.signal,
  )
  return { applied: report.applied, total: report.total, vector: describePgvector(report.vectorVersion) }
}

export async function assertTransferSchema(db: PostgresDb): Promise<void> {
  const report = await inspectDatabaseSchema(db)
  if (report.state === 'pending') {
    throw new Error(`OMB 数据库有待应用迁移：${report.pending.join('、')}；用迁移角色运行 scripts/v7-db-setup.mjs --check 检查`)
  }
  if (report.state === 'conflict') throw new Error(report.reason ?? 'OMB 数据库迁移状态冲突')
}

export async function truncateAll(connectionString: string): Promise<void> {
  // 破坏性操作在建立连接之前就被授权判定拦住（ADR-0010）：
  // 生产库名、NODE_ENV=production、缺少显式 flag 的路径都碰不到任何一行。
  const databaseName = assertDestructiveAllowed(connectionString)
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS })
  await client.connect()
  try {
    const schema = await client.query("select 1 from information_schema.schemata where schema_name = 'omb'")
    if (schema.rowCount === 0) return
    // 迁移失败/旧测试库可能缺少最新表（例如 022 尚未应用）；先按 to_regclass 过滤，
    // 避免 truncateAll 本身因“表不存在”掩盖真正的迁移错误。
    const tables = [
      'omb.recall_event',
      'omb.recall_channel_error',
      'omb.checkpoint_event',
      'omb.checkpoint_session',
      'omb.resident_trace',
      'omb.adoption_receipt',
      'omb.adoption_receipt_hit',
      'omb.adoption_exposure',
      'omb.usage_opportunity',
      'omb.adoption_metric',
      'omb.adoption_stat',
      'omb.co_recall_pair',
      'omb.similar_cache',
      'omb.audit_log',
      'omb.reference',
      'omb.dynamic_stale',
      'omb.dynamic_dependency',
      'omb.trigger_key',
      'omb.chain_member',
      'omb.link',
      'omb.embedding',
      'omb.fragment_pending',
      'omb.recall_fragment',
      'omb.attribute',
      'omb.entity_view',
      'omb.evidence',
      'omb.entity',
      'omb.attr_registry',
      'omb.artifact',
      'omb.conflict_suppression',
      'omb.project_identity',
      'omb.transfer_binding',
      'omb.transfer_group',
    ]
    const existing = await client.query<{ name: string }>(
      'select name from unnest($1::text[]) as name where to_regclass(name) is not null',
      [tables],
    )
    if (existing.rows.length === 0) return
    await client.query(`truncate table ${existing.rows.map(row => row.name).join(', ')} restart identity cascade`)
    // 审计链被清空后重新从空链开始：这条日志只是给误操作留可追溯线索，不写库。
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[omb] 已清空数据库 ${databaseName} 的 omb schema 数据`)
    }
  } finally {
    await client.end()
  }
}
