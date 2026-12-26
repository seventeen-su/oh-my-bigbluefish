import type { Client, PoolClient } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import type { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import { migrateDatabase, runtimeSchemaPermissionsReady } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import {
  AUTO_UPGRADE_MINIMUM, AUTO_UPGRADE_MINIMUM_REASON, UpgradeRefused, upgradeExistingSchema,
} from '../../../plugin/v7/schema-upgrade.js'
import { runSchemaMigrations, SchemaAutoUpgradeRefused, type MigrationFile } from '../../../scripts/v7-schema.mjs'

vi.mock(import('../../../packages/v7/src/adapters/postgres/migrate.js'), async (importOriginal) => ({
  ...await importOriginal(), migrateDatabase: vi.fn(),
}))

// 保留真实账本名/哨兵的关键形状，用短迁移清单隔离事务边界，不连接 PostgreSQL。
const init: MigrationFile = { name: '001_init.sql', checksum: 'init', sql: 'init test ddl' }
const floor: MigrationFile = { name: AUTO_UPGRADE_MINIMUM, checksum: 'floor', sql: 'legacy contraction test ddl' }
const suffix: MigrationFile = { name: '012_test.sql', checksum: 'suffix', sql: 'new test ddl' }
const migrations = [init, floor, suffix]
const ledgerInsert = 'insert into omb.schema_migrations (name, checksum) values ($1, $2)'
const readExtensions = 'from pg_catalog.pg_extension'
const relations = [
  'schema_migrations', 'meta', 'entity', 'attribute', 'entity_view', 'attr_registry', 'link', 'chain_member', 'trigger_key',
  'reference', 'embedding', 'recall_event', 'audit_log', 'artifact', 'conflict_suppression',
].map((name, oid) => ({ name, kind: 'r', oid: 10 + oid, durable: true }))

function schemaClient(applied: readonly MigrationFile[], onQuery: (sql: string) => void = () => {}) {
  const ledger = [...applied]
  const query = vi.fn(async (sql: string, params?: readonly unknown[]) => {
    onQuery(sql)
    if (sql.includes('from pg_catalog.pg_class c')) return { rows: relations }
    if (sql.includes('from pg_catalog.pg_attribute')) return { rows: [{ columns: 3 }] }
    if (sql.includes('from omb.schema_migrations')) return { rows: ledger }
    if (sql.includes(readExtensions)) return { rows: [{ extname: 'pg_trgm' }, { extname: 'vector', extversion: '0.8.0' }] }
    if (sql === ledgerInsert) {
      const file = migrations.find(file => file.name === params?.[0] && file.checksum === params[1])
      if (file === undefined) throw new Error('unexpected ledger entry')
      ledger.push(file)
    }
    return { rows: [] }
  })
  return { client: { query } as unknown as Client, statements: () => query.mock.calls.map(([sql]) => sql) }
}

function marketOptions(assertIdle: () => void = () => {}) {
  return { existingOnly: true, beforeWrite: vi.fn(async () => {}), marketUpgrade: { assertIdle } }
}

function proofFixture(target: { sameDatabase: boolean; separateRole: boolean; boundedRole: boolean }) {
  const sourceQuery = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({
    rows: [{ pid: 42, currentRole: 'runtime_effective_test', login: 'runtime_login_test', locked: true }],
  }))
  const targetQuery = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [target] }))
  const runtime = {
    transactionWithin: <T>(_timeout: number, work: (client: PoolClient) => Promise<T>) => work({ query: sourceQuery } as unknown as PoolClient),
  } as unknown as PostgresDb
  const migrate = vi.mocked(migrateDatabase).mockImplementationOnce(async (_url, _admin, options) => {
    await options?.beforeWrite?.({ query: targetQuery } as unknown as Client)
    return { applied: [], total: migrations.length }
  })
  return { runtime, migrate, sourceQuery, targetQuery }
}

const writerUrl = 'postgres://dedicated_test:example@localhost/authority_test'

