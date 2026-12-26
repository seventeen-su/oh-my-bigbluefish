import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { iso } from '../adapters/postgres/db.js'
import type { PostgresDb } from '../adapters/postgres/db.js'
import type { Scope } from '../domain/entity.js'
import type { JsonValue } from '../domain/json.js'
import { newId } from '../domain/ids.js'
import { deriveReferences } from '../domain/validation.js'
import { contentHashOf } from '../adapters/postgres/writer-evidence.js'
import { TransferError } from './errors.js'
import { assertSnapshot } from './validation.js'
import { normalizePortableDynamic, portableDynamicRefIds } from './dynamic-format.js'
import { attributeShape, bindingOf, canonicalJson, findBindings, insertBindings, normalizedSourceProject, respectSavedDestinations, type TransferBinding } from './ledger.js'
import { pendingProjectKey, resolveProjects, targetProjects } from './projects.js'
import { applyRecovery, planRecovery, type RecoveryPlan } from './recovery.js'
import { attributeString, isStateBoardState, toAttribute } from './insert.js'
import {
  insertAttributes,
  insertChainMembers,
  insertDependencies,
  insertEmbeddings,
  insertEntities,
  insertEvidence,
  insertLinks,
  insertStateBoard,
  insertViewsAndTriggers,
} from './insert.js'

export { TransferError } from './errors.js'
import {
  type ImportCounts,
  type ImportOptions,
  type ImportPreview,
  type ImportProjectPreview,
  type ImportResult,
  type PortableAttribute,
  type PortableEntity,
  type PortableSnapshot,
  type TargetProject,
} from './types.js'

/** 只需要 query 的窄面；PostgresDb 与事务客户端都满足这一形状。 */
export interface TransferDb {
  query<T>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>
}

interface ExistingEntityRow {
  id: string
  kind: PortableEntity['kind']
  is_current: boolean
  lifecycle: PortableEntity['lifecycle']
  archived_at: Date | string | null
  scope: Scope['kind']
  project_key: string
  superseded_by: string | null
  version_of: string | null
  waiting_group_id: string | null
  shape: JsonValue
}

interface ExistingLinkRow {
  id: string
  from_id: string
  to_id: string
  relation: string
  directed: boolean
}

export interface PlannedEntity {
  source: PortableEntity
  targetId: string
  reused: boolean
  remapped: boolean
  scope: Scope
  binding: TransferBinding
  readonly knownBinding: boolean
  readonly assignedWorkspaceId?: string
  attributes: readonly PortableAttribute[]
  /** 源属性；重写始终从原始表达式与成员列表出发。 */
  readonly baseAttributes: readonly PortableAttribute[]
  profileKey?: string
}

interface PlannedLink {
  readonly source: PortableSnapshot['links'][number]
  readonly targetId: string
}

interface PlannedChainMember {
  readonly source: PortableSnapshot['chainMembers'][number]
  readonly chainId: string
  readonly memberId: string
}

interface PlannedEvidence {
  readonly source: PortableSnapshot['evidence'][number]
  readonly targetId: string
}

interface PlannedEmbedding {
  readonly source: PortableSnapshot['embeddings'][number]
  readonly entityId: string
}

interface PlannedDependency {
  readonly source: PortableSnapshot['dependencies'][number]
  readonly sourceEntityId: string
  readonly targetEntityId: string
}

export interface Plan {
  readonly entities: PlannedEntity[]
  readonly links: PlannedLink[]
  readonly chainMembers: PlannedChainMember[]
  readonly evidence: PlannedEvidence[]
  readonly embeddings: PlannedEmbedding[]
  readonly dependencies: PlannedDependency[]
  readonly counts: ImportCounts
  readonly warnings: string[]
  readonly projects: ImportProjectPreview[]
}

const ID_KIND: Record<PortableEntity['kind'], 'memory' | 'state' | 'chain' | 'stateVersion'> = {
  memory: 'memory',
  state: 'state',
  chain: 'chain',
  state_version: 'stateVersion',
}

const INSERT_CHUNK = 400

