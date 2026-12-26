import type { Attribute, Scope } from '../domain/entity.js'
import { buildViewValues, mapAttribute, type AttributeRow } from '../adapters/postgres/rows.js'
import { deriveReferences, deriveTriggers } from '../domain/validation.js'
import { TransferError } from './errors.js'
import { projectBody } from '../adapters/postgres/fragments.js'
import type { Plan, PlannedEntity, TransferDb } from './import.js'
import type { PortableAttribute } from './types.js'

const INSERT_CHUNK = 400
const STATE_BOARD_STATUSES: ReadonlySet<string> = new Set(['in_progress', 'blocked', 'waiting'])

function chunks<T>(items: readonly T[], size = INSERT_CHUNK): T[][] {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size))
  return result
}

export function attributeString(attributes: readonly PortableAttribute[], name: string): string | undefined {
  const attribute = attributes.find(item => item.name === name)
  if (attribute === undefined || attribute.valueKind !== 'static') return undefined
  return typeof attribute.value === 'string' && attribute.value.trim().length > 0 ? attribute.value.trim() : undefined
}

function stateBoardStatus(attributes: readonly PortableAttribute[]): string | undefined {
  const status = attributeString(attributes, 'status')
  return status !== undefined && STATE_BOARD_STATUSES.has(status) ? status : undefined
}

/** 状态看板只收当前、未归档、进行中/阻塞/等待且带标题的项目内状态。 */
export function isStateBoardState(planned: PlannedEntity): boolean {
  if (planned.reused || planned.binding.waiting || planned.source.kind !== 'state' || planned.scope.kind !== 'project') return false
  if (planned.source.archivedAt !== undefined || planned.source.lifecycle !== 'active' || !planned.source.isCurrent) return false
  return stateBoardStatus(planned.source.attributes) !== undefined
    && attributeString(planned.source.attributes, 'title') !== undefined
}

export function toAttribute(row: PortableAttribute): Attribute {
  const common = {
    name: row.name,
    ordinal: row.ordinal,
    required: row.isRequired,
    ...(row.confidence === undefined ? {} : { confidence: row.confidence }),
    source: row.source,
  }
  if (row.valueKind === 'static') {
    return { ...common, value: { kind: 'static', value: row.value as never } }
  }
  return {
    ...common,
    value: {
      kind: 'dynamic',
      spec: row.expr as never,
      ...(row.cachedValue === undefined ? {} : { cachedValue: row.cachedValue as never }),
      ...(row.cachedAt === undefined ? {} : { cachedAt: row.cachedAt }),
      ...(row.staleAfterMs === undefined ? {} : { staleAfterMs: row.staleAfterMs }),
      ...(row.lastError === undefined ? {} : { lastError: row.lastError }),
    },
  }
}

function scopeProjectKey(scope: Scope): string {
  return scope.kind === 'global' ? '' : scope.projectKey
}

function viewRow(planned: PlannedEntity): { values: unknown[]; sql: string } {
  const entity = planned.source
  const attributes = planned.attributes.map(attribute => mapAttribute({
    entity_id: entity.id,
    name: attribute.name,
    ordinal: attribute.ordinal,
    value_kind: attribute.valueKind,
    value: attribute.value ?? null,
    expr: attribute.expr ?? null,
    cached_value: attribute.cachedValue ?? null,
    cached_at: attribute.cachedAt ?? null,
    stale_after_ms: attribute.staleAfterMs ?? null,
    last_error: attribute.lastError ?? null,
    is_required: attribute.isRequired,
    confidence: attribute.confidence ?? null,
    source: attribute.source,
  } satisfies AttributeRow))
  const input = {
    id: planned.targetId,
    kind: entity.kind === 'state_version' ? 'state' as const : entity.kind,
    scope: planned.scope,
    origin: entity.origin,
    ...(entity.confidence === undefined ? {} : { confidence: entity.confidence }),
    pinned: entity.pinned,
    attributes,
  }
  const view = buildViewValues(input, { searchText: '', triggers: [] }, {
    now: entity.updatedAt,
    attributes,
    isCurrent: entity.isCurrent,
    archivedAt: entity.archivedAt ?? null,
    lifecycle: entity.lifecycle,
    ...(entity.kind === 'state_version' ? { kindOverride: 'state_version' as const } : {}),
  })
  return {
    sql: `insert into omb.entity_view
      (entity_id, kind, category, scope, project_key, title, status, event_time, attrs, search_text,
       snippet, chars, is_current, archived_at, lifecycle, updated_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::text[],$13,$14,$15,$16)
      on conflict (entity_id) do nothing`,
    values: [
      planned.targetId,
      view.kind,
      view.category,
      view.scope,
      scopeProjectKey(planned.scope),
      view.title,
      view.status,
      view.eventTime,
      JSON.stringify(view.attrs),
      view.searchText,
      view.snippet,
      view.chars,
      view.isCurrent,
      view.archivedAt,
      view.lifecycle,
      view.updatedAt,
    ],
  }
}

