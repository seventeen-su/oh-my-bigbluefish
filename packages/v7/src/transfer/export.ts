import { createHash } from 'node:crypto'
import type { PostgresDb } from '../adapters/postgres/db.js'
import { iso } from '../adapters/postgres/db.js'
import type { JsonValue } from '../domain/json.js'
import { PENDING_PROJECT_PREFIX, portablePathId, projectGroupId, safeSourceProject } from './projects.js'
import {
  PORTABLE_FORMAT,
  PORTABLE_FORMAT_VERSION,
  type PortableAttribute,
  type PortableEntity,
  type PortableIdentityKind,
  type PortableProject,
  type PortableSnapshot,
} from './types.js'

interface ExportDb {
  query<T>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>
}

interface IdentityRow {
  workspace_id: string
  project_id: string
  repository_id: string | null
  branch_id: string | null
  project_root: string
  legacy_keys: string[]
  last_seen_at: Date | string
}

interface EntityExportRow {
  id: string
  kind: PortableEntity['kind']
  revision: string | number
  origin: string
  confidence: number | null
  pinned: boolean
  salience: number
  access_count: number
  adoption_count: number
  last_accessed_at: Date | string | null
  archived_at: Date | string | null
  archive_reason: string | null
  is_current: boolean
  created_at: Date | string
  updated_at: Date | string
  content_key: string | null
  lifecycle: PortableEntity['lifecycle']
  superseded_by: string | null
  superseded_at: Date | string | null
  supersede_reason: string | null
  retracted_at: Date | string | null
  retracted_reason: string | null
  valid_from: Date | string | null
  valid_to: Date | string | null
  version_of: string | null
  scope: 'global' | 'project'
  project_key: string
  waiting_project: PortableProject | null
}

interface AttributeExportRow {
  entity_id: string
  name: string
  ordinal: number
  value_kind: 'static' | 'dynamic'
  value: unknown
  expr: unknown
  cached_value: unknown
  has_cached_value: boolean
  cached_at: Date | string | null
  stale_after_ms: number | null
  last_error: string | null
  is_required: boolean
  confidence: number | null
  source: string
}

interface LinkExportRow {
  id: string
  from_id: string
  to_id: string
  relation: string
  directed: boolean
  strength: number
  source: string
  origin: string
  created_at: Date | string
  updated_at: Date | string
  archived_at: Date | string | null
}

interface ChainMemberExportRow {
  chain_id: string
  member_id: string
  position: number
  added_at: Date | string
}

interface EvidenceExportRow {
  id: string
  entity_id: string
  source_type: string
  source_id: string
  observed_at: Date | string
  content_hash: string
  confidence: number
  verification_status: string
  subject_key: string
}

interface EmbeddingExportRow {
  entity_id: string
  model: string
  dims: number
  vector: string
  updated_at: Date | string
}

interface DependencyExportRow {
  source_entity_id: string
  source_attr_name: string
  source_ordinal: number
  target_entity_id: string
  target_attr_name: string
  origin: string
  relation: string
  created_at: Date | string
}

interface ProjectIndex {
  readonly projects: PortableProject[]
  readonly byIdentity: Map<string, string>
  readonly byWorkspace: Map<string, string>
  readonly byWaitingGroup: Map<string, string>
}

const MAX_HINT = 80
const LEGACY_KEY_LIMIT = 16

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24)
}

function identityKindOf(projectId: string): PortableIdentityKind {
  if (isPathLike(projectId)) return 'legacy-path'
  if (projectId.startsWith('git-remote:')) return 'git-remote'
  if (projectId.startsWith('git-common:')) return 'git-common'
  return 'workspace'
}

function normalizedPathSegments(value: string): string[] {
  return value
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/$/u, '')
    .replace(/\.git$/iu, '')
    .toLowerCase()
    .split('/')
    .filter(Boolean)
}

function pathSuffixHash(value: string): string | undefined {
  const segments = normalizedPathSegments(value)
  if (segments.length === 0) return undefined
  return hash(segments.slice(-2).join('/')).slice(0, 16)
}

