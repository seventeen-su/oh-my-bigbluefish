import type { Entity, EntityKind, PatchEntityInput } from '../domain/entity.js'
import type { AuditAuthorization } from '../domain/audit.js'
import { getAttribute, isArchived } from '../domain/entity-access.js'
import { MAX_CHAIN_MEMBERS } from '../domain/chain.js'
import { entityFieldError } from './remember.js'
import { validationError } from '../domain/validation-result.js'
import { OmbFailure, err, invalid, notFound, ok, type Result } from '../domain/errors.js'
import { deriveReferences, deriveSearchText, deriveTriggers, normalizeWrite } from '../domain/validation.js'
import type { Clock } from '../ports/clock.js'
import type { Embedder } from '../ports/embedding.js'
import type { JobQueue, Logger } from '../ports/jobs.js'
import type { PatchResult, PreparedPatch, Store, WriteOptions } from '../ports/store.js'
import { preparePatchWrite } from './commands/patch.js'
import { embeddingBody, embeddingText, populateEmbedding, type EmbeddingStatus } from './embedding.js'

export interface UpdateOutput extends PatchResult {
  /**
   * 本次更新触发的嵌入刷新结果。`undefined` 表示正文没有变化（或刷新被降级跳过），
   * 没有触碰向量；`queued` 表示已删除旧向量行并入队 `omb.embed` 重建。
   */
  readonly embedding?: EmbeddingStatus
}

export interface UpdateServiceDeps {
  readonly store: Store
  readonly embedder?: Embedder
  readonly jobs?: JobQueue
  readonly clock?: Clock
  readonly logger?: Logger
  /**
   * 仅供未在写事务内清理旧向量的适配器使用。PostgreSQL 在正文变更时同步失效。
   */
  readonly invalidateEmbedding?: (entityId: string) => Promise<void>
}

/** 更新的幂等/证据与执行者参数；`commandId` 让工具重试不重复 bump revision。 */
export interface UpdateOptions extends WriteOptions {
  /** 仅由带稳定 callId 的工具入口提供；空对象表示宿主未解析到项目，只能写 global。 */
  readonly toolAuthorization?: Pick<AuditAuthorization, 'tenant'>
}

export interface UpdateInput extends PatchEntityInput {
  /** 调用方只给新增成员。持久层仍接收完整 group 和调用方原始的 expectedRevision。 */
  readonly appendGroup?: readonly string[]
}

function resolvePatch(entity: Entity, input: UpdateInput): Result<PatchEntityInput> {
  const shape = entityFieldError(entity.kind, input)
  if (shape !== undefined) return err(shape)
  const { appendGroup, ...patch } = input
  const names = Object.keys(input.attrs ?? {}).map(name => name.trim())
  if (names.length === 0 && !Object.entries(input).some(([name, value]) =>
    !['id', 'expectedRevision', 'attrs', 'origin'].includes(name) && value !== undefined)) {
    return err(invalid('请指定要更新的属性或字段'))
  }
  const reserved = names.find(name => entity.attributes.some(attr => attr.required && attr.name === name))
  if (reserved !== undefined) return err(invalid(`必填属性 ${reserved} 必须放顶层，不能通过 attrs 修改或删除`))
  if (entity.kind === 'memory' && patch.title !== undefined) {
    if (names.includes('title')) return err(invalid('title 和 attrs.title 只能指定一处'))
    const { title, ...rest } = patch
    return ok({ ...rest, attrs: { ...rest.attrs, title } })
  }
  if (appendGroup === undefined) return ok(patch)
  if (appendGroup.length === 0 || appendGroup.length > MAX_CHAIN_MEMBERS) {
    return err(invalid(`appendGroup 必须包含 1–${MAX_CHAIN_MEMBERS} 个成员`))
  }
  // 只能使用属性真源，不能从经可见性过滤或截断的图扩展结果重建成员。
  const attr = getAttribute(entity, 'group')
  const current = attr?.value.kind === 'static' ? attr.value.value : undefined
  if (!Array.isArray(current) || !current.every((id): id is string => typeof id === 'string')) {
    return err(invalid('缺少完整 group，无法安全追加'))
  }
  const group = [...new Set([...current, ...appendGroup])]
  if (group.length > MAX_CHAIN_MEMBERS) return err(invalid(`追加后超过 ${MAX_CHAIN_MEMBERS} 个成员，请另建链`))
  return ok({ ...patch, group })
}

export class UpdateService {
  constructor(private readonly deps: UpdateServiceDeps) {}

