import type { PoolClient } from 'pg'
import { scopeAccessOf } from '../../domain/audit.js'
import { isStateStatus, type Attribute, type Entity, type Scope, type StateVersion } from '../../domain/entity.js'
import { conflict, internal, notFound, OmbFailure } from '../../domain/errors.js'
import { isPlainObject, jsonEqual } from '../../domain/json.js'
import type { PatchResult, PreparedPatch, ToolPatchContext } from '../../ports/store.js'
import { iso } from './db.js'
import { mapEntity, type EntityRow } from './rows.js'

interface PriorToolPatch {
  readonly id: string
  readonly actor: string
  readonly source: string | null
  readonly action: string
  readonly event_type: string | null
  readonly stream_id: string | null
  readonly stream_version: string | null
  readonly expected_revision: string | null
  readonly target_ids: readonly string[]
}

export async function findPriorToolPatch(client: PoolClient, commandId: string): Promise<PriorToolPatch | undefined> {
  const { rows } = await client.query<PriorToolPatch>(
    `select id, actor, source, action, event_type, stream_id, stream_version, expected_revision, target_ids
       from omb.audit_log where command_id = $1`, [commandId],
  )
  return rows[0]
}

function commandMismatch(): OmbFailure {
  // 不暴露原命令的动作、目标或执行者。
  return new OmbFailure(conflict('命令标识已用于不同的更新请求'))
}

interface PatchAuditImage {
  readonly revision: number
  readonly attributes: readonly Attribute[]
  readonly origin: string
  readonly pinned: boolean
  readonly confidence: number | null
  readonly archivedAt: string | null
  readonly archiveReason: string | null
  readonly receipt?: Omit<Entity, 'attributes'>
  readonly historyId?: string
  readonly requestKey?: string
}

function auditImage(value: unknown, revision: number): PatchAuditImage {
  if (!isPlainObject(value) || value['revision'] !== revision || !Array.isArray(value['attributes'])
    || typeof value['origin'] !== 'string' || typeof value['pinned'] !== 'boolean'
    || (value['confidence'] !== null && typeof value['confidence'] !== 'number')
    || (value['archivedAt'] !== null && typeof value['archivedAt'] !== 'string')
    || (value['archiveReason'] !== null && typeof value['archiveReason'] !== 'string')) {
    throw new OmbFailure(internal('缺少可验证的更新回执'))
  }
  // 属性与回执镜像均由写入器记录，不从工具参数取值。
  return value as unknown as PatchAuditImage
}

function legacyImage(row: EntityRow, image: PatchAuditImage, updatedAt?: Date): Entity {
  return mapEntity({
    ...row,
    revision: image.revision,
    origin: image.origin,
    pinned: image.pinned,
    confidence: image.confidence,
    archived_at: image.archivedAt,
    archive_reason: image.archiveReason,
    // 旧审计未记录这些可变字段；不要把之后的生命周期或关联目标复制到历史回执。
    salience: 0.5,
    access_count: 0,
    adoption_count: 0,
    last_accessed_at: null,
    lifecycle: 'active',
    superseded_by: null,
    superseded_at: null,
    supersede_reason: null,
    retracted_at: null,
    retracted_reason: null,
    valid_to: null,
    ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
  }, image.attributes)
}

/** 缺失或不合法的作用域不能回退为全局。 */
export function toolPatchScope(attributes: readonly Attribute[]): Scope | undefined {
  const attr = attributes.find(item => item.required && item.name === 'scope')
  const value = attr?.value.kind === 'static' ? attr.value.value : undefined
  if (!isPlainObject(value)) return undefined
  if (value['kind'] === 'global' && Object.keys(value).length === 1) return { kind: 'global' }
  const projectKey = value['projectKey']
  if (value['kind'] === 'project' && typeof projectKey === 'string' && projectKey.length > 0) return { kind: 'project', projectKey }
  return undefined
}

function sameScope(historical: Scope, current: Scope, tenant: ToolPatchContext['tenant']): boolean {
  return historical.kind === 'global' ? current.kind === 'global'
    : current.kind === 'project' && scopeAccessOf(historical, tenant) === 'tenant' && scopeAccessOf(current, tenant) === 'tenant'
}

