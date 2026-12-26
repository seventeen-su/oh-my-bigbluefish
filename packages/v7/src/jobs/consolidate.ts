import { createHash } from 'node:crypto'
import { isCategory, isStateStatus } from '../domain/entity.js'
import type { Entity, EntityKind, StateStatus, WriteEntityInput } from '../domain/entity.js'
import type { RawAttributeValue } from '../domain/dynamic-spec.js'
import { attributeValue, getAttribute, scopeKey, scopeOf } from '../domain/entity-access.js'
import { summarizeEvidence, shouldPromoteClue, type EvidenceRecord } from '../domain/evidence.js'
import type { JsonValue } from '../domain/json.js'
import { isPlainObject } from '../domain/json.js'
import { OmbFailure, type OmbError } from '../domain/errors.js'
import { tokenize } from '../domain/text.js'
import { normalizeWrite, deriveReferences, deriveSearchText, deriveTriggers } from '../domain/validation.js'
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../ports/jobs.js'
import type { BrokenReference, MaintenanceQueries } from '../ports/maintenance.js'
import type { AuditEntry } from '../ports/observability.js'
import type { SimilarEntity, Store, WriteOptions, WriteResult } from '../ports/store.js'
import { evidenceForArtifact, verificationEvidence } from '../app/evidence.js'
import { UpdateService } from '../app/update.js'
import { actorKindOf } from '../app/commands/index.js'
import type { DynamicRefreshOptions } from '../app/dynamic.js'
import type { Embedder } from '../ports/embedding.js'

/** 后台刷新只需要“按 id 刷新并返回刷新后实体”，不依赖整个 DynamicService 类。 */
export interface DynamicRefresher {
  refreshById(id: string, options?: DynamicRefreshOptions): Promise<Entity | undefined>
}

export interface ConsolidationDeps {
  readonly store: Store
  readonly queries: MaintenanceQueries
  readonly updateService: UpdateService
  readonly clock: Clock
  readonly logger?: Logger
  /** 有动态属性时注册 omb.refresh；测试/无动态属性时可省。 */
  readonly dynamic?: DynamicRefresher
  /** 有嵌入器时注册 omb.embed-sweep，补齐历史/抽取实体的向量。 */
  readonly embedder?: Embedder
}

const TITLE_MAX = 80
/** 自动思维链标题上限（REQUIREMENTS §5 的组标题由系统生成，不超过 120 字符）。 */
const CHAIN_TITLE_MAX = 120
/** 自动成组至少需要两个相似成员；候选自己不算。 */
const AUTO_GROUP_MIN = 2
/** 自动成组不嵌入其他链；手工链仍允许嵌套。 */
const GROUPABLE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>(['memory', 'state', 'state_version'])

function redact(text: string, max = 4_000): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function mapStatus(value: unknown): StateStatus {
  if (value === 'completed' || value === 'done') return 'completed'
  if (value === 'blocked') return 'blocked'
  if (value === 'waiting' || value === 'pending') return 'waiting'
  if (value === 'discarded' || value === 'cancelled') return 'discarded'
  if (value === 'not_started' || value === 'todo') return 'not_started'
  return 'in_progress'
}

function numbersOf(text: string): string[] {
  return [...text.matchAll(/\d+(?:\.\d+)?/g)].map(match => match[0]).sort()
}

function hasNegation(text: string): boolean {
  return /(?:不|没|无|未|禁止|\b(?:never|not|no)\b)/i.test(text)
}

