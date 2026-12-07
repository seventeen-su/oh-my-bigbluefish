import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { iso } from '../adapters/postgres/db.js'
import type { PostgresDb } from '../adapters/postgres/db.js'
import type { Scope } from '../domain/entity.js'
import type { JsonValue } from '../domain/json.js'
import { newId } from '../domain/ids.js'
import { contentHashOf } from '../adapters/postgres/writer-evidence.js'
import { TransferError } from './errors.js'
import { assertSnapshot } from './validation.js'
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
  type PortableProject,
  type PortableSnapshot,
  type TargetProject,
} from './types.js'

interface IdentityRow {
  workspace_id: string
  project_id: string
  repository_id: string | null
  branch_id: string | null
  project_root: string
  legacy_keys: string[]
  last_seen_at: Date | string
}

/** 只需要 query 的窄面；PostgresDb 与事务客户端都满足这一形状。 */
export interface TransferDb {
  query<T>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>
}

interface ExistingEntityRow {
  id: string
  kind: PortableEntity['kind']
  content_key: string | null
  is_current: boolean
  lifecycle: PortableEntity['lifecycle']
  archived_at: Date | string | null
  title: string | null
  status: string | null
  event_time: Date | string | null
  attrs: Record<string, JsonValue>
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
  readonly scope: Scope
  attributes: readonly PortableAttribute[]
  /** 第一遍按目标 scope 重写后的属性；链成员重映射时从这里重算。 */
  readonly baseAttributes: readonly PortableAttribute[]
  readonly profileKey?: string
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

function hintOf(value: string): string {
  const text = value.trim().replace(/[\\/]+$/u, '')
  return (text.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'project').replace(/\.git$/iu, '').slice(0, 80) || 'project'
}

function normalizedSegments(value: string): string[] {
  return value.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/$/u, '').replace(/\.git$/iu, '')
    .toLowerCase().split('/').filter(Boolean)
}

