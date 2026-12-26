import type { PoolClient, QueryResult, QueryResultRow } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { systemCommandMeta } from '../../../packages/v7/src/app/commands/index.js'
import type { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import { PostgresMaintenance } from '../../../packages/v7/src/adapters/postgres/maintenance.js'
import {
  boardDerivationSql,
  PREFERENCE_BOARD_PROJECT_READ_SQL,
  PREFERENCE_BOARD_READ_SQL,
  STATE_BOARD_READ_SQL,
} from '../../../packages/v7/src/adapters/postgres/projection.js'
import { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import { AttributeWriter } from '../../../packages/v7/src/adapters/postgres/writer.js'

function result<T extends QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, rowCount: rows.length, command: '', fields: [], oid: 0 }
}

const view = 'omb.available_entity_view'
const entityId = 'mem_pending'
const cachedAt = '2026-12-24T00:00:00.000Z'

function writerFixture(pending: boolean) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('from omb.transfer_binding')) return result(pending ? [{ entity_id: entityId }] : [])
    if (sql.includes('for update') && sql.includes('from omb.entity')) return result([{ id: entityId, entity_id: entityId }])
    return result()
  })
  const db = {
    transaction: <T>(work: (client: PoolClient) => Promise<T>) => work({ query } as unknown as PoolClient),
  } as unknown as PostgresDb
  return { writer: new AttributeWriter(db), query }
}

describe('迁移等待区可见性', () => {
  it('includeArchived 不会让图遍历从等待种子出发或穿过等待中间点', async () => {
    const store = new PostgresStore('postgresql://unused.invalid/omb_unit_test')
    const query = vi.spyOn(store.db, 'query').mockResolvedValue(result())
    try {
      await store.expand([entityId], 2, { includeArchived: true })
      await store.chainIdsFor([entityId])
      const [link, chain, parents] = query.mock.calls.map(([sql]) => sql)
      for (const statement of [link, chain, parents]) {
        expect(statement).toContain(`visible as not materialized (select * from ${view} v`)
        expect(statement).toContain('join visible seed')
      }
      expect(link).toContain('join visible next')
      expect(chain).toContain('join visible parent')
      expect(chain?.match(/join visible member/g)).toHaveLength(2)
      expect(parents).toContain('join visible parent')
    } finally {
      await store.close()
    }
  })

  it('维护与看板回退均读取可用投影，且定时与依赖刷新排除迁移暂停属性', async () => {
    const query = vi.fn(async (_sql: string) => result())
    const maintenance = new PostgresMaintenance({ query } as unknown as PostgresDb)
    await maintenance.staleDynamic(10)
    await maintenance.dependencyTargets(entityId, 10)
    const [stale, targets] = query.mock.calls.map(([sql]) => sql)
    expect(stale).toContain(`join ${view}`)
    expect(stale).toContain("a.expr->>'kind' is distinct from 'migrated'")
    expect(targets).toContain(`join ${view} target`)
    expect(targets).toContain(`join ${view} root`)
    expect(targets).toContain("a.expr->>'kind' is distinct from 'migrated'")
    for (const sql of [STATE_BOARD_READ_SQL, boardDerivationSql('state', { entityId }).text,
      boardDerivationSql('preference', { entityId }).text]) {
      expect(sql).toContain(`join ${view}`)
      expect(sql).not.toContain(`left join ${view}`)
    }
    for (const sql of [PREFERENCE_BOARD_READ_SQL, PREFERENCE_BOARD_PROJECT_READ_SQL]) {
      expect(sql).toContain('not exists (select 1 from omb.transfer_binding')
      expect(sql).toContain('b.assigned_at is null')
    }
  })

  it('直接归档、属性改名、缓存写回与视图重建不能修改锁后发现的等待项', async () => {
    const { writer, query } = writerFixture(true)
    await expect(writer.execute({ type: 'ArchiveEntity', id: entityId, reason: 'forget' }, systemCommandMeta('job:forget', 'job:forget')))
      .rejects.toMatchObject({ error: { code: 'not-found' } })
    await expect(writer.execute({ type: 'RenameAttribute', from: 'old', to: 'new', reason: 'alias' }, systemCommandMeta('job:attr-alias', 'job:attr-alias')))
      .resolves.not.toHaveProperty('entityIds')
    await writer.setAttributeCache(entityId, 'script', 0, 'old-host', cachedAt)
    await writer.rebuildView(entityId)
    const sql = query.mock.calls.map(([statement]) => statement)
    expect(sql.filter(statement => statement.includes('for update'))).toHaveLength(4)
    expect(sql.some(statement => /^\s*(?:update|insert|delete)\b/iu.test(statement))).toBe(false)
  })

  it('分配后的旧动态任务也不能覆盖已有的迁移暂停预览', async () => {
    const { writer, query } = writerFixture(false)
    await writer.setAttributeCache(entityId, 'script', 0, 'old-host', cachedAt)
    const update = query.mock.calls.find(([sql]) => sql.includes('update omb.attribute'))?.[0]
    expect(update).toContain("value_kind = 'dynamic' and expr->>'kind' is distinct from 'migrated'")
  })
})