function jaccard(left: readonly string[], right: readonly string[]): number {
  const a = new Set(left)
  const b = new Set(right)
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

function combinedText(entity: Entity, fallback = ''): string {
  const title = attributeValue(entity, 'title')
  const body = attributeValue(entity, 'body')
  return [typeof title === 'string' ? title : '', typeof body === 'string' ? body : ''].filter(Boolean).join('\n') || fallback
}

function optionalAttrs(entity: Entity): Record<string, RawAttributeValue> {
  const attrs: Record<string, RawAttributeValue> = {}
  for (const attribute of entity.attributes) {
    if (attribute.required) continue
    attrs[attribute.name] = attribute.value.kind === 'static'
      ? attribute.value.value
      : { $dynamic: attribute.value.spec }
  }
  return attrs
}

async function writeCandidate(
  store: Store,
  input: WriteEntityInput,
  options: WriteOptions = {},
): Promise<WriteResult | undefined> {
  const normalized = normalizeWrite(input)
  if (!normalized.ok) return undefined
  const derived = {
    searchText: deriveSearchText(normalized.value.attributes),
    triggers: deriveTriggers(normalized.value.attributes),
    references: deriveReferences(normalized.value.attributes),
  }
  return await store.write(normalized.value, derived, options)
}

async function linkSimilar(deps: ConsolidationDeps, sourceId: string, similar: WriteResult['similarEntities']): Promise<number> {
  let linked = 0
  for (const item of similar.slice(0, 2)) {
    if (item.id === sourceId || item.archived) continue
    try {
      const result = await deps.store.link({
        fromId: sourceId,
        toId: item.id,
        relation: 'related_to',
        strength: Math.max(0, Math.min(1, item.score)),
        source: 'job',
        origin: 'job',
      })
      if (result.created) linked += 1
    } catch (error) {
      deps.logger?.warn(`抽取后补链失败：${sourceId} -> ${item.id}`, error)
    }
  }
  return linked
}

function autoGroupCommandId(key: string): string {
  // 大型图的成员列表可能超过 commandId 长度上限，属性仍保留可查询的完整组键。
  return `job:auto-group:${createHash('sha256').update(key).digest('hex')}`
}

function groupableMembers(sourceId: string, similar: readonly SimilarEntity[]): SimilarEntity[] {
  const seen = new Set<string>([sourceId])
  const members: SimilarEntity[] = []
  for (const item of similar) {
    if (seen.has(item.id) || item.archived) continue
    if (!GROUPABLE_KINDS.has(item.kind)) continue
    seen.add(item.id)
    members.push(item)
  }
  return members
}

/**
 * 抽取候选写入/更新后，若与至少两个活跃记忆/状态机相似，就补一条自动思维链。
 *
 * 与 link-suggest 分工：这里只用抽取时拿到的相似实体成组，不读共同召回统计；
 * autoGroupKey 统一带 `extract:` 前缀，避免和 link-suggest 的成员组键互相压制。
 * 组是候选中心的：候选 + 相似成员；重复处理同一候选时靠 autoGroupKey 短路。
 */
async function autoGroupSimilar(deps: ConsolidationDeps, source: Entity, similar: readonly SimilarEntity[]): Promise<boolean> {
  // 只有当前有效条目参与自动成组；被取代/被证伪/归档的条目不再是当前事实。
  if (source.archivedAt !== undefined || source.lifecycle !== 'active') return false
  const members = groupableMembers(source.id, similar)
  if (members.length < AUTO_GROUP_MIN) return false
  // 以候选为中心的组键：同一个候选重复抽取（写入后又被更新）不会建第二条自动链。
  const key = `extract:candidate:${source.id}`
  try {
    if ((await deps.store.findByAttribute?.('autoGroupKey', key, 'chain')) !== undefined) return false
    const ids = [source.id, ...members.map(item => item.id)]
    const summaryById = new Map((await deps.store.summaries(ids)).map(item => [item.id, item]))
    const labels = members.slice(0, 2).map(item => {
      const summary = summaryById.get(item.id)
      const label = summary?.title ?? item.title
      if (label !== undefined && label.trim().length > 0) return label.trim()
      return (summary?.snippet ?? '').slice(0, 20)
    }).filter(label => label.length > 0)
    const title = `自动分组：${labels.join(' / ') || `${ids.length} 条抽取相似`}`.slice(0, CHAIN_TITLE_MAX)
    const candidate: WriteEntityInput = {
      kind: 'chain',
      scope: { kind: 'global' },
      title,
      group: ids,
      origin: 'job',
      attrs: { autoGroupKey: key, source: 'extract' },
    }
    // chain 的写入审计由 store.write 记账（actor=origin=job），不另造 action。
    const result = await writeCandidate(deps.store, candidate, { commandId: autoGroupCommandId(key) })
    if (result !== undefined) return result.deduped === undefined
    deps.logger?.warn(`抽取后自动成组被校验拒绝：${source.id}`)
    return false
  } catch (error) {
    deps.logger?.warn(`抽取后自动成组失败：${source.id}`, error)
    return false
  }
}

/** 后台任务的执行者/来源：审计里必须能区分 AI、job 与自动刷新。 */
const SYSTEM_REFRESH = 'system:refresh'
const JOB_EXTRACT = 'job:extract'
const JOB_DEDUPE = 'job:dedupe'
const JOB_CLUE_PROMOTE = 'job:clue-promote'
const JOB_FORGET = 'job:forget'

/** 只把 `recordAudit` 绑定回 store 实例（方法依赖 this）；没有实现时返回空 writer，审计降级。 */
function skipAuditWriter(
  store: Pick<Partial<Store>, 'recordAudit'>,
  logger?: Logger,
): { readonly recordAudit?: (entry: AuditEntry) => Promise<number>; readonly logger?: Logger } {
  const recordAudit = store.recordAudit?.bind(store)
  return {
    ...(recordAudit === undefined ? {} : { recordAudit }),
    ...(logger === undefined ? {} : { logger }),
  }
}

/**
 * 自动任务遇到 CAS 冲突时不覆盖人工写入：记录一条可查询的 skipped 审计。
 *
 * 审计失败只降级（log + 跳过），不能让“已经正确跳过的刷新”变成任务失败；也不重试——
 * 下一次任务重新读取最新 revision 后自然走正常路径。
 */
async function recordSkippedAudit(
  deps: { readonly recordAudit?: (entry: AuditEntry) => Promise<number>; readonly logger?: Logger },
  input: {
    readonly action: 'auto-status-skipped' | 'auto-forget-skipped' | 'auto-archive-skipped'
    readonly actor: string
    readonly targetId: string
    readonly error: OmbError
    readonly after: Record<string, JsonValue>
  },
): Promise<void> {
  if (deps.recordAudit === undefined) return
  const details = isPlainObject(input.error.details) ? input.error.details : { message: input.error.message }
  const expectedRevision = details['expectedRevision']
  const currentRevision = details['currentRevision']
  try {
    await deps.recordAudit({
      actor: input.actor,
      actorKind: actorKindOf(input.actor),
      source: input.actor,
      action: input.action,
      targetIds: [input.targetId],
      before: details as JsonValue,
      after: input.after,
      ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}),
      ...(typeof currentRevision === 'number' ? { currentRevision } : {}),
    })
  } catch (error) {
    deps.logger?.warn(`自动任务跳过审计写入失败：${input.targetId}`, error)
  }
}

/** `patch` 不返回相似实体快照，用全文近邻取同类活跃实体补出成员。 */
async function similarAfterUpdate(deps: ConsolidationDeps, source: Entity): Promise<SimilarEntity[]> {
  if (source.kind !== 'memory' && source.kind !== 'state') return []
  if (source.lifecycle !== 'active') return []
  // 全文查询是 AND 语义，标题比“标题+正文”更可能命中同主题的其它实体。
  const title = attributeValue(source, 'title')
  const text = typeof title === 'string' && title.trim().length > 0 ? title : combinedText(source)
  if (text.trim().length === 0) return []
  const hits = await deps.store.fulltext({ query: text, tokens: tokenize(text, 32), limit: 5, kind: source.kind })
  const similar: SimilarEntity[] = []
  for (const hit of hits) {
    if (hit.entityId === source.id) continue
    const other = await deps.store.get(hit.entityId)
    if (other === undefined || other.archivedAt !== undefined || other.lifecycle !== 'active' || !GROUPABLE_KINDS.has(other.kind)) continue
    const title = attributeValue(other, 'title')
    similar.push({
      id: other.id,
      kind: other.kind,
      ...(typeof title === 'string' && title.trim().length > 0 ? { title } : {}),
      scope: scopeOf(other),
      archived: false,
      score: hit.rawScore,
      reason: 'text-overlap',
    })
  }
  return similar
}

