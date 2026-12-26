/// <reference lib="dom" />

import { translator, type Key, type Translate } from './copy.js'
import { createDatabaseCheck, databaseCheckLabel } from './database-status.js'
import { STYLE } from './styles.js'
import { canConfirm, createTransferSession, destinationOf, isReviewed, type TransferSession } from './transfer-model.js'
import type { Counts, Download, Mapping, Workspace } from './transport.js'

export interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void]
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void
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

function workspaceLabel(target: Workspace): string {
  return `${target.title || target.rootHint} · ${target.projectId} (${target.workspaceId})`
}

const PER_PAGE = 8
const COUNTS = [
  ['entities', 'newEntities'], ['reusedEntities', 'reusedEntities'], ['remappedEntities', 'remappedEntities'],
  ['queuedEntities', 'queuedEntities'], ['recoveredEntities', 'recoveredEntities'], ['skippedEntities', 'skippedEntities'],
  ['attributes', 'attributes'], ['links', 'links'], ['chainMembers', 'chainMembers'], ['evidence', 'evidence'],
  ['embeddings', 'embeddings'], ['skippedLinks', 'skippedLinks'], ['skippedEvidence', 'skippedEvidence'],
] as const satisfies readonly (readonly [keyof Counts, Key])[]

export function createPanel(React: ReactLike, fallback?: Translate) {
  const h = React.createElement

  function DatabaseSection({ t }: { readonly t: Translate }): unknown {
    const id = React.useId()
    const [database] = React.useState(createDatabaseCheck)
    const check = React.useSyncExternalStore(database.subscribe, database.getSnapshot)
    React.useEffect(() => {
      let mounted = true
      // A same-turn cleanup (for example React's development effect replay) cancels the first read.
      queueMicrotask(() => { if (mounted) void database.refresh() })
      return () => { mounted = false; database.dispose() }
    }, [database])

    const { label, tone } = databaseCheckLabel(check)
    const checking = check.kind === 'checking'
    const names = check.kind === 'verified' && check.state === 'pending' ? check.pending : []
    return h('section', { className: 'omb-card', 'aria-labelledby': id },
      h('div', { className: 'omb-row' },
        h('div', { className: 'omb-row__copy' }, h('h4', { id, className: 'omb-title' }, t('databaseTitle')),
          h('p', { className: 'omb-note' }, t('databaseHint'))),
        h('button', {
          type: 'button', className: 'omb-btn omb-btn--sm', 'aria-disabled': checking || undefined, 'aria-busy': checking || undefined,
          onClick: () => { if (database.getSnapshot().kind !== 'checking') void database.refresh() },
        }, t('refreshDatabase'))),
      h('p', { className: 'omb-feedback', role: 'status', 'aria-atomic': true, 'data-tone': tone }, t(label)),
      names.length === 0 ? null : h('details', { className: 'omb-disclosure' }, h('summary', null, t('databasePendingFiles')),
        h('ul', { className: 'omb-note' }, ...names.map(name => h('li', { key: name }, h('code', null, name))))))
  }

  function Page(props: PanelProps): unknown {
    const t = translator(props.t ?? fallback)
    const id = React.useId()
    const [session] = React.useState(createTransferSession)
    const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot)
    const [projectPage, setProjectPage] = React.useState(0)
    const [waitingPage, setWaitingPage] = React.useState(0)
    const [legacySource, setLegacySource] = React.useState<string | null>(null)
    const [selectedIds, setSelectedIds] = React.useState<string[]>([])
    const [edits, setEdits] = React.useState<Mapping>({})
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
    const busy = phase !== null
    const phaseArea: FeedbackArea = phase === 'waitingLoading' || phase === 'waitingSaving' ? 'waitingFeedback'
      : draft !== null && (phase === 'previewing' || phase === 'importing') ? 'reviewFeedback' : 'transfer'

    React.useEffect(() => () => {
      session.dispose()
      for (const [timer, url] of downloads.current) {
        window.clearTimeout(timer)
        URL.revokeObjectURL(url)
      }
      downloads.current.clear()
    }, [session])

    const hasPreview = draft !== null
    React.useEffect(() => {
      if (hasPreview && (document.activeElement === document.body || root.current?.contains(document.activeElement))) {
        previewTitle.current?.focus()
      }
    }, [hasPreview])
    React.useEffect(() => {
      // The confirm button unmounts when the result replaces the review.
      if (result !== null && (document.activeElement === document.body || root.current?.contains(document.activeElement))) {
        resultTitle.current?.focus()
      }
      // One refresh after an explicit import, and only if the user is already viewing the list.
      if ((result?.counts.queuedEntities ?? 0) > 0 && waitingSection.current?.open === true) void session.loadWaiting()
    }, [result, session])

    React.useEffect(() => {
      if (waiting === null || !waitingFresh) return
      const groups = new Map(waiting.groups.map(group => [group.id, group]))
      setEdits(previous => {
        const entries = Object.entries(previous)
        const remaining = entries.filter(([id, target]) => groups.has(id) && (groups.get(id)?.requestedWorkspaceId ?? null) !== target)
        return remaining.length === entries.length ? previous : Object.fromEntries(remaining)
      })
    }, [waiting, waitingFresh])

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
      readonly ref?: typeof chooseButton; readonly label?: string; readonly describedBy?: string;
    } = {}): unknown {
      const inactive = busy || options.disabled === true
      return h('button', {
        type: 'button',
        ref: options.ref,
        className: `omb-btn omb-btn--sm${options.variant === undefined ? '' : ` omb-btn--${options.variant}`}`,
        'aria-label': options.label,
        'aria-describedby': options.describedBy,
        'aria-disabled': inactive || undefined,
        'aria-busy': (phase !== null && phase === options.phase) || undefined,
        onClick: () => { if (!inactive && session.getSnapshot().phase === null) onClick() },
      }, t(label))
    }

    function operation(title: Key, hint: Key, action: unknown): unknown {
      return h('div', { className: 'omb-row' },
        h('div', { className: 'omb-row__copy' }, h('strong', { className: 'omb-row-title' }, t(title)),
          h('p', { className: 'omb-note' }, t(hint))), action)
    }

    function feedback(area: FeedbackArea = 'transfer'): unknown {
      const message = state[area]
      const issue = message !== null && 'issue' in message ? message.issue : undefined
      const notice = message !== null && 'notice' in message ? message.notice : undefined
      const progress = phase !== null && phaseArea === area ? phase : undefined
      const label = progress ?? notice
      return h('div', null,
        h('p', { className: 'omb-feedback', role: 'status', 'aria-atomic': true,
          'data-tone': notice === 'importQueued' || notice === 'previewChanged' ? 'wait'
            : notice === 'importDone' || notice === 'exportDone' ? 'good' : undefined },
        label === undefined ? null : t(label)),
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
      const visible = list.slice(0, 12)
      return h('div', { className: 'omb-warnings' }, h('strong', null, t('warnings')),
        h('ul', { className: 'omb-note' }, ...visible.map((warning, index) => h('li', { key: index }, warning))),
        list.length > visible.length ? h('p', { className: 'omb-note' }, t('moreWarnings', { total: list.length, shown: visible.length })) : null)
    }

    function workspaceSelect(inputId: string, value: string | null | undefined, targetProjects: readonly Workspace[],
      unset: Key, onChange: (workspaceId: string | null) => void, options: { describedBy?: string; disabled?: boolean } = {}): unknown {
      const unavailable = typeof value === 'string' && !targetProjects.some(target => target.workspaceId === value)
      return h('select', {
        id: inputId, className: 'omb-select', value: value ?? '', disabled: busy || options.disabled === true,
        'aria-describedby': options.describedBy,
        onChange: (event: { currentTarget: HTMLSelectElement }) => onChange(event.currentTarget.value || null),
      }, h('option', { value: '' }, t(unset)),
      unavailable ? h('option', { value, disabled: true }, t('savedTargetMissing', { id: value })) : null,
      ...targetProjects.map(target => h('option', { key: target.workspaceId, value: target.workspaceId }, workspaceLabel(target))))
    }

    function pageOf<T>(rows: readonly T[], desired: number, change: (page: number) => void) {
      const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
      const index = Math.min(desired, pages - 1)
      return {
        rows: rows.slice(index * PER_PAGE, (index + 1) * PER_PAGE),
        navigation: pages === 1 ? null : h('div', { className: 'omb-actions omb-pagination' },
          button('previousPage', () => change(index - 1), { disabled: index === 0 }),
          h('span', { className: 'omb-note', 'aria-live': 'polite' }, t('page', { page: index + 1, total: pages })),
          button('nextPage', () => change(index + 1), { disabled: index + 1 === pages })),
      }
    }

    function projectSelection(): unknown {
      if (draft === null || draft.preview.projects.length === 0) return null
      const queued = draft.preview.counts.queuedEntities !== undefined
      const targetProjects = draft.preview.targetProjects.filter(target => target.workspaceId !== draft.selection.recoverFromWorkspaceId)
      const projects = pageOf(draft.preview.projects, projectPage, setProjectPage)
      const unassigned = draft.preview.projects.some(project => typeof destinationOf(draft.selection.mapping, project.ref) !== 'string')
      return h('fieldset', { className: 'omb-mapping' }, h('legend', null, t('destinations')),
        h('p', { className: 'omb-note' }, t('mapHint')),
        targetProjects.length > 0 ? null : h('p', { className: 'omb-note' }, t('noDestinations')),
        unassigned ? h('p', { className: 'omb-note' }, t(queued ? 'waitHint' : 'legacySkipHint')) : null,
        ...projects.rows.map((project, index) => {
          const inputId = `${id}-project-${index}`
          return h('div', { key: project.ref, className: 'omb-row' },
            h('div', { className: 'omb-row__copy' },
              h('label', { htmlFor: inputId, className: 'omb-row-title' }, t('destinationFor', { project: project.rootHint || project.ref })),
              h('p', { id: `${inputId}-identity`, className: 'omb-note' }, `${project.projectId} · ${project.ref}`)),
            workspaceSelect(inputId, destinationOf(draft.selection.mapping, project.ref), targetProjects, queued ? 'waitForWorkspace' : 'skipProject',
              target => session.setDestination(project.ref, target), { describedBy: `${inputId}-identity` }))
        }), projects.navigation)
    }

    function recoveryOptions(): unknown {
      if (draft === null || draft.preview.projects.length === 0) return null
      const supported = draft.preview.counts.recoveredEntities !== undefined
      if (!supported && draft.selection.recoverFromWorkspaceId === null) return null
      const inputId = `${id}-recovery`
      return h('details', { className: 'omb-disclosure' }, h('summary', null, t('recoveryTitle')),
        h('p', { className: 'omb-note' }, t('recoveryHint')),
        h('div', { className: 'omb-row' },
          h('label', { htmlFor: inputId, className: 'omb-row-title' }, t('recoveryWorkspace')),
          workspaceSelect(inputId, draft.selection.recoverFromWorkspaceId,
            supported ? draft.preview.targetProjects : [], 'standardImport', session.setRecovery)))
    }

    function refreshWaiting(): void {
      void session.loadWaiting()
    }

    function openWaiting(): void {
      if (waitingSection.current?.open === false) waitingSection.current.open = true
      else if (!session.getSnapshot().waitingFresh) refreshWaiting()
      waitingSummary.current?.focus()
    }

    function legacyReview(): unknown {
      if (!waiting?.legacyReview || !waitingFresh) return null
      const page = state.legacy?.workspaceId === legacySource ? state.legacy : null
      const inspect = (after = ''): void => {
        setSelectedIds([])
        if (legacySource !== null) void session.previewLegacy(legacySource, after)
      }
      const inputId = `${id}-legacy`
      return h('section', { className: 'omb-notes' },
        h('label', { htmlFor: inputId, className: 'omb-row-title' }, t('legacyTitle')),
        h('p', { className: 'omb-note' }, t('legacyHint')),
        h('div', { className: 'omb-actions' }, workspaceSelect(inputId, legacySource, waiting.targetProjects, 'legacyChoose', value => {
          setSelectedIds([])
          setLegacySource(value)
        }), button('legacyInspect', () => inspect(), { disabled: !legacySource })),
        page === null ? null : page.items.length === 0 ? h('p', { className: 'omb-note' }, t('legacyEmpty'))
          : h('fieldset', null, h('legend', { className: 'omb-note' }, t('legacyWarning')),
            ...page.items.map(item => h('label', { className: 'omb-row', key: item.id },
              h('input', { type: 'checkbox', disabled: busy, checked: selectedIds.includes(item.id),
                onChange: () => setSelectedIds(previous => previous.includes(item.id)
                  ? previous.filter(value => value !== item.id) : [...previous, item.id]) }),
              h('bdi', { className: 'omb-row__copy' }, item.label, ' · ', item.id))),
            h('div', { className: 'omb-actions' },
              button('legacyConfirm', () => { setWaitingPage(0); void session.queueLegacy(page, selectedIds) }, { disabled: selectedIds.length === 0 }),
              page.more ? button('nextPage', () => inspect(page.items.at(-1)?.id), { disabled: selectedIds.length > 0 }) : null)))
    }

    function waitingMigrations(): unknown {
      const latest = state.legacyBackup?.groupId
      const ordered = [...waiting?.groups ?? []].sort((a, b) => Number(b.id === latest) - Number(a.id === latest))
      const groups = pageOf(ordered, waitingPage, setWaitingPage)
      const activity = waiting?.activity
      const activityLabel = activity === 'busy' ? 'migrationBusy' : activity === 'disabled' ? 'migrationDisabled'
        : activity === 'unavailable' ? 'migrationUnavailable' : undefined
      return h('details', {
        ref: waitingSection, className: 'omb-card omb-disclosure',
        onToggle: (event: { currentTarget: HTMLDetailsElement }) => {
          if (!event.currentTarget.open) return
          session.markWaitingStale()
          refreshWaiting()
        },
      }, h('summary', { ref: waitingSummary }, t('waitingTitle')),
      h('div', { className: 'omb-row' }, h('p', { className: 'omb-note omb-row__copy' }, t('waitingHint')),
        button('refreshWaiting', refreshWaiting, { phase: 'waitingLoading' })),
      feedback('waitingFeedback'),
      state.legacyBackup === null ? null : h('p', { className: 'omb-note' }, t('backup'), ' ', h('bdi', null, state.legacyBackup.backupPath)),
      legacyReview(),
      waitingFresh && activityLabel !== undefined ? h('p', { className: 'omb-note omb-notes' }, t(activityLabel)) : null,
      waiting !== null && !waitingFresh && phase !== 'waitingLoading' ? h('p', { className: 'omb-note omb-notes' }, t('waitingStale')) : null,
      waiting === null ? phase === 'waitingLoading' || state.waitingFeedback !== null ? null : h('p', { className: 'omb-note omb-notes' }, t('waitingIdle'))
        : waiting.groups.length === 0 ? waitingFresh ? h('p', { className: 'omb-note omb-notes' }, t('waitingEmpty')) : null
        : groups.rows.map((group, index) => {
          const inputId = `${id}-waiting-${index}`
          const descriptionId = `${inputId}-identity`
          const project = group.rootHint || group.projectId
          const saved = group.requestedWorkspaceId ?? null
          const selected = Object.hasOwn(edits, group.id) ? edits[group.id] ?? null : saved
          const canSave = waitingFresh && selected !== saved
            && (selected === null || waiting.targetProjects.some(target => target.workspaceId === selected))
          return h('div', { key: group.id, className: 'omb-row' },
            h('div', { className: 'omb-row__copy' },
              h('label', { htmlFor: inputId, className: 'omb-row-title' }, group.id === latest ? `${t('legacyBatch')} · ` : '', t('destinationFor', { project })),
              h('p', { id: descriptionId, className: 'omb-note' }, `${group.projectId} · ${group.sourceWorkspaceId || group.id} · ${t('pendingMemoryCount', { count: group.entities })}`)),
            workspaceSelect(inputId, selected, waiting.targetProjects, group.projectId.startsWith('unknown:') ? 'manualTarget' : 'automaticTarget', target => {
              setEdits(previous => ({ ...previous, [group.id]: target }))
            }, { disabled: !waitingFresh, describedBy: descriptionId }),
            button('saveDestination', () => { void session.assignWaiting(group.id, selected) }, {
              disabled: !canSave, label: t('saveDestinationFor', { project }), describedBy: descriptionId,
            }))
        }), groups.navigation)
    }

    const ready = draft !== null && isReviewed(draft)
    const confirmable = draft !== null && canConfirm(draft)
    const recoveryId = draft?.selection.recoverFromWorkspaceId
    const recovery = typeof recoveryId === 'string'
    const recoveryWorkspace = recovery ? draft?.preview.targetProjects.find(target => target.workspaceId === recoveryId) : undefined
    return h('div', { ref: root, 'data-omb-ui': 'settings', 'data-omb-settings': '1' },
      h('style', null, STYLE),
      h(DatabaseSection, { t }),
      h('section', { className: 'omb-card', 'aria-labelledby': `${id}-title` },
        h('h4', { id: `${id}-title`, className: 'omb-title' }, t('title')), h('p', { className: 'omb-note' }, t('scope')),
        operation('exportTitle', 'exportHint', button('downloadButton', () => { void session.download(saveDownload) }, { phase: 'download' })),
        operation('importTitle', 'importHint', button('chooseFile', () => picker.current?.click(), { phase: 'reading', ref: chooseButton })),
        h('input', { ref: picker, type: 'file', accept: '.json,application/json', hidden: true,
          onChange: (event: { currentTarget: HTMLInputElement }) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file === undefined || session.getSnapshot().phase !== null) return
            setProjectPage(0)
            void session.previewFile(file)
          } }),
        h('a', { ref: downloadLink, hidden: true }),
        feedback()),
      draft === null ? null : h('section', { className: 'omb-card', 'aria-labelledby': `${id}-review` },
        h('h5', { id: `${id}-review`, className: 'omb-section-title', tabIndex: -1, ref: previewTitle }, t('previewTitle')),
        h('p', { className: 'omb-note' }, `${t('snapshotFile')} `, h('bdi', null, draft.fileName)),
        recoveryOptions(), projectSelection(),
        ready ? metrics(draft.preview.counts) : h('p', { className: 'omb-note omb-notes' }, t('reviewRequired')),
        ready ? warnings(draft.preview.warnings) : null,
        recovery ? h('p', { className: 'omb-note omb-notes' }, t('recoveryActive', {
          workspace: recoveryWorkspace === undefined ? recoveryId : workspaceLabel(recoveryWorkspace),
        })) : null,
        recovery && ready && !confirmable ? h('p', { className: 'omb-note omb-notes' }, t('recoveryEmpty')) : null,
        feedback('reviewFeedback'),
        h('div', { className: 'omb-actions' },
          button('refreshPreview', () => { void session.refreshPreview() }, { phase: 'previewing', variant: confirmable ? undefined : 'primary' }),
          button(recovery ? 'confirmRecovery' : 'confirmImport', () => { void session.apply() },
            { disabled: !confirmable, variant: confirmable ? 'primary' : undefined, phase: 'importing' }),
          button('cancelPreview', () => { if (session.cancelPreview()) chooseButton.current?.focus() }, { variant: 'ghost' }))),
      result === null ? null : h('section', { className: 'omb-card', 'aria-labelledby': `${id}-result` },
        h('h5', { id: `${id}-result`, className: 'omb-section-title', tabIndex: -1, ref: resultTitle }, t('resultTitle')),
        metrics(result.counts), warnings(result.warnings),
        result.backupPath === undefined ? null : h('p', { className: 'omb-note omb-notes' }, `${t('backup')} `, h('bdi', null, result.backupPath)),
        (result.counts.queuedEntities ?? 0) > 0 ? button('viewWaiting', openWaiting) : null),
      waitingMigrations())
  }

  return (props: PanelProps): unknown => props.view === 'summary' ? null : h(Page, { t: props.t })
}
