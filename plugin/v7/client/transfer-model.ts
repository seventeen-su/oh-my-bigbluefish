import type { LegacyPage } from '../../../packages/v7/src/transfer/types.js'
import {
  createTransferTransport, readSnapshot, TransferIssue, type Download, type ImportResult, type Mapping,
  type Preview, type Selection, type SnapshotFile, type TransferTransport, type WaitingList,
} from './transport.js'

export const PER_PAGE = 8
export type Phase = 'download' | 'reading' | 'previewing' | 'importing' | 'legacyLoading' | 'legacySaving' | 'waitingSaving'
export type Notice = 'exportDone' | 'previewReady' | 'previewChanged' | 'previewRechecked' | 'previewCancelled' | 'importDone' | 'importQueued' | 'waitingSaved' | 'waitingConflict' | 'legacyQueued'
type Area = 'transfer' | 'reviewFeedback' | 'waitingFeedback'
type Feedback = { readonly notice: Notice } | { readonly issue: TransferIssue }

export interface Draft {
  readonly fileName: string
  readonly json: string
  readonly preview: Preview
  readonly selection: Selection
  readonly reviewed: Selection | null
  readonly requestSelection?: Selection
  readonly changedPages?: readonly number[]
  readonly uncertain?: boolean
}

interface WaitingEdit {
  readonly target: string | null
  readonly projectId?: string
  readonly expected: { readonly destination: string | null; readonly entities: number }
}

interface State {
  readonly phase: Phase | null
  readonly draft: Draft | null
  readonly result: ImportResult | null
  readonly waiting: WaitingList | null
  readonly legacy: LegacyPage | null
  readonly legacyBackup: Awaited<ReturnType<TransferTransport['queueLegacy']>> | null
  readonly waitingFresh: boolean
  readonly waitingLoading: boolean
  readonly waitingIssue: TransferIssue | null
  readonly waitingEdits: ReadonlyMap<string, WaitingEdit>
  readonly transfer: Feedback | null
  readonly reviewFeedback: Feedback | null
  readonly waitingFeedback: Feedback | null
}

const INITIAL: State = {
  phase: null, draft: null, result: null, waiting: null, waitingFresh: false, legacy: null, legacyBackup: null,
  waitingLoading: false, waitingIssue: null, waitingEdits: new Map(), transfer: null, reviewFeedback: null, waitingFeedback: null,
}
const browserTransport = createTransferTransport()

export function destinationOf(mapping: Mapping, ref: string): string | null | undefined {
  return Object.hasOwn(mapping, ref) ? mapping[ref] : undefined
}

function sameMapping(a: Mapping, b: Mapping): boolean {
  if (a === b) return true
  const entries = Object.entries(a)
  return entries.length === Object.keys(b).length && entries.every(([ref, id]) => Object.hasOwn(b, ref) && b[ref] === id)
}

export function isReviewed(draft: Draft): boolean {
  return !draft.uncertain && draft.reviewed !== null && draft.selection.recoverFromWorkspaceId === draft.reviewed.recoverFromWorkspaceId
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
    if (typeof expected === 'string' && match !== expected) {
      // 不把失效的手选目标静默改成自动匹配或等待，保留原选择供用户纠正。
      verified = false
      return [[project.ref, expected]]
    }
    if (match !== undefined) return [[project.ref, match]]
    // 只允许未指定过的项目获得新的强匹配。明确选择的等待或跳过必须保留。
    return expected === null ? [[project.ref, null]] : []
  }))
  const selection: Selection = { mapping, recoverFromWorkspaceId }
  return { fileName, json, preview, selection, reviewed: verified ? selection : null, requestSelection: requested }
}

const REVIEW_DELAY = 240
const LIST_DELAY = 80