async function autoGroupAfterUpdate(deps: ConsolidationDeps, source: Entity): Promise<boolean> {
  try {
    return await autoGroupSimilar(deps, source, await similarAfterUpdate(deps, source))
  } catch (error) {
    deps.logger?.warn(`更新后自动成组失败：${source.id}`, error)
    return false
  }
}

function projectKeyOf(payload: Record<string, unknown>, metadata: JsonValue): string | undefined {
  // 事件 metadata 的 projectKey 已在捕获时统一成 git root；直接 payload 里的
  // cwd 可能只是子目录，优先级必须低于它。
  if (isPlainObject(metadata)) {
    const fromMetadata = stringField(metadata, 'projectKey')
    if (fromMetadata !== undefined) return fromMetadata
  }
  const direct = stringField(payload, 'projectKey') ?? stringField(payload, 'cwd')
  if (direct !== undefined) return direct
  if (isPlainObject(metadata)) {
    return stringField(metadata, 'cwd')
  }
  return undefined
}

function candidateFromArtifact(artifact: { id: string; source: string; kind: string; content: string; metadata: JsonValue }, now: string): WriteEntityInput | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(artifact.content)
  } catch {
    return undefined
  }
  if (!isPlainObject(payload)) return undefined
  const projectKey = projectKeyOf(payload, artifact.metadata)
  if (artifact.kind.startsWith('goal/')) {
    const goal = isPlainObject(payload['goal']) ? payload['goal'] : payload
    const objective = stringField(goal, 'objective') ?? stringField(payload, 'objective')
    if (objective === undefined || projectKey === undefined) return undefined
    return {
      kind: 'state',
      scope: { kind: 'project', projectKey },
      title: `目标：${redact(objective, TITLE_MAX)}`,
      status: mapStatus(goal['status']),
      time: now,
      attrs: {
        body: objective,
        source: 'dsh-goal',
        artifactId: artifact.id,
        ...(stringField(payload, 'goalId') !== undefined
          ? { goalId: stringField(payload, 'goalId') as string }
          : stringField(goal, 'id') !== undefined
            ? { goalId: stringField(goal, 'id') as string }
            : {}),
      },
    }
  }
  if (artifact.kind.startsWith('team/') || artifact.kind.startsWith('task/')) {
    const task = isPlainObject(payload['task']) ? payload['task'] : payload
    const title = stringField(task, 'title') ?? stringField(task, 'subject') ?? stringField(task, 'name')
    const description = stringField(task, 'description') ?? stringField(task, 'body') ?? title
    if (title === undefined || description === undefined || projectKey === undefined) return undefined
    return {
      kind: 'state',
      scope: { kind: 'project', projectKey },
      title: `任务：${redact(title, TITLE_MAX)}`,
      status: mapStatus(task['status']),
      time: now,
      attrs: {
        body: description,
        source: 'dsh-task',
        artifactId: artifact.id,
        ...(stringField(task, 'id') !== undefined
          ? { taskId: stringField(task, 'id') as string }
          : stringField(payload, 'taskId') !== undefined
            ? { taskId: stringField(payload, 'taskId') as string }
            : {}),
      },
    }
  }
  if (artifact.kind.startsWith('subagent/') || artifact.kind.startsWith('job/')) {
    const report = payload['lastAssistantMessage'] ?? payload['result'] ?? payload['content']
    const text = typeof report === 'string' ? report : report === undefined ? '' : JSON.stringify(report)
    if (text.trim().length === 0 || projectKey === undefined) return undefined
    return {
      kind: 'memory',
      category: 'clue',
      scope: { kind: 'project', projectKey },
      attrs: { title: '子代理报告', body: redact(text), source: artifact.kind, artifactId: artifact.id },
    }
  }
  return undefined
}

interface ArtifactOutcome {
  readonly written: number
  readonly skipped: number
  readonly grouped: number
  readonly entityId?: string
}

/**
 * 单个 artifact 的抽取（事件驱动入口与周期兜底共用）：
 * - 写入候选时附带 `evidenceForArtifact` 的证据（session/文件主题），线索晋升才有真实来源；
 * - 候选写失败不标记 processed，让队列重试；
 * - 创建和收敛更新用同一 artifact 命令键：提交后、标记 processed 前崩溃，重试不重复推进状态；
 * - 冲突检测由 EntityCreated/Patched 事件与独立的 conflict 定时任务负责。
 */