function chunks<T>(items: readonly T[], size = INSERT_CHUNK): T[][] {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size))
  return result
}

async function assertSchema(db: TransferDb, snapshot: PortableSnapshot): Promise<string[]> {
  const rows = (await db.query<{ name: string; checksum: string }>(
    'select name, checksum from omb.schema_migrations order by name asc',
  )).rows
  const target = new Map(rows.map(row => [row.name, row.checksum]))
  const missing = snapshot.schemaMigrations.filter(name => !target.has(name))
  if (missing.length > 0) throw new TransferError('schema-mismatch', `目标库缺少迁移：${missing.join(', ')}`)
  for (const migration of snapshot.schemaChecksums ?? []) {
    if (target.get(migration.name) !== migration.checksum) {
      throw new TransferError('schema-mismatch', `迁移校验和不一致：${migration.name}`)
    }
  }
  return rows.map(row => row.name)
}

function rewriteAttributes(
  entity: PortableEntity,
  targetId: string,
  scope: Scope,
  profileKey: string | undefined,
): PortableAttribute[] {
  const scopeValue: JsonValue = scope.kind === 'global' ? { kind: 'global' } : { kind: 'project', projectKey: scope.projectKey }
  const bindings = new Map<string, JsonValue>([['id', targetId], ['scope', scopeValue]])
  if (profileKey !== undefined) bindings.set('profileKey', profileKey)
  const fields = entity.attributes.map(attribute => {
    const value = bindings.get(attribute.name)
    if (value === undefined) return attribute
    bindings.delete(attribute.name)
    const { expr: _expr, cachedAt: _cachedAt, cachedValue: _cachedValue,
      staleAfterMs: _staleAfterMs, lastError: _lastError, ...base } = attribute
    return { ...base, valueKind: 'static' as const, value }
  })
  for (const [name, value] of bindings) {
    const ordinal = fields.length === 0 ? 0 : Math.max(...fields.map(field => field.ordinal)) + 1
    fields.push({ name, value, ordinal, valueKind: 'static', isRequired: name !== 'profileKey', source: entity.origin })
  }
  return fields
}

async function existingEntities(db: TransferDb, ids: readonly string[]): Promise<Map<string, ExistingEntityRow>> {
  const map = new Map<string, ExistingEntityRow>()
  for (const part of chunks(ids)) {
    const rows = (await db.query<ExistingEntityRow>(
      `select e.id, e.kind, e.is_current, e.lifecycle, e.archived_at, v.scope, v.project_key,
              e.superseded_by, e.version_of, b.group_id as waiting_group_id, coalesce((
                select jsonb_agg(jsonb_build_array(a.name, a.ordinal, a.is_required, a.value_kind,
                    case when a.value_kind = 'dynamic' then a.expr else a.value end)
                    order by a.ordinal, a.name collate "C")
                  from omb.attribute a where a.entity_id = e.id and a.name not in ('id', 'scope')
              ), '[]'::jsonb) as shape
         from omb.entity e join omb.entity_view v on v.entity_id = e.id
         left join omb.transfer_binding b on b.entity_id = e.id and b.assigned_at is null
         where e.id = any($1::text[])`,
      [part],
    )).rows
    for (const row of rows) map.set(row.id, row)
  }
  return map
}

async function existingLinkIds(db: TransferDb, ids: readonly string[]): Promise<Map<string, ExistingLinkRow>> {
  const map = new Map<string, ExistingLinkRow>()
  for (const part of chunks(ids)) {
    const rows = (await db.query<ExistingLinkRow>(
      'select id, from_id, to_id, relation, directed from omb.link where id = any($1::text[])',
      [part],
    )).rows
    for (const row of rows) map.set(row.id, row)
  }
  return map
}

async function existingEvidenceKeys(db: TransferDb, entityIds: readonly string[]): Promise<Set<string>> {
  const set = new Set<string>()
  for (const part of chunks(entityIds)) {
    const rows = (await db.query<{ entity_id: string; source_type: string; source_id: string; content_hash: string }>(
      `select entity_id, source_type, source_id, content_hash from omb.evidence
        where entity_id = any($1::text[])`,
      [part],
    )).rows
    for (const row of rows) set.add(`${row.entity_id}|${row.source_type}|${row.source_id}`)
  }
  return set
}