function pathSuffixHash(value: string): string | undefined {
  const segments = normalizedSegments(value)
  if (segments.length === 0) return undefined
  return createHash('sha256').update(segments.slice(-2).join('/')).digest('hex').slice(0, 16)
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

async function targetProjects(db: TransferDb): Promise<TargetProject[]> {
  const rows = (await db.query<IdentityRow>(
    `select workspace_id, project_id, repository_id, branch_id, project_root, legacy_keys, last_seen_at
       from omb.project_identity
      order by last_seen_at desc, workspace_id asc
      limit 5000`,
  )).rows
  return rows.map(row => ({
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    ...(row.repository_id === null ? {} : { repositoryId: row.repository_id }),
    ...(row.branch_id === null ? {} : { branchId: row.branch_id }),
    rootHint: hintOf(row.project_root),
    legacyKeys: row.legacy_keys,
    ...(pathSuffixHash(row.project_root) === undefined ? {} : { pathSuffixHash: pathSuffixHash(row.project_root) }),
    ...(iso(row.last_seen_at) === undefined ? {} : { lastSeenAt: iso(row.last_seen_at) }),
  }))
}

function autoMatch(project: PortableProject, target: readonly TargetProject[]): TargetProject | undefined {
  if (project.identityKind !== 'legacy-path' && project.identityKind !== 'orphan') {
    const sameProject = target.filter(row => row.projectId === project.projectId)
    if (sameProject.length > 0) return sameProject[0]
  }
  if (project.repositoryId !== undefined) {
    const sameRepo = target.filter(row => row.repositoryId === project.repositoryId)
    if (sameRepo.length > 0) return sameRepo[0]
  }
  if (project.pathSuffixHash !== undefined) {
    const sameSuffix = target.filter(row => row.pathSuffixHash === project.pathSuffixHash)
    if (sameSuffix.length > 0) {
      const sameRoot = sameSuffix.filter(row => row.rootHint.toLowerCase() === project.rootHint.toLowerCase())
      return sameRoot.length === 1 ? sameRoot[0] : sameSuffix[0]
    }
  }
  if (project.legacyKeys !== undefined && project.legacyKeys.length > 0) {
    const keys = new Set(project.legacyKeys)
    const sameLegacy = target.filter(row => (row.legacyKeys ?? []).some(key => keys.has(key)))
    if (sameLegacy.length === 1) return sameLegacy[0]
  }
  const sameHint = target.filter(row => row.rootHint.toLowerCase() === project.rootHint.toLowerCase())
  return sameHint.length === 1 ? sameHint[0] : undefined
}

function resolveProjects(
  projects: readonly PortableProject[],
  target: readonly TargetProject[],
  mapping: Readonly<Record<string, string | null>> | undefined,
): { map: Map<string, TargetProject>; previews: ImportProjectPreview[]; warnings: string[] } {
  const map = new Map<string, TargetProject>()
  const previews: ImportProjectPreview[] = []
  const warnings: string[] = []
  for (const project of projects) {
    const explicit = mapping?.[project.ref]
    let matched: TargetProject | undefined
    if (explicit === null) {
      matched = undefined
    } else if (typeof explicit === 'string') {
      matched = target.find(row => row.workspaceId === explicit)
      if (matched === undefined) warnings.push(`项目 ${project.ref} 指定的目标工作区不存在：${explicit}`)
    } else {
      matched = autoMatch(project, target)
    }
    if (matched !== undefined) map.set(project.ref, matched)
    previews.push({
      ref: project.ref,
      projectId: project.projectId,
      ...(project.repositoryId === undefined ? {} : { repositoryId: project.repositoryId }),
      rootHint: project.rootHint,
      sourceWorkspaceId: project.workspaceId,
      ...(matched === undefined ? {} : { matchedWorkspaceId: matched.workspaceId }),
    })
  }
  return { map, previews, warnings }
}


function rewriteAttributes(
  entity: PortableEntity,
  targetId: string,
  scope: Scope,
  profileKey: string | undefined,
): PortableAttribute[] {
  const scopeValue: JsonValue = scope.kind === 'global' ? { kind: 'global' } : { kind: 'project', projectKey: scope.projectKey }
  return entity.attributes.map(attribute => {
    if (attribute.name === 'id') return { ...attribute, value: targetId }
    if (attribute.name === 'scope') return { ...attribute, value: scopeValue }
    if (attribute.name === 'profileKey' && profileKey !== undefined) return { ...attribute, value: profileKey }
    return attribute
  })
}

const DYNAMIC_REF_KEYS = ['entityId'] as const

function dynamicRefIds(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) dynamicRefIds(item, out)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  for (const key of DYNAMIC_REF_KEYS) {
    if (typeof record[key] === 'string') out.add(record[key])
  }
  const refs = record['refs']
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (typeof ref === 'object' && ref !== null && typeof (ref as Record<string, unknown>)['entityId'] === 'string') {
        out.add((ref as Record<string, unknown>)['entityId'] as string)
      }
    }
  }
  const input = record['input']
  if (typeof input === 'object' && input !== null && typeof (input as Record<string, unknown>)['entityId'] === 'string') {
    out.add((input as Record<string, unknown>)['entityId'] as string)
  }
}

function rewriteDynamicSpec(value: unknown, idMap: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map(item => rewriteDynamicSpec(item, idMap))
  if (typeof value !== 'object' || value === null) return value
  const record = { ...(value as Record<string, unknown>) }
  if (typeof record['entityId'] === 'string') record['entityId'] = idMap.get(record['entityId']) ?? record['entityId']
  if (Array.isArray(record['refs'])) {
    record['refs'] = record['refs'].map(ref => {
      if (typeof ref !== 'object' || ref === null) return ref
      const item = { ...(ref as Record<string, unknown>) }
      if (typeof item['entityId'] === 'string') item['entityId'] = idMap.get(item['entityId']) ?? item['entityId']
      return item
    })
  }
  if (typeof record['input'] === 'object' && record['input'] !== null) {
    const input = { ...(record['input'] as Record<string, unknown>) }
    if (typeof input['entityId'] === 'string') input['entityId'] = idMap.get(input['entityId']) ?? input['entityId']
    record['input'] = input
  }
  if (record['kind'] === 'code' && typeof record['source'] === 'string') {
    let source = record['source']
    for (const [from, to] of idMap) {
      if (from === to) continue
      source = source.split(JSON.stringify(from)).join(JSON.stringify(to))
      source = source.split(`'${from}'`).join(`'${to}'`)
    }
    record['source'] = source
  }
  return record
}

function dynamicRefsNeedRemap(planned: PlannedEntity, entityMap: ReadonlyMap<string, PlannedEntity>): boolean {
  const ids = new Set<string>()
  for (const attribute of planned.baseAttributes) {
    if (attribute.valueKind === 'dynamic') dynamicRefIds(attribute.expr, ids)
  }
  for (const id of ids) {
    const target = entityMap.get(id)
    if (target !== undefined && target.targetId !== id) return true
  }
  return false
}