async function processArtifact(
  deps: ConsolidationDeps,
  artifact: { id: string; source: string; kind: string; content: string; metadata: JsonValue; sessionId?: string },
  now: string,
  retryCreationRace = true,
): Promise<ArtifactOutcome> {
  const candidate = candidateFromArtifact(artifact, now)
  if (candidate === undefined) {
    await deps.store.markArtifactProcessed(artifact.id)
    return { written: 0, skipped: 1, grouped: 0 }
  }
  try {
    const command = { commandId: `${JOB_EXTRACT}:${artifact.id}`, actor: JOB_EXTRACT, source: JOB_EXTRACT }
    const attrs = candidate.attrs ?? {}
    const goalId = typeof attrs.goalId === 'string' ? attrs.goalId : undefined
    const taskId = typeof attrs.taskId === 'string' ? attrs.taskId : undefined
    const convergeName = goalId !== undefined ? 'goalId' : taskId !== undefined ? 'taskId' : undefined
    const convergeValue = goalId ?? taskId
    const existing = convergeName !== undefined && convergeValue !== undefined
      ? await deps.store.findByAttribute?.(convergeName, convergeValue, 'state', scopeKey(candidate.scope))
      : undefined
    if (existing !== undefined) {
      const existingEntity = await deps.store.get(existing, { includeArchived: false })
      if (existingEntity === undefined || existingEntity.lifecycle !== 'active') throw new Error('抽取目标已变化，请重试')
      const patch = candidate.kind === 'state'
        ? {
            id: existing,
            expectedRevision: existingEntity.revision,
            title: candidate.title,
            status: candidate.status,
            time: candidate.time,
            attrs,
            origin: 'job',
          }
        : { id: existing, expectedRevision: existingEntity.revision, attrs, origin: 'job' }
      const patched = await deps.updateService.update(patch, command)
      if (!patched.ok) throw new OmbFailure(patched.error)
      const grouped = await autoGroupAfterUpdate(deps, patched.value.entity) ? 1 : 0
      await deps.store.markArtifactProcessed(artifact.id)
      return { written: 1, skipped: 0, grouped, entityId: existing }
    }
    const evidence = evidenceForArtifact(candidate, {
      id: artifact.id,
      kind: artifact.kind,
      ...(artifact.sessionId !== undefined ? { sessionId: artifact.sessionId } : {}),
    }, now)
    const writtenResult = await writeCandidate(deps.store, { ...candidate, origin: 'job' }, { ...command, evidence })
    if (writtenResult === undefined) {
      await deps.store.markArtifactProcessed(artifact.id)
      return { written: 0, skipped: 1, grouped: 0 }
    }
    await linkSimilar(deps, writtenResult.entity.id, writtenResult.similarEntities)
    const grouped = await autoGroupSimilar(deps, writtenResult.entity, writtenResult.similarEntities) ? 1 : 0
    await deps.store.markArtifactProcessed(artifact.id)
    return { written: 1, skipped: 0, grouped, entityId: writtenResult.entity.id }
  } catch (error) {
    // 另一个事件先创建了状态机。只重查一次，走正常 CAS 更新；其余错误交给队列重试。
    if (retryCreationRace && error instanceof OmbFailure && error.error.code === 'conflict'
      && isPlainObject(error.error.details) && error.error.details['extractTargetCreated'] === true) {
      return processArtifact(deps, artifact, now, false)
    }
    // 写失败不能标记 processed：让队列重试，否则候选会永久丢失。
    deps.logger?.warn(`抽取候选写入失败：${artifact.id}`, error)
    throw error
  }
}

export async function handleExtract(deps: ConsolidationDeps, limit = 20): Promise<{ written: number; skipped: number; grouped: number }> {
  const artifacts = await deps.store.listArtifacts(limit)
  let written = 0
  let skipped = 0
  let grouped = 0
  const now = deps.clock.iso()
  for (const artifact of artifacts) {
    const outcome = await processArtifact(deps, artifact, now)
    written += outcome.written
    skipped += outcome.skipped
    grouped += outcome.grouped
  }
  return { written, skipped, grouped }
}

/** 事件驱动的定向抽取：只处理一个 artifact，不扫整表。 */
export async function handleExtractArtifact(deps: ConsolidationDeps, artifactId: string): Promise<{ written: number; skipped: number; grouped: number }> {
  const artifacts = await deps.store.listArtifacts(1, { id: artifactId })
  const artifact = artifacts[0]
  if (artifact === undefined) return { written: 0, skipped: 1, grouped: 0 }
  const outcome = await processArtifact(deps, artifact, deps.clock.iso())
  return { written: outcome.written, skipped: outcome.skipped, grouped: outcome.grouped }
}

function attributeOverlap(left: Entity, right: Entity): boolean {
  const leftAttrs = optionalAttrs(left)
  const rightAttrs = optionalAttrs(right)
  const leftNames = Object.keys(leftAttrs)
  const rightNames = Object.keys(rightAttrs)
  if (leftNames.length === 0 || rightNames.length === 0) return false
  const shared = leftNames.filter(name => Object.hasOwn(rightAttrs, name))
  const ratio = shared.length / Math.min(leftNames.length, rightNames.length)
  if (ratio < 0.6 || shared.length < 2) return false
  let same = 0
  for (const name of shared) {
    if (JSON.stringify(leftAttrs[name]) === JSON.stringify(rightAttrs[name])) same += 1
  }
  return same >= 2
}

/**
 * 单实体的去重（事件驱动入口）：只对该实体做近邻/属性判断，不扫最近 30 条。
 * 返回是否真的合并了一个 duplicate。
 */