async function existingEmbeddingIds(db: TransferDb, entityIds: readonly string[]): Promise<Set<string>> {
  const set = new Set<string>()
  for (const part of chunks(entityIds)) {
    const rows = (await db.query<{ entity_id: string }>(
      'select entity_id from omb.embedding where entity_id = any($1::text[])',
      [part],
    )).rows
    for (const row of rows) set.add(row.entity_id)
  }
  return set
}

function sameExisting(entity: PortableEntity, scope: Scope, attributes: readonly PortableAttribute[], current: ExistingEntityRow): boolean {
  return current.kind === entity.kind && current.scope === scope.kind
    && current.project_key === (scope.kind === 'project' ? scope.projectKey : '')
    && current.is_current === entity.isCurrent && current.lifecycle === entity.lifecycle
    && iso(current.archived_at) === iso(entity.archivedAt)
    && current.superseded_by === (entity.supersededBy ?? null) && current.version_of === (entity.versionOf ?? null)
    && canonicalJson(attributeShape(attributes, false)) === canonicalJson(current.shape)
}

function profileIdentity(entity: PortableEntity, profileKey?: string): string | undefined {
  if (entity.kind !== 'chain' || attributeString(entity.attributes, 'chainRole') !== 'profile') return undefined
  const owner = attributeString(entity.attributes, 'profileOwner')
  const key = profileKey ?? attributeString(entity.attributes, 'profileKey')
  return owner === undefined || key === undefined ? undefined : `${owner}|${key}`
}

function quarantine(planned: PlannedEntity): void {
  const groupId = planned.binding.groupId
  if (groupId === undefined) throw new TransferError('profile-conflict', '目标库已有不同的用户画像链；导入未写入任何实体')
  const { workspaceId: _workspace, ...binding } = planned.binding
  planned.binding = { ...binding, waiting: true }
  planned.scope = { kind: 'project', projectKey: pendingProjectKey(groupId) }
  if (attributeString(planned.source.attributes, 'profileOwner') === 'workspace') {
    planned.profileKey = pendingProjectKey(planned.targetId)
  }
}

async function planEntities(
  db: TransferDb,
  snapshot: PortableSnapshot,
  resolved: ReturnType<typeof resolveProjects>,
  existing: ReadonlyMap<string, ExistingEntityRow>,
  bindingIds: Map<string, string>,
  mapping: Readonly<Record<string, string | null>> | undefined,
  warnings: string[],
): Promise<Map<string, PlannedEntity>> {
  const sources = new Map(snapshot.projects.map(project => [project.ref, project]))
  const entries = snapshot.entities.map(entity => {
    const source = normalizedSourceProject(entity, sources)
    const project = source === undefined ? undefined : resolved.map.get(source.ref)
    const explicit = source !== undefined && mapping !== undefined && Object.hasOwn(mapping, source.ref) ? mapping[source.ref] : undefined
    const binding = bindingOf(entity, source, {
      waiting: source !== undefined && project === undefined,
      ...(project === undefined ? {} : { workspaceId: project.workspaceId }),
      ...(typeof explicit === 'string' ? { requestedWorkspaceId: explicit } : {}),
    })
    return { entity, binding, project }
  })
  const bindings = await findBindings(db, entries.map(entry => entry.binding.sourceKey))
  const occupiedIds = new Set([...existing.keys(), ...Array.from(bindings.values(), binding => binding.entity_id)])
  const entityMap = new Map<string, PlannedEntity>()
  for (const { entity, binding, project } of entries) {
    const known = bindings.get(binding.sourceKey)
    const current = existing.get(entity.id)
    const scope: Scope = entity.scope === 'global' ? { kind: 'global' }
      : { kind: 'project', projectKey: project?.projectId ?? pendingProjectKey(binding.groupId as string) }
    const isWorkspaceProfile = attributeString(entity.attributes, 'profileOwner') === 'workspace'
      && attributeString(entity.attributes, 'chainRole') === 'profile'
    const profileKey = isWorkspaceProfile ? project?.workspaceId : undefined
    const planned: PlannedEntity = {
      source: entity, targetId: known?.entity_id ?? entity.id,
      reused: known !== undefined, remapped: false, scope, binding, knownBinding: known !== undefined,
      attributes: [], baseAttributes: entity.attributes, ...(profileKey === undefined ? {} : { profileKey }),
      ...(typeof known?.workspace_id === 'string' ? { assignedWorkspaceId: known.workspace_id } : {}),
    }
    if (known !== undefined) {
      entityMap.set(entity.id, planned)
      continue
    }
    if (binding.waiting) quarantine(planned)
    const rebound = rewriteAttributes(entity, entity.id, planned.scope, planned.profileKey)
    // 等待项只在同源组、同一 ID 且内容保持一致时复用；普通记忆不能跨隔离边界复用。
    planned.reused = current !== undefined
      && current.waiting_group_id === (binding.waiting ? binding.groupId : null)
      && sameExisting(entity, planned.scope, rebound, current)
    if (!planned.reused && occupiedIds.has(entity.id)) remap(planned, warnings)
    const profile = profileIdentity(entity, planned.profileKey)
    if (profile !== undefined && entity.isCurrent && entity.archivedAt === undefined && !planned.binding.waiting) {
      const occupied = bindingIds.get(profile)
      if (occupied !== undefined && occupied !== planned.targetId) {
        quarantine(planned)
        warnings.push(`画像链 ${entity.id} 的目标已有绑定，已保留在等待区`)
      } else bindingIds.set(profile, planned.targetId)
    }
    entityMap.set(entity.id, planned)
  }
  return entityMap
}

