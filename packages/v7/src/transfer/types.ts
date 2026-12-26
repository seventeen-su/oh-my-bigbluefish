/**
 * OMB 可移植快照的格式契约。
 *
 * 只包含“知识”及其结构关系，不包含会话、审计、看板、队列等本机运行态。
 * 绑定字段（projectKey / workspaceId / profileKey / 本机路径）在导出时归一成
 * 可重绑定的 projectRef，在导入时按目标环境的 project_identity 重新映射；
 * 绝不直接覆盖目标库已有实体。
 */
export const PORTABLE_FORMAT = 'omb-portable' as const
export const PORTABLE_FORMAT_VERSION = 1 as const
export const MAX_PORTABLE_SNAPSHOT_BYTES = 64 * 1024 * 1024

import type { JsonValue } from '../domain/json.js'

export type PortableScope = 'global' | 'project'

export type PortableIdentityKind = 'git-remote' | 'git-common' | 'workspace' | 'legacy-path' | 'orphan'

export interface PortableProject {
  /** 快照内稳定引用，例如 p0；不是本机路径。 */
  readonly ref: string
  readonly identityKind: PortableIdentityKind
  /** 逻辑项目身份（git-remote / git-common / workspace）；路径型项目为 path:<hash>。 */
  readonly projectId: string
  readonly repositoryId?: string
  readonly branchId?: string
  /** 源工作区的不透明标识；仅用于匹配画像链，不作为目标绑定。 */
  readonly workspaceId: string
  /** 目录名提示；不包含父路径。 */
  readonly rootHint: string
  /** 路径型项目的末两段规范化哈希，用于目标端匹配但不泄漏原路径。 */
  readonly pathSuffixHash?: string
  /** 仅保留非路径型旧键，避免把本机绝对路径带进快照。 */
  readonly legacyKeys?: readonly string[]
}

export interface PortableAttribute {
  readonly name: string
  readonly ordinal: number
  readonly valueKind: 'static' | 'dynamic'
  readonly value?: JsonValue
  readonly expr?: JsonValue
  readonly cachedValue?: JsonValue
  readonly cachedAt?: string
  readonly staleAfterMs?: number
  readonly lastError?: string
  readonly isRequired: boolean
  readonly confidence?: number
  readonly source: string
}

export interface PortableEntity {
  readonly id: string
  readonly kind: 'memory' | 'state' | 'chain' | 'state_version'
  readonly revision: number
  readonly origin: string
  readonly confidence?: number
  readonly pinned: boolean
  readonly salience: number
  readonly accessCount: number
  readonly adoptionCount: number
  readonly lastAccessedAt?: string
  readonly archivedAt?: string
  readonly archiveReason?: string
  readonly lifecycle: 'active' | 'superseded' | 'retracted' | 'archived'
  readonly supersededBy?: string
  readonly supersededAt?: string
  readonly supersedeReason?: string
  readonly retractedAt?: string
  readonly retractedReason?: string
  readonly validFrom?: string
  readonly validTo?: string
  readonly versionOf?: string
  readonly isCurrent: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly contentKey?: string
  readonly scope: PortableScope
  /** scope=project 时指向 projects.ref；全局实体缺省。 */
  readonly projectRef?: string
  /** 工作区画像链的 profileKey 绑定；指向 projects.ref。 */
  readonly profileRef?: string
  readonly attributes: readonly PortableAttribute[]
}

export interface PortableLink {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly relation: string
  readonly directed: boolean
  readonly strength: number
  readonly source: string
  readonly origin: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly archivedAt?: string
}

export interface PortableChainMember {
  readonly chainId: string
  readonly memberId: string
  readonly position: number
  readonly addedAt: string
}

export interface PortableEvidence {
  readonly id: string
  readonly entityId: string
  readonly sourceType: string
  /** 源标识的哈希，不导出本机会话/文件路径。 */
  readonly sourceKeyHash: string
  readonly observedAt: string
  readonly contentHash: string
  readonly confidence: number
  readonly verificationStatus: string
  /** subject_key 的哈希；不导出 file:/本地路径原文。 */
  readonly subjectKeyHash: string
}

export interface PortableEmbedding {
  readonly entityId: string
  readonly model: string
  readonly dims: number
  readonly vector: readonly number[]
  readonly updatedAt: string
}

