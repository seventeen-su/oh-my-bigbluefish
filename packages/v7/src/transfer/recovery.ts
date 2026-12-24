import type { PoolClient } from 'pg'
import type { EntityRow } from '../adapters/postgres/rows.js'
import { iso } from '../adapters/postgres/db.js'
import { insertAudit } from '../adapters/postgres/writer-audit.js'
import { invalidateDependencies } from '../adapters/postgres/dependency.js'
import type { JsonValue } from '../domain/json.js'
import type { TransferDb } from './import.js'
import { attributeString } from './insert.js'
import { attributeShape, bindingOf, canonicalJson, insertBindings, normalizedSourceProject, respectSavedDestinations, type TransferBinding } from './ledger.js'
import { matchProject, pendingProjectKey, resolveProjects } from './projects.js'
import { rebindEntity } from './rebind.js'
import { TransferError } from './errors.js'
import type { ImportCounts, ImportProjectPreview, PortableEntity, PortableSnapshot, TargetProject } from './types.js'

interface RecoveryRow extends EntityRow {
  readonly shape: JsonValue
  readonly existing_profile_key: string | null
}

interface Recoverable {
  readonly row: RecoveryRow
  binding: TransferBinding
  readonly profile: boolean
}

export interface RecoveryPlan {
  readonly sourceWorkspaceId: string
  readonly candidates: readonly Recoverable[]
  readonly counts: ImportCounts
  readonly warnings: readonly string[]
  readonly projects: readonly ImportProjectPreview[]
}

function unchanged(entity: PortableEntity, row: RecoveryRow): boolean {
  return row.kind === entity.kind && row.origin === entity.origin && Number(row.revision) === entity.revision
    && iso(row.created_at) === iso(entity.createdAt) && row.is_current === entity.isCurrent
    && row.lifecycle === entity.lifecycle && iso(row.archived_at) === iso(entity.archivedAt)
    && row.superseded_by === (entity.supersededBy ?? null) && row.version_of === (entity.versionOf ?? null)
    && canonicalJson(attributeShape(entity.attributes, true)) === canonicalJson(row.shape)
}

/** 旧导入没有迁移来源账本；只有拿原快照与明确旧落点逐条核对，不能按标题或默认目录批量猜测。 */
export async function planRecovery(
  db: TransferDb,
  snapshot: PortableSnapshot,
  target: readonly TargetProject[],
  sourceWorkspaceId: string,
  mapping: Readonly<Record<string, string | null>> | undefined,
  lock = false,
): Promise<RecoveryPlan> {
  const fallback = target.find(row => row.workspaceId === sourceWorkspaceId)
  if (fallback === undefined) throw new TransferError('invalid-mapping', '恢复用的旧落点不在当前目标工作区中')
  const projects = new Map(snapshot.projects.map(project => [project.ref, project]))
  const resolved = resolveProjects(snapshot.projects, target.filter(row => row.workspaceId !== sourceWorkspaceId), mapping)
  const candidateSources = new Map<string, { entity: PortableEntity; binding: TransferBinding }>()
  for (const entity of snapshot.entities) {
    const source = normalizedSourceProject(entity, projects)
    if (source === undefined || !projects.has(source.ref) || matchProject(source, [fallback]) !== undefined) continue
    const explicit = mapping !== undefined && Object.hasOwn(mapping, source.ref) ? mapping[source.ref] : undefined
    if (explicit === sourceWorkspaceId) continue
    candidateSources.set(entity.id, {
      entity,
      binding: bindingOf(entity, source, {
        waiting: true, originalProjectKey: fallback.projectId,
        ...(typeof explicit === 'string' ? { requestedWorkspaceId: explicit } : {}),
      }),
    })
  }
  const ids = [...candidateSources.keys()].sort()
  const candidates: Recoverable[] = []
  for (let index = 0; index < ids.length; index += 400) {
    const rows = (await db.query<RecoveryRow>(
      `select e.*, v.attrs->>'profileKey' as existing_profile_key,
              coalesce((select jsonb_agg(jsonb_build_array(a.name, a.ordinal, a.is_required, a.value_kind,
                          case when a.value_kind = 'dynamic' then a.expr else a.value end)
                         order by a.ordinal, a.name collate "C")
                         from omb.attribute a where a.entity_id = e.id and a.name not in ('id','scope','profileKey')),
                       '[]'::jsonb) as shape
         from omb.entity e join omb.available_entity_view v on v.entity_id = e.id
        where e.id = any($1::text[]) and v.scope = 'project' and v.project_key = $2
          and not exists (select 1 from omb.transfer_binding b where b.entity_id = e.id)
        order by e.id ${lock ? 'for update of e' : ''}`,
      [ids.slice(index, index + 400), fallback.projectId],
    )).rows
    for (const row of rows) {
      const source = candidateSources.get(row.id)
      if (source === undefined || !unchanged(source.entity, row)) continue
      const profile = row.kind === 'chain' && attributeString(source.entity.attributes, 'chainRole') === 'profile'
        && attributeString(source.entity.attributes, 'profileOwner') === 'workspace'
      candidates.push({ row, profile, binding: {
        ...source.binding,
        ...(profile && row.existing_profile_key !== null ? { originalProfileKey: row.existing_profile_key } : {}),
      } })
    }
  }
  const unverified = ids.length - candidates.length
  const warnings = [...resolved.warnings]
  await respectSavedDestinations(db, candidates, warnings)
  if (unverified > 0) warnings.push(`${unverified} 条在旧落点缺失、已修改或已迁移的记录保持原样`)
  return {
    sourceWorkspaceId, candidates, projects: resolved.previews, warnings,
    counts: { entities: 0, attributes: 0, links: 0, chainMembers: 0, evidence: 0, embeddings: 0, views: 0, stateBoard: 0,
      reusedEntities: 0, remappedEntities: 0, skippedEntities: unverified, skippedLinks: 0, skippedEvidence: 0,
      queuedEntities: candidates.length, recoveredEntities: candidates.length },
  }
}

export async function applyRecovery(client: PoolClient, plan: RecoveryPlan): Promise<void> {
  if (plan.candidates.length === 0) return
  // 在隐藏前标记既有读取者；待分配根默认不参与后续巩固传播。
  for (const { row } of plan.candidates) await invalidateDependencies(client, row.id, 'patch')
  await insertBindings(client as unknown as TransferDb, plan.candidates.map(({ row, binding }) => ({ entityId: row.id, binding })))
  for (const { row, binding, profile } of plan.candidates) {
    if (binding.groupId === undefined) throw new TransferError('invalid-snapshot', '恢复记录没有来源项目')
    await rebindEntity(client, row, { kind: 'project', projectKey: pendingProjectKey(binding.groupId) }, {
      waiting: true, recoverLegacy: true,
      ...(profile ? { profileKey: pendingProjectKey(row.id) } : {}),
    })
  }
  await insertAudit(client, {
    actor: 'user:owner', actorKind: 'user', source: 'web:transfer', action: 'transfer-recovered',
    targetIds: plan.candidates.map(candidate => candidate.row.id),
    before: { workspaceId: plan.sourceWorkspaceId }, after: { waiting: plan.candidates.length },
  })
}