function remap(planned: PlannedEntity, warnings: string[]): void {
  planned.targetId = newId(ID_KIND[planned.source.kind])
  planned.reused = false
  planned.remapped = true
  if (planned.binding.waiting) quarantine(planned)
  warnings.push(`实体 ${planned.source.id} 的 ID 或引用与目标库不同，已保留为新副本`)
}

function propagateRemaps(entityMap: Map<string, PlannedEntity>, warnings: string[], bindingIds: ReadonlyMap<string, string>): void {
  const consumers = new Map<string, Set<PlannedEntity>>()
  for (const [id, planned] of entityMap) {
    for (const target of [planned.source.supersededBy, planned.source.versionOf]) {
      if (target !== undefined && !entityMap.has(target)) {
        throw new TransferError('invalid-snapshot', `实体 ${id} 缺少取代或状态历史的关联实体`)
      }
    }
    if (!planned.reused || planned.knownBinding) continue
    const refs = [planned.source.supersededBy, planned.source.versionOf]
    for (const attr of planned.baseAttributes) {
      if (attr.name === 'group' && Array.isArray(attr.value)) {
        refs.push(...attr.value.filter((value): value is string => typeof value === 'string'))
      }
      refs.push(...portableDynamicRefIds(attr))
    }
    for (const ref of refs) {
      if (ref === undefined) continue
      let items = consumers.get(ref)
      if (items === undefined) { items = new Set(); consumers.set(ref, items) }
      items.add(planned)
    }
  }
  const queue = [...entityMap.values()].filter(entity => entity.targetId !== entity.source.id)
  for (let index = 0; index < queue.length; index += 1) {
    for (const dependent of consumers.get(queue[index]?.source.id ?? '') ?? []) {
      if (!dependent.reused) continue
      remap(dependent, warnings)
      const profile = profileIdentity(dependent.source, dependent.profileKey)
      if (profile !== undefined && dependent.source.isCurrent && dependent.source.archivedAt === undefined
        && bindingIds.has(profile) && !dependent.binding.waiting) quarantine(dependent)
      queue.push(dependent)
    }
  }
}

