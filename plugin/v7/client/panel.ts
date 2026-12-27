/// <reference lib="dom" />

import { translator, type Key, type Translate } from './copy.js'
import { createDatabaseCheck, databaseCheckLabel } from './database-status.js'
import { watchPanelEvents } from './events.js'
import { STYLE } from './styles.js'
import { canConfirm, createTransferSession, destinationOf, isReviewed, PER_PAGE, type TransferSession } from './transfer-model.js'
import type { Counts, Download } from './transport.js'
import { createWorkspacePicker, workspaceIndex, workspaceLabel } from './workspaces.js'

export interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void]
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void
  useMemo<T>(build: () => T, dependencies: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
  useId(): string
  useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T): T
}

interface PanelProps {
  readonly view?: 'summary' | 'page'
  readonly t?: Translate
}

type State = ReturnType<TransferSession['getSnapshot']>
type FeedbackArea = 'transfer' | 'reviewFeedback' | 'waitingFeedback'

const COUNTS = [
  ['entities', 'newEntities'], ['reusedEntities', 'reusedEntities'], ['remappedEntities', 'remappedEntities'],
  ['queuedEntities', 'queuedEntities'], ['recoveredEntities', 'recoveredEntities'], ['skippedEntities', 'skippedEntities'],
  ['attributes', 'attributes'], ['links', 'links'], ['chainMembers', 'chainMembers'], ['evidence', 'evidence'],
  ['embeddings', 'embeddings'], ['skippedLinks', 'skippedLinks'], ['skippedEvidence', 'skippedEvidence'],
] as const satisfies readonly (readonly [keyof Counts, Key])[]