function isPathLike(value: string): boolean {
  const text = value.trim()
  return /^[a-z]:[\\/]/iu.test(text)
    || /^\\\\/u.test(text)
    || /^\//u.test(text)
    || /^\.\.?[\\/]/u.test(text)
    || /\\/u.test(text)
}

function hintOf(value: string): string {
  const text = value.trim().replace(/[\\/]+$/u, '')
  const base = text.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'project'
  return base.replace(/\.git$/iu, '').slice(0, MAX_HINT) || 'project'
}

function safeLegacyKeys(keys: readonly string[]): string[] {
  return [...new Set(keys.map(key => key.trim()).filter(key => key.length > 0 && !isPathLike(key)))]
    .sort()
    .slice(0, LEGACY_KEY_LIMIT)
}

function attributesOf(entityId: string, rows: ReadonlyMap<string, readonly AttributeExportRow[]>): PortableAttribute[] {
  return (rows.get(entityId) ?? []).map(row => ({
    name: row.name,
    ordinal: row.ordinal,
    valueKind: row.value_kind,
    ...(row.value_kind === 'static' || row.value !== null ? { value: row.value as JsonValue } : {}),
    ...(row.value_kind === 'dynamic' ? { expr: row.expr as JsonValue } : {}),
    ...(row.has_cached_value ? { cachedValue: row.cached_value as JsonValue } : {}),
    ...(iso(row.cached_at) !== undefined ? { cachedAt: iso(row.cached_at) } : {}),
    ...(row.stale_after_ms !== null ? { staleAfterMs: row.stale_after_ms } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    isRequired: row.is_required,
    ...(row.confidence !== null ? { confidence: row.confidence } : {}),
    source: row.source,
  }))
}

function staticString(attributes: readonly PortableAttribute[], name: string): string | undefined {
  const attribute = attributes.find(item => item.name === name)
  if (attribute === undefined || attribute.valueKind !== 'static') return undefined
  return typeof attribute.value === 'string' && attribute.value.trim().length > 0 ? attribute.value.trim() : undefined
}

function buildProjectIndex(identities: readonly IdentityRow[], projectKeys: readonly string[], entityAttributes: ReadonlyMap<string, readonly AttributeExportRow[]>, entities: readonly EntityExportRow[]): ProjectIndex {
  const projects: PortableProject[] = []
  const byIdentity = new Map<string, string>()
  const byWorkspace = new Map<string, string>()
  const byWaitingGroup = new Map<string, string>()
  for (const [index, row] of identities.entries()) {
    const ref = `p${index}`
    const legacyKeys = safeLegacyKeys(row.legacy_keys)
    const pathKind = isPathLike(row.project_id)
    const project: PortableProject = {
      ref,
      identityKind: identityKindOf(row.project_id),
      projectId: pathKind ? `path:${hash(row.project_id).slice(0, 16)}` : row.project_id,
      ...(row.repository_id === null ? {} : { repositoryId: row.repository_id }),
      ...(row.branch_id === null ? {} : { branchId: row.branch_id }),
      workspaceId: row.workspace_id,
      rootHint: hintOf(row.project_root),
      ...(pathKind ? { pathSuffixHash: pathSuffixHash(row.project_root) } : {}),
      ...(legacyKeys.length === 0 ? {} : { legacyKeys }),
    }
    projects.push(project)
    byWorkspace.set(project.workspaceId, ref)
    byIdentity.set(row.project_id, ref)
    for (const key of legacyKeys) {
      if (!byIdentity.has(key)) byIdentity.set(key, ref)
    }
  }
  let orphan = 0
  for (const key of [...projectKeys].sort()) {
    if (key.length === 0 || key.startsWith(PENDING_PROJECT_PREFIX) || byIdentity.has(key)) continue
    const ref = `o${orphan++}`
    byIdentity.set(key, ref)
    projects.push({
      ref,
      identityKind: key.startsWith('git-remote:') || key.startsWith('git-remote-hash:') ? 'git-remote' : 'orphan',
      projectId: key.startsWith('git-remote:') || key.startsWith('git-remote-hash:') ? key : portablePathId(key),
      workspaceId: `orphan:${hash(key)}`,
      rootHint: hintOf(key),
      pathSuffixHash: pathSuffixHash(key),
    })
  }
  // 画像链的 profileKey 可能是 workspaceId，而不是 projectId；用属性行补一层绑定。
  for (const entity of entities) {
    if (entity.kind !== 'chain') continue
    const attributes = attributesOf(entity.id, entityAttributes)
    if (staticString(attributes, 'chainRole') !== 'profile') continue
    if (staticString(attributes, 'profileOwner') !== 'workspace') continue
    const key = staticString(attributes, 'profileKey')
    const projectRef = byIdentity.get(entity.project_key)
    if (key !== undefined && projectRef !== undefined && !byWorkspace.has(key)) {
      byWorkspace.set(key, projectRef)
    }
  }
  const identityRefs = new Map(projects.map(project => [projectGroupId(project), project.ref]))
  for (const entity of entities) {
    if (entity.waiting_project === null) continue
    const source = safeSourceProject(entity.waiting_project)
    const id = projectGroupId(source)
    if (byWaitingGroup.has(id)) continue
    const existing = identityRefs.get(id)
    const ref = existing ?? `w${byWaitingGroup.size}`
    if (existing === undefined) projects.push({ ...source, ref })
    byWaitingGroup.set(id, ref)
  }
  return { projects, byIdentity, byWorkspace, byWaitingGroup }
}

/** 一次导出读取到的实体、属性与项目索引；同一 REPEATABLE READ 事务内使用。 */
interface ExportCatalog {
  readonly identities: IdentityRow[]
  readonly entities: EntityExportRow[]
  readonly attributesByEntity: ReadonlyMap<string, readonly AttributeExportRow[]>
  readonly projectIndex: ProjectIndex
  readonly entityIds: ReadonlySet<string>
}

async function readExportCatalog(db: ExportDb): Promise<ExportCatalog> {
  const identities = (await db.query<IdentityRow>(
    `select workspace_id, project_id, repository_id, branch_id, project_root, legacy_keys, last_seen_at
       from omb.project_identity
      order by workspace_id asc`,
  )).rows
  const entities = (await db.query<EntityExportRow>(
    `select e.id, e.kind, e.revision, e.origin, e.confidence, e.pinned, e.salience,
            e.access_count, e.adoption_count, e.last_accessed_at, e.archived_at, e.archive_reason,
            e.is_current, e.created_at, e.updated_at, e.content_key, e.lifecycle,
            e.superseded_by, e.superseded_at, e.supersede_reason, e.retracted_at, e.retracted_reason,
            e.valid_from, e.valid_to, e.version_of,
            v.scope, v.project_key, g.source_project as waiting_project
       from omb.entity e
       join omb.entity_view v on v.entity_id = e.id
        left join omb.transfer_binding b on b.entity_id = e.id and b.assigned_at is null
        left join omb.transfer_group g on g.id = b.group_id
      order by e.created_at asc, e.id asc`,
  )).rows
  const attributeRows = (await db.query<AttributeExportRow>(
    `select entity_id, name, ordinal, value_kind, value, expr, cached_value, cached_value is not null as has_cached_value, cached_at,
            stale_after_ms, last_error, is_required, confidence, source
       from omb.attribute
      order by entity_id asc, ordinal asc, name asc`,
  )).rows
  const attributesByEntity = new Map<string, AttributeExportRow[]>()
  for (const row of attributeRows) {
    const list = attributesByEntity.get(row.entity_id)
    if (list === undefined) attributesByEntity.set(row.entity_id, [row])
    else list.push(row)
  }
  const projectKeys = [...new Set(entities.filter(entity => entity.scope === 'project').map(entity => entity.project_key))]
  const projectIndex = buildProjectIndex(identities, projectKeys, attributesByEntity, entities)
  return { identities, entities, attributesByEntity, projectIndex, entityIds: new Set(entities.map(entity => entity.id)) }
}

function portableEntityOf(
  entity: EntityExportRow,
  attributes: readonly PortableAttribute[],
  projectIndex: ProjectIndex,
  projectByRef: ReadonlyMap<string, PortableProject>,
): PortableEntity {
  const pending = entity.waiting_project !== null
  const projectRef = pending ? projectIndex.byWaitingGroup.get(projectGroupId(safeSourceProject(entity.waiting_project as PortableProject)))
    : entity.scope === 'project' ? projectIndex.byIdentity.get(entity.project_key) : undefined
  const profileKey = staticString(attributes, 'profileKey')
  const isWorkspaceProfile = staticString(attributes, 'chainRole') === 'profile'
    && staticString(attributes, 'profileOwner') === 'workspace'
  const profileRef = isWorkspaceProfile && profileKey !== undefined
    ? pending ? projectRef : projectIndex.byWorkspace.get(profileKey) ?? projectRef
    : undefined
  const project = projectRef === undefined ? undefined : projectByRef.get(projectRef)
  const profile = profileRef === undefined ? undefined : projectByRef.get(profileRef)
  const portableAttributes = attributes.map(attribute => {
    if (attribute.name === 'scope' && project !== undefined) {
      return { ...attribute, value: { kind: 'project', projectKey: project.projectId } }
    }
    if (attribute.name === 'profileKey' && profile !== undefined) return { ...attribute, value: profile.workspaceId }
    return attribute
  })
  return {
    id: entity.id,
    kind: entity.kind,
    revision: Number(entity.revision),
    origin: entity.origin,
    ...(entity.confidence === null ? {} : { confidence: entity.confidence }),
    pinned: entity.pinned,
    salience: entity.salience,
    accessCount: 0,
    adoptionCount: 0,
    ...(iso(entity.archived_at) === undefined ? {} : { archivedAt: iso(entity.archived_at) }),
    ...(entity.archive_reason === null ? {} : { archiveReason: entity.archive_reason }),
    lifecycle: entity.lifecycle,
    ...(entity.superseded_by === null ? {} : { supersededBy: entity.superseded_by }),
    ...(iso(entity.superseded_at) === undefined ? {} : { supersededAt: iso(entity.superseded_at) }),
    ...(entity.supersede_reason === null ? {} : { supersedeReason: entity.supersede_reason }),
    ...(iso(entity.retracted_at) === undefined ? {} : { retractedAt: iso(entity.retracted_at) }),
    ...(entity.retracted_reason === null ? {} : { retractedReason: entity.retracted_reason }),
    ...(iso(entity.valid_from) === undefined ? {} : { validFrom: iso(entity.valid_from) }),
    ...(iso(entity.valid_to) === undefined ? {} : { validTo: iso(entity.valid_to) }),
    ...(entity.version_of === null ? {} : { versionOf: entity.version_of }),
    isCurrent: entity.is_current,
    createdAt: iso(entity.created_at) as string,
    updatedAt: iso(entity.updated_at) as string,
    ...(entity.content_key === null ? {} : { contentKey: entity.content_key }),
    scope: entity.scope,
    ...(projectRef === undefined ? {} : { projectRef }),
    ...(profileRef === undefined ? {} : { profileRef }),
    attributes: portableAttributes,
  }
}

async function readGraph(db: ExportDb, entityIds: ReadonlySet<string>): Promise<Pick<PortableSnapshot, 'links' | 'chainMembers' | 'evidence'>> {
  const links = (await db.query<LinkExportRow>(
    `select id, from_id, to_id, relation, directed, strength, source, origin, created_at, updated_at, archived_at
       from omb.link
      order by created_at asc, id asc`,
  )).rows.filter(row => entityIds.has(row.from_id) && entityIds.has(row.to_id))
  const chainMembers = (await db.query<ChainMemberExportRow>(
    `select chain_id, member_id, position, added_at from omb.chain_member
      order by chain_id asc, position asc, member_id asc`,
  )).rows.filter(row => entityIds.has(row.chain_id) && entityIds.has(row.member_id))
  const evidence = (await db.query<EvidenceExportRow>(
    `select id, entity_id, source_type, source_id, observed_at, content_hash, confidence,
            verification_status, subject_key
       from omb.evidence
      order by observed_at asc, id asc`,
  )).rows.filter(row => entityIds.has(row.entity_id)).map(row => ({
    id: row.id,
    entityId: row.entity_id,
    sourceType: row.source_type,
    sourceKeyHash: hash(row.source_id),
    observedAt: iso(row.observed_at) as string,
    contentHash: row.content_hash,
    confidence: row.confidence,
    verificationStatus: row.verification_status,
    subjectKeyHash: row.subject_key.length === 0 ? '' : hash(row.subject_key),
  }))
  return {
    links: links.map(row => ({
      id: row.id,
      fromId: row.from_id,
      toId: row.to_id,
      relation: row.relation,
      directed: row.directed,
      strength: row.strength,
      source: row.source,
      origin: row.origin,
      createdAt: iso(row.created_at) as string,
      updatedAt: iso(row.updated_at) as string,
      ...(iso(row.archived_at) === undefined ? {} : { archivedAt: iso(row.archived_at) }),
    })),
    chainMembers: chainMembers.map(row => ({
      chainId: row.chain_id,
      memberId: row.member_id,
      position: row.position,
      addedAt: iso(row.added_at) as string,
    })),
    evidence,
  }
}

async function readVectorsAndSchema(db: ExportDb, entityIds: ReadonlySet<string>): Promise<Pick<PortableSnapshot, 'embeddings' | 'dependencies' | 'schemaMigrations' | 'schemaChecksums'>> {
  const embeddings = (await db.query<EmbeddingExportRow>(
    `select entity_id, model, dims, embedding::text as vector, updated_at from omb.embedding
      order by entity_id asc`,
  )).rows.filter(row => entityIds.has(row.entity_id)).map(row => ({
    entityId: row.entity_id,
    model: row.model,
    dims: row.dims,
    vector: JSON.parse(row.vector) as number[],
    updatedAt: iso(row.updated_at) as string,
  }))
  const dependencies = (await db.query<DependencyExportRow>(
    `select source_entity_id, source_attr_name, source_ordinal, target_entity_id,
            target_attr_name, origin, relation, created_at
       from omb.dynamic_dependency
      order by source_entity_id asc, source_ordinal asc, target_entity_id asc`,
  )).rows.filter(row => entityIds.has(row.source_entity_id) && entityIds.has(row.target_entity_id))
    .map(row => ({
      sourceEntityId: row.source_entity_id,
      sourceAttrName: row.source_attr_name,
      sourceOrdinal: row.source_ordinal,
      targetEntityId: row.target_entity_id,
      targetAttrName: row.target_attr_name,
      origin: row.origin,
      relation: row.relation,
      createdAt: iso(row.created_at) as string,
    }))
  const migrationRows = (await db.query<{ name: string; checksum: string }>(
    'select name, checksum from omb.schema_migrations order by name asc',
  )).rows
  return {
    embeddings,
    dependencies,
    schemaMigrations: migrationRows.map(row => row.name),
    schemaChecksums: migrationRows.map(row => ({ name: row.name, checksum: row.checksum })),
  }
}

/**
 * 导出可移植知识快照。只读；不改变任何数据库状态。
 *
 * 会话/审计/看板/队列等运行态不导出：它们绑定本机 session 与时间线，重放会污染目标库。
 */
async function exportPortableSnapshotFrom(db: ExportDb): Promise<PortableSnapshot> {
  const catalog = await readExportCatalog(db)
  const projectByRef = new Map(catalog.projectIndex.projects.map(project => [project.ref, project]))
  const portableEntities = catalog.entities.map(entity => portableEntityOf(
    entity,
    attributesOf(entity.id, catalog.attributesByEntity),
    catalog.projectIndex,
    projectByRef,
  ))
  const graph = await readGraph(db, catalog.entityIds)
  const vectors = await readVectorsAndSchema(db, catalog.entityIds)
  return {
    format: PORTABLE_FORMAT,
    formatVersion: PORTABLE_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    ...vectors,
    projects: catalog.projectIndex.projects,
    entities: portableEntities,
    ...graph,
  }
}

/** 导出可移植知识快照；REPEATABLE READ 只读事务保证多次查询看到同一时间点。 */
export async function exportPortableSnapshot(db: PostgresDb): Promise<PortableSnapshot> {
  return db.transaction(async client => {
    await client.query('set transaction isolation level repeatable read read only')
    return exportPortableSnapshotFrom(client as unknown as ExportDb)
  })
}