function entityInsertValues(planned: PlannedEntity): unknown[] {
  const entity = planned.source
  return [
    planned.targetId,
    entity.kind,
    entity.revision,
    entity.origin,
    entity.confidence ?? null,
    entity.pinned,
    entity.salience,
    entity.accessCount,
    entity.adoptionCount,
    entity.lastAccessedAt ?? null,
    entity.archivedAt ?? null,
    entity.archiveReason ?? null,
    entity.isCurrent,
    entity.createdAt,
    entity.updatedAt,
    entity.contentKey ?? null,
    entity.lifecycle,
    entity.supersededBy ?? null,
    entity.supersededAt ?? null,
    entity.supersedeReason ?? null,
    entity.retractedAt ?? null,
    entity.retractedReason ?? null,
    entity.validFrom ?? null,
    entity.validTo ?? null,
    entity.versionOf ?? null,
  ]
}

async function insertEntityBatch(client: TransferDb, part: readonly PlannedEntity[], conflict: string): Promise<void> {
  const values: unknown[] = []
  const placeholders = part.map((planned, index) => {
    values.push(...entityInsertValues(planned))
    const base = index * 25
    return `(${Array.from({ length: 25 }, (_, offset) => `$${base + offset + 1}`).join(',')})`
  })
  const result = await client.query<{ id: string }>(
    `insert into omb.entity
      (id, kind, revision, origin, confidence, pinned, salience, access_count, adoption_count,
       last_accessed_at, archived_at, archive_reason, is_current, created_at, updated_at, content_key,
       lifecycle, superseded_by, superseded_at, supersede_reason, retracted_at, retracted_reason,
       valid_from, valid_to, version_of)
     values ${placeholders.join(',')}
     on conflict (id) do nothing
     returning id`,
    values,
  )
  if (result.rows.length !== part.length) throw new TransferError('concurrent-conflict', conflict)
}

export async function insertEntities(client: TransferDb, plan: Plan): Promise<void> {
  const entities = plan.entities.filter(entity => !entity.reused)
  const pending = new Set(entities.map(entity => entity.targetId))
  const dependents = new Map<string, PlannedEntity[]>()
  const incoming = new Map<string, number>()
  for (const entity of entities) {
    const refs = new Set([entity.source.supersededBy, entity.source.versionOf]
      .filter((id): id is string => id !== undefined && pending.has(id)))
    incoming.set(entity.targetId, refs.size)
    for (const id of refs) {
      const items = dependents.get(id)
      if (items === undefined) dependents.set(id, [entity])
      else items.push(entity)
    }
  }
  // 生命周期/历史的外键需要先插目标；思维链循环是另一种关系，不参与排序。
  const ordered = entities.filter(entity => incoming.get(entity.targetId) === 0)
  for (let index = 0; index < ordered.length; index += 1) {
    for (const dependent of dependents.get(ordered[index]?.targetId ?? '') ?? []) {
      const remaining = (incoming.get(dependent.targetId) as number) - 1
      incoming.set(dependent.targetId, remaining)
      if (remaining === 0) ordered.push(dependent)
    }
  }
  if (ordered.length !== entities.length) throw new TransferError('invalid-snapshot', '取代或状态历史关系存在循环')
  for (const part of chunks(ordered)) {
    await insertEntityBatch(client, part, '目标库在导入计划生成后写入了同 ID 实体，已回滚')
  }
}

export async function insertAttributes(client: TransferDb, plan: Plan): Promise<void> {
  for (const planned of plan.entities) {
    if (planned.reused) continue
    for (const attribute of planned.attributes) {
      await client.query(
        `insert into omb.attribute
          (entity_id, name, ordinal, value_kind, value, expr, cached_value, cached_at,
           stale_after_ms, last_error, is_required, confidence, source)
         values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13)
         on conflict (entity_id, name, ordinal) do nothing`,
        [
          planned.targetId,
          attribute.name,
          attribute.ordinal,
          attribute.valueKind,
          attribute.value === undefined ? null : JSON.stringify(attribute.value),
          attribute.expr === undefined ? null : JSON.stringify(attribute.expr),
          attribute.cachedValue === undefined ? null : JSON.stringify(attribute.cachedValue),
          attribute.cachedAt ?? null,
          attribute.staleAfterMs ?? null,
          attribute.lastError ?? null,
          attribute.isRequired,
          attribute.confidence ?? null,
          attribute.source,
        ],
      )
    }
  }
}