async function historyForReplay(
  client: PoolClient, auditId: string, id: string, before: PatchAuditImage, historyId: string | undefined, scope: Scope,
): Promise<StateVersion> {
  // 旧审计没有历史 ID。用同事务时间与写前修订定位快照，不读取之后的属性。
  const { rows } = await client.query<{ id: string; created_at: Date }>(
    `select h.id, h.created_at from omb.entity h join omb.audit_log a on a.id = $2
       where h.version_of = $1 and h.kind = 'state_version' and h.revision = $3 and h.created_at = a.created_at
         and ($4::text is null or h.id = $4) limit 2 for key share of h`,
    [id, auditId, before.revision, historyId ?? null],
  )
  const history = rows.length === 1 ? rows[0] : undefined
  if (history === undefined) throw new OmbFailure(internal('缺少可验证的状态历史回执'))
  const authorized = await client.query(
    `select 1 from omb.available_entity_view v where v.entity_id = $1 and v.scope = $2 and v.project_key = $3`,
    [history.id, scope.kind, scope.kind === 'project' ? scope.projectKey : ''],
  )
  if (authorized.rows.length === 0) throw new OmbFailure(notFound(`实体不存在：${id}`))
  const read = (name: string): unknown => {
    const value = before.attributes.find(attr => attr.name === name)?.value
    return value?.kind === 'static' ? value.value : undefined
  }
  const status = read('status'), title = read('title'), time = read('time')
  if (!isStateStatus(status) || typeof title !== 'string' || typeof time !== 'string') {
    throw new OmbFailure(internal('缺少可验证的状态历史回执'))
  }
  return {
    id: history.id, stateId: id, revision: before.revision, status, title, time, attributes: before.attributes,
    createdAt: iso(history.created_at) as string,
  }
}

/** 只回放原更新；调用方必须先锁定当前目标并核实授权。 */
export async function replayToolPatch(
  client: PoolClient,
  prior: PriorToolPatch,
  current: EntityRow,
  scope: Scope,
  context: ToolPatchContext,
  expectedRevision: number,
  requestKey: string,
  prepare: (entity: Entity) => PreparedPatch,
): Promise<PatchResult> {
  const id = current.id
  const revision = Number(prior.stream_version)
  if (prior.actor !== context.actor || prior.source !== 'tool:omb_update'
    || prior.action !== 'patch' || prior.event_type !== 'EntityPatched' || prior.stream_id !== id
    || prior.target_ids.length !== 1 || prior.target_ids[0] !== id
    || Number(prior.expected_revision) !== expectedRevision || revision !== expectedRevision + 1) {
    throw commandMismatch()
  }
  const { rows } = await client.query<{ before: unknown; after: unknown; created_at: Date }>(
    'select before, after, created_at from omb.audit_log where id = $1', [prior.id],
  )
  const audit = rows[0]
  if (audit === undefined) throw new OmbFailure(internal('缺少可验证的更新回执'))
  const after = auditImage(audit.after, revision)
  const before = auditImage(audit.before, expectedRevision)
  const beforeScope = toolPatchScope(before.attributes)
  const afterScope = toolPatchScope(after.attributes)
  if (beforeScope === undefined || afterScope === undefined || !jsonEqual(beforeScope, afterScope)
    || !sameScope(afterScope, scope, context.tenant)) {
    throw new OmbFailure(notFound(`实体不存在：${id}`))
  }
  let entity: Entity
  if (after.requestKey !== undefined) {
    if (requestKey !== after.requestKey) throw commandMismatch()
    if (after.receipt?.id !== id || after.receipt.kind !== current.kind || after.receipt.revision !== revision) {
      throw new OmbFailure(internal('缺少可验证的更新回执'))
    }
    entity = { ...after.receipt, attributes: after.attributes }
  } else {
    // 旧审计只能证明规范化后的写入意图，而非原始参数形态。
    // 使用写前镜像比较，不拿当前实体或后来填满的链重新校验。
    let input: PreparedPatch['input']
    try {
      input = prepare(legacyImage(current, before)).input
    } catch {
      throw commandMismatch()
    }
    if (!jsonEqual(input.attributes, after.attributes) || input.pinned !== after.pinned
      || (input.confidence ?? null) !== after.confidence || input.origin !== after.origin) throw commandMismatch()
    entity = legacyImage(current, after, audit.created_at)
  }
  const history = current.kind === 'state' ? await historyForReplay(client, prior.id, id, before, after.historyId, beforeScope) : undefined
  return { entity, ...(history === undefined ? {} : { history }), deduped: 'command' }
}
