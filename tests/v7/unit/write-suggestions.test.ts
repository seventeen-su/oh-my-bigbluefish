import { expect, it, vi } from 'vitest'
import { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import { AttributeWriter } from '../../../packages/v7/src/adapters/postgres/writer.js'
import { normalizeWrite } from '../../../packages/v7/src/domain/validation.js'

it('只有写后相似建议在开事务时一并关闭 JIT，同预算的其他事务不受影响', async () => {
  const input = normalizeWrite({ kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { body: 'alpha beta' } })
  if (!input.ok) throw new Error('测试记忆校验失败')
  const store = new PostgresStore('postgresql://unused.invalid/omb_unit_test')
  const query = vi.fn(async (_sql: string) => ({ rows: [] }))
  const client = { query, on: vi.fn(), removeListener: vi.fn(), release: vi.fn() }
  Object.assign(store.db.pool, { connect: async () => client })
  const now = new Date().toISOString()
  const write = vi.spyOn(AttributeWriter.prototype, 'execute').mockResolvedValueOnce({
    entity: {
      ...input.value, revision: 1, lifecycle: 'active', isCurrent: true, accessCount: 0, adoptionCount: 0,
      createdAt: now, updatedAt: now, salience: 0.1,
    },
    events: [], revision: 1, projectionToken: { entityId: input.value.id, revision: 1, watermark: '1' },
  })
  try {
    await store.write(input.value, { searchText: 'alpha beta', triggers: [] })
    await store.db.transactionWithin(25, async () => {})
    await store.db.transaction(async () => {})
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'begin; set local statement_timeout = 25; set local jit = off',
      expect.stringContaining('omb.attr_registry'), expect.stringContaining('omb.entity_view'), 'commit',
      'begin; set local statement_timeout = 25', 'commit',
      'begin', 'commit',
    ])
    expect(client.release).toHaveBeenCalledTimes(3)
  } finally {
    write.mockRestore()
    await store.close()
  }
})