async function existingEntities(db: TransferDb, ids: readonly string[]): Promise<Map<string, ExistingEntityRow>> {
  const map = new Map<string, ExistingEntityRow>()
  for (const part of chunks(ids)) {
    const rows = (await db.query<ExistingEntityRow>(
      'select e.id, e.kind, e.content_key, e.is_current, e.lifecycle, e.archived_at, v.title, v.status, v.event_time, v.attrs from omb.entity e join omb.entity_view v on v.entity_id = e.id where e.id = any($1::text[])',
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
    for (const row of rows) set.add(`${row.entity_id}|${row.source_type}|${row.source_id}|${row.content_hash}`)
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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** 非 memory 没有 content_key；用 view 的标题/状态/时间、非必填属性和生命周期判断是否真是同一内容。 */
function sameNonMemoryContent(entity: PortableEntity, current: ExistingEntityRow): boolean {
  if (current.is_current !== entity.isCurrent || current.lifecycle !== entity.lifecycle) return false
  if (iso(current.archived_at) !== entity.archivedAt) return false
  const source: Record<string, unknown> = {}
  for (const attribute of entity.attributes) {
    if (attribute.isRequired || attribute.name === 'id' || attribute.name === 'scope') continue
    const value = attribute.valueKind === 'static' ? attribute.value : attribute.cachedValue
    if (value !== undefined) source[attribute.name] = value
  }
  const target: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(current.attrs)) {
    if (key === 'id' || key === 'scope') continue
    target[key] = value
  }
  if (canonicalJson(source) !== canonicalJson(target)) return false
  const sourceTitle = attributeString(entity.attributes, 'title') ?? null
  if (sourceTitle !== current.title) return false
  const sourceStatus = attributeString(entity.attributes, 'status') ?? null
  if (sourceStatus !== current.status) return false
  const sourceTime = attributeString(entity.attributes, 'time')
  const targetTime = iso(current.event_time)
  if (sourceTime === undefined ? targetTime !== undefined : Date.parse(sourceTime) !== Date.parse(targetTime ?? '')) return false
  return true
}

function planEntities(
  snapshot: PortableSnapshot,
  resolved: ReturnType<typeof resolveProjects>,
  existing: ReadonlyMap<string, ExistingEntityRow>,
  warnings: string[],
): Map<string, PlannedEntity> {
  const entityMap = new Map<string, PlannedEntity>()
  for (const entity of snapshot.entities) {
    const project = entity.projectRef === undefined ? undefined : resolved.map.get(entity.projectRef)
    if (entity.scope === 'project' && project === undefined) continue
    const scope: Scope = entity.scope === 'global'
      ? { kind: 'global' }
      : { kind: 'project', projectKey: project?.projectId as string }
    const profile = entity.profileRef === undefined ? undefined : resolved.map.get(entity.profileRef)
    let profileKey: string | undefined
    if (entity.kind === 'chain' && entity.profileRef !== undefined) {
      if (profile === undefined) {
        warnings.push(`画像链 ${entity.id} 的绑定工作区未匹配，已跳过`)
        continue
      }
      profileKey = profile.workspaceId
    }
    const current = existing.get(entity.id)
    const baseAttributes = rewriteAttributes(entity, entity.id, scope, profileKey)
    const baseKey = entity.kind === 'memory'
      ? contentHashOf({
          id: entity.id,
          kind: 'memory',
          scope,
          origin: entity.origin,
          pinned: entity.pinned,
          attributes: baseAttributes.map(toAttribute),
        })
      : entity.contentKey ?? null
    const sameContent = current !== undefined
      && current.kind === entity.kind
      && (entity.kind === 'memory'
        ? current.content_key === baseKey
        : sameNonMemoryContent({ ...entity, attributes: baseAttributes }, current))
    const reused = sameContent
    const remapped = current !== undefined && !sameContent
    const targetId = remapped ? newId(ID_KIND[entity.kind]) : entity.id
    if (remapped) warnings.push(`实体 ${entity.id} 与目标库同 ID 内容不同，已导入为新副本`)
    entityMap.set(entity.id, {
      source: entity,
      targetId,
      reused,
      remapped,
      scope,
      attributes: reused ? [] : baseAttributes,
      baseAttributes,
      ...(profileKey === undefined ? {} : { profileKey }),
    })
  }
  return entityMap
}

function dropConflictingProfiles(
  entityMap: Map<string, PlannedEntity>,
  bindingIds: ReadonlyMap<string, string>,
  warnings: string[],
): boolean {
  let changed = false
  for (const [sourceId, planned] of [...entityMap.entries()]) {
    if (planned.reused || planned.source.kind !== 'chain') continue
    const owner = attributeString(planned.source.attributes, 'profileOwner')
    const key = attributeString(planned.source.attributes, 'profileKey')
    if (owner === undefined || key === undefined) continue
    const existingId = bindingIds.get(`${owner}|${key}`)
    if (existingId !== undefined && existingId !== planned.targetId) {
      entityMap.delete(sourceId)
      warnings.push(`目标库已有 ${owner}/${key} 画像链，跳过 ${sourceId}`)
      changed = true
    }
  }
  return changed
}

function resolveLifecycleRefs(
  entityMap: Map<string, PlannedEntity>,
  existing: ReadonlyMap<string, ExistingEntityRow>,
  warnings: string[],
): boolean {
  let changed = false
  const byTarget = new Map([...entityMap.values()].map(planned => [planned.targetId, planned]))
  const liveTargets = new Set(byTarget.keys())
  const resolveRef = (ref: string): string | undefined => {
    const direct = entityMap.get(ref)?.targetId
    if (direct !== undefined) return direct
    const target = byTarget.get(ref)
    if (target !== undefined && liveTargets.has(target.targetId)) return target.targetId
    return existing.has(ref) ? ref : undefined
  }
  for (const [sourceId, planned] of [...entityMap.entries()]) {
    const source = planned.source
    if (source.supersededBy !== undefined) {
      const targetSuperseded = resolveRef(source.supersededBy)
      if (targetSuperseded === undefined) {
        entityMap.delete(sourceId)
        liveTargets.delete(planned.targetId)
        warnings.push(`取代关系目标缺失，跳过 ${sourceId}`)
        changed = true
        continue
      }
      if (targetSuperseded !== source.supersededBy) {
        planned.source = { ...source, supersededBy: targetSuperseded }
        changed = true
      }
    }
    const current = planned.source
    if (current.versionOf !== undefined) {
      const targetParent = resolveRef(current.versionOf)
      if (targetParent === undefined) {
        entityMap.delete(sourceId)
        liveTargets.delete(planned.targetId)
        warnings.push(`状态历史父实体缺失，跳过 ${sourceId}`)
        changed = true
        continue
      }
      if (targetParent !== current.versionOf) {
        planned.source = { ...current, versionOf: targetParent }
        changed = true
      }
    }
  }
  return changed
}

function remapReusedGroups(entityMap: Map<string, PlannedEntity>): boolean {
  let changed = false
  for (const planned of entityMap.values()) {
    if (!planned.reused) continue
    const needsGroupRemap = planned.baseAttributes.some(attribute =>
      attribute.name === 'group'
      && Array.isArray(attribute.value)
      && attribute.value.some(member => {
        if (typeof member !== 'string') return true
        const target = entityMap.get(member)
        return target === undefined || target.targetId !== member || !target.reused
      }),
    )
    if (!needsGroupRemap && !dynamicRefsNeedRemap(planned, entityMap)) continue
    planned.reused = false
    planned.remapped = true
    planned.targetId = newId(ID_KIND[planned.source.kind])
    planned.attributes = planned.baseAttributes
    changed = true
  }
  return changed
}

function normalizePlan(
  entityMap: Map<string, PlannedEntity>,
  existing: ReadonlyMap<string, ExistingEntityRow>,
  bindingIds: ReadonlyMap<string, string>,
  warnings: string[],
): void {
  for (let pass = 0; pass < Math.min(entityMap.size + 2, 16); pass += 1) {
    const groupChanged = remapReusedGroups(entityMap)
    const profileChanged = dropConflictingProfiles(entityMap, bindingIds, warnings)
    const lifecycleChanged = resolveLifecycleRefs(entityMap, existing, warnings)
    if (!groupChanged && !profileChanged && !lifecycleChanged) break
  }
}

function rewritePlannedEntities(entityMap: Map<string, PlannedEntity>): void {
  const idMap = new Map([...entityMap.entries()].map(([sourceId, planned]) => [sourceId, planned.targetId]))
  for (const planned of entityMap.values()) {
    if (planned.reused) continue
    const rewritten = planned.baseAttributes.map(attribute => {
      let next = attribute
      if (attribute.name === 'group' && Array.isArray(attribute.value)) {
        const members = attribute.value
          .map(member => typeof member === 'string' ? idMap.get(member) : undefined)
          .filter((member): member is string => member !== undefined)
        next = { ...next, value: members }
      }
      if (next.valueKind === 'dynamic' && next.expr !== undefined) {
        next = { ...next, expr: rewriteDynamicSpec(next.expr, idMap) as JsonValue }
      }
      return next
    })
    const targetAttributes = rewriteAttributes({ ...planned.source, attributes: rewritten }, planned.targetId, planned.scope, planned.profileKey)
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
    planned.source = { ...planned.source, attributes: targetAttributes, ...(contentKey === null ? {} : { contentKey }) }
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
    const key = `${entityId}|tool|${sourceId}|${contentHash}`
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
    embeddings.push({ source: { ...item, entityId }, entityId })
  }
  return embeddings
}

function planDependencies(snapshot: PortableSnapshot, entityTarget: ReadonlyMap<string, string>): PlannedDependency[] {
  const dependencies: PlannedDependency[] = []
  for (const item of snapshot.dependencies) {
    const sourceEntityId = entityTarget.get(item.sourceEntityId)
    const targetEntityId = entityTarget.get(item.targetEntityId)
    if (sourceEntityId === undefined || targetEntityId === undefined) continue
    dependencies.push({ source: { ...item, sourceEntityId, targetEntityId }, sourceEntityId, targetEntityId })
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
  }
}

async function buildPlan(
  db: TransferDb,
  snapshot: PortableSnapshot,
  mapping: Readonly<Record<string, string | null>> | undefined,
  target: readonly TargetProject[],
): Promise<Plan> {
  assertSnapshot(snapshot)
  const warnings: string[] = []
  const resolved = resolveProjects(snapshot.projects, target, mapping)
  warnings.push(...resolved.warnings)

  const existing = await existingEntities(db, snapshot.entities.map(entity => entity.id))
  const entityMap = planEntities(snapshot, resolved, existing, warnings)

  const profileBindings = (await db.query<{ entity_id: string; owner: string; key: string }>(
    `select entity_id, attrs->>'profileOwner' as owner, attrs->>'profileKey' as key
       from omb.entity_view
      where kind='chain' and archived_at is null and is_current and lifecycle='active'
        and attrs->>'chainRole'='profile'`,
  )).rows
  const bindingIds = new Map(profileBindings.map(row => [`${row.owner}|${row.key}`, row.entity_id]))
  normalizePlan(entityMap, existing, bindingIds, warnings)
  rewritePlannedEntities(entityMap)

  const entityTarget = new Map([...entityMap.entries()].map(([sourceId, planned]) => [sourceId, planned.targetId]))
  const existingLinks = await existingLinkIds(db, snapshot.links.map(link => link.id))
  const { links, skipped: skippedLinks } = planLinks(snapshot, entityTarget, existingLinks)
  const chainMembers = planChainMembers(snapshot, entityTarget)
  const plannedEvidence = await planEvidence(db, snapshot, entityMap, entityTarget)
  const embeddings = await planEmbeddings(db, snapshot, entityMap, entityTarget)
  const dependencies = planDependencies(snapshot, entityTarget)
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

/** 只读预览：不写库、不生成备份。 */
export async function previewPortableImport(
  db: PostgresDb,
  snapshot: PortableSnapshot,
  options: ImportOptions = {},
): Promise<ImportPreview> {
  assertSnapshot(snapshot)
  const live = db as unknown as TransferDb
  const targetSchema = await assertSchema(live, snapshot)
  const target = options.targetProjectRows ?? await targetProjects(live)
  const plan = await buildPlan(live, snapshot, options.mapping, target)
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
  }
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
    const plan = await buildPlan(tx, snapshot, options.mapping, target)
    await insertEntities(tx, plan)
    await insertAttributes(tx, plan)
    await insertViewsAndTriggers(tx, plan)
    const links = await insertLinks(tx, plan)
    const chainMembers = await insertChainMembers(tx, plan)
    const evidence = await insertEvidence(tx, plan)
    const embeddings = await insertEmbeddings(tx, plan)
    await insertDependencies(tx, plan)
    await insertStateBoard(tx, plan)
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