export interface PortableDependency {
  readonly sourceEntityId: string
  readonly sourceAttrName: string
  readonly sourceOrdinal: number
  readonly targetEntityId: string
  readonly targetAttrName: string
  readonly origin: string
  readonly relation: string
  readonly createdAt: string
}

export interface PortableSnapshot {
  readonly format: typeof PORTABLE_FORMAT
  readonly formatVersion: typeof PORTABLE_FORMAT_VERSION
  readonly createdAt: string
  /** 导出时目标库已应用的迁移名；导入要求目标库包含同一批迁移。 */
  readonly schemaMigrations: readonly string[]
  /** 迁移名与 checksum；用于检出已发布迁移被修改。 */
  readonly schemaChecksums: readonly { readonly name: string; readonly checksum: string }[]
  readonly projects: readonly PortableProject[]
  readonly entities: readonly PortableEntity[]
  readonly links: readonly PortableLink[]
  readonly chainMembers: readonly PortableChainMember[]
  readonly evidence: readonly PortableEvidence[]
  readonly embeddings: readonly PortableEmbedding[]
  readonly dependencies: readonly PortableDependency[]
}

export interface TargetProject {
  readonly workspaceId: string
  readonly projectId: string
  readonly repositoryId?: string
  readonly branchId?: string
  readonly rootHint: string
  readonly legacyKeys?: readonly string[]
  /** 完整旧键的不透明指纹；目录名与路径尾段不构成自动分配依据。 */
  readonly legacyPathIds?: readonly string[]
  readonly pathSuffixHash?: string
  readonly lastSeenAt?: string
  readonly title?: string
}

export interface ImportProjectPreview {
  readonly ref: string
  readonly projectId: string
  readonly repositoryId?: string
  readonly rootHint: string
  readonly sourceWorkspaceId: string
  /** 自动匹配到的目标 workspaceId；没有唯一匹配时缺省。 */
  readonly matchedWorkspaceId?: string
}

export interface ImportCounts {
  readonly entities: number
  readonly attributes: number
  readonly links: number
  readonly chainMembers: number
  readonly evidence: number
  readonly embeddings: number
  readonly views: number
  readonly stateBoard: number
  readonly reusedEntities: number
  readonly remappedEntities: number
  readonly skippedEntities: number
  readonly skippedLinks: number
  readonly skippedEvidence: number
  readonly queuedEntities: number
  readonly recoveredEntities: number
}

export interface ImportPreview {
  readonly ok: true
  readonly formatVersion: number
  readonly createdAt: string
  readonly sourceSchema: readonly string[]
  readonly targetSchema: readonly string[]
  readonly projects: readonly ImportProjectPreview[]
  readonly targetProjects: readonly TargetProject[]
  readonly counts: ImportCounts
  readonly warnings: readonly string[]
  readonly mappingRequired: boolean
  readonly planToken: string
}

export interface ImportResult {
  readonly ok: true
  readonly backupPath?: string
  readonly projects: readonly ImportProjectPreview[]
  readonly counts: ImportCounts
  readonly warnings: readonly string[]
}

export interface ImportOptions {
  /** projectRef -> 目标 workspaceId；null 暂存，缺省按强身份匹配，否则暂存。 */
  readonly mapping?: Readonly<Record<string, string | null>>
  /** 宿主提供的现存工作区，缺省使用数据库身份登记。 */
  readonly targetProjectRows?: readonly TargetProject[]
  /** 指定旧落点时只恢复可核对的既有行；不导入新实体。 */
  readonly recoverFromWorkspaceId?: string
  readonly expectedPlanToken?: string
  /** 事务提交前再次确认宿主工作区清单没有变化。 */
  readonly targetsCurrent?: () => boolean
}

export interface LegacyPage {
  readonly workspaceId: string
  readonly after: string
  readonly token: string
  readonly items: readonly { readonly id: string; readonly label: string }[]
  readonly more: boolean
}

export interface WaitingProject {
  readonly id: string
  readonly rootHint: string
  readonly projectId: string
  readonly entities: number
  readonly requestedWorkspaceId?: string
  readonly sourceWorkspaceId?: string
  readonly branchId?: string
}