/** 后台读不能用新的比较基准替用户确认旧编辑。只移除已生效或发生冲突的行。 */
function reconcileEdits(state: State, list: WaitingList): Partial<State> {
  if (state.waitingEdits.size === 0) return {}
  const groups = new Map(list.groups.map(group => [group.id, group]))
  const targets = new Map(list.targetProjects.map(item => [item.workspaceId, item.projectId]))
  const edits = new Map(state.waitingEdits)
  let conflict = false
  for (const [id, { target, projectId, expected }] of edits) {
    const group = groups.get(id)
    const saved = group?.requestedWorkspaceId ?? null
    if (group !== undefined && saved === target) edits.delete(id)
    else if (group?.entities !== expected.entities || saved !== expected.destination
      || (target !== null && targets.get(target) !== projectId)) {
      conflict = true
      edits.delete(id)
    }
  }
  if (edits.size === state.waitingEdits.size) return {}
  if (conflict && !(state.waitingFeedback && 'issue' in state.waitingFeedback)) {
    return { waitingEdits: edits, waitingFeedback: { notice: 'waitingConflict' } }
  }
  return { waitingEdits: edits }
}

function writing(phase: Phase | null): boolean {
  return phase === 'waitingSaving' || phase === 'legacySaving' || phase === 'importing'
}