function rewritePlannedEntities(entityMap: Map<string, PlannedEntity>): void {
  const idMap = new Map([...entityMap.entries()].map(([sourceId, planned]) => [sourceId, planned.targetId]))
  for (const planned of entityMap.values()) {
    if (planned.reused) continue
    const rewritten = planned.baseAttributes.map(attribute => {
      if (attribute.name === 'group' && Array.isArray(attribute.value)) {
        return { ...attribute, value: attribute.value.map(member => typeof member === 'string' ? idMap.get(member) ?? member : member) }
      }
      return normalizePortableDynamic(attribute, idMap)
    })
    const targetAttributes = rewriteAttributes({ ...planned.source, attributes: rewritten }, planned.targetId, planned.scope, planned.profileKey)
    const supersededBy = planned.source.supersededBy === undefined ? undefined : idMap.get(planned.source.supersededBy)
    const versionOf = planned.source.versionOf === undefined ? undefined : idMap.get(planned.source.versionOf)
    const contentKey = planned.source.kind === 'memory'
      ? contentHashOf({
          id: planned.targetId,
          kind: 'memory',
          scope: planned.scope,
          origin: planned.source.origin,
          pinned: planned.source.pinned,
          attributes: targetAttributes.map(toAttribute),
        })
      : planned.source.contentKey
    planned.attributes = targetAttributes
    planned.source = { ...planned.source, attributes: targetAttributes, ...(contentKey === null ? {} : { contentKey }),
      ...(supersededBy === undefined ? {} : { supersededBy }), ...(versionOf === undefined ? {} : { versionOf }),
    }
  }
}

function planLinks(
  snapshot: PortableSnapshot,
  entityTarget: ReadonlyMap<string, string>,
  existingLinks: ReadonlyMap<string, ExistingLinkRow>,
): { links: PlannedLink[]; skipped: number } {
  const links: PlannedLink[] = []
  let skipped = 0
  for (const link of snapshot.links) {
    const from = entityTarget.get(link.fromId)
    const to = entityTarget.get(link.toId)
    if (from === undefined || to === undefined) {
      skipped += 1
      continue
    }
    const current = existingLinks.get(link.id)
    const collision = current !== undefined && (current.from_id !== from || current.to_id !== to || current.relation !== link.relation || current.directed !== link.directed)
    links.push({ source: { ...link, fromId: from, toId: to }, targetId: collision ? newId('link') : link.id })
  }
  return { links, skipped }
}

function planChainMembers(snapshot: PortableSnapshot, entityTarget: ReadonlyMap<string, string>): PlannedChainMember[] {
  const chainMembers: PlannedChainMember[] = []
  for (const member of snapshot.chainMembers) {
    const chainId = entityTarget.get(member.chainId)
    const memberId = entityTarget.get(member.memberId)
    if (chainId === undefined || memberId === undefined) continue
    chainMembers.push({ source: member, chainId, memberId })
  }
  return chainMembers
}

async function planEvidence(
  db: TransferDb,
  snapshot: PortableSnapshot,
  entityMap: ReadonlyMap<string, PlannedEntity>,
  entityTarget: ReadonlyMap<string, string>,
): Promise<{ evidence: PlannedEvidence[]; skipped: number }> {
  const entityIds = [...new Set([...entityMap.values()].map(entity => entity.targetId))]
  const existingKeys = await existingEvidenceKeys(db, entityIds)
  const byTarget = new Map([...entityMap.values()].map(planned => [planned.targetId, planned]))
  const evidence: PlannedEvidence[] = []
  const seen = new Set<string>()
  let skipped = 0
  for (const item of snapshot.evidence) {
    const entityId = entityTarget.get(item.entityId)
    if (entityId === undefined) {
      skipped += 1
      continue
    }
    const sourceId = `portable:${item.sourceKeyHash}`
    // 快照来自另一环境：证据只能作为“导入观察”，不能继承 user/verification 的信任。
    const contentHash = byTarget.get(entityId)?.source.contentKey ?? item.contentHash
    const key = `${entityId}|tool|${sourceId}`
    if (existingKeys.has(key) || seen.has(key)) {
      skipped += 1
      continue
    }
    seen.add(key)
    evidence.push({
      source: {
        ...item,
        entityId,
        sourceType: 'tool',
        contentHash,
        verificationStatus: 'unverified',
        subjectKeyHash: createHash('sha256').update(`portable\u0000${entityId}`).digest('hex').slice(0, 24),
      },
      targetId: newId('evidence'),
    })
  }
  return { evidence, skipped }
}

