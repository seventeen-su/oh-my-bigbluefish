import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { PostgresDb } from '../adapters/postgres/db.js'
import type { EntityRow } from '../adapters/postgres/rows.js'
import { invalidateDependencies } from '../adapters/postgres/dependency.js'
import { insertAudit } from '../adapters/postgres/writer-audit.js'
import { TransferError } from './errors.js'
import type { TransferDb } from './import.js'
import { insertBindings } from './ledger.js'
import { missingSourceProject, pendingProjectKey, projectGroupId } from './projects.js'
import { rebindEntity } from './rebind.js'
import type { LegacyPage, TargetProject } from './types.js'

// 同一轮建库的迁移共享事务时间。只能证明数据库跨过 028，不能推断宿主版本或原工作区。
const UPGRADE = `select boundary.applied_at from omb.schema_migrations boundary
  where boundary.name = '028_transfer_waiting.sql' and exists (
    select 1 from omb.schema_migrations earlier
    where earlier.name < boundary.name and earlier.applied_at < boundary.applied_at)`

export async function upgradedFromLegacy(db: PostgresDb): Promise<boolean> {
  return (await db.queryWithin(1_000, UPGRADE)).rows.length > 0
}

const PAGE_SIZE = 24
interface ReviewRow extends EntityRow {
  label: string
  content_key: string
}

/** 7.7 之前的导入仅保留脱敏证据，没有来源映射。只列出仍由原导入指纹印证的静态记忆；
 * 有本地写入、动态表达式、历史版本或无法验证的行留在原地。标题仅供所有者识别。 */
async function readPage(client: PoolClient, source: TargetProject, after: string, lock: boolean) {
  const result = await client.query<ReviewRow>(
    `with upgrade as (${UPGRADE})
     select e.*, left(coalesce(nullif(v.title, ''), v.snippet, ''), 140) as label
       from upgrade u join omb.entity e on e.updated_at < u.applied_at and e.created_at < u.applied_at
       join omb.available_entity_view v on v.entity_id = e.id
      where e.id > $1 and e.kind = 'memory' and e.is_current and e.archived_at is null and e.lifecycle = 'active'
        and v.scope = 'project' and v.project_key = $2 and e.content_key is not null
        and not exists (select 1 from omb.transfer_binding b where b.entity_id = e.id)
        and not exists (select 1 from omb.attribute a where a.entity_id = e.id and a.value_kind = 'dynamic')
        and exists (select 1 from omb.attribute a where a.entity_id = e.id and a.name = 'scope'
                    and a.value = jsonb_build_object('kind','project','projectKey',$2::text))
        and exists (select 1 from omb.evidence x where x.entity_id = e.id
          having bool_and(coalesce(x.source_type = 'tool' and x.verification_status = 'unverified'
            and x.source_id ~ '^portable:[0-9a-f]{24}$' and x.content_hash = e.content_key
            and x.subject_key = left(encode(sha256(convert_to('portable','UTF8') || decode('00','hex') || convert_to(e.id,'UTF8')), 'hex'), 24), false)))
        and not exists (select 1 from omb.audit_log l where l.target_ids @> array[e.id])
      order by e.id limit $3 ${lock ? 'for update of e' : ''}`,
    [after, source.projectId, PAGE_SIZE + 1],
  )
  const rows = result.rows.slice(0, PAGE_SIZE)
  const token = createHash('sha256').update(JSON.stringify([source.workspaceId, source.projectId, source.repositoryId, after,
    rows.map(row => [row.id, row.revision, row.content_key, row.label, row.updated_at])])).digest('hex')
  const page: LegacyPage = {
    workspaceId: source.workspaceId, after, token,
    items: rows.map(({ id, label }) => ({ id, label })), more: result.rows.length > PAGE_SIZE,
  }
  return { rows, page }
}

export async function previewLegacyPage(db: PostgresDb, source: TargetProject, after: string): Promise<LegacyPage> {
  return db.transactionWithin(2_000, async client => (await readPage(client, source, after, false)).page)
}

export interface LegacyReview {
  readonly after: string
  readonly token: string
  readonly ids: readonly string[]
}

export function assertLegacySelection(page: LegacyPage, review: LegacyReview): void {
  const ids = new Set(page.items.map(item => item.id))
  if (review.token !== page.token || review.after !== page.after || review.ids.length === 0
    || review.ids.length > PAGE_SIZE || new Set(review.ids).size !== review.ids.length || review.ids.some(id => !ids.has(id))) {
    throw new TransferError('preview-changed', '旧导入记录已改变，请重新核对')
  }
}

/** 一个明确勾选的批次形成一个无身份组；不从旧落点继承任何自动匹配能力。 */
export async function queueLegacySelection(
  db: PostgresDb, source: TargetProject, review: LegacyReview, current: () => boolean,
): Promise<string> {
  return db.transactionWithin(2_000, async client => {
    await client.query("set local lock_timeout = '250ms'")
    await client.query("select pg_advisory_xact_lock(hashtext('omb:portable-import'))")
    const { rows, page } = await readPage(client, source, review.after, true)
    assertLegacySelection(page, review)
    const chosen = rows.filter(row => review.ids.includes(row.id))
    const ids = chosen.map(row => row.id)
    const batch = createHash('sha256').update(JSON.stringify([page.token, ids])).digest('hex')
    const project = { ...missingSourceProject(`review:${batch}`), rootHint: `legacy-${batch.slice(0, 8)}` }
    const groupId = projectGroupId(project)
    for (const id of ids) await invalidateDependencies(client, id, 'patch')
    await insertBindings(client as unknown as TransferDb, ids.map(entityId => ({ entityId, binding: {
      sourceKey: createHash('sha256').update(`legacy-review:${entityId}`).digest('hex'),
      groupId, project, waiting: true, originalProjectKey: source.projectId,
    } })))
    for (const row of chosen) {
      await rebindEntity(client, row, { kind: 'project', projectKey: pendingProjectKey(groupId) }, { waiting: true })
    }
    await insertAudit(client, {
      actor: 'user:owner', actorKind: 'user', source: 'web:transfer', action: 'transfer-legacy-reviewed',
      targetIds: ids, before: { workspaceId: source.workspaceId }, after: { groupId, waiting: ids.length },
    })
    if (!current()) throw new TransferError('preview-changed', '工作区发生变化，请重新核对')
    return groupId
  })
}
