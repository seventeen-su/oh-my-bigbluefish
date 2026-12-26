import type { PoolClient } from 'pg'
import type { Attribute } from '../../domain/entity.js'
import type { AuditAuthorization } from '../../domain/audit.js'
import { scopeOf } from '../../domain/entity-access.js'
import { OmbFailure, conflict, internal, notFound } from '../../domain/errors.js'
import { isPlainObject, type JsonValue } from '../../domain/json.js'
import { deriveReferences, deriveSearchText, deriveTriggers, type NormalizedWrite } from '../../domain/validation.js'
import type { RollbackResult } from '../../ports/observability.js'
import { actorKindOf } from '../../app/commands/index.js'
import { asNumber, asString, iso } from './db.js'
import {
  deleteLinkDependencyEdges,
  deleteSourceDependencyEdges,
  insertLinkDependencyEdges,
  invalidateDependencies,
  pruneDependencyMarks,
  rebuildDependencyEdges,
  replaceChainDependencyEdges,
  replaceReferenceDependencyEdges,
} from './dependency.js'
import { buildViewValues, mapEntity, type EntityRow } from './rows.js'
import { assertRollbackTenantAllowed, insertAudit, lockTransferTargets, rollbackFactsOf } from './writer-audit.js'
import {
  asAttributeQuery,
  assertChainMemberKinds,
  insertAttributes,
  insertTriggers,
  replaceChainMembers,
  replaceReferences,
  selectAttributes,
  upsertView,
  upsertRegistry,
} from './writer-tables.js'
import { contentHashOf } from './writer-evidence.js'
import { nowIso, revisionConflict, toJson } from './writer-support.js'

/**
 * 审计回滚：只回滚单条审计的 inverse，写 audit/view/属性，仍在一个短事务内。
 *
 * 事务与锁由调用方（AttributeWriter.rollback）持有；快照类 inverse 先做 CAS，
 * 版本已前进就整笔失败，不留半写。
 */

interface RollbackAuditRow {
  readonly id: string
  readonly action: string
  readonly actor: string
  readonly actor_kind: string | null
  readonly source: string | null
  readonly inverse: JsonValue | null
  readonly target_ids: string[]
  readonly rolled_back_at: Date | string | null
  readonly stream_id: string | null
  readonly stream_version: string | null
}

/**
 * 快照类 inverse 的 CAS 守卫（ADR-0010）：只回滚“审计时那个版本”，版本已前进就拒绝。
 *
 * 只对**回写旧内容**的 inverse 生效（`restore` 恢复补丁前属性、`restore_attr_rows`
 * 恢复改名前的属性行）：这两类会用旧快照覆盖当前数据，必须先证明当前版本仍是审计时
 * 的版本。`archive`/`unarchive`/`unlink`/`restore_link`/`remove_written` 是状态切换，
 * 不回写旧属性，仍由 `rolled_back_at` 保证一条审计只回滚一次。
 *
 * 迁移前（008 之前）的审计行没有 stream/revision 数据时无法证明快照归属；
 * `restore_attr_rows` 旧 inverse 没有 `revisions`，保持旧行为而不是凭空拒绝。
 */
async function assertRollbackSnapshotCas(
  client: PoolClient,
  row: RollbackAuditRow,
  inverse: Record<string, JsonValue>,
  actor: string,
): Promise<void> {
  const action = asString(inverse['action'])
  if (action === 'restore') {
    const entityId = asString(inverse['entityId'])
    const expected = row.stream_version === null ? undefined : Number(row.stream_version)
    if (entityId === undefined || expected === undefined || row.stream_id !== entityId) return
    await assertEntityRevision(client, entityId, expected, actor)
    return
  }
  if (action === 'restore_attr_rows') {
    const revisions = inverse['revisions']
    if (!isPlainObject(revisions)) return
    for (const [entityId, raw] of Object.entries(revisions)) {
      const expected = asNumber(raw)
      if (expected === undefined) continue
      await assertEntityRevision(client, entityId, expected, actor)
    }
    return
  }
  // 取代/证伪回滚会改写生命周期列：必须证明当前仍是审计时的版本，避免把后续写覆盖掉。
  if (action === 'unsupersede' || action === 'unretract') {
    const entityId = action === 'unsupersede' ? asString(inverse['oldId']) : asString(inverse['entityId'])
    const expected = row.stream_version === null ? undefined : Number(row.stream_version)
    if (entityId === undefined || expected === undefined || row.stream_id !== entityId) return
    await assertEntityRevision(client, entityId, expected, actor)
  }
}