async function planEmbeddings(
  db: TransferDb,
  snapshot: PortableSnapshot,
  entityMap: ReadonlyMap<string, PlannedEntity>,
  entityTarget: ReadonlyMap<string, string>,
): Promise<PlannedEmbedding[]> {
  const entityIds = [...new Set([...entityMap.values()].map(entity => entity.targetId))]
  const existing = await existingEmbeddingIds(db, entityIds)
  const embeddings: PlannedEmbedding[] = []
  for (const item of snapshot.embeddings) {
    const entityId = entityTarget.get(item.entityId)
    if (entityId === undefined || existing.has(entityId)) continue
    const planned = entityMap.get(item.entityId)
    if (planned === undefined || planned.baseAttributes.some(attr => attr.valueKind === 'dynamic'
      || (typeof attr.value === 'object' && attr.value !== null && Object.hasOwn(attr.value, '$dynamic')))) continue
    embeddings.push({ source: { ...item, entityId }, entityId })
  }
  return embeddings
}

function planDependencies(
  snapshot: PortableSnapshot,
  entityTarget: ReadonlyMap<string, string>,
  entities: readonly PlannedEntity[],
): PlannedDependency[] {
  const dependencies: PlannedDependency[] = []
  const entityIds = new Set(entityTarget.values())
  for (const item of snapshot.dependencies) {
    // 引用由生效的表达式重新派生，已暂停的脚本和缺失引用不产生调度边。
    if (item.origin !== 'link' && item.origin !== 'nest') continue
    const sourceEntityId = entityTarget.get(item.sourceEntityId)
    const targetEntityId = entityTarget.get(item.targetEntityId)
    if (sourceEntityId === undefined || targetEntityId === undefined) continue
    dependencies.push({ source: { ...item, sourceEntityId, targetEntityId }, sourceEntityId, targetEntityId })
  }
  for (const planned of entities) {
    if (planned.reused || planned.source.archivedAt !== undefined || planned.source.kind === 'state_version') continue
    for (const ref of deriveReferences(planned.attributes.map(toAttribute))) {
      if (!entityIds.has(ref.targetEntityId)) continue
      dependencies.push({
        sourceEntityId: planned.targetId, targetEntityId: ref.targetEntityId,
        source: {
          sourceEntityId: planned.targetId, sourceAttrName: ref.sourceAttrName, sourceOrdinal: ref.sourceOrdinal,
          targetEntityId: ref.targetEntityId, targetAttrName: ref.targetAttrName ?? '', origin: 'reference',
          relation: '', createdAt: planned.source.updatedAt,
        },
      })
    }
  }
  return dependencies
}

function buildCounts(input: {
  readonly snapshot: PortableSnapshot
  readonly entityMap: ReadonlyMap<string, PlannedEntity>
  readonly links: readonly PlannedLink[]
  readonly chainMembers: readonly PlannedChainMember[]
  readonly evidence: readonly PlannedEvidence[]
  readonly embeddings: readonly PlannedEmbedding[]
  readonly skippedLinks: number
  readonly skippedEvidence: number
}): ImportCounts {
  const finalEntities = [...input.entityMap.values()]
  const newEntities = finalEntities.filter(entity => !entity.reused)
  return {
    entities: newEntities.length,
    attributes: newEntities.reduce((sum, entity) => sum + entity.attributes.length, 0),
    links: input.links.length,
    chainMembers: input.chainMembers.length,
    evidence: input.evidence.length,
    embeddings: input.embeddings.length,
    views: newEntities.length,
    stateBoard: newEntities.filter(isStateBoardState).length,
    reusedEntities: finalEntities.filter(entity => entity.reused).length,
    remappedEntities: finalEntities.filter(entity => entity.remapped).length,
    skippedEntities: input.snapshot.entities.length - finalEntities.length,
    skippedLinks: input.skippedLinks,
    skippedEvidence: input.skippedEvidence,
    queuedEntities: newEntities.filter(entity => entity.binding.waiting).length,
    recoveredEntities: 0,
  }
}

