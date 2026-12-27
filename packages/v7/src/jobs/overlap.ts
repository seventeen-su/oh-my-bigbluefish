import type { Entity } from '../domain/entity.js'
import { isCategory } from '../domain/entity.js'
import { attributeValue, scopeKey, scopeOf } from '../domain/entity-access.js'
import { jsonEqual, type JsonValue } from '../domain/json.js'
import { normalizeText, tokenize } from '../domain/text.js'
import type { Embedder } from '../ports/embedding.js'
import type { Logger } from '../ports/jobs.js'
import type { MaintenanceQueries, OverlapBasis } from '../ports/maintenance.js'
import type { Store } from '../ports/store.js'

export interface OverlapDeps {
  readonly store: Pick<Store, 'get' | 'fulltext' | 'vector'>
  readonly queries: Pick<MaintenanceQueries, 'linkOverlap'>
  readonly embedder?: Embedder
  readonly logger?: Logger
}

function numbersOf(text: string): string {
  return [...normalizeText(text).matchAll(/[+-]?\d+(?:\.\d+)?/g)].map(match => match[0]).join(',')
}

function hasNegation(text: string): boolean {
  return /(?:不|没|无|未|禁止|禁用|关闭|拒绝|\b(?:never|not|no|disabled?|false|denied)\b)/i.test(text)
}

export function conflictingAttributes(left: Entity, right: Entity): boolean {
  const values = new Map<string, JsonValue>()
  for (const attr of left.attributes) {
    if (!attr.required && attr.value.kind === 'static') values.set(attr.name, attr.value.value)
  }
  for (const attr of right.attributes) {
    if (attr.required || attr.value.kind !== 'static') continue
    const previous = values.get(attr.name)
    const next = attr.value.value
    if ((typeof previous !== 'string' && typeof previous !== 'number')
      || (typeof next !== 'string' && typeof next !== 'number') || previous === next) continue
    if (numbersOf(String(previous)) !== numbersOf(String(next)) || hasNegation(String(previous)) !== hasNegation(String(next))) return true
  }
  return false
}

export function eligibleMemory(entity: Entity): boolean {
  return entity.kind === 'memory' && entity.isCurrent && !entity.pinned && entity.archivedAt === undefined
    && entity.lifecycle === 'active' && (entity.refutationRate ?? 0) === 0
    && entity.attributes.every(attr => attr.value.kind === 'static')
    && new Set(entity.attributes.map(attr => attr.name)).size === entity.attributes.length
}

/** 无向边并非等价断言；仍排除明显矛盾与属性冲突，避免图扩展传播错误上下文。 */
export function compatibleMemories(left: Entity, right: Entity): boolean {
  if (left.id === right.id || !eligibleMemory(left) || !eligibleMemory(right)
    || scopeKey(scopeOf(left)) !== scopeKey(scopeOf(right))
    || attributeValue(left, 'category') !== attributeValue(right, 'category')
    || conflictingAttributes(left, right)) return false
  for (const attr of left.attributes) {
    if (attr.required || attr.name === 'title' || attr.name === 'body') continue
    const other = attributeValue(right, attr.name)
    if (other !== undefined && !jsonEqual(other, attributeValue(left, attr.name))) return false
  }
  return true
}

/** 中文只用双字词，数字、单字和高频虚词不能贡献匹配。超长正文不按相同开头推断整篇重叠。 */
function terms(text: string): string[] {
  return tokenize(text, 2048).filter(term => term.length >= 2 && !/^(?:\d+|the|and|or|for|with|this|that|from|to|of|in|is|on|as|at)$/u.test(term))
}

function content(entity: Entity) {
  const title = attributeValue(entity, 'title')
  const body = attributeValue(entity, 'body')
  const text = [title, body].filter(value => typeof value === 'string').join('\n')
  if (text.length > 8000) return undefined
  const tokens = terms(text)
  if (tokens.length < 3 || tokens.length > 512) return undefined
  const bodyText = typeof body === 'string' ? body : ''
  return { text, tokens, bodyText, bodyTerms: terms(bodyText) }
}

function similarity(a: readonly string[], b: readonly string[]) {
  const other = new Set(b)
  let sharedTerms = 0
  for (const term of a) if (other.has(term)) sharedTerms++
  return { sharedTerms, jaccard: sharedTerms / (a.length + b.length - sharedTerms) }
}

/** 候选由全文与可用的本地向量提供；相似度必须回到两端原文验证，不能只看检索分或同名字段。 */
export async function linkBestOverlap(deps: OverlapDeps, entity: Entity, mode: OverlapBasis['mode'], signal?: AbortSignal): Promise<boolean> {
  if (!eligibleMemory(entity)) return false
  const category = attributeValue(entity, 'category')
  const source = content(entity)
  if (source === undefined || typeof category !== 'string' || !isCategory(category)) return false
  const scope = scopeOf(entity)
  const filter = {
    kind: 'memory' as const, category, scope: scope.kind, limit: 5,
    ...(scope.kind === 'project' ? { projectKey: scope.projectKey } : {}),
  }
  const hits = await deps.store.fulltext({ ...filter, query: source.text, tokens: source.tokens.slice(0, 32) })
  const candidates = new Map<string, number | undefined>(hits.map(hit => [hit.entityId, undefined]))
  if (deps.embedder !== undefined) {
    signal?.throwIfAborted()
    try {
      const [embedding] = await deps.embedder.embed([source.text])
      if (embedding !== undefined) {
        for (const hit of await deps.store.vector({ ...filter, embedding, model: deps.embedder.model })) {
          if (hit.rawScore >= 0.9 && hit.rawScore <= 1) candidates.set(hit.entityId, hit.rawScore)
        }
      }
    } catch (error) {
      deps.logger?.warn('重叠关联向量近邻失败，退回全文判断', error)
    }
  }
  let best: { other: Entity; basis: OverlapBasis } | undefined
  for (const [id, cosine] of candidates) {
    signal?.throwIfAborted()
    if (id === entity.id) continue
    const other = await deps.store.get(id)
    if (other === undefined || !compatibleMemories(entity, other)) continue
    const target = content(other)
    if (target === undefined) continue
    // 单字、标点等正文可能没有内容词，此时只认可正规化后相同的正文或双方都无正文。
    if (source.bodyTerms.length || target.bodyTerms.length) {
      if (similarity(source.bodyTerms, target.bodyTerms).jaccard < 0.5) continue
    } else if (normalizeText(source.bodyText) !== normalizeText(target.bodyText)) continue
    const overlap = similarity(source.tokens, target.tokens)
    if (overlap.sharedTerms < 3 || overlap.jaccard < (cosine === undefined ? 0.82 : 0.6)) continue
    if (best === undefined || overlap.jaccard > best.basis.jaccard
      || (overlap.jaccard === best.basis.jaccard && other.id < best.other.id)) {
      best = { other, basis: { mode, ...overlap, ...(cosine === undefined ? {} : { cosine }) } }
    }
  }
  signal?.throwIfAborted()
  // 只尝试最佳一对；重放时既不顺延到第二名，也不因双向事件长成稠密团。
  return best !== undefined && await deps.queries.linkOverlap(entity, best.other, best.basis)
}