async function dedupeEntity(deps: ConsolidationDeps, entity: Entity, snippet = ''): Promise<boolean> {
  if (entity.kind !== 'memory' || !entity.isCurrent || entity.pinned || entity.archivedAt !== undefined || entity.lifecycle !== 'active') return false
  const text = combinedText(entity, snippet)
  const tokens = tokenize(text, 32)
  if (tokens.length < 3) return false
  const scope = scopeOf(entity)
  const category = attributeValue(entity, 'category')
  if (typeof category !== 'string' || !isCategory(category)) return false
  const filter = {
    kind: 'memory' as const, category, scope: scope.kind, limit: 5,
    ...(scope.kind === 'project' ? { projectKey: scope.projectKey } : {}),
  }
  const hits = await deps.store.fulltext({ ...filter, query: text, tokens })
  const candidates = new Map(hits.map(hit => [hit.entityId, { hit, vector: false }]))
  if (deps.embedder !== undefined) {
    try {
      const vectors = await deps.embedder.embed([text])
      const embedding = vectors[0]
      if (embedding !== undefined) {
        const vectorHits = await deps.store.vector({ ...filter, embedding, model: deps.embedder.model })
        for (const hit of vectorHits) {
          if (hit.rawScore < 0.9) continue
          candidates.set(hit.entityId, { hit, vector: true })
        }
      }
    } catch (error) {
      deps.logger?.warn('dedupe 向量近邻失败，退回全文/属性判断', error)
    }
  }
  for (const { hit, vector } of candidates.values()) {
    if (hit.entityId === entity.id) continue
    const other = await deps.store.get(hit.entityId)
    if (other === undefined || other.archivedAt !== undefined || other.lifecycle !== 'active') continue
    // 相似检索可以跨项目，自动合并不行；命中到重读之间也可能已被置顶或修改。
    if (!other.isCurrent || other.pinned || scopeKey(scopeOf(other)) !== scopeKey(scope) || attributeValue(other, 'category') !== category) continue
    const otherText = combinedText(other)
    const textSimilar = jaccard(tokens, tokenize(otherText, 32)) >= 0.82
    if (!textSimilar && !vector && !attributeOverlap(entity, other)) continue
    if (numbersOf(text).join(',') !== numbersOf(otherText).join(',')) continue
    if (hasNegation(text) !== hasNegation(otherText) || conflictingAttributes(entity, other)) continue
    const earlier = entity.createdAt === other.createdAt ? entity.id < other.id : entity.createdAt < other.createdAt
    const canonical = earlier ? entity : other
    const duplicate = canonical.id === entity.id ? other : entity
    try {
      if (await deps.queries.mergeMemories(canonical, duplicate)) return true
    } catch (error) {
      if (!(error instanceof OmbFailure) || (error.error.code !== 'conflict' && error.error.code !== 'archived')) throw error
      await recordSkippedAudit(skipAuditWriter(deps.store, deps.logger), {
        action: 'auto-archive-skipped', actor: JOB_DEDUPE, targetId: duplicate.id, error: error.error,
        after: { skipped: true, reason: 'merged', canonicalId: canonical.id },
      })
      return false
    }
  }
  return false
}

export async function handleDedupe(deps: ConsolidationDeps, limit = 30): Promise<{ merged: number }> {
  const recent = await deps.queries.recent(limit, { kind: 'memory', excludePinned: true })
  const memories = recent.filter(item => item.kind === 'memory' && !item.pinned)
  let merged = 0
  for (const item of memories) {
    const entity = await deps.store.get(item.id)
    if (entity === undefined || entity.archivedAt !== undefined) continue
    if (await dedupeEntity(deps, entity, item.snippet)) merged += 1
  }
  return { merged }
}

/** 事件驱动的定向去重：只处理刚写入/更新的实体。 */
export async function handleDedupeFor(deps: ConsolidationDeps, entityId: string): Promise<{ merged: number }> {
  const entity = await deps.store.get(entityId)
  if (entity === undefined) return { merged: 0 }
  return { merged: await dedupeEntity(deps, entity) ? 1 : 0 }
}

function conflictingAttributes(left: Entity, right: Entity): boolean {
  const values = new Map<string, JsonValue>()
  for (const attribute of left.attributes) {
    if (attribute.required || attribute.value.kind !== 'static') continue
    if (typeof attribute.value.value === 'string' || typeof attribute.value.value === 'number') {
      values.set(attribute.name, attribute.value.value)
    }
  }
  for (const attribute of right.attributes) {
    if (attribute.required || attribute.value.kind !== 'static') continue
    const previous = values.get(attribute.name)
    if (previous === undefined) continue
    const next = attribute.value.value
    if (typeof previous !== 'string' && typeof previous !== 'number') continue
    if (typeof next !== 'string' && typeof next !== 'number') continue
    if (String(previous) === String(next)) continue
    if (numbersOf(String(previous)).join(',') !== numbersOf(String(next)).join(',')) return true
    if (hasNegation(String(previous)) !== hasNegation(String(next))) return true
  }
  return false
}

/** 单实体冲突检测（事件驱动入口）：只和该实体的全文近邻比较，不扫最近 30 条。 */
async function conflictForEntity(deps: ConsolidationDeps, entity: Entity): Promise<number> {
  if (entity.kind !== 'memory' || entity.lifecycle !== 'active' || !entity.isCurrent || entity.archivedAt !== undefined) return 0
  const title = attributeValue(entity, 'title')
  const text = typeof title === 'string' && title.trim().length > 0 ? title : combinedText(entity)
  if (text.trim().length === 0) return 0
  const hits = await deps.store.fulltext({ query: text, tokens: tokenize(text, 32), limit: 5, kind: 'memory', category: 'fact' })
  let linked = 0
  for (const hit of hits) {
    if (hit.entityId === entity.id) continue
    if (await deps.queries.conflictSuppressed(entity.id, hit.entityId)) continue
    const other = await deps.store.get(hit.entityId)
    if (other === undefined || other.lifecycle !== 'active') continue
    if (!conflictingAttributes(entity, other)) continue
    const result = await deps.store.link({
      fromId: entity.id,
      toId: other.id,
      relation: 'possible_conflict',
      directed: false,
      source: 'job',
      origin: 'job',
    })
    if (result.created) linked += 1
  }
  return linked
}

export async function handleConflict(deps: ConsolidationDeps, limit = 30): Promise<{ linked: number }> {
  const recent = await deps.queries.recent(limit, { kind: 'memory' })
  const facts = recent.filter(item => item.kind === 'memory')
  let linked = 0
  for (const item of facts) {
    const entity = await deps.store.get(item.id)
    if (entity === undefined) continue
    linked += await conflictForEntity(deps, entity)
  }
  return { linked }
}

/** 事件驱动的定向冲突检测。 */
export async function handleConflictFor(deps: ConsolidationDeps, entityId: string): Promise<{ linked: number }> {
  const entity = await deps.store.get(entityId)
  if (entity === undefined) return { linked: 0 }
  return { linked: await conflictForEntity(deps, entity) }
}

