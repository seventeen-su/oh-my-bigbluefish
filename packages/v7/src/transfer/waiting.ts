import type { PostgresDb } from '../adapters/postgres/db.js'
import type { EntityRow } from '../adapters/postgres/rows.js'
import { insertAudit } from '../adapters/postgres/writer-audit.js'
import { TransferError } from './errors.js'
import { matchProject, safeSourceProject } from './projects.js'
import { rebindEntity } from './rebind.js'
import type { PortableProject, TargetProject, WaitingProject } from './types.js'

const ASSIGN_BATCH = 24
const DB_STATEMENT_MS = 2_000
const WAITING_GROUP_LIMIT = 5_000


interface GroupRow {
  id: string
  source_project: PortableProject
  requested_workspace_id: string | null
}

export async function listWaitingProjects(db: PostgresDb): Promise<WaitingProject[]> {
  const result = await db.queryWithin<GroupRow & { count: number }>(DB_STATEMENT_MS,
    `select g.id, g.source_project, g.requested_workspace_id, count(*)::int as count
       from omb.transfer_group g join omb.transfer_binding b on b.group_id = g.id and b.assigned_at is null
      group by g.id order by g.created_at, g.id limit $1`, [WAITING_GROUP_LIMIT])
  return result.rows.map(row => {
    const source = safeSourceProject(row.source_project)
    return { id: row.id, projectId: source.projectId, rootHint: source.rootHint, entities: Number(row.count),
      sourceWorkspaceId: source.workspaceId, ...(source.branchId === undefined ? {} : { branchId: source.branchId }),
      ...(row.requested_workspace_id === null ? {} : { requestedWorkspaceId: row.requested_workspace_id }) }
  })
}

export async function setWaitingDestination(
  db: PostgresDb,
  groupId: string,
  workspaceId: string | null,
  targets: readonly TargetProject[],
  expected?: { readonly destination: string | null; readonly entities: number },
): Promise<void> {
  if (workspaceId !== null && !targets.some(project => project.workspaceId === workspaceId)) {
    throw new TransferError('invalid-mapping', '指定的目标工作区不在当前实例中')
  }
  await db.transactionWithin(DB_STATEMENT_MS, async client => {
    await client.query("select pg_advisory_xact_lock(hashtext('omb:portable-import'))")
    const result = await client.query(
      `update omb.transfer_group g set requested_workspace_id = $2 where g.id = $1
        and exists (select 1 from omb.transfer_binding b where b.group_id = g.id and b.assigned_at is null)
        and ($3::int is null or (g.requested_workspace_id is not distinct from $4::text
          and $3 = (select count(*) from omb.transfer_binding b where b.group_id = g.id and b.assigned_at is null)))`,
      [groupId, workspaceId, expected?.entities ?? null, expected?.destination ?? null],
    )
    if (result.rowCount !== 1) throw new TransferError('waiting-group-absent', '等待项目已变更或完成分配，请刷新等待列表')
    await insertAudit(client, {
      actor: 'user:owner', actorKind: 'user', source: 'web:transfer', action: 'transfer-destination',
      after: { groupId, workspaceId },
    })
  })
}

export async function waitingCount(db: PostgresDb): Promise<number> {
  const result = await db.queryWithin<{ count: number }>(DB_STATEMENT_MS,
    'select count(*)::int as count from omb.transfer_binding where assigned_at is null')
  return result.rows[0]?.count ?? 0
}

class HostBecameBusy extends Error {}

/** 可重入的短批次；主持者负责提供实时工作区与空闲检查。 */
export async function assignWaitingBatch(
  db: PostgresDb,
  targets: readonly TargetProject[],
  canAssign: () => boolean,
  afterId = '',
): Promise<{ moved: number; more: boolean; retry?: boolean; cursor?: string }> {
  if (targets.length === 0 || !canAssign()) return { moved: 0, more: false }
  const requireIdle = (): void => { if (!canAssign()) throw new HostBecameBusy() }
  try {
    return await db.transactionWithin(DB_STATEMENT_MS, async client => {
      const lock = await client.query<{ acquired: boolean }>("select pg_try_advisory_xact_lock(hashtext('omb:portable-import')) as acquired")
      if (lock.rows[0]?.acquired !== true) return { moved: 0, more: false, retry: true }
      await client.query("set local lock_timeout = '250ms'")
      let moved = 0
      // 单事务最多扫描一页；批次用完时从当前组之前继续，避免漏掉同组剩余实体。
      requireIdle()
      const groups = (await client.query<GroupRow>(
        `select g.id, g.source_project, g.requested_workspace_id from omb.transfer_group g
          where g.id > $1 and exists (select 1 from omb.transfer_binding b where b.group_id = g.id and b.assigned_at is null)
          order by g.id limit 100`, [afterId],
      )).rows
      if (groups.length === 0) return { moved, more: false }
      for (const group of groups) {
        const previous = afterId
        afterId = group.id
        const target = group.requested_workspace_id === null ? matchProject(group.source_project, targets)
          : targets.find(workspace => workspace.workspaceId === group.requested_workspace_id)
        if (target === undefined) continue
        requireIdle()
        const rows = (await client.query<EntityRow & { is_profile: boolean }>(
          `select e.*, coalesce(v.kind = 'chain' and v.attrs->>'chainRole' = 'profile'
                              and v.attrs->>'profileOwner' = 'workspace', false) as is_profile
             from omb.transfer_binding b join omb.entity e on e.id = b.entity_id
             join omb.entity_view v on v.entity_id = e.id
            where b.group_id = $1 and b.assigned_at is null
            order by (e.is_current and e.archived_at is null and v.attrs->>'profileOwner' = 'workspace') nulls first, e.id
            limit $2 for update of e`,
          [group.id, ASSIGN_BATCH - moved + 1],
        )).rows
        const ids: string[] = []
        for (const row of rows) {
          requireIdle()
          if (row.is_profile && row.is_current && row.archived_at === null) {
            const profile = await client.query(
              `select entity_id from omb.entity_view where kind = 'chain' and is_current and archived_at is null
                and attrs->>'chainRole' = 'profile' and attrs->>'profileOwner' = 'workspace'
                and attrs->>'profileKey' = $1 and entity_id <> $2`, [target.workspaceId, row.id],
            )
            if (profile.rows.length > 0) continue
          }
          await client.query('update omb.transfer_binding set assigned_at = now(), workspace_id = $2 where entity_id = $1',
            [row.id, target.workspaceId])
          await rebindEntity(client, row, { kind: 'project', projectKey: target.projectId }, {
            waiting: false, ...(row.is_profile ? { profileKey: target.workspaceId } : {}),
          })
          ids.push(row.id)
          moved += 1
          if (moved === ASSIGN_BATCH) break
        }
        if (ids.length > 0) await insertAudit(client, {
          actor: 'system:transfer', actorKind: 'system', source: 'system:transfer', action: 'transfer-assigned',
          targetIds: ids, after: { groupId: group.id, workspaceId: target.workspaceId, projectId: target.projectId },
        })
        requireIdle()
        if (moved === ASSIGN_BATCH) return { moved, more: true, cursor: previous }
      }
      return groups.length < 100 ? { moved, more: false } : { moved, more: true, cursor: afterId }
    })
  } catch (error) {
    if ((error as { code?: string })?.code === '55P03') return { moved: 0, more: false, retry: true }
    if (error instanceof HostBecameBusy) return { moved: 0, more: false }
    throw error
  }
}
