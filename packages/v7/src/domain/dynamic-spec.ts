import { isJsonValue, isPlainObject, type JsonValue } from './json.js'

/** 写入校验与执行器共用硬上限；旧库中的配置也只能收紧预算。 */
export const MAX_CODE_CPU_MS = 100
export const MAX_CODE_MEMORY_MB = 16
export const MAX_CODE_BYTES = 32 * 1024
export const MAX_ATTRIBUTE_BYTES = 256 * 1024

/**
 * 动态属性值的 spec 形状（ARCHITECTURE-PLAN §3.2、SPEC §7）。
 *
 * spec 是**可持久化的数据**：落库在 `omb.attribute.expr`，由 DynamicResolver 在
 * 读取时解析（QuickJS/网络/文件都在适配器），domain 只定义形状与引用关系。
 * 静态值与动态值都在这里定义，避免 `entity.ts` 同时承载实体聚合与动态值契约。
 */

export interface RefSpec {
  readonly kind: 'ref'
  readonly entityId: string
  readonly attr?: string
  readonly fallback?: JsonValue
}

export interface TemplateSpec {
  readonly kind: 'template'
  readonly template: string
  readonly refs?: readonly { readonly entityId: string; readonly attr?: string; readonly as?: string }[]
}

export interface FileSpec {
  readonly kind: 'file'
  readonly path: string
  readonly extract?:
    | { readonly kind: 'text' }
    | { readonly kind: 'json'; readonly pointer?: string }
    | { readonly kind: 'regex'; readonly source: string; readonly flags?: string; readonly group?: number }
}

export interface RegexSpec {
  readonly kind: 'regex'
  readonly source: string
  readonly flags?: string
  readonly input: RefSpec | { readonly kind: 'literal'; readonly value: string }
  readonly group?: number
}

export interface CodeSpec {
  readonly kind: 'code'
  readonly source: string
  readonly timeoutMs?: number
  readonly memoryMb?: number
}

export interface TaskSpec {
  readonly kind: 'task'
  readonly source: 'subagent' | 'team' | 'job'
  readonly id: string
  readonly field?: string
}

export interface UrlSpec {
  readonly kind: 'url'
  readonly url: string
  readonly jsonPath?: string
  readonly allowlist?: readonly string[]
}

type HostBoundDynamicSpec = FileSpec | CodeSpec | TaskSpec | UrlSpec

/** 来自快照的旧值与缓存信息仅作溯源，不进入运行态缓存。旧格式字段值以 JSON 原样保留。 */
export type DynamicSourceFields = {
  readonly value?: JsonValue
  readonly cachedValue?: JsonValue
  readonly cachedAt?: JsonValue
  readonly staleAfterMs?: JsonValue
  readonly lastError?: JsonValue
}

export type DynamicMigrationSource = DynamicSourceFields & {
  readonly valueKind: 'static' | 'dynamic'
  readonly expr?: JsonValue
}

export type PortableDynamicMetadata = {
  readonly detached?: readonly DynamicSourceFields[]
}

/** `portable` 标记将整个解析路径限制在可移植表达式，不能间接调用宿主能力。 */
export type PortableDynamicSpec = (RefSpec | TemplateSpec | RegexSpec) & {
  readonly portable?: PortableDynamicMetadata
}

export type MigratedDynamicReason = 'host-bound' | 'malformed' | 'missing-reference'

/** 暂停的迁移表达式。original 仅是数据；启用时须用正常授权更新提供新的动态 spec。 */
export type MigratedDynamicSpec = {
  readonly kind: 'migrated'
  readonly reason: MigratedDynamicReason
  readonly original: DynamicMigrationSource
  readonly missingReferenceIds?: readonly string[]
  readonly portable?: PortableDynamicMetadata
}

export type DynamicSpec = PortableDynamicSpec | HostBoundDynamicSpec | MigratedDynamicSpec

export function isPortableDynamicKind(kind: unknown): kind is PortableDynamicSpec['kind'] {
  return kind === 'ref' || kind === 'template' || kind === 'regex'
}

export function isHostBoundDynamicKind(kind: unknown): kind is HostBoundDynamicSpec['kind'] {
  return kind === 'file' || kind === 'code' || kind === 'task' || kind === 'url'
}

export function isPortableDynamicMetadata(value: unknown): value is PortableDynamicMetadata {
  if (!isPlainObject(value)) return false
  return Object.entries(value).every(([key, item]) => key === 'detached'
    ? Array.isArray(item) && item.every(fields =>
      isPlainObject(fields) && Object.values(fields).every(field => isJsonValue(field)),
    )
    : isJsonValue(item))
}

export function isMigratedDynamicSpec(value: unknown): value is MigratedDynamicSpec {
  if (!isPlainObject(value) || value['kind'] !== 'migrated') return false
  const reason = value['reason']
  if (reason !== 'host-bound' && reason !== 'malformed' && reason !== 'missing-reference') return false
  const original = value['original']
  if (!isPlainObject(original) || (original['valueKind'] !== 'static' && original['valueKind'] !== 'dynamic')) return false
  const missing = value['missingReferenceIds']
  if (missing !== undefined && (!Array.isArray(missing) || !missing.every(id => typeof id === 'string'))) return false
  return value['portable'] === undefined || isPortableDynamicMetadata(value['portable'])
}

export interface StaticAttributeValue {
  readonly kind: 'static'
  readonly value: JsonValue
}

export interface DynamicAttributeValue {
  readonly kind: 'dynamic'
  readonly spec: DynamicSpec
  readonly cachedValue?: JsonValue
  readonly cachedAt?: string
  readonly staleAfterMs?: number
  readonly lastError?: string
  /**
   * 读取期标记（不落库）：上游实体更新后依赖失效、本轮没有刷新成功时置真。
   * 此时 `cachedValue` 会被**有意省略**，调用方必须把该属性当成不可用而不是旧值。
   */
  readonly stale?: boolean
  /** 失效原因（`dependency:<operation>:<rootEntityId>`）；只在 `stale=true` 时出现。 */
  readonly staleReason?: string
}

export type AttributeValue = StaticAttributeValue | DynamicAttributeValue

/** 属性输入：普通 JSON 是静态值；`{ $dynamic: spec }` 是动态值。 */
export type RawAttributeValue = JsonValue | { readonly $dynamic: DynamicSpec }
