import type { PoolClient } from 'pg'
import type { Link, LinkInput } from '../../domain/link.js'
import type { AssociationPlan } from '../../ports/maintenance.js'
import { OmbFailure, conflict, notFound } from '../../domain/errors.js'
import { newId } from '../../domain/ids.js'
import type { JsonValue } from '../../domain/json.js'
import type { CommandMeta, CommandOutcome } from '../../app/commands/index.js'
import { iso } from './db.js'
import { deleteLinkDependencyEdges, insertLinkDependencyEdges } from './dependency.js'
import type { EntityRow } from './rows.js'
import { insertEvent, lockTransferTargets, nextStreamVersion, pendingTransferIds } from './writer-audit.js'
import { noopOutcome, projectionToken, revisionConflict, toJson } from './writer-support.js'

/**
 * link 聚合的两个写命令（create/unlink）。
 *
 * `link` 是独立 stream：版本用 nextStreamVersion 取 max+1，所以 restore_link 之后再次
 * unlink 不会撞唯一索引；conflict 抑制（possible_conflict 手工取消）也在同一事务里。
 */

interface LinkRow {
  id: string
  from_id: string
  to_id: string
  relation: string
  directed: boolean
  strength: number
  source: string
  origin: string
  created_at: Date | string
  archived_at: Date | string | null
}

function mapLink(row: LinkRow): Link {
  return {
    id: row.id,
    fromId: row.from_id,
    toId: row.to_id,
    relation: row.relation,
    directed: row.directed,
    strength: row.strength,
    source: row.source,
    origin: row.origin,
    createdAt: iso(row.created_at) as string,
    ...(iso(row.archived_at) !== undefined ? { archivedAt: iso(row.archived_at) as string } : {}),
  }
}

/** 稳定锁序 + 锁后新快照：并发运行、修改版本、迁移、人工取消均不能用旧候选补写。 */
export async function firstAvailableAssociation(client: PoolClient, plans: readonly AssociationPlan[]): Promise<AssociationPlan | undefined> {
  const ids = [...new Set(plans.flatMap(plan => plan.members.map(m => m.id)))]
  const locked = await client.query<{ id: string }>(
    `select id from omb.entity where id = any($1::text[]) order by id for update skip locked`, [ids],
  )
  if (!locked.rowCount) return undefined
  const edges = plans.flatMap(plan => plan.edges)
  const allowed = await client.query<{ a: string; b: string; project_key: string; ar: string; br: string }>(
    `with eligible as materialized (
       select v.entity_id as id, v.project_key, e.revision
         from omb.available_entity_view v join omb.entity e on e.id = v.entity_id
        where v.entity_id = any($1::text[]) and v.kind in ('memory','state')
          and v.is_current and v.archived_at is null and v.lifecycle = 'active'
          and not exists (select 1 from omb.adoption_metric m where m.entity_id = e.id and m.refuted_count > 0)
          and not exists (select 1 from omb.evidence ev where ev.entity_id = e.id
                          and ev.content_hash = e.content_key and ev.verification_status = 'refuted')
          -- 不把已有关系或手工组的扩展回显再学习成更大的自动组。
          and not exists (select 1 from omb.link l where l.archived_at is null and l.relation = 'co_recalled'
                          and (l.from_id = e.id or l.to_id = e.id))
     )
     select p.a, p.b, a.project_key, a.revision as ar, b.revision as br
       from unnest($2::text[], $3::text[]) p(a,b)
       join eligible a on a.id = p.a join eligible b on b.id = p.b and b.project_key = a.project_key
      where not exists (select 1 from omb.link l where l.relation = 'co_recalled'
                         and ((l.from_id = p.a and l.to_id = p.b) or (l.from_id = p.b and l.to_id = p.a)))
        and not exists (select 1 from omb.link l where l.archived_at is null
                         and ((l.from_id = p.a and l.to_id = p.b) or (l.from_id = p.b and l.to_id = p.a)))
        and not exists (select 1 from omb.chain_member x join omb.chain_member y on y.chain_id = x.chain_id
                         where x.member_id = p.a and y.member_id = p.b)`,
    [locked.rows.map(row => row.id), edges.map(edge => edge.a), edges.map(edge => edge.b)],
  )
  const pairs = new Map(allowed.rows.map(row => [`${row.a}|${row.b}`, row]))
  return plans.find(plan => {
    const { members, edges, group } = plan
    if (members.length !== (group ? 3 : 2) || edges.length !== (group ? 3 : 1)) return false
    const revisions = new Map(members.map(member => [member.id, member.revision]))
    return edges.every(({ a, b }) => {
      const row = pairs.get(`${a}|${b}`)
      return row?.project_key === plan.projectKey && Number(row.ar) === revisions.get(a) && Number(row.br) === revisions.get(b)
    })
  })
}

