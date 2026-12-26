import type { Attribute, Entity, Scope } from '../domain/entity.js'
import type { DependencyStaleMark } from '../domain/dependency.js'
import { isHostBoundDynamicKind, type DynamicAttributeValue } from '../domain/dynamic-spec.js'
import { scopeKey, scopeOf } from '../domain/entity-access.js'
import type { JsonValue } from '../domain/json.js'
import { OmbFailure, toOmbError } from '../domain/errors.js'
import type { Clock } from '../ports/clock.js'
import type { DynamicContext, DynamicResolver } from '../ports/dynamic.js'
import type { TaskReader } from '../ports/task.js'
import type { Store } from '../ports/store.js'

const DEFAULT_STALE_MS = 5 * 60 * 1000

export interface DynamicServiceDeps {
  readonly store: Store
  readonly resolver: DynamicResolver
  readonly clock: Clock
  readonly readFile?: DynamicContext['readFile']
  readonly taskReader?: TaskReader
}

export interface DynamicRefreshOptions {
  readonly projectRoot?: string
  readonly projectKey?: string
  readonly max?: number
  readonly signal?: AbortSignal
  readonly force?: boolean
  /** 发起读取的会话；task 动态值读取 owned job 时必须传。 */
  readonly caller?: string
}

/** 活动动态值用 `$dynamic` 传递；暂停的原始值和源主机缓存不进入解析上下文。 */
function rawValueOf(attribute: Attribute): JsonValue | undefined {
  if (attribute.value.kind === 'static') return attribute.value.value
  const { spec } = attribute.value
  if (spec.kind === 'migrated') return undefined
  const runtimeSpec = 'portable' in spec && spec.portable !== undefined ? { ...spec, portable: {} } : spec
  return { $dynamic: runtimeSpec } as unknown as JsonValue
}

function staleAt(attribute: Attribute): number | undefined {
  if (attribute.value.kind !== 'dynamic') return undefined
  const cachedAt = attribute.value.cachedAt
  if (cachedAt === undefined) return 0
  const parsed = Date.parse(cachedAt)
  if (!Number.isFinite(parsed)) return 0
  return parsed + (attribute.value.staleAfterMs ?? DEFAULT_STALE_MS)
}

function markKey(name: string, ordinal: number): string {
  return `${name}\u0000${ordinal}`
}

function marksOf(marks: readonly DependencyStaleMark[]): Map<string, DependencyStaleMark> {
  return new Map(marks.map(mark => [markKey(mark.attrName, mark.ordinal), mark]))
}

/**
 * 刷新顺序：依赖标记优先（depth 小 = 直接依赖在前，同深度按标记时间早的在前），
 * 其余按 TTL 到期时间早的在前。`max` 用完后剩余标记保持 stale，不静默返回旧值。
 */
function refreshRank(attribute: Attribute, mark: DependencyStaleMark | undefined): readonly [number, number, number] {
  if (mark !== undefined) return [0, mark.depth, Date.parse(mark.markedAt) || 0]
  return [1, 0, staleAt(attribute) ?? 0]
}

/**
 * 读取期收口：仍未刷新成功的依赖标记 → 返回 `stale:true` + 原因，并**删除 cachedValue**。
 * 数据库里的旧值仍保留（失败不清缓存，符合 ADR-0002），但读取方拿不到它。
 */
function annotateStale(entity: Entity, marks: readonly DependencyStaleMark[]): Entity {
  if (marks.length === 0) return entity
  const byAttribute = marksOf(marks)
  return {
    ...entity,
    attributes: entity.attributes.map(attribute => {
      if (attribute.value.kind !== 'dynamic') return attribute
      const mark = byAttribute.get(markKey(attribute.name, attribute.ordinal))
      if (mark === undefined) return attribute
      const value = attribute.value
      const staleValue: DynamicAttributeValue = {
        kind: 'dynamic',
        spec: value.spec,
        ...(value.cachedAt !== undefined ? { cachedAt: value.cachedAt } : {}),
        ...(value.staleAfterMs !== undefined ? { staleAfterMs: value.staleAfterMs } : {}),
        ...(value.lastError !== undefined ? { lastError: value.lastError } : {}),
        stale: true,
        staleReason: mark.reason,
      }
      return { ...attribute, value: staleValue }
    }),
  }
}

export class DynamicService {
  constructor(private readonly deps: DynamicServiceDeps) {}