export function createPanel(React: ReactLike, fallback?: Translate) {
  const h = React.createElement
  const WorkspacePicker = createWorkspacePicker(React)

  function transferIcon(download: boolean) {
    return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M2 10v2.5A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V10' }),
    h('path', { d: download ? 'M8 2v8m-3-3 3 3 3-3' : 'M8 10V2M5 5l3-3 3 3' }))
  }

  function Page(props: PanelProps): unknown {
    const t = translator(props.t ?? fallback)
    const id = React.useId()
    const [session] = React.useState(createTransferSession)
    const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot)
    const [database] = React.useState(createDatabaseCheck)
    const check = React.useSyncExternalStore(database.subscribe, database.getSnapshot)
    const [disconnected, setDisconnected] = React.useState(false)
    const [projectPage, setProjectPage] = React.useState(0)
    const [waitingPage, setWaitingPage] = React.useState(0)
    const [waitingOpen, setWaitingOpen] = React.useState(false)
    const [legacySource, setLegacySource] = React.useState<string | null>(null)
    const [selectedIds, setSelectedIds] = React.useState<string[]>([])
    const [warningPage, setWarningPage] = React.useState(0)
    const root = React.useRef<HTMLDivElement | null>(null)
    const picker = React.useRef<HTMLInputElement | null>(null)
    const chooseButton = React.useRef<HTMLButtonElement | null>(null)
    const downloadLink = React.useRef<HTMLAnchorElement | null>(null)
    const previewTitle = React.useRef<HTMLHeadingElement | null>(null)
    const resultTitle = React.useRef<HTMLHeadingElement | null>(null)
    const waitingSection = React.useRef<HTMLDetailsElement | null>(null)
    const waitingSummary = React.useRef<HTMLElement | null>(null)
    const downloads = React.useRef(new Map<number, string>())
    const { phase, draft, result, waiting, waitingFresh } = state
    const recoveryId = draft?.selection.recoverFromWorkspaceId
    const recovery = typeof recoveryId === 'string'
    const targets = draft?.preview.targetProjects
    const allTargets = React.useMemo(() => workspaceIndex(targets ?? []), [targets])
    const destinations = React.useMemo(() => !recovery ? allTargets
      : workspaceIndex(targets?.filter(target => target.workspaceId !== recoveryId) ?? []), [targets, allTargets, recoveryId, recovery])
    const waitingTargets = React.useMemo(() => workspaceIndex(waiting?.targetProjects ?? []), [waiting?.targetProjects])
    const groups = waiting?.groups
    const latest = state.legacyBackup?.groupId
    const ordered = React.useMemo(() => {
      if (groups === undefined) return []
      const index = latest === undefined ? -1 : groups.findIndex(group => group.id === latest)
      return index <= 0 ? groups : [groups[index]!, ...groups.slice(0, index), ...groups.slice(index + 1)]
    }, [groups, latest])
    const unavailable = check.kind === 'version-mismatch' || check.kind === 'verified' && (check.state !== 'ready' || check.missingPermissions === true)
    const busy = phase !== null
    const editing = phase === 'previewing' && draft !== null
    const phaseArea: FeedbackArea = phase === 'legacyLoading' || phase === 'legacySaving' || phase === 'waitingSaving' ? 'waitingFeedback'
      : editing || phase === 'importing' ? 'reviewFeedback' : 'transfer'

    React.useEffect(() => {
      const off = watchPanelEvents(database, session, setDisconnected)
      return () => {
        off()
        database.dispose()
        session.dispose()
        for (const [timer, url] of downloads.current) {
          window.clearTimeout(timer)
          URL.revokeObjectURL(url)
        }
        downloads.current.clear()
      }
    }, [database, session])

    const hasPreview = draft !== null
    React.useEffect(() => {
      // 仅首次切换到预览/结果时移动焦点；自动更新不打断输入。
      if (document.activeElement !== document.body && !root.current?.contains(document.activeElement)) return
      if (hasPreview) previewTitle.current?.focus()
      else if (result !== null) resultTitle.current?.focus()
    }, [hasPreview, result])

    React.useEffect(() => { setWarningPage(0) }, [draft?.preview.warnings, result])

    function databaseSection(): unknown {
      const { label, tone } = databaseCheckLabel(check)
      const names = check.kind === 'verified' && check.state === 'pending' ? check.pending : []
      return h('section', { className: 'omb-card', 'aria-labelledby': `${id}-db` },
        h('div', { className: 'omb-row omb-db' },
          h('h4', { className: 'omb-title', id: `${id}-db` }, t('databaseTitle')),
          h('span', { className: 'omb-feedback omb-status', role: 'status', 'aria-atomic': true, 'data-tone': tone }, t(label))),
        names.length === 0 ? null : h('details', { className: 'omb-disclosure' }, h('summary', null, t('databasePendingFiles')),
          h('ul', { className: 'omb-note' }, ...names.map(name => h('li', { key: name }, h('code', null, name))))),
        disconnected ? h('p', { className: 'omb-feedback', 'data-tone': 'wait', role: 'status' }, t('eventsOffline')) : null)
    }

    function saveDownload({ blob, filename }: Download): void {
      const anchor = downloadLink.current
      if (anchor === null) return
      const url = URL.createObjectURL(blob)
      try {
        anchor.href = url
        anchor.download = filename
        anchor.click()
      } finally {
        anchor.removeAttribute('href')
        const timer = window.setTimeout(() => {
          URL.revokeObjectURL(url)
          downloads.current.delete(timer)
        }, 1_000)
        downloads.current.set(timer, url)
      }
    }

    function button(label: Key, onClick: () => void, options: {
      readonly phase?: State['phase']; readonly disabled?: boolean; readonly variant?: 'primary' | 'ghost';
      readonly ref?: typeof chooseButton; readonly label?: string; readonly local?: boolean; readonly icon?: unknown;
    } = {}): unknown {
      const inactive = options.disabled === true || (!options.local && (unavailable || busy))
      return h('button', {
        type: 'button', ref: options.ref,
        className: `omb-btn omb-btn--sm${options.variant === undefined ? '' : ` omb-btn--${options.variant}`}`,
        'aria-label': options.label, 'aria-disabled': inactive || undefined,
        'aria-busy': (phase !== null && phase === options.phase) || undefined,
        onClick: () => { if (!inactive && (options.local || session.getSnapshot().phase === null)) onClick() },
      }, options.icon, t(label))
    }

    function feedback(area: FeedbackArea = 'transfer'): unknown {
      const message = state[area]
      const issue = message !== null && 'issue' in message ? message.issue : undefined
      const notice = message !== null && 'notice' in message ? message.notice : undefined
      const progress = phase !== null && phaseArea === area ? phase : undefined
      const label = progress ?? notice
      return h('div', null,
        h('p', { className: 'omb-feedback', role: 'status', 'aria-atomic': true,
          'data-tone': notice === 'importQueued' || notice === 'previewChanged' || notice === 'previewRechecked' || notice === 'waitingConflict' ? 'wait'
            : notice === undefined ? undefined : 'good' }, label === undefined || label === 'previewReady' ? null : t(label)),
        progress === 'importing' || progress === 'legacySaving' || progress === 'download'
          ? h('progress', { className: 'omb-progress', 'aria-label': t(progress) }) : null,
        h('p', { className: 'omb-feedback', role: 'alert', 'aria-atomic': true, 'data-tone': 'error' },
          issue === undefined ? null : t(issue.label), issue?.detail === undefined ? null : ` ${issue.detail}`))
    }

    function metrics(counts: Counts): unknown {
      const queuedSubset = (counts.queuedEntities ?? 0) > 0 && (counts.recoveredEntities ?? 0) === 0
      return h('div', null,
        h('dl', { className: 'omb-counts' }, ...COUNTS.map(([field, label]) => counts[field] === undefined ? null
          : h('div', { key: field }, h('dt', null, t(label)), h('dd', null, String(counts[field]))))),
        queuedSubset ? h('p', { className: 'omb-note omb-notes' }, t('queuedSubset')) : null)
    }

    function warnings(list: readonly string[]): unknown {
      if (list.length === 0) return null
      const visible = pageOf(list, warningPage, setWarningPage)
      return h('div', { className: 'omb-warnings' }, h('strong', null, t('warnings')),
        h('ul', { className: 'omb-note' }, ...visible.rows.map((warning, index) => h('li', { key: index }, warning))), visible.navigation)
    }

    function pageOf<T>(rows: readonly T[], desired: number, change: (page: number) => void) {
      const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
      const index = Math.min(desired, pages - 1)
      return {
        rows: rows.slice(index * PER_PAGE, (index + 1) * PER_PAGE),
        navigation: pages === 1 ? null : h('div', { className: 'omb-actions omb-pagination' },
          button('previousPage', () => change(index - 1), { local: true, disabled: index === 0 }),
          h('span', { className: 'omb-note', 'aria-live': 'polite' }, t('page', { page: index + 1, total: pages })),
          button('nextPage', () => change(index + 1), { local: true, disabled: index + 1 === pages })),
      }
    }

    function projectSelection(): unknown {
      if (draft === null || draft.preview.projects.length === 0) return null
      const queued = draft.preview.counts.queuedEntities !== undefined
      const projects = pageOf(draft.preview.projects, projectPage, setProjectPage)
      return h('fieldset', { className: 'omb-mapping' }, h('legend', null, t('destinations')),
        destinations.ids.length > 0 ? null : h('p', { className: 'omb-note' }, t('noDestinations')),
        !queued && draft.preview.projects.some(row => !destinationOf(draft.selection.mapping, row.ref))
          ? h('p', { className: 'omb-warnings' }, t('legacySkipHint')) : null,
        ...projects.rows.map((project, index) => {
          const inputId = `${id}-project-${index}`
          const source = project.rootHint || project.ref
          const identity = `${project.projectId} · ${project.ref}`
          return h('div', { key: project.ref, className: 'omb-row omb-mapped' },
            h('label', { htmlFor: inputId, className: 'omb-row__copy', title: identity },
              h('bdi', { className: 'omb-name' }, source), h('bdi', { className: 'omb-meta' }, identity)),
            h(WorkspacePicker, { id: inputId, t, index: destinations, disabled: unavailable || draft.uncertain || busy && !editing,
              label: t('destinationFor', { project: `${source} · ${identity}` }), value: destinationOf(draft.selection.mapping, project.ref),
              unset: t(queued ? 'waitForWorkspace' : 'skipProject'), onChange: (target: string | null) => session.setDestination(project.ref, target) }))
        }), projects.navigation)
    }

    function recoveryOptions(): unknown {
      if (draft === null || draft.preview.projects.length === 0) return null
      const supported = draft.preview.counts.recoveredEntities !== undefined
      if (!supported && !recovery) return null
      const inputId = `${id}-recovery`
      return h('details', { className: 'omb-disclosure' }, h('summary', null, t('recoveryTitle')),
        h('div', { className: 'omb-row omb-mapped' },
          h('label', { htmlFor: inputId, className: 'omb-row-title' }, t('recoveryWorkspace')),
          h(WorkspacePicker, { id: inputId, index: supported ? allTargets : workspaceIndex([]), t, value: recoveryId,
            label: t('recoveryWorkspace'), disabled: unavailable || draft.uncertain || busy && !editing, unset: t('standardImport'), onChange: session.setRecovery })))
    }

    function openWaiting(): void {
      if (waitingSection.current !== null) waitingSection.current.open = true
      waitingSummary.current?.focus()
    }

    function legacyReview(): unknown {
      if (!waiting?.legacyReview) return null
      const page = state.legacy?.workspaceId === legacySource ? state.legacy : null
      const inspect = (after = ''): void => {
        setSelectedIds([])
        if (legacySource !== null) void session.previewLegacy(legacySource, after)
      }
      const inputId = `${id}-legacy`
      const canCheck = waitingFresh && legacySource !== null && waitingTargets.byId.has(legacySource)
      return h('details', { className: 'omb-disclosure' },
        h('summary', null, t('legacyTitle')),
        h('div', { className: 'omb-actions' },
          h(WorkspacePicker, { id: inputId, t, index: waitingTargets, value: legacySource, disabled: busy || unavailable,
            label: t('legacyChoose'), unset: t('legacyChoose'), onChange: (value: string | null) => {
              setSelectedIds([])
              setLegacySource(value)
            } }), button('legacyInspect', () => inspect(), { disabled: !canCheck, phase: 'legacyLoading' })),
        page === null ? null : page.items.length === 0 ? h('p', { className: 'omb-note omb-notes' }, t('legacyEmpty'))
          : h('fieldset', { className: 'omb-mapping' }, h('legend', { className: 'omb-warnings' }, t('legacyWarning')),
            ...page.items.map(item => h('label', { className: 'omb-row omb-check', key: item.id },
              h('input', { type: 'checkbox', disabled: busy || unavailable, checked: selectedIds.includes(item.id),
                onChange: () => setSelectedIds(previous => previous.includes(item.id)
                  ? previous.filter(value => value !== item.id) : [...previous, item.id]) }),
              h('bdi', { className: 'omb-name' }, item.label), h('bdi', { className: 'omb-meta', title: item.id }, item.id))),
            h('div', { className: 'omb-actions' },
              button('legacyConfirm', () => { setWaitingPage(0); void session.queueLegacy(page, selectedIds) },
                { disabled: !canCheck || selectedIds.length === 0, phase: 'legacySaving', variant: 'primary' }),
              page.more ? button('nextPage', () => inspect(page.items.at(-1)?.id), { disabled: !canCheck || selectedIds.length > 0 }) : null)))
    }

    function waitingMigrations(): unknown {
      const page = pageOf(ordered, waitingPage, setWaitingPage)
      const activity = waiting?.activity
      const activityLabel = activity === 'busy' ? 'migrationBusy' : activity === 'disabled' ? 'migrationDisabled'
        : activity === 'unavailable' ? 'migrationUnavailable' : undefined
      return h('details', {
        ref: waitingSection, className: 'omb-card omb-disclosure omb-waiting',
        onToggle: (event: { currentTarget: HTMLDetailsElement }) => {
          const open = event.currentTarget.open
          setWaitingOpen(open)
          session.setWaitingOpen(open)
        },
      }, h('summary', { ref: waitingSummary }, t('waitingTitle'),
        waitingFresh && waiting !== null ? h('span', { className: 'omb-counter' }, waiting.groups.length) : null),
      !waitingOpen ? null : h('div', null,
        feedback('waitingFeedback'),
        state.legacyBackup === null ? null : h('p', { className: 'omb-note' }, t('backup'), ' ', h('bdi', null, state.legacyBackup.backupPath)),
        state.waitingIssue === null ? null : h('p', { className: 'omb-feedback', role: 'alert', 'data-tone': 'error' },
          t(state.waitingIssue.label), ' ', t('waitingStale')),
        legacyReview(),
        activityLabel !== undefined && ordered.length > 0 ? h('p', { className: 'omb-feedback', 'data-tone': 'wait' }, t(activityLabel)) : null,
        h('p', { className: 'omb-feedback', role: 'status' }, state.waitingIssue !== null ? null
          : !waitingFresh ? t('waitingLoading') : ordered.length === 0 ? t('waitingEmpty') : null),
        ...page.rows.map((group, index) => {
          const inputId = `${id}-waiting-${index}`
          const project = group.rootHint || group.projectId
          const identity = `${group.projectId} · ${group.sourceWorkspaceId || group.id}`
          const edit = state.waitingEdits.get(group.id)
          const selected = edit === undefined ? group.requestedWorkspaceId : edit.target
          const canSave = waitingFresh && edit !== undefined
          return h('div', { key: group.id, className: 'omb-row omb-mapped' },
            h('label', { htmlFor: inputId, className: 'omb-row__copy', title: identity },
              h('bdi', { className: 'omb-name' }, group.id === latest ? `${t('legacyBatch')} · ` : '', project),
              h('span', { className: 'omb-counter', 'aria-label': t('pendingMemoryCount', { count: group.entities }) }, group.entities),
              h('bdi', { className: 'omb-meta' }, identity)),
            h('div', { className: 'omb-actions' },
              h(WorkspacePicker, { id: inputId, t, value: selected, index: waitingTargets, disabled: busy || unavailable || !waitingFresh,
                label: t('destinationFor', { project: `${project} · ${identity}` }),
                unset: t(group.projectId.startsWith('unknown:') ? 'manualTarget' : 'automaticTarget'),
                onChange: (target: string | null) => session.editWaiting(group.id, target) }),
              button('saveDestination', () => { void session.saveWaiting(group.id) }, {
                disabled: !canSave, label: t('saveDestinationFor', { project: `${project} · ${identity}` }), variant: canSave ? 'primary' : undefined,
              })))
        }), page.navigation))
    }

    const ready = draft !== null && isReviewed(draft)
    const confirmable = draft !== null && canConfirm(draft)
    const recoveryWorkspace = recovery ? targets?.find(target => target.workspaceId === recoveryId) : undefined
    return h('div', { ref: root, 'data-omb-ui': 'settings', 'data-omb-settings': '1' },
      h('style', null, STYLE),
      databaseSection(),
      h('section', { className: 'omb-card', 'aria-labelledby': `${id}-title` },
        h('h4', { id: `${id}-title`, className: 'omb-title' }, t('title')),
        h('div', { className: 'omb-row' }, h('span', { className: 'omb-row-title' }, t('exportTitle')),
          button('downloadButton', () => { void session.download(saveDownload) }, { phase: 'download', icon: transferIcon(true) })),
        h('div', { className: 'omb-row' }, h('span', { className: 'omb-row-title' }, t('importTitle')),
          button('chooseFile', () => picker.current?.click(), { phase: 'reading', ref: chooseButton, icon: transferIcon(false) })),
        h('input', { ref: picker, type: 'file', accept: '.json,application/json', hidden: true,
          onChange: (event: { currentTarget: HTMLInputElement }) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file === undefined || session.getSnapshot().phase !== null) return
            setProjectPage(0)
            void session.previewFile(file)
          } }),
        h('a', { ref: downloadLink, hidden: true }), feedback()),
      draft === null ? null : h('section', { className: 'omb-card', 'aria-labelledby': `${id}-review` },
        h('div', { className: 'omb-actions' },
          h('h5', { id: `${id}-review`, className: 'omb-section-title', tabIndex: -1, ref: previewTitle }, t('previewTitle')),
          h('bdi', { className: 'omb-meta', title: draft.fileName }, draft.fileName)),
        recoveryOptions(), projectSelection(),
        !draft.changedPages?.length ? null : h('p', { className: 'omb-warnings', role: 'status' },
          t('changedPages', { pages: draft.changedPages.join(', ') })),
        ready ? metrics(draft.preview.counts) : null,
        ready ? warnings(draft.preview.warnings) : null,
        recovery ? h('p', { className: 'omb-warnings' }, t('recoveryActive', {
          workspace: recoveryWorkspace === undefined ? recoveryId : workspaceLabel(recoveryWorkspace),
        })) : null,
        recovery && ready && !confirmable ? h('p', { className: 'omb-note omb-notes' }, t('recoveryEmpty')) : null,
        !ready && phase === null && state.reviewFeedback === null && state.transfer === null
          ? h('p', { className: 'omb-note omb-notes' }, t('reviewRequired')) : null,
        feedback('reviewFeedback'),
        h('div', { className: 'omb-actions omb-confirm' },
          button('cancelPreview', () => { if (session.cancelPreview()) chooseButton.current?.focus() },
            { local: true, disabled: busy && !editing, variant: 'ghost' }),
          button(recovery ? 'confirmRecovery' : 'confirmImport', () => { void session.apply() },
            { disabled: !confirmable, variant: 'primary', phase: 'importing' }))),
      result === null ? null : h('section', { className: 'omb-card', 'aria-labelledby': `${id}-result` },
        h('h5', { id: `${id}-result`, className: 'omb-section-title', tabIndex: -1, ref: resultTitle }, t('resultTitle')),
        metrics(result.counts), warnings(result.warnings),
        result.backupPath === undefined ? null : h('p', { className: 'omb-note omb-notes' }, `${t('backup')} `, h('bdi', null, result.backupPath)),
        (result.counts.queuedEntities ?? 0) > 0 ? button('viewWaiting', openWaiting, { local: true }) : null),
      waitingMigrations())
  }

  return (props: PanelProps): unknown => props.view === 'summary' ? null : h(Page, { t: props.t })
}