export async function createLinkCommand(
  client: PoolClient, input: LinkInput, meta: CommandMeta, basis?: JsonValue,
): Promise<CommandOutcome> {
  if (input.fromId === input.toId) throw new OmbFailure(conflict('不能链接到自己'))
  const relation = input.relation.trim()
  if (relation.length === 0 || relation.length > 64) throw new OmbFailure(conflict('relation 必须是 1-64 字符'))
  // `supersedes` 是生命周期关系，不是普通边：创建、旧实体标记与有效期必须在同一个取代事务里。
  if (relation === 'supersedes') {
    throw new OmbFailure(conflict('supersedes 必须通过取代（omb_link relation=supersedes / omb_admin action=supersede）建立'))
  }
  const endpoints = await client.query<EntityRow>(
    'select * from omb.entity where id = any($1::text[]) order by id for key share',
    [[input.fromId, input.toId]],
  )
  if (endpoints.rowCount !== 2 || (await pendingTransferIds(client, [input.fromId, input.toId])).size !== 0) {
    throw new OmbFailure(notFound('链接端点不存在'))
  }
  if (input.allowArchived !== true && endpoints.rows.some(row => row.archived_at !== null)) {
    throw new OmbFailure({ code: 'archived', message: '不能链接已归档实体' })
  }
  if (meta.expectedRevision !== undefined) {
    const from = endpoints.rows.find(row => row.id === input.fromId)
    if (from === undefined) throw new OmbFailure(notFound(`链接端点不存在：${input.fromId}`))
    if (Number(from.revision) !== meta.expectedRevision) {
      throw revisionConflict(meta.expectedRevision, Number(from.revision), {
        entityId: from.id,
        actor: meta.actor,
        source: meta.origin,
        conflictingFields: [{ field: 'revision', incoming: meta.expectedRevision, current: Number(from.revision) }],
      })
    }
  }
  const directed = input.directed ?? true
  const existing = await client.query<LinkRow>(
    `select * from omb.link
     where relation = $3 and directed = $4 and archived_at is null
       and ((from_id = $1 and to_id = $2)
            or ($4 = false and from_id = $2 and to_id = $1))`,
    [input.fromId, input.toId, relation, directed],
  )
  const existingRow = existing.rows[0]
  if (existingRow !== undefined) {
    return { ...noopOutcome(input.fromId), link: mapLink(existingRow), linkCreated: false }
  }

  const id = newId('link')
  const strength = Math.max(0, Math.min(1, input.strength ?? 0.5))
  const inserted = await client.query<LinkRow>(
    `insert into omb.link (id, from_id, to_id, relation, directed, strength, source, origin)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     returning *`,
    [id, input.fromId, input.toId, relation, directed, strength, input.source ?? 'model', input.origin ?? meta.origin],
  )
  const link = mapLink(inserted.rows[0] as LinkRow)
  // 显式链接也是依赖边：目标更新会让 from 侧动态属性失效；无向链接补双向边。
  await insertLinkDependencyEdges(client, {
    fromId: link.fromId,
    toId: link.toId,
    relation: link.relation,
    source: link.source,
    directed: link.directed,
  })
  const payload: Record<string, JsonValue> = {
    entityId: input.fromId,
    linkId: link.id,
    fromId: link.fromId,
    toId: link.toId,
    relation: link.relation,
    directed: link.directed,
    strength: link.strength,
  }
  // `link` 是独立聚合：create=1；用 max+1 而不是常数，rollback restore_link 之后再次取消也不会撞唯一索引。
  const streamVersion = await nextStreamVersion(client, link.id)
  const event = await insertEvent(client, {
    meta,
    action: 'link',
    eventType: 'LinkCreated',
    streamId: link.id,
    streamVersion,
    targetIds: [input.fromId, input.toId],
    payload,
    after: toJson({ linkId: link.id, relation, directed: link.directed,
      ...(basis === undefined ? {} : relation === 'co_recalled' ? { association: basis } : { overlap: basis }),
    }),
    inverse: toJson({ action: 'unlink', linkId: link.id }),
  })
  return {
    events: [event],
    revision: streamVersion,
    projectionToken: projectionToken(input.fromId, streamVersion, event),
    link,
    linkCreated: true,
  }
}