  /**
   * 读取实体并只刷新过期/依赖失效的动态属性；失败写 last_error，不清旧缓存。
   *
   * 依赖失效先于 TTL：同一属性带 `omb.dynamic_stale` 标记时不看 `stale_after_ms`；
   * 刷新顺序按 depth（直接依赖在前）→ 标记时间；刷新成功后清除标记。
   */
  async refreshEntity(entity: Entity, options: DynamicRefreshOptions = {}): Promise<Entity> {
    if (entity.archivedAt !== undefined || entity.lifecycle !== 'active' || !entity.isCurrent) return entity
    const now = this.deps.clock.iso()
    const nowMs = Date.parse(now)
    const dynamic = entity.attributes.filter(attribute =>
      attribute.value.kind === 'dynamic' && attribute.value.spec.kind !== 'migrated',
    )
    if (dynamic.length === 0) return entity
    const scope = scopeOf(entity)
    // 后台 refresh 没有调用方传入 projectRoot：projectKey 现在是稳定 projectId（remote URL /
    // 指纹），**不是路径**。只有 file 动态值需要路径根，所以按需从身份注册表取该项目的
    // 最近工作区根；查不到时退回旧语义（迁移前的 projectKey 就是 git root 路径），两者都
    // 没有时 file 动态值被 path-guard 拒绝——宁可不读，也不把 projectId 当路径去猜。
    const needsProjectRoot = dynamic.some(attribute => attribute.value.kind === 'dynamic' && attribute.value.spec.kind === 'file')
    const sameProject = scope.kind === 'project' && (options.projectKey ?? options.projectRoot) === scope.projectKey
    const projectRoot = (sameProject ? options.projectRoot : undefined)
      ?? (needsProjectRoot ? await this.projectRootFor(scope) : undefined)
    const effectiveOptions = { ...options, projectRoot, projectKey: scopeKey(scope) }
    const marks = await this.deps.store.dependencyMarks(entity.id)
    const markByAttribute = marksOf(marks)
    const ordered = [...dynamic].sort((left, right) => {
      const a = refreshRank(left, markByAttribute.get(markKey(left.name, left.ordinal)))
      const b = refreshRank(right, markByAttribute.get(markKey(right.name, right.ordinal)))
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || left.ordinal - right.ordinal
    })
    let refreshed = 0
    let context: DynamicContext | undefined
    for (const attribute of ordered) {
      if (attribute.value.kind !== 'dynamic') continue
      const mark = markByAttribute.get(markKey(attribute.name, attribute.ordinal))
      const due = staleAt(attribute)
      // 依赖失效不看 TTL；没有标记时保持现有 stale_after_ms 惰性刷新行为。
      if (options.force !== true && mark === undefined && due !== undefined && due > nowMs) continue
      if (refreshed >= (options.max ?? 4)) break
      refreshed += 1
      options.signal?.throwIfAborted()
      context ??= this.contextFor(effectiveOptions, entity.attributes)
      let value: JsonValue | undefined
      let failure: string | undefined
      try {
        value = await this.deps.resolver.resolve(attribute.value.spec, context)
      } catch (error) {
        failure = toOmbError(error).message
      }
      // 写库错误不属于求值错误；不能重试成一次覆盖新缓存的失败写入。
      options.signal?.throwIfAborted()
      await this.deps.store.setAttributeCache(entity.id, attribute.name, attribute.ordinal, value, now, failure, {
        revision: entity.revision, cachedAt: attribute.value.cachedAt, markToken: mark?.token,
      })
    }
    if (refreshed === 0) return annotateStale(entity, marks)
    const reloaded = await this.deps.store.get(entity.id, { includeArchived: true })
    if (reloaded === undefined) throw new OmbFailure({ code: 'not-found', message: '刷新目标已不可用' })
    // 即使最初没有标记，也可能在异步解析时发生新的依赖写入。
    const remaining = await this.deps.store.dependencyMarks(entity.id)
    return annotateStale(reloaded, remaining)
  }

  async refreshById(id: string, options: DynamicRefreshOptions = {}): Promise<Entity | undefined> {
    const entity = await this.deps.store.get(id, { includeArchived: true })
    if (entity === undefined) return undefined
    return this.refreshEntity(entity, options)
  }

  /** 动态文件属性的 path-guard 根：身份注册表 > 旧 projectKey（迁移前就是路径）。 */
  private async projectRootFor(scope: Scope): Promise<string | undefined> {
    if (scope.kind !== 'project') return undefined
    const lookup = this.deps.store.projectRootOf
    if (lookup !== undefined) {
      try {
        const root = await lookup.call(this.deps.store, scope.projectKey)
        if (root !== undefined && root.trim().length > 0) return root
      } catch {
        // 注册表不可读（未迁移/库抖动）时退回旧语义，不让动态刷新整批失败。
      }
    }
    return /^(?:\/(?!\/)|[a-z]:[\\/])/iu.test(scope.projectKey) ? scope.projectKey : undefined
  }

  private contextFor(
    options: DynamicRefreshOptions,
    attributes?: readonly Attribute[],
  ): DynamicContext {
    const attrs: Record<string, JsonValue> = Object.create(null)
    for (const attribute of attributes ?? []) {
      const value = rawValueOf(attribute)
      if (value !== undefined) attrs[attribute.name] = value
    }
    return {
      depth: 0,
      now: this.deps.clock.iso(),
      attrs,
      ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      getAttribute: async (targetId: string, attr?: string): Promise<JsonValue | undefined> => {
        const entity = await this.deps.store.get(targetId, { includeArchived: true })
        if (entity === undefined) return undefined
        // 单字段和整组引用遵守相同的边界。跨项目可以读取静态值，但不转发文件、任务等宿主表达式。
        const sameScope = scopeKey(scopeOf(entity)) === options.projectKey
        const readable = (attribute: Attribute): boolean => sameScope || attribute.value.kind !== 'dynamic'
          || !isHostBoundDynamicKind(attribute.value.spec.kind)
        if (attr !== undefined) {
          const attribute = entity.attributes.find(item => item.name === attr)
          return attribute === undefined || !readable(attribute) ? undefined : rawValueOf(attribute)
        }
        const record: Record<string, JsonValue> = Object.create(null)
        // 引用不带 attr 时返回全部属性，包括 title/status/time 等必填属性；
        // 不能只返回可选属性，否则 ref 只能取到用户随手写的字段。
        for (const attribute of entity.attributes) {
          if (!readable(attribute)) continue
          const value = rawValueOf(attribute)
          if (value !== undefined) record[attribute.name] = value
        }
        return record
      },
      readFile: async (path, root, maxBytes): Promise<string> => {
        if (this.deps.readFile === undefined) {
          throw new OmbFailure({ code: 'unsupported', message: '宿主未提供文件读取能力' })
        }
        return this.deps.readFile(path, root, maxBytes)
      },
      readTask: async (source, id, field): Promise<JsonValue | undefined> => {
        if (this.deps.taskReader === undefined) return undefined
        return this.deps.taskReader.read(source, id, field, options.caller)
      },
    }
  }
}
