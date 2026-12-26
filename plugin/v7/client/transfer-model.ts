import type { LegacyPage } from '../../../packages/v7/src/transfer/types.js'
import {
  createTransferTransport, readSnapshot, TransferIssue, type Download, type ImportResult, type Mapping,
  type Preview, type Selection, type SnapshotFile, type TransferTransport, type WaitingList,
} from './transport.js'

export type Phase = 'download' | 'reading' | 'previewing' | 'importing' | 'waitingLoading' | 'waitingSaving'
export type Notice = 'exportDone' | 'previewReady' | 'previewChanged' | 'previewCancelled' | 'importDone' | 'importQueued' | 'waitingLoaded' | 'waitingSaved' | 'legacyQueued'
type Area = 'transfer' | 'reviewFeedback' | 'waitingFeedback'
type Feedback = { readonly notice: Notice } | { readonly issue: TransferIssue }

export interface Draft {
  readonly fileName: string
  readonly json: string
  readonly preview: Preview
  readonly selection: Selection
  readonly reviewed: Selection | null
  readonly requestSelection?: Selection
}

interface State {
  readonly phase: Phase | null
  readonly draft: Draft | null
  readonly result: ImportResult | null
  readonly waiting: WaitingList | null
  readonly legacy: LegacyPage | null
  readonly legacyBackup: Awaited<ReturnType<TransferTransport['queueLegacy']>> | null
  readonly waitingFresh: boolean
  readonly transfer: Feedback | null
  readonly reviewFeedback: Feedback | null
  readonly waitingFeedback: Feedback | null
}

const INITIAL: State = {
  phase: null, draft: null, result: null, waiting: null, waitingFresh: false, legacy: null, legacyBackup: null,
  transfer: null, reviewFeedback: null, waitingFeedback: null,
}
const browserTransport = createTransferTransport()

export function destinationOf(mapping: Mapping, ref: string): string | null | undefined {
  return Object.hasOwn(mapping, ref) ? mapping[ref] : undefined
}

function sameMapping(a: Mapping, b: Mapping): boolean {
  const entries = Object.entries(a)
  return entries.length === Object.keys(b).length && entries.every(([ref, id]) => Object.hasOwn(b, ref) && b[ref] === id)
}

export function isReviewed(draft: Draft): boolean {
  return draft.reviewed !== null && draft.selection.recoverFromWorkspaceId === draft.reviewed.recoverFromWorkspaceId
    && sameMapping(draft.selection.mapping, draft.reviewed.mapping)
}

export function canConfirm(draft: Draft): boolean {
  return isReviewed(draft) && (draft.selection.recoverFromWorkspaceId === null || (draft.preview.counts.recoveredEntities ?? 0) > 0)
}

function draftFrom(fileName: string, json: string, preview: Preview, requested?: Selection): Draft {
  const recoverFromWorkspaceId = requested?.recoverFromWorkspaceId ?? null
  const destinations = new Set(preview.targetProjects.map(workspace => workspace.workspaceId))
  let verified = recoverFromWorkspaceId === null
    || (preview.counts.recoveredEntities !== undefined && destinations.has(recoverFromWorkspaceId))
  const mapping = Object.fromEntries(preview.projects.flatMap<[string, string | null]>(project => {
    const match = project.matchedWorkspaceId
    const expected = requested === undefined ? undefined : destinationOf(requested.mapping, project.ref)
    if (match !== undefined && (match === recoverFromWorkspaceId || !destinations.has(match) || expected === null)) {
      verified = false
      return [[project.ref, null]]
    }
    if (typeof expected === 'string' && match !== expected) verified = false
    if (match !== undefined) return [[project.ref, match]]
    // An absent initial match permits a new strong match on re-preview. An
    // explicit return to "wait/skip" should survive subsequent previews.
    return expected === null ? [[project.ref, null]] : []
  }))
  const selection: Selection = { mapping, recoverFromWorkspaceId }
  return { fileName, json, preview, selection, reviewed: verified ? selection : null, requestSelection: requested }
}