/**
 * 线索晋升的单实体判定（事件驱动入口）。
 *
 * 证据只来自 `omb.evidence`：
 * - 先检查线索自己的动态引用是否已腐化（避免把已失效引用固化为事实）；
 * - 只统计当前 `contentHash` 上的证据（内容改过之后旧证据不再为新内容背书）；
 * - 独立来源按 `subjectKey` 去重：两个 session 引用同一文件只算一份；
 * - 晋升本身写一条 system verification 证据（verified），让审计能回答“为什么转成事实”；
 * - 旧 `evidence: ['session:a','session:b']` 属性不再作为晋升依据（没有系统写入者）。
 */
async function promoteClueEntity(deps: ConsolidationDeps, entity: Entity): Promise<boolean> {
  if (entity.kind !== 'memory' || !entity.isCurrent || entity.archivedAt !== undefined || entity.lifecycle !== 'active') return false
  if (attributeValue(entity, 'category') !== 'clue') return false
  if ((await handleReferenceRotForSource(deps, entity.id)).marked > 0) return false
  const read = await deps.queries.evidenceFor(entity.id)
  if (read.contentHash === undefined) return false
  const records: readonly EvidenceRecord[] = read.evidence.filter(record => record.contentHash === read.contentHash)
  const summary = summarizeEvidence(records)
  if (!shouldPromoteClue(summary)) return false
  const now = deps.clock.iso()
  const detail = summary.verified
    ? `verified by system evidence (${summary.sources.join(', ') || 'none'})`
    : summary.userConfirmed
      ? `user-confirmed evidence (${summary.sources.join(', ') || 'none'})`
      : `independent sources=${summary.independent} (${summary.sources.join(', ') || 'none'})`
  const result = await deps.updateService.update({
    id: entity.id,
    expectedRevision: entity.revision,
    category: 'fact',
    attrs: { promotedFrom: 'clue', promotedAt: now },
  }, {
    actor: JOB_CLUE_PROMOTE,
    source: JOB_CLUE_PROMOTE,
    evidence: [verificationEvidence({ entityId: entity.id, now, verified: true, detail })],
  })
  if (!result.ok && result.error.code !== 'conflict' && result.error.code !== 'archived') throw new OmbFailure(result.error)
  return result.ok
}

export async function handleCluePromote(deps: ConsolidationDeps, limit = 30): Promise<{ promoted: number }> {
  const recent = await deps.queries.recent(limit, { kind: 'memory', category: 'clue' })
  const clues = recent.filter(item => item.kind === 'memory' && item.category === 'clue')
  let promoted = 0
  for (const item of clues) {
    const entity = await deps.store.get(item.id)
    if (entity === undefined) continue
    if (await promoteClueEntity(deps, entity)) promoted += 1
  }
  return { promoted }
}

/** 事件驱动的定向线索晋升：只处理刚写入/更新的一条线索。 */
export async function handleCluePromoteFor(deps: ConsolidationDeps, entityId: string): Promise<{ promoted: number }> {
  const entity = await deps.store.get(entityId)
  if (entity === undefined) return { promoted: 0 }
  return { promoted: await promoteClueEntity(deps, entity) ? 1 : 0 }
}

export async function handleLinkSuggest(deps: ConsolidationDeps, limit = 50): Promise<{ linked: number; grouped: number }> {
  const pairs = await deps.queries.coRecallPairs(limit)
  let linked = 0
  const parent = new Map<string, string>()
  const find = (id: string): string => {
    const current = parent.get(id)
    if (current === undefined || current === id) return id
    const root = find(current)
    parent.set(id, root)
    return root
  }
  const union = (a: string, b: string): void => {
    const left = find(a)
    const right = find(b)
    if (left !== right) parent.set(right, left)
  }
  for (const pair of pairs) {
    if (pair.count < 2) continue
    const result = await deps.store.link({
      fromId: pair.a,
      toId: pair.b,
      relation: 'co_recalled',
      directed: false,
      strength: Math.min(1, pair.count / 5),
      source: 'job',
      origin: 'job',
    })
    if (result.created) linked += 1
    if (!parent.has(pair.a)) parent.set(pair.a, pair.a)
    if (!parent.has(pair.b)) parent.set(pair.b, pair.b)
    union(pair.a, pair.b)
  }

  const groups = new Map<string, string[]>()
  for (const id of parent.keys()) {
    const root = find(id)
    const members = groups.get(root) ?? []
    members.push(id)
    groups.set(root, members)
  }
  let grouped = 0
  for (const members of groups.values()) {
    if (members.length < 3) continue
    const ids = [...members].sort()
    const key = ids.join('|')
    const existing = await deps.store.findByAttribute?.('autoGroupKey', key, 'chain')
    if (existing !== undefined) continue
    const summaries = await deps.store.summaries(ids)
    const labels = summaries.slice(0, 2).map(item => item.title ?? item.snippet.slice(0, 20)).filter(Boolean)
    const title = `自动分组：${labels.join(' / ') || `${ids.length} 条共同召回`}`.slice(0, 120)
    const candidate: WriteEntityInput = {
      kind: 'chain',
      scope: { kind: 'global' },
      title,
      group: ids,
      origin: 'job',
      attrs: { autoGroupKey: key, source: 'link-suggest' },
    }
    const result = await writeCandidate(deps.store, candidate, { commandId: autoGroupCommandId(key) })
    if (result !== undefined && result.deduped === undefined) grouped += 1
  }
  return { linked, grouped }
}

/** 忘记任务的默认选择窗口：一次最多 30 条、显著度低于 0.35。 */
const FORGET_LIMIT = 30
const FORGET_THRESHOLD = 0.35

/** 忘记任务可选入参：workflow step 传 ctx 的 commandId/now/signal，队列入口只传窗口。 */
interface ForgetRunInput {
  /** 命令幂等键：workflow step 传 `ctx.commandId`；队列入口合成一次性键。 */
  readonly commandId?: string
  /** 注入时钟读数：workflow step 传 `ctx.now`，步骤内不再读系统时间。 */
  readonly now?: Date
  /** 取消信号：workflow step 传 `ctx.signal`；中止后抛错让运行时按取消收尾。 */
  readonly signal?: AbortSignal
  readonly limit?: number
  readonly threshold?: number
}