describe('market upgrade transaction authority', () => {
  it('持锁拒绝早于安全下限的账本，而显式迁移不改变行为', async () => {
    const market = schemaClient([init])
    const options = marketOptions()
    await expect(runSchemaMigrations(market.client, migrations, options)).rejects.toBeInstanceOf(SchemaAutoUpgradeRefused)
    expect(options.beforeWrite).toHaveBeenCalledOnce()
    expect(market.statements().some(sql => sql.includes('pg_advisory_xact_lock'))).toBe(true)
    expect(market.statements().at(-1)).toBe('rollback')
    expect(market.statements()).not.toContain(floor.sql)
    expect(market.statements()).not.toContain(ledgerInsert)
    expect(market.statements()).not.toContain('commit')

    const cli = schemaClient([init])
    await expect(runSchemaMigrations(cli.client, migrations)).resolves.toMatchObject({ applied: [floor.name, suffix.name] })
    expect(cli.statements()[0]).not.toContain('search_path')
    expect(cli.statements().at(-1)).toBe('commit')
  })

  it('下限及之前均已记录时，核对后只应用已发布后缀', async () => {
    const { client, statements } = schemaClient([init, floor])
    await expect(runSchemaMigrations(client, migrations, marketOptions())).resolves.toMatchObject({ applied: [suffix.name] })
    expect(statements()[0]).toContain('search_path = pg_catalog, pg_temp')
    expect(statements()).not.toContain(floor.sql)
    expect(statements().filter(sql => sql === ledgerInsert)).toHaveLength(1)
    expect(statements().at(-1)).toBe('commit')
  })

  it.each(['proof', 'lock', 'ddl', 'verify'] as const)('在 %s 等待期间出现活跃代理时，拒绝后续写入或提交', async point => {
    const blocked = new Error('not idle')
    let busy = false
    let extensionQueries = 0
    const { client, statements } = schemaClient([init, floor], sql => {
      if (sql.includes(readExtensions)) extensionQueries += 1
      if ((point === 'lock' && sql.includes('pg_advisory_xact_lock')) ||
        (point === 'ddl' && sql === suffix.sql) ||
        (point === 'verify' && extensionQueries === 2)) busy = true
    })
    const options = marketOptions(() => { if (busy) throw blocked })
    if (point === 'proof') options.beforeWrite.mockImplementationOnce(async () => { busy = true })
    await expect(runSchemaMigrations(client, migrations, options)).rejects.toBe(blocked)
    expect(statements().at(-1)).toBe('rollback')
    expect(statements()).not.toContain('commit')
    if (point === 'proof') expect(statements().some(sql => sql.includes('pg_advisory_xact_lock'))).toBe(false)
    if (point === 'proof' || point === 'lock') expect(statements()).not.toContain(suffix.sql)
    if (point !== 'verify') expect(statements()).not.toContain(ledgerInsert)
  })

  it('收窄底层账本拒绝为固定自动升级诊断', async () => {
    vi.mocked(migrateDatabase).mockRejectedValueOnce(new SchemaAutoUpgradeRefused(AUTO_UPGRADE_MINIMUM_REASON))
    const promise = upgradeExistingSchema({} as PostgresDb, writerUrl, new AbortController().signal, () => {})
    await expect(promise).rejects.toBeInstanceOf(UpgradeRefused)
    await expect(promise).rejects.toThrow(AUTO_UPGRADE_MINIMUM_REASON)
  })

  it.each([
    [{ sameDatabase: false, separateRole: true, boundedRole: true }, '不是同一个数据库'],
    [{ sameDatabase: true, separateRole: false, boundedRole: true }, '必须使用独立的迁移角色'],
    [{ sameDatabase: true, separateRole: true, boundedRole: false }, '不接受超级用户或具备集群管理权限的迁移角色'],
  ] as const)('根据实际会话证明拒绝不合格的写入连接', async (target, reason) => {
    const { runtime, migrate, sourceQuery, targetQuery } = proofFixture(target)
    const signal = new AbortController().signal
    const assertIdle = vi.fn()
    await expect(upgradeExistingSchema(runtime, writerUrl, signal, assertIdle)).rejects.toThrow(reason)
    expect(migrate).toHaveBeenLastCalledWith(writerUrl, undefined, expect.objectContaining({
      existingOnly: true, signal, marketUpgrade: { assertIdle },
    }))
    expect(sourceQuery.mock.calls[0]?.[0]).toContain('set transaction read only; set local search_path = pg_catalog, pg_temp')
    const challenge = sourceQuery.mock.calls[1]?.[1] ?? []
    expect(challenge).toHaveLength(2)
    const [sql, proof] = targetQuery.mock.calls[0] ?? []
    expect(proof).toEqual([...challenge, 42, 'runtime_effective_test', 'runtime_login_test'])
    expect(sql).toContain('database = (select oid from pg_catalog.pg_database')
    expect(sql).toContain('where rolname in (current_user, session_user)')
    expect(sql).toContain('rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls')
  })
})

describe('runtime schema ACL verification', () => {
  it.each([true, false, undefined])('仅采纳运行角色目录查询的肯定结果：%s', async ready => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: ready === undefined ? [] : [{ ready }] }))
    const transactionWithin = vi.fn(<T>(_timeout: number, work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient))
    const runtime = { transactionWithin } as unknown as PostgresDb

    await expect(runtimeSchemaPermissionsReady(runtime)).resolves.toBe(ready === true)
    expect(transactionWithin).toHaveBeenCalledExactlyOnceWith(2_000, expect.any(Function))
    expect(query.mock.calls[0]?.[0]).toContain('set transaction read only')
    expect(query).toHaveBeenCalledTimes(2)
    const [sql, values] = query.mock.calls[1] ?? []
    expect(sql).toContain('pg_catalog.has_schema_privilege')
    expect(sql).toContain('pg_catalog.has_table_privilege')
    expect(sql).toContain('pg_catalog.has_sequence_privilege')
    expect(values?.[0]).toEqual(expect.any(String))
    const required = JSON.parse(String(values?.[0])) as { name: string; kind: string; privileges: string[] }[]
    expect(required).toEqual(expect.arrayContaining([
      { name: 'entity', kind: 'r', privileges: ['SELECT', 'INSERT', 'UPDATE'] },
      { name: 'audit_log', kind: 'r', privileges: ['SELECT', 'INSERT', 'UPDATE'] },
      { name: 'available_entity_view', kind: 'v', privileges: ['SELECT'] },
      { name: 'recall_arc', kind: 'v', privileges: ['SELECT'] },
      { name: 'fragment_pending', kind: 'r', privileges: ['SELECT', 'INSERT', 'DELETE'] },
      { name: 'recall_fragment', kind: 'r', privileges: ['SELECT', 'INSERT', 'DELETE'] },
      { name: 'recall_channel_error_id_seq', kind: 'S', privileges: ['USAGE,UPDATE'] },
    ]))
    expect(required.some(item => item.name === 'adoption_stat')).toBe(false)
  })
})
