/// <reference lib="dom" />

import { MAX_PORTABLE_SNAPSHOT_BYTES, PORTABLE_FORMAT, type ImportCounts, type ImportProjectPreview, type LegacyPage, type TargetProject } from '../../../packages/v7/src/transfer/types.js'

const TRANSFER = '/omb/transfer'

type MigrationCounts = 'queuedEntities' | 'recoveredEntities'
/** Older hosts omit the migration counts. */
export type Counts = Omit<ImportCounts, MigrationCounts> & { readonly queuedEntities?: number; readonly recoveredEntities?: number }
export type Project = Pick<ImportProjectPreview, 'ref' | 'projectId' | 'rootHint' | 'matchedWorkspaceId'>
export type Workspace = Pick<TargetProject, 'workspaceId' | 'projectId' | 'rootHint'> & { readonly title?: string }
export type Mapping = Readonly<Record<string, string | null>>
export interface Selection {
  readonly mapping: Mapping
  readonly recoverFromWorkspaceId: string | null
}

export interface ImportResult {
  readonly counts: Counts
  readonly warnings: readonly string[]
  readonly backupPath?: string
}

export interface Preview extends ImportResult {
  readonly projects: readonly Project[]
  readonly targetProjects: readonly Workspace[]
  readonly planToken?: string
}

export interface WaitingGroup {
  readonly id: string
  readonly rootHint: string
  readonly projectId: string
  readonly entities: number
  readonly requestedWorkspaceId?: string
  readonly sourceWorkspaceId?: string
}

export interface WaitingList {
  readonly legacyReview?: boolean
  readonly groups: readonly WaitingGroup[]
  readonly targetProjects: readonly Workspace[]
  readonly activity?: 'idle' | 'busy' | 'unavailable' | 'disabled'
}

const issueByCode = {
  'owner-required': 'ownerRequired',
  'origin-mismatch': 'originMismatch',
  'invalid-snapshot': 'invalidFile',
  'unsupported-format': 'unsupportedFormat',
  'snapshot-too-large': 'snapshotTooLarge',
  'export-too-large': 'exportTooLarge',
  'backup-too-large': 'backupTooLarge',
  'schema-mismatch': 'schemaMismatch',
  'concurrent-conflict': 'concurrentConflict',
  'preview-changed': 'planChanged',
  'transfer-busy': 'transferBusy',
  'invalid-mapping': 'destinationUnavailable',
  'waiting-group-absent': 'waitingGroupAbsent',
} as const

type IssueKey = typeof issueByCode[keyof typeof issueByCode]
  | 'fileTooLarge' | 'fileUnreadable' | 'requestFailed' | 'requestRejected' | 'invalidResponse'
  | 'importUnknown' | 'assignmentUnknown' | 'transferUnavailable' | 'waitingUnavailable'

export class TransferIssue extends Error {
  constructor(readonly label: IssueKey, readonly detail?: string) {
    super(label)
  }
}

const COUNT_KEYS = [
  'entities', 'attributes', 'links', 'chainMembers', 'evidence', 'embeddings', 'views', 'stateBoard',
  'reusedEntities', 'remappedEntities', 'skippedEntities', 'skippedLinks', 'skippedEvidence',
] as const satisfies readonly (keyof ImportCounts)[]