async function buildPlan(
  db: TransferDb,
  snapshot: PortableSnapshot,
  mapping: Readonly<Record<string, string | null>> | undefined,
  target: readonly TargetProject[],
): Promise<Plan> {
  const warnings: string[] = []
  const resolved = resolveProjects(snapshot.projects, target, mapping)
  warnings.push(...resolved.warnings)

  const existing = await existingEntities(db, snapshot.entities.map(entity => entity.id))

  const profileBindings = (await db.query<{ entity_id: string; owner: string; key: string }>(
    `select entity_id, attrs->>'profileOwner' as owner, attrs->>'profileKey' as key
       from omb.entity_view
      where kind='chain' and archived_at is null and is_current
        and attrs->>'chainRole'='profile'`,
  )).rows
  const bindingIds = new Map(profileBindings.map(row => [`${row.owner}|${row.key}`, row.entity_id]))
  const entityMap = await planEntities(db, snapshot, resolved, existing, bindingIds, mapping, warnings)
  propagateRemaps(entityMap, warnings, bindingIds)
  await respectSavedDestinations(db, [...entityMap.values()].filter(item => !item.reused), warnings)
  rewritePlannedEntities(entityMap)

  const entityTarget = new Map([...entityMap.entries()].map(([sourceId, planned]) => [sourceId, planned.targetId]))
  const existingLinks = await existingLinkIds(db, snapshot.links.map(link => link.id))
  const { links, skipped: skippedLinks } = planLinks(snapshot, entityTarget, existingLinks)
  const chainMembers = planChainMembers(snapshot, entityTarget)
  const plannedEvidence = await planEvidence(db, snapshot, entityMap, entityTarget)
  const embeddings = await planEmbeddings(db, snapshot, entityMap, entityTarget)
  const dependencies = planDependencies(snapshot, entityTarget, [...entityMap.values()])
  const counts = buildCounts({
    snapshot,
    entityMap,
    links,
    chainMembers,
    evidence: plannedEvidence.evidence,
    embeddings,
    skippedLinks,
    skippedEvidence: plannedEvidence.skipped,
  })

  return {
    entities: [...entityMap.values()],
    links,
    chainMembers,
    evidence: plannedEvidence.evidence,
    embeddings,
    dependencies,
    counts,
    warnings,
    projects: resolved.previews,
  }
}

function reviewToken(snapshot: PortableSnapshot, plan: Plan | RecoveryPlan, targets: readonly TargetProject[]): string {
  const decisions = 'entities' in plan
    ? plan.entities.map(entity => [entity.source.id, entity.reused ? entity.targetId : entity.remapped ? 'copy' : 'new',
        entity.scope, entity.binding.waiting, entity.binding.workspaceId ?? null, entity.binding.requestedWorkspaceId ?? null,
        entity.assignedWorkspaceId ?? null])
    : plan.candidates.map(({ row, binding }) => [row.id, Number(row.revision), binding.originalProjectKey ?? null,
        binding.requestedWorkspaceId ?? null])
  // 逐行摘要，避免把大型快照再次组装成与上传体等大的字符串。
  const hash = createHash('sha256')
  const append = (value: unknown): void => { hash.update(JSON.stringify(value)).update('\n') }
  append([snapshot.format, snapshot.formatVersion, snapshot.createdAt, plan.projects, plan.counts,
    'sourceWorkspaceId' in plan ? plan.sourceWorkspaceId : null])
  // 目录未变但仓库身份可能已变。只校验涉及的目标，不因无关工作区或最近访问时间变化失效。
  const selected = new Set(plan.projects.map(project => project.matchedWorkspaceId))
  if ('sourceWorkspaceId' in plan) selected.add(plan.sourceWorkspaceId)
  const identities = targets.filter(target => selected.has(target.workspaceId))
    .map(target => [target.workspaceId, target.projectId, target.repositoryId ?? null])
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
  append(identities)
  for (const table of [snapshot.schemaMigrations, snapshot.schemaChecksums, snapshot.projects, snapshot.entities,
    snapshot.links, snapshot.chainMembers, snapshot.evidence, snapshot.embeddings, snapshot.dependencies, decisions]) {
    append(table.length)
    for (const row of table) append(row)
  }
  return hash.digest('hex')
}