interface ForgetRunResult {
  readonly archived: number
  /** 因并发更新/已归档而跳过的条数；不重试，下一次任务重新选择。 */
  readonly skipped: number
  readonly commandId: string
  /** 本次执行的时钟读数（ISO），来自入参 now 或注入的 Clock。 */
  readonly at: string
}

/** `runForget` 只需要「选谁可忘 + 条件归档 + 跳过审计」三件事，不依赖整个巩固依赖集。 */
interface ForgetRunDeps {
  readonly store: Pick<Store, 'archive' | 'recordAudit'>
  readonly queries: Pick<MaintenanceQueries, 'forgettable'>
  readonly clock: Clock
  readonly logger?: Logger
}

/**
 * 忘记任务的**唯一**执行体：后台队列 handler 与 workflow step 都调用它。
 * 选择条件/归档原因与改造前一致；workflow 入口只额外传 `ctx.commandId/now/signal`。
 *
 * 归档带选择时的 revision：选择与归档之间用户写了新版本时，条件更新失败、记录
 * `auto-forget-skipped` 审计并跳过——不会把用户刚更新的状态归档。重放时归档集合只会
 * 缩小不会翻倍（`forgettable` 本身排除已归档条目），不需要重试轮询。
 */
export async function runForget(deps: ForgetRunDeps, input: ForgetRunInput = {}): Promise<ForgetRunResult> {
  const commandId = input.commandId ?? `job:forget:${crypto.randomUUID()}`
  const now = input.now ?? deps.clock.now()
  const items = await deps.queries.forgettable(input.limit ?? FORGET_LIMIT, input.threshold ?? FORGET_THRESHOLD)
  let archived = 0
  let skipped = 0
  for (const item of items) {
    if (input.signal?.aborted === true) throw new Error('forget 已取消')
    const reason = `forgetting:${item.salience.toFixed(3)}`
    try {
      // 显著度只用于选择与审计，不再单独写一个无审计的 salience 更新；回滚 archive 即完整恢复。
      await deps.store.archive(item.id, reason, JOB_FORGET, item.revision)
      archived += 1
    } catch (error) {
      if (!(error instanceof OmbFailure) || (error.error.code !== 'conflict' && error.error.code !== 'archived')) throw error
      skipped += 1
      await recordSkippedAudit(
        skipAuditWriter(deps.store, deps.logger),
        {
          action: 'auto-forget-skipped',
          actor: JOB_FORGET,
          targetId: item.id,
          error: error.error,
          after: { skipped: true, reason },
        },
      )
    }
  }
  const at = now.toISOString()
  deps.logger?.debug('遗忘任务完成', { commandId, at, archived, skipped })
  return { archived, skipped, commandId, at }
}

/** 队列入口：行为与改造前一致，只是复用 `runForget`（不另写一份归档逻辑）。 */
export async function handleForget(
  deps: ConsolidationDeps,
  limit = FORGET_LIMIT,
  threshold = FORGET_THRESHOLD,
): Promise<{ archived: number; skipped: number }> {
  const result = await runForget(deps, { limit, threshold })
  return { archived: result.archived, skipped: result.skipped }
}

export async function handleEmbedSweep(deps: ConsolidationDeps, limit = 20): Promise<{ embedded: number }> {
  if (deps.embedder === undefined) return { embedded: 0 }
  const ids = await deps.queries.missingEmbeddings(limit, deps.embedder.model)
  let embedded = 0
  for (const id of ids) {
    try {
      const entity = await deps.store.get(id)
      if (entity === undefined || !entity.isCurrent || entity.archivedAt !== undefined || entity.lifecycle !== 'active') continue
      const text = deriveSearchText(entity.attributes)
      if (text.trim().length === 0) continue
      const vectors = await deps.embedder.embed([text])
      const vector = vectors[0]
      if (vector === undefined) continue
      await deps.store.upsertEmbedding(id, deps.embedder.model, deps.embedder.dims, vector, entity.revision, text)
      embedded += 1
    } catch (error) {
      deps.logger?.warn(`补齐向量失败：${id}`, error)
    }
  }
  return { embedded }
}

/** 失败时数据库保留旧缓存；只有有效期内且本轮可用的动态规则才能自动改状态。 */
function statusRuleOf(entity: Entity, now: number): StateStatus | undefined {
  const rule = getAttribute(entity, 'statusRule')?.value
  if (rule?.kind !== 'dynamic' || rule.spec.kind === 'migrated' || rule.stale || rule.lastError !== undefined) return undefined
  const cachedAt = Date.parse(rule.cachedAt ?? '')
  if (!Number.isFinite(cachedAt) || cachedAt + (rule.staleAfterMs ?? 300_000) <= now) return undefined
  return typeof rule.cachedValue === 'string' && isStateStatus(rule.cachedValue) ? rule.cachedValue : undefined
}

export interface RefreshJobOptions {
  readonly limit?: number
  /** 事件 reaction 的定向刷新（EntityCreated/EntityPatched 自身带动态属性时）。 */
  readonly entityId?: string
  /** 写事务里发生依赖失效的 root：只刷新本次 root 造成的标记，不做周期扫描。 */
  readonly dependencyRoot?: string
}

const REFRESH_MAX_ATTRIBUTES = 4

