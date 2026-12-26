import { createHash } from 'node:crypto'
import { iso } from '../adapters/postgres/db.js'
import type { TransferDb } from './import.js'
import type { ImportProjectPreview, PortableProject, TargetProject } from './types.js'

export const PENDING_PROJECT_PREFIX = 'omb-transfer-pending:'

function digest(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length)
}

export function pathLike(value: string): boolean {
  const text = value.trim()
  return /^[a-z]:[\\/]/iu.test(text) || /^(?:~|\.{1,2})?[\\/]/u.test(text) || /\\/u.test(text)
}

export function projectHint(value: string): string {
  return (value.trim().split(/[\\/]/u).filter(Boolean).at(-1) ?? 'project').replace(/\.git$/iu, '').slice(0, 80) || 'project'
}

export function portablePathId(value: string): string {
  // 快照路径指纹兼容格式一；不对 Unix 路径折叠大小写。
  return `path:${digest(value, 16)}`
}

export function projectGroupId(project: PortableProject): string {
  return digest(JSON.stringify([project.identityKind, project.projectId, project.workspaceId, project.repositoryId ?? '']), 40)
}

export function pendingProjectKey(groupId: string): string {
  return `${PENDING_PROJECT_PREFIX}${groupId}`
}

/** 只持久化可移植识别信息，不保存源快照中的原始主机路径。 */
export function safeSourceProject(project: PortableProject): PortableProject {
  const projectIsPath = pathLike(project.projectId)
  const workspaceIsPath = pathLike(project.workspaceId)
  const legacyKeys = [...new Set((project.legacyKeys ?? []).filter(key => key.length > 0 && !pathLike(key)))].slice(0, 16)
  return {
    ref: project.ref,
    identityKind: projectIsPath ? 'legacy-path' : project.identityKind,
    projectId: projectIsPath ? portablePathId(project.projectId) : project.projectId,
    workspaceId: workspaceIsPath ? portablePathId(project.workspaceId) : project.workspaceId,
    rootHint: projectHint(project.rootHint),
    ...(project.repositoryId === undefined || pathLike(project.repositoryId) ? {} : { repositoryId: project.repositoryId }),
    ...(project.branchId === undefined ? {} : { branchId: project.branchId }),
    ...(typeof project.pathSuffixHash === 'string' && /^[0-9a-f]{16}$/u.test(project.pathSuffixHash) ? { pathSuffixHash: project.pathSuffixHash } : {}),
    ...(legacyKeys.length === 0 ? {} : { legacyKeys }),
  }
}

export function missingSourceProject(ref: string): PortableProject {
  const digestRef = digest(ref, 24)
  return { ref, identityKind: 'orphan', projectId: `unknown:${digestRef}`, workspaceId: `orphan:${digestRef}`, rootHint: 'project' }
}

export function exactPathKeys(projectRoot: string, projectId: string, legacyKeys: readonly string[]): string[] {
  return [...new Set([projectRoot, projectId, ...legacyKeys])].map(portablePathId)
}

/** 只从身份凭据匹配；目录名、路径后缀和最近使用时间只供展示，不推断归属。 */
export function matchProject(project: PortableProject, targets: readonly TargetProject[]): TargetProject | undefined {
  // 缺失来源的待核对批次没有身份，不能由附带的仓库或路径候选自动接管。
  if (project.identityKind === 'orphan' && project.projectId.startsWith('unknown:')) return undefined
  const source = safeSourceProject(project)
  const exactKeys = new Set(source.legacyKeys)
  const sameLogical = (target: TargetProject): boolean =>
    source.identityKind !== 'legacy-path' && source.identityKind !== 'orphan' && target.projectId === source.projectId
  const sameRepo = (target: TargetProject): boolean =>
    source.repositoryId !== undefined && target.repositoryId === source.repositoryId
  const samePath = (target: TargetProject): boolean =>
    (target.legacyPathIds ?? []).includes(source.projectId) || (target.legacyKeys ?? []).some(key => exactKeys.has(key))
  const compatibleWorkspace = (target: TargetProject): boolean => sameLogical(target) || sameRepo(target) || (source.repositoryId === undefined && source.identityKind !== 'git-remote' && samePath(target))
  const candidates = targets.filter(target => compatibleWorkspace(target))
  const sameWorkspace = candidates.filter(target => target.workspaceId === source.workspaceId)
  if (sameWorkspace.length === 1) return sameWorkspace[0]
  if (candidates.length === 1) return candidates[0]
  return undefined
}

export function resolveProjects(
  projects: readonly PortableProject[],
  targets: readonly TargetProject[],
  mapping: Readonly<Record<string, string | null>> | undefined,
): { map: Map<string, TargetProject>; previews: ImportProjectPreview[]; warnings: string[] } {
  const map = new Map<string, TargetProject>()
  const previews: ImportProjectPreview[] = []
  const warnings: string[] = []
  for (const raw of projects) {
    const project = safeSourceProject(raw)
    const explicit = mapping !== undefined && Object.hasOwn(mapping, project.ref) ? mapping[project.ref] : undefined
    const matched = typeof explicit === 'string' ? targets.find(row => row.workspaceId === explicit)
      : explicit === null ? undefined : matchProject(project, targets)
    if (typeof explicit === 'string' && matched === undefined) warnings.push(`项目 ${project.ref} 指定的目标工作区不存在，已转入等待区`)
    if (matched !== undefined) map.set(project.ref, matched)
    previews.push({
      ref: project.ref,
      projectId: project.projectId,
      ...(project.repositoryId === undefined ? {} : { repositoryId: project.repositoryId }),
      rootHint: project.rootHint,
      sourceWorkspaceId: project.workspaceId,
      ...(matched === undefined ? {} : { matchedWorkspaceId: matched.workspaceId }),
    })
  }
  return { map, previews, warnings }
}

/** 供无宿主的导入调用使用；有宿主时以当前注册表而不是历史登记为准。 */
export async function targetProjects(db: TransferDb): Promise<TargetProject[]> {
  const rows = (await db.query<{
    workspace_id: string; project_id: string; repository_id: string | null; branch_id: string | null
    project_root: string; legacy_keys: string[]; last_seen_at: Date | string
  }>(
    `select workspace_id, project_id, repository_id, branch_id, project_root, legacy_keys, last_seen_at
       from omb.project_identity
      where workspace_id not like 'legacy:%'
      order by workspace_id asc
      limit 5001`,
  )).rows
  // 截断可能把多解误判为唯一解。
  if (rows.length > 5000) return []
  return rows.map(row => ({
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    ...(row.repository_id === null ? {} : { repositoryId: row.repository_id }),
    ...(row.branch_id === null ? {} : { branchId: row.branch_id }),
    rootHint: projectHint(row.project_root),
    legacyKeys: row.legacy_keys.filter(key => !pathLike(key)),
    legacyPathIds: exactPathKeys(row.project_root, row.project_id, row.legacy_keys),
    lastSeenAt: iso(row.last_seen_at) as string,
  }))
}
