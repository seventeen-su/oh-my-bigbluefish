import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import { RecallService, type RecallInjection } from '../../../packages/v7/src/app/recall.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import type { Embedder } from '../../../packages/v7/src/ports/embedding.js'
import { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import { createT1Session } from '../../../plugin/v7/t1-session.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

const NOW = '2026-11-22T00:00:00.000Z'
const QUERY = 'ECONNRESET'
const context = { sessionId: 'manual-chain-delivery', cwd: '/workspace' }
const scope = { kind: 'global' } as const
const embedder: Embedder = {
  model: 'no-vector', dims: 512,
  available: async () => false,
  embed: async () => { throw new Error('向量不可用时不应调用 embed') },
}

function memoryId(index: number): string {
  return `mem_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function unwrap(result: Awaited<ReturnType<RecallService['recall']>>): string {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

describe('默认图扩展的 T2 字符预算和 receipt（真实 PostgreSQL）', () => {
  let db: PostgresStore
  beforeAll(async () => {
    await prepareDatabase()
    db = store()
  })
  afterAll(async () => {
    await db?.close()
    await resetDatabase()
  })

  async function write(input: WriteEntityInput): Promise<string> {
    return (await db.write(normalized(input), derived(input))).entity.id
  }

  it('弱父链进检索窗口但未进 compact 文本时，默认展开不丢独立置顶证据且按真实可见行落账', async () => {
    const targetTitle = '连接池故障独立证据'
    const target = await write({ id: memoryId(1), kind: 'memory', category: 'fact', scope, pinned: true, origin: 'user',
      attrs: { title: targetTitle, body: 'ECONNRESET 根因是连接泄漏。先重建连接池，再复核连接上限。',
        error: QUERY, triggers: [QUERY] } })
    const longTitle = '同错误背景材料'.repeat(22)
    for (let i = 0; i < 22; i++) {
      await write({ id: memoryId(i + 2), kind: 'memory', category: 'fact', scope,
        attrs: { title: `引用 ${i + 1} ${longTitle}`, notes: '历史对照材料，仅供复核。'.repeat(72), error: QUERY, triggers: [QUERY] } })
    }
    const chainTitle = '故障目录，仅供归组'
    const parent = await write({ kind: 'chain', scope, title: chainTitle, group: [target], origin: 'job:fixture',
      attrs: { body: '目录整理说明。'.repeat(48), error: QUERY } })
    const engine = new RecallEngine({ store: db, embedder, clock: { now: () => new Date(NOW), iso: () => NOW } })
    const session = createT1Session({ store: db, logger: { debug() {}, info() {}, warn() {}, error() {} } })
    const deliveries: RecallInjection[] = []
    const service = new RecallService(engine, undefined, injection => {
      deliveries.push(injection)
      session.rememberPendingRecall(injection)
    })
    const limit = 24
    const candidates = await engine.recall({ query: QUERY, limit, scope: 'global',
      manualGate: { relativeFloor: 0.55, vectorStrong: 0.6, vectorConsensus: 0.52, status: false, time: false } })
    expect(candidates.hits.findIndex(hit => hit.entityId === parent)).toBeGreaterThanOrEqual(9)

    const none = unwrap(await service.recall({ query: QUERY, limit, scope: 'global', expand: 'none' }, context))
    const text = unwrap(await service.recall({ query: QUERY, limit, scope: 'global' }, context))
    expect(none).toContain(`[fact] ${targetTitle}（${target}）`)
    expect(text).toContain(`1. [fact] ${targetTitle}（${target}）`)
    expect(text).toContain('先重建连接池')
    expect(text).toContain(`所属链：${chainTitle}（${parent}）`)
    expect(text).not.toContain('[chain]')
    expect(text).toContain('另省略')
    expect(text.length).toBeLessThanOrEqual(4096)

    const shown = [...text.matchAll(/^\d+\. \[[^\]]+\] .+?（([^）]+)）/gm)].map(match => match[1])
    const delivery = deliveries[1]!
    expect(delivery.hits.map(hit => hit.id)).toEqual(shown)
    expect(delivery.quarantinedIds).toEqual([])
    await session.flushEvidence(context.sessionId)
    const receipt = await db.db.query<{ entity_id: string; disposition: string }>(
      `select h.entity_id, h.disposition from omb.adoption_receipt r
       join omb.adoption_receipt_hit h on h.trace_id = r.trace_id
       where r.trace_id = $1 and r.kind = 't2' and r.injected and r.session_id = $2`,
      [delivery.traceId, context.sessionId],
    )
    expect(receipt.rows).toHaveLength(shown.length)
    expect(receipt.rows.every(row => row.disposition === 'kept')).toBe(true)
    expect(new Set(receipt.rows.map(row => row.entity_id))).toEqual(new Set(shown))
    const events = await db.db.query<{ entity_id: string }>(
      'select distinct entity_id from omb.recall_event where trace_id = $1 and injected', [delivery.traceId],
    )
    expect(new Set(events.rows.map(row => row.entity_id))).toEqual(new Set(shown))
  })
})
