import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { migrateDatabase, truncateAll } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import type { Embedder } from '../../../packages/v7/src/ports/embedding.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }

class NoVectorEmbedder implements Embedder {
  readonly model = 'no-vector'
  readonly dims = 512

  async available(): Promise<boolean> {
    return false
  }

  async embed(): Promise<number[][]> {
    throw new Error('向量不可用时不应调用 embed')
  }
}

/** 在真实 PG 上把某个后处理方法变慢：可选地先跑 `pg_sleep`，再调用真实现。 */
function storeWithSlowStep(
  base: PostgresStore,
  step: 'summaries' | 'priorFeatures' | 'recordRecall' | 'markAccessed',
  sleepSeconds: number,
): { store: PostgresStore; trailing: () => Promise<unknown> | undefined } {
  let trailing: Promise<unknown> | undefined
  const wrapped = new Proxy(base, {
    get(target, property, receiver) {
      if (property === step) {
        return (...args: unknown[]): unknown => {
          trailing = (async () => {
            await base.db.query('select pg_sleep($1)', [sleepSeconds])
            const method = (target[step] as (...params: unknown[]) => Promise<unknown>).bind(target)
            return method(...args)
          })()
          return trailing
        }
      }
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? (value as (...params: unknown[]) => unknown).bind(target) : value
    },
  }) as PostgresStore
  return { store: wrapped, trailing: () => trailing }
}

async function writeMemory(db: PostgresStore, title: string, body: string): Promise<string> {
  const input: WriteEntityInput = {
    kind: 'memory',
    category: 'fact',
    scope: { kind: 'global' },
    attrs: { title, body },
  }
  const written = await db.write(normalized(input), derived(input))
  return written.entity.id
}

describe('召回总 deadline（真实 PostgreSQL，慢后处理不越过总预算）', () => {
  let db: PostgresStore

  beforeAll(async () => {
    await migrateDatabase(process.env.OMB_TEST_DATABASE_URL ?? 'postgres://omb:omb@127.0.0.1:5432/omb_v7_test_740_recall')
    await prepareDatabase()
    db = store()
  })

  beforeEach(async () => {
    await truncateAll(process.env.OMB_TEST_DATABASE_URL ?? 'postgres://omb:omb@127.0.0.1:5432/omb_v7_test_740_recall')
  })

  afterAll(async () => {
    await db?.close()
    await resetDatabase()
  })

  it('给定摘要查询慢于剩余预算当召回则按总预算返回 deadline 空结果，不再等慢查询', async () => {
    const id = await writeMemory(db, '慢摘要召回目标', '部署回滚连接池排障记录')
    const { store: slow, trailing } = storeWithSlowStep(db, 'summaries', 0.5)
    const engine = new RecallEngine({ store: slow, embedder: new NoVectorEmbedder(), clock, totalBudgetMs: 300 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: '部署回滚连接池', now: FIXED_NOW })
    const elapsed = performance.now() - startedAt

    expect(result.hits).toHaveLength(0)
    expect(result.emptyReason?.code).toBe('deadline')
    expect(result.emptyReason?.message).toContain('实体摘要读取')
    expect(result.warnings.some(warning => warning.includes('总预算'))).toBe(true)
    // 总预算 300ms；慢摘要是 500ms，若没有 deadline 会等满 500ms+。
    expect(elapsed).toBeLessThan(450)
    await trailing()
    // 目标行本身没被写坏：慢查询完成后实体仍是当前有效。
    const row = await db.summaries([id])
    expect(row).toHaveLength(1)
  })

  it('给定精排富化慢于剩余预算当召回则命中先返回、只用初排分数', async () => {
    await writeMemory(db, '慢富化召回目标', '部署回滚连接池排障记录')
    const { store: slow, trailing } = storeWithSlowStep(db, 'priorFeatures', 0.5)
    const engine = new RecallEngine({ store: slow, embedder: new NoVectorEmbedder(), clock, totalBudgetMs: 300 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: '部署回滚连接池', now: FIXED_NOW })
    const elapsed = performance.now() - startedAt

    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.warnings.some(warning => warning.includes('批量富化') && warning.includes('总预算'))).toBe(true)
    expect(result.hits[0]?.why.some(line => line.startsWith('prior:pinned='))).toBe(false)
    expect(elapsed).toBeLessThan(450)
    await trailing()
  })

  it('给定 recall_event 写入慢于剩余预算当召回则命中先返回、事件仍是完整批量', async () => {
    const id = await writeMemory(db, '慢事件写入目标', '部署回滚连接池排障记录')
    const { store: slow, trailing } = storeWithSlowStep(db, 'recordRecall', 0.4)
    const engine = new RecallEngine({ store: slow, embedder: new NoVectorEmbedder(), clock, totalBudgetMs: 300 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: '部署回滚连接池', now: FIXED_NOW, sessionId: 'slow-event-session' })
    const elapsed = performance.now() - startedAt

    expect(result.hits.map(hit => hit.entityId)).toContain(id)
    expect(result.warnings.some(warning => warning.includes('recall_event') && warning.includes('总预算'))).toBe(true)
    expect(elapsed).toBeLessThan(450)

    // 取消等待不等于丢数据：慢批量最终整批落库（单条 INSERT，不会半写）。
    await trailing()
    const rows = await db.db.query<{ entity_id: string; channel: string }>(
      'select entity_id, channel from omb.recall_event where trace_id = $1 order by channel',
      [result.traceId],
    )
    expect(rows.rows.length).toBeGreaterThan(0)
    expect(new Set(rows.rows.map(row => row.entity_id))).toEqual(new Set([id]))
    expect(rows.rows.every(row => row.channel.length > 0)).toBe(true)
  })

  it('给定访问计数慢于剩余预算当召回则命中先返回且只发一次更新', async () => {
    await writeMemory(db, '慢访问计数目标', '部署回滚连接池排障记录')
    const { store: slow, trailing } = storeWithSlowStep(db, 'markAccessed', 0.4)
    const engine = new RecallEngine({ store: slow, embedder: new NoVectorEmbedder(), clock, totalBudgetMs: 300 })

    const startedAt = performance.now()
    const result = await engine.recall({ query: '部署回滚连接池', now: FIXED_NOW })
    const elapsed = performance.now() - startedAt

    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.warnings.some(warning => warning.includes('访问计数更新') && warning.includes('不影响召回结果'))).toBe(true)
    expect(elapsed).toBeLessThan(450)
    await trailing()
  })

  it('给定总预算 1500ms 当一切正常则正常返回且没有 deadline warning', async () => {
    const id = await writeMemory(db, '正常预算目标', '部署回滚连接池排障记录')
    const engine = new RecallEngine({ store: db, embedder: new NoVectorEmbedder(), clock })

    const result = await engine.recall({ query: '部署回滚连接池', now: FIXED_NOW })

    expect(result.hits.map(hit => hit.entityId)).toContain(id)
    expect(result.warnings.some(warning => warning.includes('总预算'))).toBe(false)
    expect(result.timings?.totalMs ?? 0).toBeLessThan(1500)
  })
})
