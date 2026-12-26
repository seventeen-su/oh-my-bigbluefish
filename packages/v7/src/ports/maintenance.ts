import type { Category, EntityKind, StateStatus } from '../domain/entity.js'
import type { DynamicCacheGuard } from '../domain/dependency.js'
import type { EvidenceRecord } from '../domain/evidence.js'
import type { JsonValue } from '../domain/json.js'
import type { DependencyStaleTarget } from './dependency.js'

export interface RecentEntity {
  readonly id: string
  readonly kind: EntityKind
  readonly category?: Category
  readonly status?: StateStatus
  readonly title?: string
  readonly snippet: string
  readonly attrs: Record<string, JsonValue>
  readonly origin: string
  readonly confidence?: number
  readonly pinned: boolean
  readonly salience: number
  readonly adoptionCount: number
  readonly accessCount: number
  readonly updatedAt: string
}

/** 每个有身份的会话只取最近一次检索投递。时间以微秒表示，供统计时裁掉版本出现前的机会。 */
export interface CoRecallBasket {
  readonly at: number
  readonly kind: 't1' | 't2'
  readonly projectKey: string
  readonly members: readonly (OverlapTarget & { readonly since: number; readonly occupied?: boolean })[]
}

/** 仅保留汇总统计，不将会话、查询文本或内容写进关联审计。 */
export interface AssociationBasis {
  readonly kind: CoRecallBasket['kind']
  readonly width: number
  readonly opportunities: number
  readonly left: number
  readonly right: number
  readonly count: number
  readonly tests: number
  readonly adjustedP: number
  readonly strength: number
}

export interface AssociationPlan {
  readonly projectKey: string
  readonly members: readonly OverlapTarget[]
  readonly edges: readonly { a: string; b: string; basis: AssociationBasis }[]
  /** 仅三个实体完整同投递且三条边全部达标时才提供建链输入。 */
  readonly group?: { readonly key: string; readonly count: number }
}

export interface AssociationResult {
  readonly linked: number
  readonly grouped: number
}

export interface RediscoveryCandidate {
  readonly id: string
  readonly salience: number
  readonly category?: Category
  readonly pinned: boolean
  readonly updatedAt: string
  /** 候选只是只读快照；重读发现版本变化时跳过，避免关联过期内容。 */
  readonly revision: number
}

export interface AttrAliasCandidate {
  /** name 是保留的较常用名称，alias 是候选旧名。 */
  readonly name: string
  readonly alias: string
  readonly similarity: number
  readonly usage: number
}

export interface BrokenReference {
  readonly guard: DynamicCacheGuard
  readonly sourceId: string
  readonly sourceAttr: string
  readonly sourceOrdinal: number
  readonly targetId: string
  readonly targetAttr: string
  readonly kind: string
}

/** 实体当前内容指纹 + 证据账本；晋升只统计 `contentHash` 相同的证据。 */
export interface EntityEvidence {
  readonly contentHash?: string
  readonly evidence: readonly EvidenceRecord[]
}

/** 在 limit 之前筛选候选，防止大量无关状态或链占满整个维护窗口。 */
export interface RecentFilter {
  readonly kind?: EntityKind
  readonly category?: Category
  readonly excludePinned?: boolean
}

export interface OverlapTarget {
  readonly id: string
  readonly revision: number
}

/** 仅记录匹配依据的统计值，不存原文，不计入采用或事实证据。 */
export interface OverlapBasis {
  readonly mode: 'dedupe' | 'rediscover'
  readonly sharedTerms: number
  readonly jaccard: number
  readonly cosine?: number
}

export interface MaintenanceQueries {
  /** 两端版本匹配时至多创建一个无向关系；不修改任何实体。 */
  linkOverlap(a: OverlapTarget, b: OverlapTarget, basis: OverlapBasis): Promise<boolean>
  staleDynamic(limit: number): Promise<string[]>
  /** 某次写入（root）的依赖失效目标：直接依赖优先、陈旧优先、最近访问优先。 */
  dependencyTargets(rootEntityId: string, limit: number): Promise<readonly DependencyStaleTarget[]>
  missingEmbeddings(limit: number, model?: string): Promise<string[]>
  recent(limit: number, filter?: RecentFilter): Promise<RecentEntity[]>
  coRecallWindow(): Promise<CoRecallBasket[]>
  /** 锁内批量复核；只提交首个仍可用的完整建议。 */
  applyAssociation(plans: readonly AssociationPlan[]): Promise<AssociationResult>
  rediscoveryCandidates(limit: number, threshold: number, period: number): Promise<RediscoveryCandidate[]>
  attrAliasCandidates(limit: number): Promise<AttrAliasCandidate[]>
  brokenReferences(limit: number): Promise<BrokenReference[]>
  /** 事件驱动的定向引用腐化：只查指向该实体属性的引用（target = 被改实体）。 */
  brokenReferencesForTarget(entityId: string, limit: number): Promise<BrokenReference[]>
  /** 线索晋升前先检查它自己的动态引用是否已腐化（source = 线索实体）。 */
  brokenReferencesForSource(entityId: string, limit: number): Promise<BrokenReference[]>
  conflictSuppressed(a: string, b: string): Promise<boolean>
  renameAttribute(from: string, to: string): Promise<string[]>
  /** 实体证据账本（含当前 content_key）；线索晋升/审计使用。 */
  evidenceFor(entityId: string): Promise<EntityEvidence>
}
