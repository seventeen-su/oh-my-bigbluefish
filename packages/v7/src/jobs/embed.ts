import { embeddingText } from '../app/embedding.js'
import type { Embedder } from '../ports/embedding.js'
import type { JobQueue } from '../ports/jobs.js'
import type { Store } from '../ports/store.js'

export interface EmbedJob {
  readonly entityId: string
  readonly text: string
}

export function isEmbedJob(value: unknown): value is EmbedJob {
  return typeof value === 'object' && value !== null
    && typeof (value as Record<string, unknown>)['entityId'] === 'string'
    && typeof (value as Record<string, unknown>)['text'] === 'string'
}

export async function handleEmbedJob(payload: unknown, deps: { store: Store; embedder: Embedder }): Promise<void> {
  if (!isEmbedJob(payload)) throw new Error('omb.embed 载荷非法')
  // singleton 合并或重试后，载荷可能来自旧版本。只用它定位实体，按最新权威正文计算。
  const entity = await deps.store.get(payload.entityId)
  if (entity === undefined || !entity.isCurrent || entity.archivedAt !== undefined || entity.lifecycle !== 'active') return
  const text = embeddingText(entity.attributes)
  if (text.trim().length === 0) return
  const vectors = await deps.embedder.embed([text])
  const vector = vectors[0]
  if (vector === undefined) throw new Error('嵌入器没有返回向量')
  await deps.store.upsertEmbedding(payload.entityId, deps.embedder.model, deps.embedder.dims, vector, entity.revision, text)
}

export async function registerEmbedJob(queue: JobQueue, deps: { store: Store; embedder: Embedder }): Promise<void> {
  await queue.work('omb.embed', payload => handleEmbedJob(payload, deps))
}