function recordOf(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function countOf(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isResult(value: unknown): value is ImportResult & { ok: true } {
  if (!recordOf(value) || value.ok !== true || !recordOf(value.counts)) return false
  const counts = value.counts
  return COUNT_KEYS.every(key => countOf(counts[key]))
    && (counts.queuedEntities === undefined || countOf(counts.queuedEntities))
    && (counts.recoveredEntities === undefined || countOf(counts.recoveredEntities))
    && Array.isArray(value.warnings) && value.warnings.every(warning => typeof warning === 'string')
    && (value.backupPath === undefined || typeof value.backupPath === 'string')
}

function isWorkspace(value: unknown): value is Workspace {
  return recordOf(value) && typeof value.workspaceId === 'string' && value.workspaceId.length > 0
    && typeof value.projectId === 'string' && typeof value.rootHint === 'string'
    && (value.title === undefined || typeof value.title === 'string')
}

function isPreview(value: unknown): value is Preview {
  if (!recordOf(value)) return false
  const { projects, targetProjects } = value
  return isResult(value) && Array.isArray(targetProjects) && targetProjects.every(isWorkspace)
    && (value.planToken === undefined || typeof value.planToken === 'string' && /^[0-9a-f]{64}$/iu.test(value.planToken))
    && Array.isArray(projects) && projects.every(project => recordOf(project) && typeof project.ref === 'string'
      && typeof project.projectId === 'string' && typeof project.rootHint === 'string'
      && (project.matchedWorkspaceId === undefined || typeof project.matchedWorkspaceId === 'string'))
}

function isWaitingList(value: unknown): value is WaitingList {
  return recordOf(value) && value.ok === true
    && (value.activity === undefined || value.activity === 'idle' || value.activity === 'busy'
      || value.activity === 'disabled' || value.activity === 'unavailable')
    && Array.isArray(value.targetProjects) && value.targetProjects.every(isWorkspace)
    && (value.legacyReview === undefined || typeof value.legacyReview === 'boolean')
    && Array.isArray(value.groups) && value.groups.every(group => recordOf(group) && typeof group.id === 'string'
      && typeof group.projectId === 'string' && typeof group.rootHint === 'string' && countOf(group.entities)
      && (group.requestedWorkspaceId === undefined || typeof group.requestedWorkspaceId === 'string')
      && (group.sourceWorkspaceId === undefined || typeof group.sourceWorkspaceId === 'string'))
}

export type SnapshotFile = Pick<File, 'size' | 'name' | 'text'>

/** The original JSON is retained for later requests; the host still validates the full schema. */
export async function readSnapshot(file: SnapshotFile): Promise<string> {
  if (file.size > MAX_PORTABLE_SNAPSHOT_BYTES) throw new TransferIssue('fileTooLarge')
  let text: string
  try {
    text = await file.text()
  } catch {
    throw new TransferIssue('fileUnreadable')
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new TransferIssue('invalidFile')
  }
  if (!recordOf(value) || value.format !== PORTABLE_FORMAT) throw new TransferIssue('invalidFile')
  return text
}

function isJson(response: Response): boolean {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

async function jsonOf(response: Response): Promise<unknown> {
  if (!isJson(response)) return undefined
  try {
    return await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function reject(response: Response, body: unknown, waiting = false): never {
  const code = recordOf(body) ? body.code : undefined
  if (response.status === 404 && code !== 'waiting-group-absent') throw new TransferIssue(waiting ? 'waitingUnavailable' : 'transferUnavailable')
  if (response.status === 401 || response.status === 403 && code !== 'origin-mismatch') {
    throw new TransferIssue('ownerRequired')
  }
  // A proxy or a failed result read cannot tell whether an in-flight write committed.
  if (response.status >= 500) throw new TransferIssue('requestFailed')
  const detail = recordOf(body) && typeof body.error === 'string' ? body.error.trim().slice(0, 512) : undefined
  const key = typeof code === 'string' && Object.hasOwn(issueByCode, code) ? issueByCode[code as keyof typeof issueByCode] : 'requestRejected'
  throw new TransferIssue(key, detail || undefined)
}

export interface Download {
  readonly blob: Blob
  readonly filename: string
}

export function createTransferTransport(fetcher: typeof fetch = (input, init) => fetch(input, init)) {
  const request = (path: string, signal: AbortSignal, body?: string) => fetcher(`${TRANSFER}/${path}`, {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body,
  })

  const requestJson = async (path: string, signal: AbortSignal, body?: string): Promise<unknown> => {
    const response = await request(path, signal, body)
    const value = await jsonOf(response)
    if (!response.ok) reject(response, value, path === 'waiting' || path.startsWith('waiting?'))
    return value
  }

  const importBody = (json: string, dryRun: boolean, selection?: Selection, expectedPlanToken?: string): string => {
    const recoverFromWorkspaceId = selection?.recoverFromWorkspaceId
    const params = JSON.stringify({
      dryRun,
      ...(selection === undefined ? {} : { mapping: selection.mapping }),
      ...(typeof recoverFromWorkspaceId === 'string' ? { recoverFromWorkspaceId } : {}),
      ...(expectedPlanToken === undefined ? {} : { expectedPlanToken }),
    })
    // `json` was parsed when read, so it is exactly one JSON value in the envelope.
    return `{"snapshot":${json},${params.slice(1)}`
  }

  return {
    async download(signal: AbortSignal): Promise<Download> {
      const response = await request('export', signal)
      if (!response.ok) reject(response, await jsonOf(response))
      if (!isJson(response)) throw new TransferIssue('invalidResponse')
      const blob = await response.blob()
      if (blob.size === 0) throw new TransferIssue('invalidResponse')
      const disposition = response.headers.get('content-disposition') ?? ''
      const filename = /filename="(omb-portable-[a-z0-9_-]+\.json)"/iu.exec(disposition)?.[1]
        ?? `omb-portable-${new Date().toISOString().slice(0, 10)}.json`
      return { blob, filename }
    },
    async preview(json: string, signal: AbortSignal, selection?: Selection): Promise<Preview> {
      const value = await requestJson('import', signal, importBody(json, true, selection))
      if (!isPreview(value)) throw new TransferIssue('invalidResponse')
      return value
    },
    async apply(json: string, signal: AbortSignal, selection?: Selection, expectedPlanToken?: string): Promise<ImportResult> {
      const value = await requestJson('import', signal, importBody(json, false, selection, expectedPlanToken))
      if (!isResult(value) || (typeof selection?.recoverFromWorkspaceId === 'string' && value.counts.recoveredEntities === undefined)) {
        throw new TransferIssue('importUnknown')
      }
      return value
    },
    async loadTargets(signal: AbortSignal): Promise<readonly Workspace[]> {
      const response = await requestJson('waiting?targets=only', signal)
      if (!recordOf(response) || response.ok !== true || !Array.isArray(response.targetProjects)
        || !response.targetProjects.every(isWorkspace)) throw new TransferIssue('invalidResponse')
      return response.targetProjects
    },
    async loadWaiting(signal: AbortSignal, targets?: readonly Workspace[]): Promise<WaitingList> {
      const response = await requestJson(targets === undefined ? 'waiting' : 'waiting?targets=0', signal)
      // 只有明确约定的精简响应才复用本页的清单；完整响应总是优先。
      const value = targets !== undefined && recordOf(response) && response.targetsOmitted === true && response.targetProjects === undefined
        ? { ...response, targetProjects: targets } : response
      if (!isWaitingList(value)) throw new TransferIssue('invalidResponse')
      return value
    },
    async previewLegacy(workspaceId: string, after: string, signal: AbortSignal): Promise<LegacyPage> {
      const value = await requestJson('waiting', signal, JSON.stringify({ action: 'legacy-preview', workspaceId, after }))
      const page = recordOf(value) && value.ok === true ? value.page : undefined
      if (!recordOf(page) || page.workspaceId !== workspaceId || page.after !== after || typeof page.more !== 'boolean'
        || typeof page.token !== 'string' || !/^[a-f0-9]{64}$/u.test(page.token) || !Array.isArray(page.items)
        || page.items.length > 24 || !page.items.every(row => recordOf(row) && typeof row.id === 'string' && typeof row.label === 'string')) {
        throw new TransferIssue('invalidResponse')
      }
      return { workspaceId, after, token: page.token, items: page.items, more: page.more }
    },
    async queueLegacy(page: LegacyPage, ids: readonly string[], signal: AbortSignal): Promise<{ backupPath: string; groupId: string }> {
      const { workspaceId, after, token } = page
      const value = await requestJson('waiting', signal, JSON.stringify({ action: 'legacy-queue', workspaceId, after, token, ids }))
      if (!recordOf(value) || value.ok !== true || typeof value.backupPath !== 'string'
        || typeof value.groupId !== 'string' || !/^[a-f0-9]{40}$/u.test(value.groupId)) throw new TransferIssue('assignmentUnknown')
      return { backupPath: value.backupPath, groupId: value.groupId }
    },
    async assignWaiting(groupId: string, workspaceId: string | null, signal: AbortSignal,
      expected?: { destination: string | null; entities: number }): Promise<void> {
      const value = await requestJson('waiting', signal, JSON.stringify({ groupId, workspaceId, expected }))
      if (!recordOf(value) || value.ok !== true) throw new TransferIssue('assignmentUnknown')
    },
  }
}

export type TransferTransport = ReturnType<typeof createTransferTransport>
