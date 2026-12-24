import { createHash } from 'node:crypto'
import type { JsonValue } from '../domain/json.js'
import type { PortableAttribute, PortableEntity, PortableProject } from './types.js'
import type { TransferDb } from './import.js'
import { missingSourceProject, projectGroupId, safeSourceProject } from './projects.js'

export interface TransferBinding {
  readonly sourceKey: string
  readonly groupId?: string
  readonly project?: PortableProject
  readonly originalProjectKey?: string
  readonly originalProfileKey?: string
  readonly workspaceId?: string
  readonly requestedWorkspaceId?: string
  readonly waiting: boolean
}

/** 快照中的本机绑定不参与内容比较；动态缓存只是源环境的观察。 */
export function attributeShape(attributes: readonly PortableAttribute[], ignoreBinding: boolean): JsonValue {
  return [...attributes]
    .filter(row => row.name !== 'id' && row.name !== 'scope' && (!ignoreBinding || row.name !== 'profileKey'))
    .sort((a, b) => a.ordinal - b.ordinal || Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
    .map(row => [row.name, row.ordinal, row.isRequired, row.valueKind, (row.valueKind === 'dynamic' ? row.expr : row.value) ?? null])
}

export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Readonly<Record<string, JsonValue>>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key] as JsonValue)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function normalizedSourceProject(
  entity: PortableEntity,
  sources: ReadonlyMap<string, PortableProject>,
): PortableProject | undefined {
  if (entity.scope !== 'project') return undefined
  const ref = entity.profileRef ?? entity.projectRef
  const project = ref === undefined ? undefined : sources.get(ref)
  if (project !== undefined) return safeSourceProject(project)
  const scope = entity.attributes.find(row => row.name === 'scope')?.value
  const key = typeof scope === 'object' && scope !== null && !Array.isArray(scope)
    ? (scope as Readonly<Record<string, JsonValue>>)['projectKey'] : undefined
  // 旧快照可能缺 ref；只保留不透明的来源组并等待显式选择，不按内容猜测。
  return missingSourceProject(ref ?? (typeof key === 'string' ? key.slice(0, 1024) : entity.id))
}

export function bindingOf(
  entity: PortableEntity,
  project: PortableProject | undefined,
  options: Omit<TransferBinding, 'sourceKey' | 'groupId' | 'project'>,
): TransferBinding {
  const groupId = project === undefined ? undefined : projectGroupId(project)
  const sourceKey = createHash('sha256').update(canonicalJson([
    entity.id, entity.kind, entity.createdAt, entity.revision,
    entity.lifecycle, entity.archivedAt ?? null, entity.supersededBy ?? null, entity.versionOf ?? null,
    groupId ?? 'global', attributeShape(entity.attributes, true),
  ])).digest('hex')
  return { ...options, sourceKey, ...(project === undefined ? {} : { groupId, project }) }
}

export interface BoundRow {
  readonly source_key: string
  readonly entity_id: string
  readonly workspace_id: string | null
  readonly assigned_at: Date | string | null
}

export async function findBindings(db: TransferDb, keys: readonly string[]): Promise<Map<string, BoundRow>> {
  const rows = (await db.query<BoundRow>(
    `select source_key, entity_id, workspace_id, assigned_at from omb.transfer_binding where source_key = any($1::text[])`,
    [keys],
  )).rows
  return new Map(rows.map(row => [row.source_key, row]))
}

export async function savedDestinations(db: TransferDb, groupIds: readonly string[]): Promise<Map<string, string | null>> {
  const rows = (await db.query<{ id: string; requested_workspace_id: string | null }>(
    `select g.id, g.requested_workspace_id from omb.transfer_group g
      where g.id = any($1::text[]) and exists (select 1 from omb.transfer_binding b where b.group_id = g.id and b.assigned_at is null)`,
    [[...new Set(groupIds)]],
  )).rows
  return new Map(rows.map(row => [row.id, row.requested_workspace_id]))
}

export async function respectSavedDestinations<T extends { binding: TransferBinding }>(
  db: TransferDb, items: readonly T[], warnings: string[],
): Promise<void> {
  const pending = items.filter(item => item.binding.waiting && item.binding.groupId !== undefined)
  if (pending.length === 0) return
  const saved = await savedDestinations(db, pending.map(item => item.binding.groupId as string))
  const explained = new Set<string>()
  for (const item of pending) {
    const id = item.binding.groupId as string
    const destination = saved.get(id)
    if (destination === undefined) continue
    const { requestedWorkspaceId, ...binding } = item.binding
    item.binding = { ...binding, ...(destination === null ? {} : { requestedWorkspaceId: destination }) }
    if (requestedWorkspaceId !== (destination ?? undefined) && !explained.has(id)) {
      explained.add(id)
      warnings.push(`项目 ${binding.project?.rootHint ?? id} 保留等待区已有的分配方式；可在等待区修改剩余记录的目标`)
    }
  }
}

export async function insertBindings(db: TransferDb, items: readonly { entityId: string; binding: TransferBinding }[]): Promise<void> {
  const groups = new Map<string, TransferBinding>()
  for (const { binding } of items) {
    if (binding.groupId !== undefined && (!groups.has(binding.groupId) || (binding.waiting && binding.requestedWorkspaceId !== undefined))) {
      groups.set(binding.groupId, binding)
    }
  }
  for (const [id, binding] of groups) {
    await db.query(
      `insert into omb.transfer_group (id, source_project, requested_workspace_id)
       values ($1, $2::jsonb, $3)
       on conflict (id) do update set requested_workspace_id = excluded.requested_workspace_id
       where not exists (select 1 from omb.transfer_binding b where b.group_id = $1 and b.assigned_at is null)`,
      [id, JSON.stringify(binding.project), binding.waiting ? binding.requestedWorkspaceId ?? null : null],
    )
  }
  for (let index = 0; index < items.length; index += 400) {
    const values = items.slice(index, index + 400).map(({ entityId, binding }) => ({
      entity_id: entityId, source_key: binding.sourceKey, group_id: binding.groupId ?? null,
      original_project_key: binding.originalProjectKey ?? null, original_profile_key: binding.originalProfileKey ?? null,
      workspace_id: binding.workspaceId ?? null, waiting: binding.waiting,
    }))
    await db.query(
      `insert into omb.transfer_binding (entity_id, source_key, group_id, original_project_key, original_profile_key,
                                         workspace_id, assigned_at)
       select entity_id, source_key, group_id, original_project_key, original_profile_key, workspace_id,
              case when waiting then null else now() end
       from jsonb_to_recordset($1::jsonb) as rows(entity_id text, source_key text, group_id text,
           original_project_key text, original_profile_key text, workspace_id text, waiting boolean)`,
      [JSON.stringify(values)],
    )
  }
}