/** 每页独立。写操作与文件处理串行；等待区查询独立单飞，不占用操作按钮。 */
export function createTransferSession(transport: TransferTransport = browserTransport) {
  let state = INITIAL
  let pending: AbortController | null = null
  let reviewTimer: ReturnType<typeof setTimeout> | undefined
  let reviewQueued = false
  let suspended = false
  let waitingOpen = false
  let waitingTimer: ReturnType<typeof setTimeout> | undefined
  let waitingRead: AbortController | undefined
  let waitingDirty = false
  let needTargets = true
  let compareTargets = false
  let fileTargetsChanged = false
  let activity: WaitingList['activity']
  const listeners = new Set<() => void>()

  const update = (next: Partial<State>): void => {
    state = { ...state, ...next }
    for (const notify of listeners) notify()
  }

  function scheduleWaiting(): void {
    if (suspended || (!waitingOpen && !compareTargets) || !waitingDirty || waitingTimer !== undefined || waitingRead !== undefined
      || writing(state.phase)) return
    waitingTimer = setTimeout(() => {
      waitingTimer = undefined
      if (!writing(state.phase)) void loadWaiting()
    }, LIST_DELAY)
  }

  function invalidateWaiting(full = false): void {
    needTargets ||= full
    waitingDirty = true
    if (state.waitingFresh) update({ waitingFresh: false })
    scheduleWaiting()
  }

  async function loadWaiting(): Promise<void> {
    if (waitingRead !== undefined) return
    clearTimeout(waitingTimer)
    waitingTimer = undefined
    waitingDirty = false
    const controller = new AbortController()
    const targets = needTargets ? undefined : state.waiting?.targetProjects
    const checkOnly = compareTargets && !waitingOpen
    waitingRead = controller
    activity = undefined
    if (!checkOnly) update({ waitingLoading: true, waitingFresh: false, waitingIssue: null })
    try {
      const list = checkOnly ? undefined : await transport.loadWaiting(controller.signal, targets)
      const projects = list?.targetProjects ?? await transport.loadTargets(controller.signal)
      if (waitingRead !== controller || waitingDirty) return
      if (compareTargets && state.draft !== null) {
        const old = state.draft.preview.targetProjects
        if (old.length !== projects.length || old.some((target, i) => {
          const current = projects[i]
          return current?.workspaceId !== target.workspaceId || current.projectId !== target.projectId
            || current.title !== target.title || current.rootHint !== target.rootHint
        })) invalidatePreview()
      }
      compareTargets = false
      if (list === undefined) return
      needTargets = false
      const waiting = activity === undefined ? list : { ...list, activity }
      const source = state.legacy?.workspaceId
      const legacy = list.legacyReview && list.targetProjects.some(row => row.workspaceId === source) ? state.legacy : null
      update({ ...reconcileEdits(state, waiting), waiting, waitingFresh: true, legacy, waitingLoading: false })
    } catch (error) {
      if (waitingRead !== controller || waitingDirty) return
      compareTargets = false
      if (checkOnly) return
      const issue = error instanceof TransferIssue ? error : new TransferIssue('requestFailed')
      update({ waitingIssue: issue, waitingLoading: false, waitingFresh: false })
    } finally {
      if (waitingRead === controller) {
        waitingRead = undefined
        scheduleWaiting()
      }
    }
  }

  function stopWaitingRead(): void {
    clearTimeout(waitingTimer)
    waitingTimer = undefined
    waitingRead?.abort()
    waitingRead = undefined
    waitingDirty = false
    needTargets = true
    compareTargets = false
  }

  function cancelReviewTimer(): void {
    clearTimeout(reviewTimer)
    reviewTimer = undefined
    reviewQueued = false
  }

  function scheduleReview(): void {
    cancelReviewTimer()
    if (state.draft === null || state.draft.uncertain || isReviewed(state.draft)) return
    if (suspended) { reviewQueued = true; return }
    reviewTimer = setTimeout(() => {
      reviewTimer = undefined
      if (pending !== null) reviewQueued = true
      else void refreshPreview()
    }, REVIEW_DELAY)
  }

  function invalidatePreview(): void {
    if (state.phase === 'importing' || state.draft?.uncertain) return
    if (state.draft !== null) {
      update({ draft: { ...state.draft, reviewed: null } })
      scheduleReview()
    } else if (state.phase === 'previewing' || state.phase === 'reading') fileTargetsChanged = true
  }

  function refreshPreview(): Promise<void> {
    const { draft, reviewFeedback } = state
    if (draft === null || draft.uncertain || pending !== null) return Promise.resolve()
    cancelReviewTimer()
    return run('previewing', 'reviewFeedback', async signal => {
      const preview = await transport.preview(draft.json, signal, draft.selection)
      const refreshed = draftFrom(draft.fileName, draft.json, preview, draft.selection)
      // 页外的新匹配也必须可见；后续无关事件不清掉尚未确认的变动提示。
      const changes = new Set(draft.changedPages)
      preview.projects.forEach(({ ref, matchedWorkspaceId }, index) => {
        if ((destinationOf(draft.selection.mapping, ref) ?? null) !== (matchedWorkspaceId ?? null)) {
          changes.add(Math.floor(index / PER_PAGE) + 1)
        }
      })
      const changed = changes.size > 0 || preview.planToken !== draft.preview.planToken
        || JSON.stringify(preview.counts) !== JSON.stringify(draft.preview.counts)
        || (reviewFeedback !== null && ('issue' in reviewFeedback || reviewFeedback.notice === 'previewRechecked'))
      const notice = refreshed.reviewed === null ? 'previewChanged' : changed ? 'previewRechecked' : 'previewReady'
      return { draft: { ...refreshed, changedPages: [...changes].sort((a, b) => a - b) }, reviewFeedback: { notice } }
    }, { transfer: null })
  }

  const run = async (
    phase: Phase,
    area: Area,
    task: (signal: AbortSignal) => Promise<Partial<State>>,
    next?: Partial<State>,
  ): Promise<void> => {
    if (pending !== null) return
    const controller = new AbortController()
    const reviewing = phase === 'previewing' ? state.draft : undefined
    pending = controller
    update({ ...next, phase, [area]: null })
    try {
      const result = await task(controller.signal)
      if (pending !== controller) return
      if (reviewing !== undefined && reviewing !== state.draft) return update({ phase: null })
      update({ ...result, phase: null })
      if (phase === 'reading' && fileTargetsChanged) invalidatePreview()
      if (area === 'waitingFeedback' && writing(phase) && waitingOpen) invalidateWaiting()
      if (phase === 'importing' && (result.result?.counts.queuedEntities ?? 0) > 0) invalidateWaiting()
    } catch (error) {
      if (pending !== controller) return
      if (reviewing !== undefined && reviewing !== state.draft) return update({ phase: null })
      const issue = error instanceof TransferIssue && error.label !== 'requestFailed' ? error : new TransferIssue(
        phase === 'importing' ? 'importUnknown' : writing(phase) ? 'assignmentUnknown' : 'requestFailed',
      )
      update({
        phase: null,
        [area]: { issue },
        // 只读重试无法证明先前的写入结果。结果未知时锁住本次预览，直到重新选文件。
        ...(area === 'reviewFeedback' && state.draft !== null
          ? { draft: { ...state.draft, reviewed: null, uncertain: issue.label === 'importUnknown' } } : {}),
        ...(area === 'waitingFeedback' && writing(phase) ? { waitingFresh: false } : {}),
      })
      if (area === 'waitingFeedback' && writing(phase)) invalidateWaiting(true)
      if (phase === 'importing' && ['planChanged', 'concurrentConflict', 'destinationUnavailable'].includes(issue.label)) scheduleReview()
    } finally {
      if (pending === controller) {
        pending = null
        scheduleWaiting()
        if (reviewQueued && !suspended) void refreshPreview()
      }
    }
  }

  return {
    getSnapshot: (): State => state,
    subscribe: (notify: () => void): (() => void) => {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    dispose(): void {
      cancelReviewTimer()
      stopWaitingRead()
      suspended = false
      waitingOpen = false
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
      if (pending !== null) return Promise.resolve()
      cancelReviewTimer()
      fileTargetsChanged = false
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
      if ((pending !== null && state.phase !== 'previewing') || draft === null || draft.uncertain || !draft.preview.projects.some(project => project.ref === ref)) return
      if (destinationOf(draft.selection.mapping, ref) === workspaceId && draft.reviewed !== null) return
      if (workspaceId !== null && (workspaceId === draft.selection.recoverFromWorkspaceId
        || !draft.preview.targetProjects.some(target => target.workspaceId === workspaceId))) return
      const selection = { ...draft.selection, mapping: { ...draft.selection.mapping, [ref]: workspaceId } }
      update({ draft: { ...draft, selection }, transfer: null, reviewFeedback: null })
      scheduleReview()
    },
    setRecovery(workspaceId: string | null): void {
      const { draft } = state
      if ((pending !== null && state.phase !== 'previewing') || draft === null || draft.uncertain || workspaceId === draft.selection.recoverFromWorkspaceId) return
      if (workspaceId !== null && (draft.preview.counts.recoveredEntities === undefined
        || !draft.preview.targetProjects.some(target => target.workspaceId === workspaceId))) return
      // 恢复与常规导入使用不同的来源和目标，不能沿用另一种操作的核验。
      update({
        draft: { ...draft, selection: { mapping: {}, recoverFromWorkspaceId: workspaceId }, reviewed: null, changedPages: undefined },
        transfer: null, reviewFeedback: null,
      })
      scheduleReview()
    },
    refreshPreview,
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
      if ((pending !== null && state.phase !== 'previewing') || state.draft === null) return false
      cancelReviewTimer()
      if (pending !== null) {
        pending.abort()
        pending = null
      }
      update({ phase: null, draft: null, transfer: { notice: 'previewCancelled' }, reviewFeedback: null })
      return true
    },
    markWaitingStale(): void {
      // 隐藏或失联时不再发起自动请求。已提交给宿主的操作仍按原结果收尾。
      suspended = true
      if (reviewTimer !== undefined) {
        clearTimeout(reviewTimer)
        reviewTimer = undefined
        reviewQueued = true
      }
      stopWaitingRead()
      if (state.waitingFresh || state.waitingLoading) update({ waitingFresh: false, waitingLoading: false })
    },
    loadWaiting,
    invalidateWaiting,
    setWaitingOpen(open: boolean): void {
      if (waitingOpen === open) return
      waitingOpen = open
      if (open) invalidateWaiting(true)
      else {
        stopWaitingRead()
        update({ waitingLoading: false, waitingFresh: false })
      }
    },
    targetsChanged(): void {
      invalidateWaiting(true)
      invalidatePreview()
    },
    reconcile(onlyFailures = false): void {
      // 页面恢复时比较清单，不因切换标签页重传整份快照。
      if (!onlyFailures) suspended = false
      const feedback = state.reviewFeedback
      const retry = reviewQueued || (feedback !== null && 'issue' in feedback && ['requestFailed', 'transferBusy'].includes(feedback.issue.label))
      if (retry) scheduleReview()
      if (onlyFailures && (!waitingOpen || state.waitingIssue === null)) return
      compareTargets = state.draft !== null && !state.draft.uncertain && !retry
      invalidateWaiting(true)
    },
    setActivity(next: NonNullable<WaitingList['activity']>): void {
      activity = next
      if (state.waiting !== null && state.waiting.activity !== next) update({ waiting: { ...state.waiting, activity: next } })
    },
    previewLegacy(workspaceId: string, after = ''): Promise<void> {
      if (!state.waitingFresh || !state.waiting?.legacyReview
        || !state.waiting.targetProjects.some(item => item.workspaceId === workspaceId)) return Promise.resolve()
      return run('legacyLoading', 'waitingFeedback', async signal => ({
        legacy: await transport.previewLegacy(workspaceId, after, signal),
      }), { legacy: null })
    },
    queueLegacy(page: LegacyPage, ids: readonly string[]): Promise<void> {
      if (!state.waitingFresh || !state.waiting?.legacyReview || state.legacy !== page || ids.length === 0
        || new Set(ids).size !== ids.length || !ids.every(id => page.items.some(item => item.id === id))) return Promise.resolve()
      return run('legacySaving', 'waitingFeedback', async signal => ({
        legacyBackup: await transport.queueLegacy(page, ids, signal), legacy: null,
        waitingFresh: false, waitingFeedback: { notice: 'legacyQueued' },
      }), { legacyBackup: null })
    },
    editWaiting(groupId: string, workspaceId: string | null): void {
      const { waiting, waitingFresh, waitingEdits } = state
      const group = waiting?.groups.find(item => item.id === groupId)
      if (pending !== null || waiting === null || !waitingFresh || group === undefined) return
      const destination = group.requestedWorkspaceId ?? null
      const projectId = waiting.targetProjects.find(row => row.workspaceId === workspaceId)?.projectId
      if (workspaceId !== null && projectId === undefined) return
      const edits = new Map(waitingEdits)
      if (workspaceId === destination) edits.delete(groupId)
      else edits.set(groupId, { target: workspaceId, projectId, expected: { destination, entities: group.entities } })
      update({ waitingEdits: edits, waitingFeedback: null })
    },
    saveWaiting(groupId: string): Promise<void> {
      const { waiting, waitingFresh, waitingEdits } = state
      const edit = waitingEdits.get(groupId)
      if (waiting === null || !waitingFresh || edit === undefined) return Promise.resolve()
      return run('waitingSaving', 'waitingFeedback', async signal => {
        await transport.assignWaiting(groupId, edit.target, signal, edit.expected)
        const edits = new Map(waitingEdits)
        edits.delete(groupId)
        const groups = waiting.groups.map(group => group.id === groupId
          ? { ...group, requestedWorkspaceId: edit.target ?? undefined }
          : group)
        return { waiting: { ...state.waiting ?? waiting, groups }, waitingEdits: edits, waitingFeedback: { notice: 'waitingSaved' } }
      })
    },
  }
}

export type TransferSession = ReturnType<typeof createTransferSession>
