import {
  isHostBoundDynamicKind,
  isMigratedDynamicSpec,
  type DynamicMigrationSource,
  type DynamicSourceFields,
  type MigratedDynamicReason,
  type MigratedDynamicSpec,
  type PortableDynamicMetadata,
  type PortableDynamicSpec,
} from '../domain/dynamic-spec.js'
import { isId } from '../domain/ids.js'
import { isPlainObject, type JsonValue } from '../domain/json.js'
import { parsePortableDynamicSpec } from '../domain/validation.js'
import type { PortableAttribute } from './types.js'

type Expression =
  | { readonly kind: 'static' }
  | { readonly kind: 'inert'; readonly reason: 'malformed' | 'host-bound' }
  | { readonly kind: 'migrated'; readonly spec: MigratedDynamicSpec; readonly fromValue: boolean }
  | { readonly kind: 'portable'; readonly spec: PortableDynamicSpec; readonly fromValue: boolean }

function hasEnvelope(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return isPlainObject(value) && Object.hasOwn(value, '$dynamic')
}

function expressionOf(attribute: PortableAttribute): Expression {
  const fromValue = hasEnvelope(attribute.value)
  if (attribute.valueKind === 'static' && attribute.expr === undefined && !fromValue) return { kind: 'static' }
  if (attribute.expr !== undefined && (fromValue || attribute.valueKind === 'static')) {
    return { kind: 'inert', reason: 'malformed' }
  }
  let expr = fromValue ? attribute.value : attribute.expr
  if (hasEnvelope(expr)) {
    // 旧快照可能把原始写入信封存到 expr 或 value。只接受一层、唯一键的信封。
    if (Object.keys(expr).length !== 1) return { kind: 'inert', reason: 'malformed' }
    expr = expr['$dynamic']
  }
  if (hasEnvelope(expr)) return { kind: 'inert', reason: 'malformed' }
  if (isMigratedDynamicSpec(expr)) return { kind: 'migrated', spec: expr, fromValue }
  if (isPlainObject(expr) && isHostBoundDynamicKind(expr['kind'])) return { kind: 'inert', reason: 'host-bound' }
  const spec = parsePortableDynamicSpec(expr)
  return spec === undefined ? { kind: 'inert', reason: 'malformed' } : { kind: 'portable', spec, fromValue }
}

function declaredIds(spec: PortableDynamicSpec): readonly string[] {
  switch (spec.kind) {
    case 'ref': return [spec.entityId]
    case 'template': return [...new Set(spec.refs?.map(ref => ref.entityId))]
    case 'regex': return spec.input.kind === 'ref' ? [spec.input.entityId] : []
  }
}

/** 仅描述可重绑定的声明式槽位；不扫描程序、模板文本、回退值或历史记录。 */
export function portableDynamicRefIds(attribute: PortableAttribute): readonly string[] {
  const expression = expressionOf(attribute)
  return expression.kind === 'portable' ? declaredIds(expression.spec) : []
}

function rebind(spec: PortableDynamicSpec, resolveId: (id: string) => string): PortableDynamicSpec {
  switch (spec.kind) {
    case 'ref': {
      const entityId = resolveId(spec.entityId)
      return entityId === spec.entityId ? spec : { ...spec, entityId }
    }
    case 'template': {
      if (spec.refs === undefined) return spec
      let changed = false
      const refs = spec.refs.map(ref => {
        const entityId = resolveId(ref.entityId)
        if (entityId === ref.entityId) return ref
        changed = true
        // 缺省别名是原实体 ID。显式保留旧别名让 {{原 ID}} 的模板字面量无需改写。
        return { ...ref, entityId, as: ref.as ?? ref.entityId }
      })
      return changed ? { ...spec, refs } : spec
    }
    case 'regex': {
      const input = spec.input
      if (input.kind === 'literal') return spec
      const entityId = resolveId(input.entityId)
      return entityId === input.entityId ? spec : { ...spec, input: { ...input, entityId } }
    }
  }
}

function sourceFieldsOf(attribute: PortableAttribute, includeValue: boolean): DynamicSourceFields {
  const { value, cachedValue, cachedAt, staleAfterMs, lastError } = attribute
  return {
    ...(includeValue && value !== undefined ? { value } : {}),
    ...(cachedValue !== undefined ? { cachedValue } : {}),
    ...(cachedAt !== undefined ? { cachedAt } : {}),
    ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
  }
}

function originalOf(attribute: PortableAttribute): DynamicMigrationSource {
  return {
    valueKind: attribute.valueKind,
    ...(attribute.expr === undefined ? {} : { expr: attribute.expr }),
    ...sourceFieldsOf(attribute, true),
  }
}

function wrapSuspended(
  attribute: PortableAttribute,
  reason: MigratedDynamicReason,
  missingReferenceIds?: readonly string[],
): MigratedDynamicSpec {
  return {
    kind: 'migrated',
    reason,
    original: originalOf(attribute),
    ...(missingReferenceIds === undefined ? {} : { missingReferenceIds }),
  }
}

function withDetached(
  metadata: PortableDynamicMetadata | undefined,
  fields: DynamicSourceFields,
): PortableDynamicMetadata {
  if (Object.keys(fields).length === 0) return metadata ?? {}
  return { ...metadata, detached: [...(metadata?.detached ?? []), fields] }
}

function dynamicRow(attribute: PortableAttribute, spec: MigratedDynamicSpec | PortableDynamicSpec): PortableAttribute {
  const { expr: prior, value, cachedValue, cachedAt, staleAfterMs, lastError, ...base } = attribute
  const expr = spec as unknown as JsonValue
  if (base.valueKind === 'dynamic' && prior === expr && value === undefined && cachedValue === undefined
    && cachedAt === undefined && staleAfterMs === undefined && lastError === undefined) return attribute
  return { ...base, valueKind: 'dynamic', expr }
}

/**
 * 规范本次导入将写入的属性。entityIds 是最终纳入快照的源 ID → 目标 ID 映射。
 * 未纳入的 ID 不查询目标库，也不沿用原 ID，以免连到恰好同 ID 的无关记录。
 * 旧缓存仅保留为原始记录：当前值须在目标环境重新计算或经授权明确重绑。
 */
export function normalizePortableDynamic(
  attribute: PortableAttribute,
  entityIds: ReadonlyMap<string, string>,
): PortableAttribute {
  const expression = expressionOf(attribute)
  if (expression.kind === 'static') return attribute
  if (expression.kind === 'inert') return dynamicRow(attribute, wrapSuspended(attribute, expression.reason))
  const detached = sourceFieldsOf(attribute, !expression.fromValue)
  if (expression.kind === 'migrated') {
    const spec = expression.spec
    return dynamicRow(attribute, Object.keys(detached).length === 0
      ? spec
      : { ...spec, portable: withDetached(spec.portable, detached) })
  }

  const missing: string[] = []
  const bindings = new Map<string, string>()
  for (const id of declaredIds(expression.spec)) {
    const target = entityIds.get(id)
    if (target === undefined || !isId(target)) missing.push(id)
    else bindings.set(id, target)
  }
  if (missing.length > 0) return dynamicRow(attribute, wrapSuspended(attribute, 'missing-reference', missing))
  const rebound = rebind(expression.spec, id => bindings.get(id) ?? id)
  const portable = withDetached(rebound.portable, detached)
  return dynamicRow(attribute, portable === rebound.portable ? rebound : { ...rebound, portable })
}