/** State belongs to one mounted page; async work is serialized even before React renders. */
export function createTransferSession(transport: TransferTransport = browserTransport) {
  let state = INITIAL
  let pending: AbortController | null = null
  const listeners = new Set<() => void>()

  const update = (next: Partial<State>): void => {
    state = { ...state, ...next }
    for (const notify of listeners) notify()
  }

  const run = async (
    phase: Phase,
    area: Area,
    task: (signal: AbortSignal) => Promise<Partial<State>>,
    next?: Partial<State>,
  ): Promise<void> => {
    if (pending !== null) return
    const controller = new AbortController()
    pending = controller
    update({ ...next, phase, [area]: null })
    try {
      const result = await task(controller.signal)
      if (pending !== controller) return
      pending = null
      update({ ...result, phase: null })
    } catch (error) {
      if (pending !== controller) return
      pending = null
      const issue = error instanceof TransferIssue && error.label !== 'requestFailed' ? error : new TransferIssue(
        phase === 'importing' ? 'importUnknown' : phase === 'waitingSaving' ? 'assignmentUnknown' : 'requestFailed',
      )
      update({
        phase: null,
        [area]: { issue },
        // Require a successful preview after a failed review or an uncertain write.
        ...(area === 'reviewFeedback' && state.draft !== null
          ? { draft: { ...state.draft, reviewed: null } } : {}),
        ...(area === 'waitingFeedback' ? { waitingFresh: false } : {}),
      })
    }
  }

  return {
    getSnapshot: (): State => state,
    subscribe: (notify: () => void): (() => void) => {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    dispose(): void {
      const controller = pending
      pending = null
      controller?.abort()
      state = INITIAL
    },
    download(save: (download: Download) => void): Promise<void> {
      return run('download', 'transfer', async signal => {
        const file = await transport.download(signal)
        signal.throwIfAborted()
        save(file)
        return { transfer: { notice: 'exportDone' } }
      })
    },
    previewFile(file: SnapshotFile): Promise<void> {
      return run('reading', 'transfer', async signal => {
        const json = await readSnapshot(file)
        signal.throwIfAborted()
        update({ phase: 'previewing' })
        const preview = await transport.preview(json, signal)
        const draft = draftFrom(file.name, json, preview)
        return { draft, transfer: { notice: draft.reviewed === null ? 'previewChanged' : 'previewReady' } }
      }, { draft: null, result: null, reviewFeedback: null })
    },
    setDestination(ref: string, workspaceId: string | null): void {
      const { draft } = state
      if (pending !== null || draft === null || !draft.preview.projects.some(project => project.ref === ref)) return
      if (workspaceId !== null && (workspaceId === draft.selection.recoverFromWorkspaceId
        || !draft.preview.targetProjects.some(target => target.workspaceId === workspaceId))) return
      const selection = { ...draft.selection, mapping: { ...draft.selection.mapping, [ref]: workspaceId } }
      update({ draft: { ...draft, selection }, transfer: null, reviewFeedback: null })
    },
    setRecovery(workspaceId: string | null): void {
      const { draft } = state
      if (pending !== null || draft === null || workspaceId === draft.selection.recoverFromWorkspaceId) return
      if (workspaceId !== null && (draft.preview.counts.recoveredEntities === undefined
        || !draft.preview.targetProjects.some(target => target.workspaceId === workspaceId))) return
      // Standard import and recovery do not share a workspace mapping review.
      update({
        draft: { ...draft, selection: { mapping: {}, recoverFromWorkspaceId: workspaceId }, reviewed: null },
        transfer: null, reviewFeedback: null,
      })
    },
    refreshPreview(): Promise<void> {
      const { draft } = state
      if (draft === null) return Promise.resolve()
      return run('previewing', 'reviewFeedback', async signal => {
        const preview = await transport.preview(draft.json, signal, draft.selection)
        const refreshed = draftFrom(draft.fileName, draft.json, preview, draft.selection)
        return { draft: refreshed, reviewFeedback: { notice: refreshed.reviewed === null ? 'previewChanged' : 'previewReady' } }
      }, { transfer: null })
    },
    apply(): Promise<void> {
      const { draft } = state
      if (draft === null || !canConfirm(draft)) return Promise.resolve()
      const token = draft.preview.planToken
      // Token-enabled hosts verify the exact dry-run again inside the write.
      // Older hosts get a frozen mapping so new matches cannot bind unseen.
      const mapping = Object.fromEntries(draft.preview.projects.map(({ ref }) => [ref, destinationOf(draft.selection.mapping, ref) ?? null]))
      return run('importing', 'reviewFeedback', async signal => {
        const result = token === undefined
          ? await transport.apply(draft.json, signal, { ...draft.selection, mapping })
          : await transport.apply(draft.json, signal, draft.requestSelection, token)
        const queued = (result.counts.queuedEntities ?? 0) > 0
        return {
          draft: null, result, transfer: { notice: queued ? 'importQueued' : 'importDone' },
          ...(queued ? { waitingFresh: false, waitingFeedback: null } : {}),
        }
      }, { transfer: null })
    },
    cancelPreview(): boolean {
      if (pending !== null || state.draft === null) return false
      update({ draft: null, transfer: { notice: 'previewCancelled' }, reviewFeedback: null })
      return true
    },
    markWaitingStale(): void {
      if (state.waitingFresh) update({ waitingFresh: false })
    },
    loadWaiting(): Promise<void> {
      return run('waitingLoading', 'waitingFeedback', async signal => ({
        legacy: null, waiting: await transport.loadWaiting(signal), waitingFresh: true, waitingFeedback: { notice: 'waitingLoaded' },
      }))
    },
    previewLegacy(workspaceId: string, after = ''): Promise<void> {
      if (!state.waitingFresh || !state.waiting?.legacyReview
        || !state.waiting.targetProjects.some(item => item.workspaceId === workspaceId)) return Promise.resolve()
      return run('waitingLoading', 'waitingFeedback', async signal => ({
        legacy: await transport.previewLegacy(workspaceId, after, signal),
      }), { legacy: null })
    },
    queueLegacy(page: LegacyPage, ids: readonly string[]): Promise<void> {
      if (!state.waitingFresh || !state.waiting?.legacyReview || state.legacy !== page || ids.length === 0
        || new Set(ids).size !== ids.length || !ids.every(id => page.items.some(item => item.id === id))) return Promise.resolve()
      return run('waitingSaving', 'waitingFeedback', async signal => ({
        legacyBackup: await transport.queueLegacy(page, ids, signal), legacy: null,
        waitingFresh: false, waitingFeedback: { notice: 'legacyQueued' },
      }), { legacyBackup: null })
    },
    assignWaiting(groupId: string, workspaceId: string | null): Promise<void> {
      const { waiting, waitingFresh } = state
      const group = waiting?.groups.find(item => item.id === groupId)
      if (waiting === null || !waitingFresh || group === undefined
        || (workspaceId !== null && !waiting.targetProjects.some(target => target.workspaceId === workspaceId))) return Promise.resolve()
      return run('waitingSaving', 'waitingFeedback', async signal => {
        await transport.assignWaiting(groupId, workspaceId, signal, {
          destination: group.requestedWorkspaceId ?? null, entities: group.entities,
        })
        const groups = waiting.groups.map(group => group.id === groupId
          ? { ...group, requestedWorkspaceId: workspaceId ?? undefined }
          : group)
        return { waiting: { ...waiting, groups }, waitingFeedback: { notice: 'waitingSaved' } }
      })
    },
  }
}

export type TransferSession = ReturnType<typeof createTransferSession>