async function assertEntityRevision(client: PoolClient, entityId: string, expected: number, actor: string): Promise<void> {
  // 行锁 + 重新读取：并发回滚/写入在 READ COMMITTED 下等锁后会看到最新版本。
  const result = await client.query<{ revision: string }>(
    'select revision from omb.entity where id = $1 for update',
    [entityId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new OmbFailure(notFound(`实体不存在：${entityId}`))
  const currentRevision = Number(row.revision)
  if (currentRevision !== expected) {
    throw revisionConflict(expected, currentRevision, {
      entityId,
      actor: { id: actor, kind: actorKindOf(actor) },
      source: actor,
      conflictingFields: [{ field: 'revision', incoming: expected, current: currentRevision }],
    })
  }
}

export async function rollbackAudit(
  client: PoolClient,
  auditId: number,
  actor: string,
  authorization?: AuditAuthorization,
): Promise<RollbackResult> {
  const result = await client.query<RollbackAuditRow>(
    `select id::text as id, action, actor, actor_kind, source, inverse, target_ids, rolled_back_at,
            stream_id, stream_version
       from omb.audit_log where id = $1 for update`,
    [auditId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new OmbFailure(notFound(`审计记录不存在：${auditId}`))
  if (row.rolled_back_at !== null) throw new OmbFailure(conflict(`审计记录已回滚：${auditId}`))
  if (row.inverse === null || typeof row.inverse !== 'object' || Array.isArray(row.inverse)) {
    throw new OmbFailure(internal(`审计记录没有可执行 inverse：${auditId}`))
  }
  const inverse = row.inverse as Record<string, JsonValue>
  const affected = [...row.target_ids]
  // 旧账本可能没有完整的 target_ids；同时检查真正由 inverse 写入的端点。
  for (const field of ['entityId', 'oldId', 'newId']) {
    const id = asString(inverse[field])
    if (id !== undefined) affected.push(id)
  }
  const inverseLinkId = asString(inverse['linkId'])
  if (inverseLinkId !== undefined) {
    const endpoints = await client.query<{ from_id: string; to_id: string }>(
      'select from_id, to_id from omb.link where id = $1',
      [inverseLinkId],
    )
    for (const link of endpoints.rows) affected.push(link.from_id, link.to_id)
  }
  if (inverse.action === 'restore_attr_rows' && row.target_ids.length === 0 && Array.isArray(inverse.rows)) {
    for (const raw of inverse.rows) {
      if (isPlainObject(raw) && raw.name === inverse.from && typeof raw.entity_id === 'string') affected.push(raw.entity_id)
    }
  }
  const targetIds = [...new Set(affected)]
  await lockTransferTargets(client, targetIds, 'update')
  // 越权校验先于 CAS/写数据：跨项目回滚不允许尝试“先改再看结果”。
  await assertRollbackTenantAllowed(
    client,
    rollbackFactsOf({
      id: auditId,
      action: row.action,
      actor: row.actor,
      actorKind: row.actor_kind,
      source: row.source,
      targetIds,
      rolledBackAt: null,
    }),
    authorization?.tenant,
  )
  // 先进 CAS 再动数据：旧快照覆盖新修改时整笔回滚失败，不留半写。
  await assertRollbackSnapshotCas(client, row, inverse, actor)
  const action = asString(inverse['action'])
  const applied: string[] = []
  if (action === 'unarchive') {
    const id = asString(inverse['entityId'])
    if (id === undefined) throw new OmbFailure(internal('inverse 缺少 entityId'))
    // 归档前的真值状态由 inverse 记录：历史审计没有该字段时按旧语义还原为 active。
    const lifecycle = asString(inverse['previousLifecycle']) ?? 'active'
    await client.query('update omb.entity set archived_at = null, archive_reason = null, lifecycle = $2 where id = $1', [id, lifecycle])
    await client.query('update omb.entity_view set archived_at = null, lifecycle = $2 where entity_id = $1', [id, lifecycle])
    // 原 archive 删过出边：回滚恢复可读性时按当前属性/链接重建，之后上游更新仍能失效。
    const currentResult = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [id])
    const current = currentResult.rows[0]
    if (current !== undefined) {
      const attributes = await selectAttributes(asAttributeQuery(client), id)
      await rebuildDependencyEdges(client, { id, kind: current.kind }, attributes)
    }
    await invalidateDependencies(client, id, 'unarchive')
    applied.push(`unarchive:${id}`)
  } else if (action === 'archive') {
    const id = asString(inverse['entityId'])
    if (id === undefined) throw new OmbFailure(internal('inverse 缺少 entityId'))
    await client.query(
      `update omb.entity
       set archived_at = now(), archive_reason = $2,
           lifecycle = case when lifecycle = 'active' then 'archived' else lifecycle end
       where id = $1`,
      [id, asString(inverse['reason']) ?? 'rollback'],
    )
    await client.query(
      `update omb.entity_view
       set archived_at = now(),
           lifecycle = case when lifecycle = 'active' then 'archived' else lifecycle end
       where entity_id = $1`,
      [id],
    )
    await deleteSourceDependencyEdges(client, id)
    await invalidateDependencies(client, id, 'archive')
    applied.push(`archive:${id}`)
  } else if (action === 'unsupersede') {
    const oldId = asString(inverse['oldId'])
    const linkId = asString(inverse['linkId'])
    if (oldId === undefined) throw new OmbFailure(internal('unsupersede inverse 缺少 oldId'))
    const currentResult = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [oldId])
    const current = currentResult.rows[0]
    if (current === undefined) throw new OmbFailure(notFound(`实体不存在：${oldId}`))
    if (current.lifecycle !== 'superseded') {
      throw new OmbFailure(conflict(`实体已不是被取代状态（${current.lifecycle}），拒绝回滚取代`))
    }
    const lifecycle = asString(inverse['previousLifecycle']) ?? 'active'
    const previousValidFrom = inverse['previousValidFrom'] === null ? null : asString(inverse['previousValidFrom']) ?? null
    const previousValidTo = inverse['previousValidTo'] === null ? null : asString(inverse['previousValidTo']) ?? null
    await client.query(
      `update omb.entity
       set revision = revision + 1, lifecycle = $2, superseded_by = null, superseded_at = null,
           supersede_reason = null, valid_from = $3, valid_to = $4, updated_at = now()
       where id = $1`,
      [oldId, lifecycle, previousValidFrom, previousValidTo],
    )
    await client.query('update omb.entity_view set lifecycle = $2, updated_at = now() where entity_id = $1', [oldId, lifecycle])
    if (linkId !== undefined) {
      await client.query('update omb.link set archived_at = now() where id = $1 and archived_at is null', [linkId])
    }
    applied.push(`unsupersede:${oldId}`)
  } else if (action === 'unretract') {
    const id = asString(inverse['entityId'])
    if (id === undefined) throw new OmbFailure(internal('unretract inverse 缺少 entityId'))
    const currentResult = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [id])
    const current = currentResult.rows[0]
    if (current === undefined) throw new OmbFailure(notFound(`实体不存在：${id}`))
    if (current.lifecycle !== 'retracted') {
      throw new OmbFailure(conflict(`实体已不是证伪状态（${current.lifecycle}），拒绝回滚证伪`))
    }
    const lifecycle = asString(inverse['previousLifecycle']) ?? 'active'
    const previousValidFrom = inverse['previousValidFrom'] === null ? null : asString(inverse['previousValidFrom']) ?? null
    const previousValidTo = inverse['previousValidTo'] === null ? null : asString(inverse['previousValidTo']) ?? null
    await client.query(
      `update omb.entity
       set revision = revision + 1, lifecycle = $2, retracted_at = null, retracted_reason = null,
           valid_from = $3, valid_to = $4, updated_at = now()
       where id = $1`,
      [id, lifecycle, previousValidFrom, previousValidTo],
    )
    await client.query('update omb.entity_view set lifecycle = $2, updated_at = now() where entity_id = $1', [id, lifecycle])
    applied.push(`unretract:${id}`)
  } else if (action === 'unlink') {
    const linkId = asString(inverse['linkId'])
    if (linkId === undefined) throw new OmbFailure(internal('inverse 缺少 linkId'))
    const unlinked = await client.query<{ from_id: string; to_id: string; relation: string; directed: boolean; source: string }>(
      'update omb.link set archived_at = now() where id = $1 returning from_id, to_id, relation, directed, source',
      [linkId],
    )
    const link = unlinked.rows[0]
    if (link !== undefined) {
      await deleteLinkDependencyEdges(client, {
        fromId: link.from_id,
        toId: link.to_id,
        relation: link.relation,
        directed: link.directed,
        source: link.source,
      })
    }
    applied.push(`unlink:${linkId}`)
  } else if (action === 'restore_link') {
    const linkId = asString(inverse['linkId'])
    if (linkId === undefined) throw new OmbFailure(internal('inverse 缺少 linkId'))
    const restored = await client.query<{ from_id: string; to_id: string; relation: string; directed: boolean; source: string }>(
      'update omb.link set archived_at = null where id = $1 returning from_id, to_id, relation, directed, source',
      [linkId],
    )
    const link = restored.rows[0]
    if (link !== undefined) {
      await insertLinkDependencyEdges(client, {
        fromId: link.from_id,
        toId: link.to_id,
        relation: link.relation,
        directed: link.directed,
        source: link.source,
      })
    }
    applied.push(`restore_link:${linkId}`)
  } else if (action === 'remove_written') {
    const entityId = asString(inverse['entityId'])
    if (entityId === undefined) throw new OmbFailure(internal('inverse 缺少 entityId'))
    await client.query(
      `update omb.entity
       set archived_at = now(), archive_reason = 'rollback-write',
           lifecycle = case when lifecycle = 'active' then 'archived' else lifecycle end
       where id = $1`,
      [entityId],
    )
    await client.query(
      `update omb.entity_view
       set archived_at = now(),
           lifecycle = case when lifecycle = 'active' then 'archived' else lifecycle end
       where entity_id = $1`,
      [entityId],
    )
    await deleteSourceDependencyEdges(client, entityId)
    await invalidateDependencies(client, entityId, 'archive')
    applied.push(`remove_written:${entityId}`)
  } else if (action === 'restore') {
    const entityId = asString(inverse['entityId'])
    const attributes = inverse['attributes']
    const revision = asNumber(inverse['revision'])
    if (entityId === undefined || !Array.isArray(attributes) || revision === undefined) {
      throw new OmbFailure(internal('restore inverse 缺少 entityId/attributes/revision'))
    }
    const currentResult = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [entityId])
    const current = currentResult.rows[0]
    if (current === undefined) throw new OmbFailure(notFound(`实体不存在：${entityId}`))
    const restored = attributes as unknown as Attribute[]
    const oldEntity = mapEntity(current, restored)
    const archivedAt = inverse['archivedAt'] === null
      ? null
      : asString(inverse['archivedAt']) ?? iso(current.archived_at) ?? null
    const archiveReason = inverse['archiveReason'] === null
      ? null
      : asString(inverse['archiveReason']) ?? (archivedAt === null ? null : current.archive_reason)
    const pinned = typeof inverse['pinned'] === 'boolean' ? inverse['pinned'] : current.pinned
    const confidence = inverse['confidence'] === null
      ? null
      : asNumber(inverse['confidence']) ?? current.confidence
    const origin = asString(inverse['origin']) ?? current.origin
    const normalized: NormalizedWrite = {
      id: entityId,
      kind: current.kind === 'state_version' ? 'state' : current.kind,
      scope: scopeOf(oldEntity),
      origin,
      ...(confidence !== null ? { confidence } : {}),
      pinned,
      attributes: restored,
    }
    const derived = {
      searchText: deriveSearchText(restored),
      triggers: deriveTriggers(restored),
      references: deriveReferences(restored),
    }
    await client.query('delete from omb.attribute where entity_id = $1', [entityId])
    await insertAttributes(client, entityId, restored)
    await replaceReferences(client, entityId, derived.references)
    await replaceReferenceDependencyEdges(client, entityId, current.kind, derived.references)
    await pruneDependencyMarks(client, entityId)
    // trigger_key 是派生数据；回滚属性后必须同步重建，否则旧触发键会继续命中。
    await client.query('delete from omb.trigger_key where entity_id = $1', [entityId])
    await insertTriggers(client, entityId, derived.triggers)
    if (current.kind === 'chain') {
      const groupAttr = restored.find(attribute => attribute.name === 'group')
      const group = groupAttr?.value.kind === 'static' && Array.isArray(groupAttr.value.value)
        ? groupAttr.value.value.filter((item): item is string => typeof item === 'string')
        : []
      // 空 group 也是一份合法状态：回滚必须清掉当前成员，不能把旧成员留在 chain_member。
      await assertChainMemberKinds(client, group)
      await replaceChainMembers(client, entityId, group)
      await replaceChainDependencyEdges(client, entityId, group)
    }
    const view = buildViewValues(normalized, derived, {
      now: nowIso(),
      isCurrent: current.is_current,
      archivedAt,
      lifecycle: current.lifecycle,
      kindOverride: current.kind,
    })
    // check:ignore-next-line sec-sql-concat -- 所有值走 $2..$7 参数，模板是常量 SQL
    await client.query(
      `update omb.entity
       set revision = $2, confidence = $3, pinned = $4, origin = $5,
           archived_at = $6, archive_reason = $7, content_key = $8, updated_at = now()
       where id = $1`,
      [
        entityId,
        Math.max(Number(current.revision), revision) + 1,
        confidence,
        pinned,
        origin,
        archivedAt,
        archiveReason,
        contentHashOf(normalized),
      ],
    )
    await client.query('delete from omb.embedding where entity_id = $1', [entityId])
    await upsertView(client, view)
    // 回滚属性也是一次内容修改：依赖方按入边标记 stale（无 outbox 事件时由读取兜底）。
    await invalidateDependencies(client, entityId, 'patch')
    applied.push(`restore:${entityId}`)
  } else if (action === 'restore_attr_rows') {
    const from = asString(inverse['from'])
    const to = asString(inverse['to'])
    const rows = inverse['rows']
    if (from === undefined || to === undefined || !Array.isArray(rows)) {
      throw new OmbFailure(internal('restore_attr_rows inverse 缺少 from/to/rows'))
    }
    const names = [from, to]
    const snapshots = rows.filter((raw): raw is Record<string, JsonValue> => isPlainObject(raw))
    // 旧改名审计也会抓取别的实体仅有 canonical 名的属性；这些行没有被改，不能回写。
    const targets = new Set(row.target_ids.length > 0 ? row.target_ids : snapshots
      .filter(record => record['name'] === from)
      .flatMap(record => typeof record['entity_id'] === 'string' ? [record['entity_id']] : []))
    const entityIds = new Set<string>()
    const grouped = new Map<string, Record<string, JsonValue>[]>()
    for (const raw of snapshots) {
      const record = raw as Record<string, JsonValue>
      const entityId = asString(record['entity_id'])
      if (entityId === undefined || !targets.has(entityId)) continue
      entityIds.add(entityId)
      const list = grouped.get(entityId) ?? []
      list.push(record)
      grouped.set(entityId, list)
    }
    for (const entityId of entityIds) {
      await client.query('delete from omb.attribute where entity_id = $1 and name = any($2::text[])', [entityId, names])
      for (const record of grouped.get(entityId) ?? []) {
        await client.query(
          `insert into omb.attribute (
             entity_id, name, ordinal, value_kind, value, expr, cached_value, cached_at,
             stale_after_ms, last_error, is_required, confidence, source
           ) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13)
           on conflict (entity_id, name, ordinal) do update set
             value_kind = excluded.value_kind, value = excluded.value, expr = excluded.expr,
             cached_value = excluded.cached_value, cached_at = excluded.cached_at,
             stale_after_ms = excluded.stale_after_ms, last_error = excluded.last_error,
             is_required = excluded.is_required, confidence = excluded.confidence, source = excluded.source`,
          [
            entityId,
            asString(record['name']) ?? from,
            asNumber(record['ordinal']) ?? 0,
            asString(record['value_kind']) ?? 'static',
            record['value_kind'] === 'static' ? JSON.stringify(record['value']) : null,
            record['expr'] === null ? null : JSON.stringify(record['expr']),
            record['cached_value'] === null ? null : JSON.stringify(record['cached_value']),
            asString(record['cached_at']) ?? null,
            asNumber(record['stale_after_ms']) ?? null,
            asString(record['last_error']) ?? null,
            record['is_required'] === true,
            asNumber(record['confidence']) ?? null,
            asString(record['source']) ?? 'model',
          ],
        )
      }
    }
    for (const entityId of entityIds) {
      const currentResult = await client.query<EntityRow>('select * from omb.entity where id = $1 for update', [entityId])
      const current = currentResult.rows[0]
      if (current === undefined) continue
      const attributes = await selectAttributes(asAttributeQuery(client), entityId)
      await upsertRegistry(client, attributes.filter(attribute => attribute.name === from))
      const restoredEntity = mapEntity(current, attributes)
      // 回滚也是一次修改：bump revision，后续审计的快照 CAS 才判断得出来。
      const restoredRevision = Number(current.revision) + 1
      const normalized: NormalizedWrite = {
        id: entityId,
        kind: (current.kind === 'state_version' ? 'state' : current.kind) as 'memory' | 'state' | 'chain',
        scope: scopeOf(restoredEntity),
        origin: current.origin,
        ...(current.confidence !== null ? { confidence: current.confidence } : {}),
        pinned: current.pinned,
        attributes,
      }
      await client.query('update omb.entity set revision = $2, content_key = $3, updated_at = now() where id = $1', [
        entityId, restoredRevision, contentHashOf(normalized),
      ])
      await client.query('delete from omb.embedding where entity_id = $1', [entityId])
      const derived = {
        searchText: deriveSearchText(attributes),
        triggers: deriveTriggers(attributes),
        references: deriveReferences(attributes),
      }
      const view = buildViewValues(normalized, derived, {
        now: nowIso(),
        isCurrent: current.is_current,
        archivedAt: current.archived_at === null ? null : iso(current.archived_at) ?? null,
        lifecycle: current.lifecycle,
        kindOverride: current.kind,
      })
      await client.query('delete from omb.trigger_key where entity_id = $1', [entityId])
      await insertTriggers(client, entityId, derived.triggers)
      await replaceReferences(client, entityId, derived.references)
      await replaceReferenceDependencyEdges(client, entityId, current.kind, derived.references)
      await pruneDependencyMarks(client, entityId)
      await upsertView(client, view)
      await invalidateDependencies(client, entityId, 'patch')
      applied.push(`restore_attr_rows:${entityId}`)
    }
    if (inverse['addedAlias'] === true) {
      await client.query(`update omb.attr_registry set aliases = array_remove(aliases, $1) where name = $2`, [from, to])
    }
    if (inverse['createdTarget'] === true) {
      await client.query(`delete from omb.attr_registry where name = $1 and cardinality(aliases) = 0
        and not exists (select 1 from omb.attribute where name = $1)`, [to])
    }
  } else {
    throw new OmbFailure({ code: 'unsupported', message: `暂不支持回滚 inverse 动作：${String(action)}` })
  }
  await client.query('update omb.audit_log set rolled_back_at = now() where id = $1', [auditId])
  const rollbackAuditId = await insertAudit(client, {
    actor,
    actorKind: actorKindOf(actor),
    ...(authorization?.source === undefined ? {} : { source: authorization.source }),
    action: 'rollback',
    targetIds,
    before: toJson({ auditId }),
    after: toJson({ applied }),
    inverse: toJson({ action: 'rollback-of-rollback', auditId }),
  })
  return { auditId, rollbackAuditId, applied }
}
