import type { PoolClient } from 'pg'
import type { Scope, Attribute } from '../domain/entity.js'
import { iso } from '../adapters/postgres/db.js'
import type { EntityRow } from '../adapters/postgres/rows.js'
import { mapAttribute, type AttributeRow } from '../adapters/postgres/rows.js'
import { contentHashOf } from '../adapters/postgres/writer-evidence.js'
import { buildViewFromRows, insertTriggers, replaceReferences, upsertView } from '../adapters/postgres/writer-tables.js'
import { invalidateDependencies, pruneDependencyMarks, replaceReferenceDependencyEdges } from '../adapters/postgres/dependency.js'
import { normalizePortableDynamic, portableDynamicRefIds } from './dynamic-format.js'
import { TransferError } from './errors.js'
import type { PortableAttribute } from './types.js'

const SCOPE_ATTRIBUTE = 'scope'

/** 迁移专用写路径：调用方已锁住实体；不替换历史、链、链接或证据行。 */
export async function rebindEntity(
  client: PoolClient,
  row: EntityRow,
  scope: Scope & { kind: 'project' },
  options: { readonly profileKey?: string; readonly recoverLegacy?: boolean; readonly waiting: boolean },
): Promise<void> {
  const id = row.id
  const scopeUpdate = await client.query(
    `update omb.attribute set value = $2::jsonb, updated_at = now()
      where entity_id = $1 and name = $3 and value_kind = 'static'`,
    [id, JSON.stringify(scope), SCOPE_ATTRIBUTE],
  )
  if (scopeUpdate.rowCount !== 1) throw new TransferError('invalid-snapshot', `实体 ${id} 缺少唯一的 scope 属性`)
  if (options.profileKey !== undefined) {
    const profileUpdate = await client.query(
      `update omb.attribute set value = to_jsonb($2::text), updated_at = now()
         where entity_id = $1 and name = 'profileKey' and value_kind = 'static'`,
      [id, options.profileKey],
    )
    if (profileUpdate.rowCount !== 1) throw new TransferError('invalid-snapshot', `画像链 ${id} 缺少唯一的 profileKey`)
  }
  const rows = (await client.query<AttributeRow & { has_value: boolean; has_cached_value: boolean }>(
    `select *, value is not null as has_value, cached_value is not null as has_cached_value
       from omb.attribute where entity_id = $1 order by ordinal, name`, [id],
  )).rows
  const original = rows.map((attr): PortableAttribute => ({
    name: attr.name, ordinal: attr.ordinal, valueKind: attr.value_kind,
    ...(attr.value_kind === 'dynamic' ? { expr: attr.expr } : {}),
    ...(attr.has_value ? { value: attr.value } : {}),
    ...(attr.has_cached_value ? { cachedValue: attr.cached_value } : {}),
    ...(attr.cached_at === null ? {} : { cachedAt: iso(attr.cached_at) as string }),
    ...(attr.stale_after_ms === null ? {} : { staleAfterMs: attr.stale_after_ms }),
    ...(attr.last_error === null ? {} : { lastError: attr.last_error }),
    isRequired: attr.is_required, source: attr.source,
  }))
  const rebound = new Map<string, string>()
  if (options.recoverLegacy === true) {
    const refs = [...new Set(original.flatMap(portableDynamicRefIds))]
    if (refs.length > 0) {
      const found = await client.query<{ id: string }>('select id from omb.entity where id = any($1::text[])', [refs])
      for (const target of found.rows) rebound.set(target.id, target.id)
    }
  }
  const attributes: Attribute[] = []
  let normalized = false
  for (const [index, attr] of rows.entries()) {
    const portable = original[index] as PortableAttribute
    const next = options.recoverLegacy === true ? normalizePortableDynamic(portable, rebound) : portable
    if (next === portable) {
      attributes.push(mapAttribute(attr))
      continue
    }
    const updated: AttributeRow = {
      ...attr, value_kind: next.valueKind, value: next.value ?? null, expr: next.expr ?? null,
      cached_value: next.cachedValue ?? null, cached_at: next.cachedAt ?? null,
      stale_after_ms: next.staleAfterMs ?? null, last_error: next.lastError ?? null,
    }
    await client.query(`update omb.attribute set value_kind = $4, value = $5::jsonb, expr = $6::jsonb,
                   cached_value = $7::jsonb, cached_at = $8, stale_after_ms = $9, last_error = $10, updated_at = now()
                 where entity_id = $1 and name = $2 and ordinal = $3`,
    [id, attr.name, attr.ordinal, next.valueKind, next.value === undefined ? null : JSON.stringify(next.value),
      next.expr === undefined ? null : JSON.stringify(next.expr),
      next.cachedValue === undefined ? null : JSON.stringify(next.cachedValue), updated.cached_at,
      updated.stale_after_ms, updated.last_error])
    attributes.push(mapAttribute(updated))
    normalized = true
  }
  const contentKey = row.kind === 'memory'
    ? contentHashOf({ id, kind: 'memory', scope, origin: row.origin, pinned: row.pinned, attributes }) : null
  // 修改绑定推进当前实体的 CAS，但不改历史版本号或知识的原始时间。
  await client.query(
    `update omb.entity set content_key = $2, revision = revision + case when is_current then 1 else 0 end where id = $1`,
    [id, contentKey],
  )
  const { view, triggers, references } = buildViewFromRows(row, attributes, iso(row.updated_at) as string, iso(row.archived_at) ?? null)
  await client.query('delete from omb.trigger_key where entity_id = $1', [id])
  await insertTriggers(client, id, triggers)
  await upsertView(client, view)
  if (normalized) {
    const targetIds = [...new Set(references.map(reference => reference.targetEntityId))]
    const found = await client.query<{ id: string }>('select id from omb.entity where id = any($1::text[])', [targetIds])
    const present = new Set(found.rows.map(target => target.id))
    const valid = references.filter(reference => present.has(reference.targetEntityId))
    await replaceReferences(client, id, valid)
    await replaceReferenceDependencyEdges(client, id, row.kind, valid, { deleteOnly: row.archived_at !== null })
    await pruneDependencyMarks(client, id)
    // 缓存文本变化后旧向量是过时的派生数据，正常补齐任务会重建。
    await client.query('delete from omb.embedding where entity_id = $1', [id])
  }
  if (!options.waiting) await invalidateDependencies(client, id, 'patch')
  await client.query('delete from omb.preference_board where entity_id = $1', [id])
  await client.query('delete from omb.state_board where entity_id = $1', [id])
  if (!options.waiting && row.kind === 'state' && row.is_current && row.archived_at === null && row.lifecycle === 'active'
    && view.title !== null && view.status !== null && ['in_progress', 'blocked', 'waiting'].includes(view.status)) {
    await client.query(
      `insert into omb.state_board (entity_id, project_key, title, status, event_time, revision, updated_at)
       select id, $2, $3, $4, $5, revision, updated_at from omb.entity where id = $1`,
      [id, scope.projectKey, view.title, view.status, view.eventTime],
    )
  }
}
