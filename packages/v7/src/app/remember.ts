import type { Clock } from '../ports/clock.js'
import type { WriteOptions, WriteResult } from '../ports/store.js'
import type { EntityKind, PatchEntityInput, WriteEntityInput } from '../domain/entity.js'
import { validationError } from '../domain/validation-result.js'
import { err, invalid, ok, type Result, type OmbError } from '../domain/errors.js'
import { deriveReferences, deriveSearchText, deriveTriggers, normalizeWrite } from '../domain/validation.js'
import { populateEmbedding, type EmbeddingDeps, type EmbeddingStatus } from './embedding.js'

export type { EmbeddingStatus } from './embedding.js'

export interface RememberOutput extends WriteResult {
  readonly embedding: EmbeddingStatus
}

export interface RememberDeps extends EmbeddingDeps {
  readonly clock: Clock
}

/**
 * 写入的幂等/证据参数：`commandId` 由工具运行时按调用身份生成（同一调用重试复用）；
 * `evidence` 是本次观察的来源证据（写事务内落证据账本，内容去重时并入原实体）。
 * `actor`/`source` 是服务端派生的审计身份（工具路径为 assistant:<session> + tool:*），
 * 与实体内容 origin 分开。
 */
export type RememberOptions = Pick<
  WriteOptions,
  'commandId' | 'correlationId' | 'evidence' | 'actor' | 'source'
>

/** 在创建参数分流、补丁合并之前检查意图，避免不适用的字段被静默丢弃。 */
export function entityFieldError(kind: EntityKind, fields: {
  readonly category?: PatchEntityInput['category']
  readonly status?: PatchEntityInput['status']
  readonly time?: PatchEntityInput['time']
  readonly group?: PatchEntityInput['group']
  readonly appendGroup?: PatchEntityInput['group']
}): OmbError | undefined {
  if (kind === 'state_version') return invalid('历史版本只读，请更新原状态机')
  if (fields.category !== undefined && kind !== 'memory') return invalid(`kind=${kind} 不接受 category；事实、线索和事件用 memory`)
  if ((fields.status !== undefined || fields.time !== undefined) && kind !== 'state') {
    return invalid(`kind=${kind} 不接受顶层 status/time；跟踪进度请用 state`)
  }
  if (fields.group !== undefined || fields.appendGroup !== undefined) {
    if (kind !== 'chain') return invalid(`kind=${kind} 不接受 group/appendGroup；组织成员请用 chain`)
    if (fields.group !== undefined && fields.appendGroup !== undefined) return invalid('group 是整体替换，不能同时用 appendGroup 追加')
  }
  return undefined
}

export class RememberService {
  constructor(private readonly deps: RememberDeps) {}

  async remember(input: WriteEntityInput, options: RememberOptions = {}): Promise<Result<RememberOutput>> {
    const shape = entityFieldError(input.kind, input)
    if (shape !== undefined) return err(shape)
    const normalized = normalizeWrite(input)
    if (!normalized.ok) return err(validationError(normalized.errors))
    const derived = {
      searchText: deriveSearchText(normalized.value.attributes),
      triggers: deriveTriggers(normalized.value.attributes),
      references: deriveReferences(normalized.value.attributes),
    }
    const written = await this.deps.store.write(normalized.value, derived, options)
    // 内容复用没有新文本/新实体：原实体已有向量，不重复入队嵌入。
    const embedding: EmbeddingStatus = written.deduped !== undefined
      ? 'reused'
      : await populateEmbedding(this.deps, written.entity.id, derived.searchText, { expectedRevision: written.entity.revision })
    return ok({ ...written, embedding })
  }
}

export type RememberError = OmbError