export async function unlinkCommand(client: PoolClient, id: string, meta: CommandMeta): Promise<CommandOutcome> {
  const current = await client.query<LinkRow>('select * from omb.link where id = $1', [id])
  const row = current.rows[0]
  if (row === undefined || row.archived_at !== null) return noopOutcome('')
  await lockTransferTargets(client, [row.from_id, row.to_id])
  // 先锁端点后锁链接，与回滚保持相同的锁顺序。
  const locked = await client.query('select 1 from omb.link where id = $1 and archived_at is null for update', [id])
  if (locked.rowCount === 0) return noopOutcome('')
  // 仍在生效的取代边不能单独摘掉：那会让旧实体停在 superseded 却没有 succeeded-by。
  // 撤销取代要走审计回滚（unsupersede），它同时恢复生命周期与有效期。
  if (row.relation === 'supersedes') {
    const target = await client.query<{ lifecycle: string; superseded_by: string | null }>(
      'select lifecycle, superseded_by from omb.entity where id = $1',
      [row.to_id],
    )
    const old = target.rows[0]
    if (old !== undefined && old.lifecycle === 'superseded' && old.superseded_by === row.from_id) {
      throw new OmbFailure(conflict('取代关系由生命周期管理：用 omb_admin rollback 撤销取代，不能单独 unlink'))
    }
  }
  const result = await client.query<LinkRow>(
    'update omb.link set archived_at = now(), updated_at = now() where id = $1 and archived_at is null returning *',
    [id],
  )
  const archivedRow = result.rows[0]
  if (archivedRow === undefined) return noopOutcome('')
  // link 软归档 → 依赖边同步删除；restore_link 回滚会重新插入。
  await deleteLinkDependencyEdges(client, {
    fromId: archivedRow.from_id,
    toId: archivedRow.to_id,
    relation: archivedRow.relation,
    source: archivedRow.source,
    directed: archivedRow.directed,
  })
  if (archivedRow.relation === 'possible_conflict') {
    const [left, right] = archivedRow.from_id < archivedRow.to_id
      ? [archivedRow.from_id, archivedRow.to_id]
      : [archivedRow.to_id, archivedRow.from_id]
    // check:ignore-next-line sec-sql-concat -- pair_key 走 $1 参数，reason 是常量字面量
    await client.query(
      `insert into omb.conflict_suppression (pair_key, reason)
       values ($1, 'manual-unlink') on conflict (pair_key) do nothing`,
      [`${left}|${right}`],
    )
  }
  const payload: Record<string, JsonValue> = {
    entityId: archivedRow.from_id,
    linkId: archivedRow.id,
    fromId: archivedRow.from_id,
    toId: archivedRow.to_id,
    relation: archivedRow.relation,
  }
  // `link` 是独立聚合：unlink 在 link 行锁内取 max+1，rollback 后再次 unlink 也不会撞 stream 唯一索引。
  const streamVersion = await nextStreamVersion(client, archivedRow.id)
  const event = await insertEvent(client, {
    meta,
    action: 'unlink',
    eventType: 'LinkUnlinked',
    streamId: archivedRow.id,
    streamVersion,
    targetIds: [archivedRow.from_id, archivedRow.to_id],
    payload,
    after: toJson({ linkId: id, archived: true }),
    inverse: toJson({ action: 'restore_link', linkId: id }),
  })
  return { events: [event], revision: streamVersion, projectionToken: projectionToken(archivedRow.from_id, streamVersion, event) }
}