async function refreshTarget(
  deps: ConsolidationDeps,
  id: string,
  options: { readonly force: boolean; readonly max: number; readonly projectRoot?: string },
): Promise<{ readonly refreshed: boolean; readonly statusUpdated: boolean; readonly skipped: boolean }> {
  const dynamic = deps.dynamic
  if (dynamic === undefined) return { refreshed: false, statusUpdated: false, skipped: false }
  const entity = await dynamic.refreshById(id, {
    force: options.force,
    max: options.max,
    ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
  })
  if (entity === undefined || !entity.isCurrent || entity.archivedAt !== undefined || entity.lifecycle !== 'active') {
    return { refreshed: false, statusUpdated: false, skipped: false }
  }
  if (entity.kind !== 'state') return { refreshed: true, statusUpdated: false, skipped: false }
  const next = statusRuleOf(entity, deps.clock.now().getTime())
  if (next === undefined || next === attributeValue(entity, 'status')) {
    return { refreshed: true, statusUpdated: false, skipped: false }
  }
  const updated = await deps.updateService.update({
    id,
    expectedRevision: entity.revision,
    status: next,
  }, { actor: SYSTEM_REFRESH, source: SYSTEM_REFRESH })
  if (updated.ok) return { refreshed: true, statusUpdated: true, skipped: false }
  if (updated.error.code !== 'conflict' && updated.error.code !== 'archived' && updated.error.code !== 'not-found') {
    throw new OmbFailure(updated.error)
  }
  await recordSkippedAudit(skipAuditWriter(deps.store, deps.logger), {
    action: 'auto-status-skipped',
    actor: SYSTEM_REFRESH,
    targetId: id,
    error: updated.error,
    after: { skipped: true, attemptedStatus: next, observationRevision: entity.revision },
  })
  return { refreshed: true, statusUpdated: false, skipped: true }
}

/**
 * 自动刷新：动态属性先由 DynamicService 刷新（缓存行，不 bump revision），状态机再按
 * `statusRule` 做一次**条件更新**。
 *
 * 并发安全：条件更新带刷新时读到的 revision；用户在刷新窗口里写了更高版本时，CAS 失败 →
 * 本次跳过、写 `auto-status-skipped` 审计（system actor），绝不无条件覆盖人工状态。跳过
 * 不是重试：下一次任务重新读取最新 revision，自然走正常路径。
 *
 * 入口优先级：dependencyRoot（写事务标记，事件驱动）→ entityId（定向）→ staleDynamic
 * （仅 TTL 周期兜底）。依赖传播不靠全库扫描。
 */
export async function handleRefresh(
  deps: ConsolidationDeps,
  options: RefreshJobOptions = {},
): Promise<{ refreshed: number; statusUpdated: number; skipped: number }> {
  if (deps.dynamic === undefined) return { refreshed: 0, statusUpdated: 0, skipped: 0 }
  const limit = Math.max(1, Math.min(200, options.limit ?? 20))
  let refreshed = 0
  let statusUpdated = 0
  let skipped = 0
  const apply = async (id: string, force: boolean, max: number, projectRoot?: string): Promise<void> => {
    try {
      const result = await refreshTarget(deps, id, {
        force,
        max,
        ...(projectRoot === undefined ? {} : { projectRoot }),
      })
      if (result.refreshed) refreshed += 1
      if (result.statusUpdated) statusUpdated += 1
      if (result.skipped) skipped += 1
    } catch (error) {
      // 定向任务的失败必须让队列看见；周期兜底仍隔离单条异常，不阻塞其余实体。
      if (options.entityId !== undefined || options.dependencyRoot !== undefined) throw error
      deps.logger?.warn(`动态属性刷新失败：${id}`, error)
    }
  }
  if (options.dependencyRoot !== undefined) {
    const targets = await deps.queries.dependencyTargets(options.dependencyRoot, limit)
    for (const target of targets) {
      await apply(target.entityId, false, REFRESH_MAX_ATTRIBUTES)
    }
    return { refreshed, statusUpdated, skipped }
  }
  if (options.entityId !== undefined) {
    await apply(options.entityId, true, REFRESH_MAX_ATTRIBUTES)
    return { refreshed, statusUpdated, skipped }
  }
  const ids = await deps.queries.staleDynamic(limit)
  for (const id of ids) await apply(id, true, REFRESH_MAX_ATTRIBUTES)
  return { refreshed, statusUpdated, skipped }
}

export async function handleAttrAlias(deps: ConsolidationDeps, limit = 10): Promise<{ renamed: number }> {
  const candidates = await deps.queries.attrAliasCandidates(limit)
  let renamed = 0
  for (const candidate of candidates) {
    const { alias: from, name: to } = candidate
    if (from === to) continue
    const affected = await deps.queries.renameAttribute(from, to)
    renamed += affected.length
  }
  return { renamed }
}

async function markBrokenReferences(
  deps: ConsolidationDeps,
  broken: readonly BrokenReference[],
): Promise<number> {
  const now = deps.clock.iso()
  let marked = 0
  for (const reference of broken) {
    await deps.store.setAttributeCache(
      reference.sourceId,
      reference.sourceAttr,
      reference.sourceOrdinal,
      undefined,
      now,
      `reference-rot: ${reference.targetId}#${reference.targetAttr}`,
      reference.guard,
    )
    marked += 1
  }
  return marked
}

export async function handleReferenceRot(deps: ConsolidationDeps, limit = 50): Promise<{ marked: number }> {
  return { marked: await markBrokenReferences(deps, await deps.queries.brokenReferences(limit)) }
}

/** 事件驱动：实体被 patch/属性改名后，只检查指向它的引用。 */
export async function handleReferenceRotForTarget(deps: ConsolidationDeps, entityId: string): Promise<{ marked: number }> {
  return { marked: await markBrokenReferences(deps, await deps.queries.brokenReferencesForTarget(entityId, 50)) }
}

/** 事件驱动：线索晋升前，只检查它自己作为源头的引用。 */
export async function handleReferenceRotForSource(deps: ConsolidationDeps, entityId: string): Promise<{ marked: number }> {
  return { marked: await markBrokenReferences(deps, await deps.queries.brokenReferencesForSource(entityId, 50)) }
}

