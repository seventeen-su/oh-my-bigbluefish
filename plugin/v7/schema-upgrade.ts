import { randomBytes } from 'node:crypto'
import type { PostgresDb } from '../../packages/v7/src/adapters/postgres/db.js'
import { migrateDatabase, type MigrationReport } from '../../packages/v7/src/adapters/postgres/migrate.js'

/** 只使用由本模块构造的固定说明，不透传连接串、库名或角色名。 */
export class UpgradeRefused extends Error {}

function assertExplicitMigrationUrl(connectionString: string): void {
  let target: URL
  try {
    target = new URL(connectionString)
  } catch {
    throw new UpgradeRefused('OMB_INSTALL_DATABASE_URL 不是有效的 PostgreSQL 连接串')
  }
  if ((target.protocol !== 'postgres:' && target.protocol !== 'postgresql:')
    || (!target.hostname && !target.searchParams.get('host'))
    || !target.username || !target.pathname.slice(1).trim()) {
    throw new UpgradeRefused('OMB_INSTALL_DATABASE_URL 必须显式指定 PostgreSQL 地址、迁移角色和数据库')
  }
}

/**
 * 只在已配置的同一个数据库上升级。两个连接必须实际见到同一项随机、事务级 PostgreSQL
 * 锁，而不是只比较 URL（别名、Socket、DNS 和代理都可能指向不同目标）。验证与 DDL 在
 * 迁移连接的同一事务内；对照连接只做 READ ONLY 检查，不改账本、不留对象或长期锁。
 */
export async function upgradeExistingSchema(
  runtime: PostgresDb,
  migrationUrl: string,
  signal: AbortSignal,
): Promise<MigrationReport> {
  assertExplicitMigrationUrl(migrationUrl)
  signal.throwIfAborted()
  const key = randomBytes(8)
  const high = key.readInt32BE(0)
  const low = key.readInt32BE(4)
  return migrateDatabase(migrationUrl, undefined, {
    existingOnly: true,
    signal,
    async beforeWrite(migrator) {
      await runtime.transactionWithin(2_000, async client => {
        signal.throwIfAborted()
        await client.query('set transaction read only')
        const { rows: [source] } = await client.query<{
          pid: number; currentRole: string; login: string; locked: boolean
        }>(`select pg_catalog.pg_backend_pid() as pid, current_user::text as "currentRole", session_user::text as login,
            pg_catalog.pg_try_advisory_xact_lock($1::int, $2::int) as locked`, [high, low])
        if (source?.locked !== true) throw new UpgradeRefused('未能验证迁移连接指向当前数据库；未执行 DDL')
        signal.throwIfAborted()
        const { rows: [target] } = await migrator.query<{ sameDatabase: boolean; separateRole: boolean }>(`
          select current_user::text <> $4 and session_user::text <> $5 as "separateRole",
            exists (
              select 1 from pg_catalog.pg_locks
              where locktype = 'advisory' and pid = $3 and granted and mode = 'ExclusiveLock'
                and database = (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database())
                and classid = ($1::bigint & 4294967295)::oid and objid = ($2::bigint & 4294967295)::oid and objsubid = 2
            ) as "sameDatabase"`, [high, low, source.pid, source.currentRole, source.login])
        if (target?.sameDatabase !== true) throw new UpgradeRefused('迁移连接与 OMB 实际运行连接不是同一个数据库；未执行 DDL')
        if (target.separateRole !== true) throw new UpgradeRefused('自动升级必须使用独立的迁移角色；未执行 DDL')
      })
      signal.throwIfAborted()
    },
  })
}