export async function insertViewsAndTriggers(client: TransferDb, plan: Plan): Promise<void> {
  const referenceIds = new Set(plan.entities.map(entity => entity.targetId))
  for (const planned of plan.entities) {
    if (planned.reused) continue
    const row = viewRow(planned)
    await client.query(row.sql, row.values)
    if (planned.source.kind === 'memory') {
      const body = planned.attributes.find(attr => attr.name === 'body' && attr.valueKind === 'static')
      await projectBody(client, planned.targetId, body?.value)
    }
    const attributes = planned.attributes.map(toAttribute)
    for (const trigger of deriveTriggers(attributes)) {
      await client.query(
        `insert into omb.trigger_key (entity_id, kind, key, weight) values ($1,$2,$3,$4)
         on conflict (entity_id, kind, key) do nothing`,
        [planned.targetId, trigger.kind, trigger.key, trigger.weight],
      )
    }
    for (const reference of deriveReferences(attributes)) {
      if (!referenceIds.has(reference.targetEntityId)) continue
      await client.query(
        `insert into omb.reference
          (source_entity_id, source_attr_name, source_ordinal, target_entity_id, target_attr_name, kind)
         values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
        [planned.targetId, reference.sourceAttrName, reference.sourceOrdinal, reference.targetEntityId,
          reference.targetAttrName ?? '', reference.kind],
      )
    }
  }
}

export async function insertLinks(client: TransferDb, plan: Plan): Promise<number> {
  let inserted = 0
  for (const part of chunks(plan.links)) {
    const values: unknown[] = []
    const placeholders = part.map((planned, index) => {
      const link = planned.source
      const base = index * 11
      values.push(planned.targetId, link.fromId, link.toId, link.relation, link.directed, link.strength,
        link.source, link.origin, link.createdAt, link.updatedAt, link.archivedAt ?? null)
      return `(${Array.from({ length: 11 }, (_, offset) => `$${base + offset + 1}`).join(',')})`
    })
    const result = await client.query<{ id: string }>(
      `insert into omb.link
        (id, from_id, to_id, relation, directed, strength, source, origin, created_at, updated_at, archived_at)
       values ${placeholders.join(',')}
       on conflict do nothing
       returning id`,
      values,
    )
    inserted += result.rows.length
  }
  return inserted
}

export async function insertChainMembers(client: TransferDb, plan: Plan): Promise<number> {
  let inserted = 0
  for (const member of plan.chainMembers) {
    const result = await client.query<{ chain_id: string }>(
      `insert into omb.chain_member (chain_id, member_id, position, added_at)
       values ($1,$2,$3,$4) on conflict (chain_id, member_id) do nothing
       returning chain_id`,
      [member.chainId, member.memberId, member.source.position, member.source.addedAt],
    )
    inserted += result.rows.length
  }
  return inserted
}

export async function insertEvidence(client: TransferDb, plan: Plan): Promise<number> {
  let inserted = 0
  for (const item of plan.evidence) {
    const result = await client.query<{ id: string }>(
      `insert into omb.evidence
        (id, entity_id, source_type, source_id, observed_at, content_hash, confidence,
         verification_status, subject_key, detail, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict do nothing
       returning id`,
      [
        item.targetId,
        item.source.entityId,
        item.source.sourceType,
        `portable:${item.source.sourceKeyHash}`,
        item.source.observedAt,
        item.source.contentHash,
        item.source.confidence,
        item.source.verificationStatus,
        item.source.subjectKeyHash ?? '',
        null,
        item.source.observedAt,
      ],
    )
    inserted += result.rows.length
  }
  return inserted
}

export async function insertEmbeddings(client: TransferDb, plan: Plan): Promise<number> {
  let inserted = 0
  for (const item of plan.embeddings) {
    const result = await client.query<{ entity_id: string }>(
      `insert into omb.embedding (entity_id, model, dims, embedding, updated_at)
       values ($1,$2,$3,$4::vector,$5)
       on conflict (entity_id) do nothing
       returning entity_id`,
      [item.entityId, item.source.model, item.source.dims, `[${item.source.vector.join(',')}]`, item.source.updatedAt],
    )
    inserted += result.rows.length
  }
  return inserted
}

export async function insertDependencies(client: TransferDb, plan: Plan): Promise<number> {
  let inserted = 0
  for (const item of plan.dependencies) {
    const result = await client.query<{ source_entity_id: string }>(
      `insert into omb.dynamic_dependency
        (source_entity_id, source_attr_name, source_ordinal, target_entity_id, target_attr_name, origin, relation, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing
       returning source_entity_id`,
      [item.sourceEntityId, item.source.sourceAttrName, item.source.sourceOrdinal, item.targetEntityId,
        item.source.targetAttrName, item.source.origin, item.source.relation, item.source.createdAt],
    )
    inserted += result.rows.length
  }
  return inserted
}

export async function insertStateBoard(client: TransferDb, plan: Plan): Promise<void> {
  for (const planned of plan.entities) {
    if (!isStateBoardState(planned)) continue
    const view = buildViewValues({
      id: planned.targetId,
      kind: 'state',
      scope: planned.scope,
      origin: planned.source.origin,
      pinned: planned.source.pinned,
      attributes: planned.attributes.map(toAttribute),
    }, { searchText: '', triggers: [] }, {
      now: planned.source.updatedAt,
      attributes: planned.attributes.map(toAttribute),
      isCurrent: planned.source.isCurrent,
      archivedAt: planned.source.archivedAt ?? null,
      lifecycle: planned.source.lifecycle,
    })
    if (view.status === null || view.title === null) continue
    await client.query(
      `insert into omb.state_board (entity_id, project_key, title, status, event_time, revision, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (entity_id) do nothing`,
      [planned.targetId, scopeProjectKey(planned.scope), view.title, view.status, view.eventTime,
        planned.source.revision, planned.source.updatedAt],
    )
  }
}