function assertReviewed(snapshot: PortableSnapshot, plan: Plan | RecoveryPlan, options: ImportOptions, targets: readonly TargetProject[]): void {
  if (options.targetsCurrent?.() === false
    || (options.expectedPlanToken !== undefined && options.expectedPlanToken !== reviewToken(snapshot, plan, targets))) {
    throw new TransferError('preview-changed', '工作区或待处理的记录已改变，请重新预览再确认')
  }
}

/** 只读预览：不写库、不生成备份。 */
export async function previewPortableImport(
  db: PostgresDb,
  snapshot: PortableSnapshot,
  options: ImportOptions = {},
): Promise<ImportPreview> {
  assertSnapshot(snapshot)
  return db.transaction(async client => {
    await client.query('set transaction isolation level repeatable read read only')
    const live = client as unknown as TransferDb
    const targetSchema = await assertSchema(live, snapshot)
    const target = options.targetProjectRows ?? await targetProjects(live)
    const plan = options.recoverFromWorkspaceId === undefined
      ? await buildPlan(live, snapshot, options.mapping, target)
      : await planRecovery(live, snapshot, target, options.recoverFromWorkspaceId, options.mapping)
    return {
      ok: true,
      formatVersion: snapshot.formatVersion,
      createdAt: snapshot.createdAt,
      sourceSchema: snapshot.schemaMigrations,
      targetSchema,
      projects: plan.projects,
      targetProjects: target,
      counts: plan.counts,
      warnings: plan.warnings,
      mappingRequired: plan.projects.some(project => project.matchedWorkspaceId === undefined),
      planToken: reviewToken(snapshot, plan, target),
    }
  })
}

/** 事务导入；调用方负责在事务前生成备份。任何错误都会回滚。 */
export async function importPortableSnapshot(
  db: PostgresDb,
  snapshot: PortableSnapshot,
  options: ImportOptions = {},
): Promise<ImportResult> {
  assertSnapshot(snapshot)
  const live = db as unknown as TransferDb
  await assertSchema(live, snapshot)
  const target = options.targetProjectRows ?? await targetProjects(live)
  const result = await db.transactionWithin(120_000, async (client: PoolClient) => {
    const tx = client as unknown as TransferDb
    await tx.query("select pg_advisory_xact_lock(hashtext('omb:portable-import'))")
    if (options.recoverFromWorkspaceId !== undefined) {
      const plan = await planRecovery(tx, snapshot, target, options.recoverFromWorkspaceId, options.mapping, true)
      assertReviewed(snapshot, plan, options, target)
      await applyRecovery(client, plan)
      if (options.targetsCurrent?.() === false) throw new TransferError('preview-changed', '工作区发生变化，请重新预览')
      return { plan, counts: plan.counts }
    }
    const plan = await buildPlan(tx, snapshot, options.mapping, target)
    assertReviewed(snapshot, plan, options, target)
    await insertEntities(tx, plan)
    await insertAttributes(tx, plan)
    await insertBindings(tx, plan.entities.filter(entity => !entity.reused).map(entity => ({ entityId: entity.targetId, binding: entity.binding })))
    await insertViewsAndTriggers(tx, plan)
    const links = await insertLinks(tx, plan)
    const chainMembers = await insertChainMembers(tx, plan)
    const evidence = await insertEvidence(tx, plan)
    const embeddings = await insertEmbeddings(tx, plan)
    await insertDependencies(tx, plan)
    await insertStateBoard(tx, plan)
    if (options.targetsCurrent?.() === false) throw new TransferError('preview-changed', '工作区发生变化，请重新预览')
    return {
      plan,
      counts: { ...plan.counts, links, chainMembers, evidence, embeddings },
    }
  })
  return {
    ok: true,
    projects: result.plan.projects,
    counts: result.counts,
    warnings: result.plan.warnings,
  }
}