  /**
   * 更新实体。`patch.expectedRevision` 必填：调用方必须先从写入回执或历史查询
   * 拿到版本再提交；缺失时直接拒绝，不提供“默认覆盖最新版本”的兼容路径。
   *
   * `options` 既是幂等/证据参数，也携带 actor/source（默认 model），写进审计与冲突差异；
   * 它与补丁字段分开，避免把身份信息混进属性校验。
   */
  async update(patch: UpdateInput, options: UpdateOptions = {}): Promise<Result<UpdateOutput>> {
    try {
      if (patch.expectedRevision === undefined) {
        return err(invalid(
          '更新必须携带 expectedRevision（先用 omb_history(id,limit=0) 读取当前 revision 再提交，避免覆盖并发修改）',
          { field: 'expectedRevision' },
        ))
      }
      if (!Number.isInteger(patch.expectedRevision) || patch.expectedRevision < 1) {
        return err(invalid('expectedRevision 必须是正整数', { field: 'expectedRevision' }))
      }
      const expectedRevision = patch.expectedRevision
      let bodyBefore = ''
      const prepare = (entity: Entity): PreparedPatch => {
        if (isArchived(entity)) throw new OmbFailure({ code: 'archived', message: `实体已归档：${patch.id}` })
        // 不接受“猜未来版本”：若并发写恰好推进到该版本，旧快照合成的补丁会越过 CAS。
        if (expectedRevision > entity.revision) {
          throw new OmbFailure({ code: 'conflict', message: '版本超前，请先用 omb_history 复核当前内容',
            details: { expectedRevision, currentRevision: entity.revision } })
        }
        const resolved = resolvePatch(entity, patch)
        if (!resolved.ok) throw new OmbFailure(resolved.error)
        bodyBefore = embeddingBody(entity.kind, entity.attributes)
        const normalized = normalizeWrite(preparePatchWrite(entity, resolved.value))
        if (!normalized.ok) throw new OmbFailure(validationError(normalized.errors))
        return { input: normalized.value, patch: resolved.value }
      }

      const { toolAuthorization, commandId, actor } = options
      let result: PatchResult
      if (toolAuthorization !== undefined && this.deps.store.patchTool !== undefined) {
        if (!commandId || !actor || options.source !== 'tool:omb_update') {
          return err(invalid('工具更新必须携带可信的命令标识和执行者'))
        }
        result = await this.deps.store.patchTool(patch, prepare, { ...toolAuthorization, commandId, actor })
      } else {
        const entity = await this.deps.store.get(patch.id, { includeArchived: false })
        if (entity === undefined) return err(notFound(`实体不存在或已归档：${patch.id}`))
        const { input, patch: resolved } = prepare(entity)
        result = await this.deps.store.patch(input, resolved, {
          searchText: deriveSearchText(input.attributes),
          triggers: deriveTriggers(input.attributes),
          references: deriveReferences(input.attributes),
        }, options)
      }
      // 重复命令返回首次结果：没有发生新写入，不能重建向量/改判失败。
      if (result.deduped !== undefined) return ok(result)
      // 只有写入成功之后才可能失效/入队：失败路径不能留下 stale 标记或队列任务。
      const embedding = await this.refreshEmbedding(result.entity.kind, result.entity.id, bodyBefore)
      return ok(embedding === undefined ? result : { ...result, embedding })
    } catch (error) {
      if (error instanceof OmbFailure) return err(error.error)
      return err({ code: 'internal', message: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * 正文变化才重建向量。旧向量是否失效、是否入队由 `populateEmbedding` 决定；
   * 刷新阶段任何失败都只降级（日志 + 跳过），不能把已经落库的更新改判成失败。
   */
  private async refreshEmbedding(kind: EntityKind, entityId: string, bodyBefore: string): Promise<EmbeddingStatus | undefined> {
    if (this.deps.embedder === undefined) return undefined
    let fresh: Entity | undefined
    try {
      // patch 后从属性行读回权威文本（动态缓存值由 store 保留，派生文本必须与视图同源）。
      fresh = await this.deps.store.get(entityId, { includeArchived: true })
    } catch (error) {
      this.deps.logger?.warn('更新后读取权威属性失败，跳过嵌入刷新', {
        at: this.deps.clock?.iso(),
        entityId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
    if (fresh === undefined) return undefined
    if (embeddingBody(kind, fresh.attributes) === bodyBefore) return undefined
    return populateEmbedding(this.deps, entityId, embeddingText(fresh.attributes), {
      invalidate: this.deps.invalidateEmbedding,
      expectedRevision: fresh.revision,
    })
  }
}
