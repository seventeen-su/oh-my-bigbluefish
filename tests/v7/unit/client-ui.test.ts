import vm from 'node:vm'
import { build } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import { DICT, translator } from '../../../plugin/v7/client/copy.js'
import { createTransferSession, isReviewed, type TransferSession } from '../../../plugin/v7/client/transfer-model.js'
import {
  createTransferTransport, readSnapshot, TransferIssue, type Counts, type Preview, type SnapshotFile, type TransferTransport,
} from '../../../plugin/v7/client/transport.js'

const snapshot = '{"format":"omb-portable","formatVersion":1}'
const file: SnapshotFile = { name: 'memories.json', size: snapshot.length, text: async () => snapshot }
const counts: Counts = {
  entities: 2, attributes: 4, links: 1, chainMembers: 1, evidence: 2, embeddings: 1,
  views: 2, stateBoard: 0, reusedEntities: 3, remappedEntities: 0, skippedEntities: 0, skippedLinks: 0, skippedEvidence: 0,
}
const workspace = { workspaceId: 'ws-target', projectId: 'git-remote:target', rootHint: 'project' }
const fallback = { workspaceId: 'ws-fallback', projectId: 'git-remote:fallback', rootHint: 'project' }
const project = { ref: 'p0', projectId: workspace.projectId, rootHint: 'project' }
const legacyPreview: Preview = { projects: [project], targetProjects: [workspace, fallback], warnings: [], counts }
const newPreview: Preview = { ...legacyPreview, counts: { ...counts, queuedEntities: 1, recoveredEntities: 0 } }

function mocks(preview = newPreview) {
  return {
    download: vi.fn<TransferTransport['download']>().mockResolvedValue({ filename: 'snapshot.json', blob: new Blob([snapshot]) }),
    preview: vi.fn<TransferTransport['preview']>().mockResolvedValue(preview),
    apply: vi.fn<TransferTransport['apply']>().mockResolvedValue({ counts: preview.counts, warnings: [], backupPath: 'backup.json' }),
    loadWaiting: vi.fn<TransferTransport['loadWaiting']>().mockResolvedValue({
      groups: [{ id: 'g1', rootHint: project.rootHint, projectId: project.projectId, entities: 2 }],
      targetProjects: [workspace],
    }),
    previewLegacy: vi.fn<TransferTransport['previewLegacy']>(),
    queueLegacy: vi.fn<TransferTransport['queueLegacy']>(),
    assignWaiting: vi.fn<TransferTransport['assignWaiting']>().mockResolvedValue(undefined),
  }
}

function draft(session: TransferSession) {
  const value = session.getSnapshot().draft
  if (value === null) throw new Error('Missing preview draft')
  return value
}

function ok(value: object): Response {
  return Response.json({ ...value, ok: true })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const token = 'a'.repeat(64)

describe('client transfer transport', () => {
  const signal = new AbortController().signal

  it('validates the file locally before uploading it', async () => {
    const tooBig = vi.fn(async () => snapshot)
    await expect(readSnapshot({ ...file, text: tooBig, size: 64 * 1024 * 1024 + 1 })).rejects.toMatchObject({ label: 'fileTooLarge' })
    expect(tooBig).not.toHaveBeenCalled()
    await expect(readSnapshot({ ...file, text: async () => '<not JSON>' })).rejects.toMatchObject({ label: 'invalidFile' })
    await expect(readSnapshot({ ...file, text: async () => '{}' })).rejects.toMatchObject({ label: 'invalidFile' })
    await expect(readSnapshot({ ...file, text: async () => { throw new Error('read failed') } })).rejects.toMatchObject({ label: 'fileUnreadable' })
    await expect(readSnapshot({ ...file, size: 64 * 1024 * 1024 })).resolves.toBe(snapshot)
  })

  it('sends a same-origin dry-run before an explicit write with reviewed mapping', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(ok(legacyPreview)).mockResolvedValueOnce(ok({ counts, warnings: [] }))
    const transport = createTransferTransport(send)
    const first = await transport.preview(snapshot, signal)
    const result = await transport.apply(snapshot, signal, { mapping: { p0: null }, recoverFromWorkspaceId: null })
    expect(first.counts.queuedEntities).toBeUndefined()
    expect(result.counts.recoveredEntities).toBeUndefined()
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/omb/transfer/import', '/omb/transfer/import'])
    const previewInit = send.mock.calls[0]?.[1]
    const importInit = send.mock.calls[1]?.[1]
    expect(previewInit).toMatchObject({ method: 'POST', signal, credentials: 'same-origin', cache: 'no-store' })
    expect(JSON.parse(String(previewInit?.body))).toEqual({ snapshot: JSON.parse(snapshot), dryRun: true })
    expect(JSON.parse(String(importInit?.body))).toEqual({ snapshot: JSON.parse(snapshot), dryRun: false, mapping: { p0: null } })
  })

  it('rejects HTML errors and malformed success instead of confirming a write', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<html>not installed</html>', { status: 404 }))
      .mockResolvedValueOnce(new Response('<html>expired login</html>'))
      .mockResolvedValueOnce(ok({ ...newPreview, counts: { ...counts, queuedEntities: -1 } }))
      .mockResolvedValueOnce(Response.json({ ok: false, counts, warnings: [] }))
      .mockResolvedValueOnce(Response.json({ ok: false, code: 'schema-mismatch', error: '019 missing' }, { status: 409 }))
    const transport = createTransferTransport(send)
    await expect(transport.loadWaiting(signal)).rejects.toMatchObject({ label: 'waitingUnavailable' })
    await expect(transport.download(signal)).rejects.toMatchObject({ label: 'invalidResponse' })
    await expect(transport.preview(snapshot, signal)).rejects.toMatchObject({ label: 'invalidResponse' })
    await expect(transport.apply(snapshot, signal, { mapping: {}, recoverFromWorkspaceId: null })).rejects.toMatchObject({ label: 'importUnknown' })
    await expect(transport.preview(snapshot, signal)).rejects.toMatchObject({ label: 'schemaMismatch', detail: '019 missing' })
  })

  it('carries a preview token only into confirmation and surfaces stale-plan conflicts', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ok({ ...newPreview, planToken: token }))
      .mockResolvedValueOnce(Response.json({ ok: false, code: 'preview-changed' }, { status: 409 }))
    const transport = createTransferTransport(send)
    await expect(transport.preview(snapshot, signal)).resolves.toMatchObject({ planToken: token })
    await expect(transport.apply(snapshot, signal, undefined, token)).rejects.toMatchObject({ label: 'planChanged' })
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).not.toHaveProperty('expectedPlanToken')
    expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ snapshot: JSON.parse(snapshot), dryRun: false, expectedPlanToken: token })
  })

  it('decodes pending counts, downloads and the authenticated waiting route', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ok(newPreview))
      .mockResolvedValueOnce(new Response(snapshot, { headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="omb-portable-2026-12-25.json"' } }))
      .mockResolvedValueOnce(ok({ activity: 'busy', groups: [{ id: 'g1', rootHint: 'repo', projectId: 'git-remote:repo', sourceWorkspaceId: 'ws-source', entities: 2 }], targetProjects: [{ ...workspace, title: 'Project' }] }))
      .mockResolvedValueOnce(ok({}))
    const transport = createTransferTransport(send)
    await expect(transport.preview(snapshot, signal, { mapping: {}, recoverFromWorkspaceId: fallback.workspaceId })).resolves.toMatchObject({ counts: { queuedEntities: 1, recoveredEntities: 0 } })
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ dryRun: true, recoverFromWorkspaceId: fallback.workspaceId })
    const { blob, filename } = await transport.download(signal)
    expect(filename).toBe('omb-portable-2026-12-25.json')
    await expect(blob.text()).resolves.toBe(snapshot)
    await expect(transport.loadWaiting(signal)).resolves.toMatchObject({ activity: 'busy', groups: [{ entities: 2, sourceWorkspaceId: 'ws-source' }], targetProjects: [{ title: 'Project' }] })
    await expect(transport.assignWaiting('g1', null, signal)).resolves.toBeUndefined()
    expect(send.mock.calls[2]).toEqual(['/omb/transfer/waiting', expect.objectContaining({ method: 'GET', signal, credentials: 'same-origin' })])
    expect(send.mock.calls[3]).toEqual(['/omb/transfer/waiting', expect.objectContaining({ method: 'POST', body: '{"groupId":"g1","workspaceId":null}' })])
  })
})

describe('client transfer workflow', () => {
  it('leaves an unmatched same-named project unassigned and reports newly queued entities', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.apply()
    expect(transport.apply).not.toHaveBeenCalled()
    await session.previewFile(file)
    expect(draft(session).selection.mapping).toEqual({})
    expect(isReviewed(draft(session))).toBe(true)
    await session.apply()
    expect(transport.apply).toHaveBeenCalledWith(snapshot, expect.any(AbortSignal), { mapping: { p0: null }, recoverFromWorkspaceId: null })
    expect(session.getSnapshot()).toMatchObject({ draft: null, result: { counts: { queuedEntities: 1 } }, transfer: { notice: 'importQueued' } })
  })

  it('requires a dry-run after changes, even if a chosen destination disappears', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.previewFile(file)
    session.setDestination(project.ref, workspace.workspaceId)
    expect(isReviewed(draft(session))).toBe(false)
    await session.apply()
    expect(transport.apply).not.toHaveBeenCalled()
    await session.refreshPreview()
    expect(isReviewed(draft(session))).toBe(false)
    session.setDestination(project.ref, fallback.workspaceId)
    transport.preview.mockResolvedValueOnce({ ...newPreview, projects: [{ ...project, matchedWorkspaceId: fallback.workspaceId }] })
    await session.refreshPreview()
    expect(transport.preview).toHaveBeenLastCalledWith(snapshot, expect.any(AbortSignal), { mapping: { p0: fallback.workspaceId }, recoverFromWorkspaceId: null })
    expect(isReviewed(draft(session))).toBe(true)
    await session.apply()
    expect(transport.apply).toHaveBeenCalledWith(snapshot, expect.any(AbortSignal), { mapping: { p0: fallback.workspaceId }, recoverFromWorkspaceId: null })
  })

  it('requires a new recovery-specific preview and never binds to the selected recovery source', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.previewFile(file)
    session.setRecovery(fallback.workspaceId)
    expect(isReviewed(draft(session))).toBe(false)
    session.setDestination(project.ref, fallback.workspaceId)
    expect(draft(session).selection.mapping).toEqual({})
    transport.preview.mockResolvedValueOnce({ ...newPreview, counts: { ...newPreview.counts, recoveredEntities: 1 } })
    await session.refreshPreview()
    expect(transport.preview).toHaveBeenLastCalledWith(snapshot, expect.any(AbortSignal), { mapping: {}, recoverFromWorkspaceId: fallback.workspaceId })
    await session.apply()
    expect(transport.apply).toHaveBeenLastCalledWith(snapshot, expect.any(AbortSignal), { mapping: { p0: null }, recoverFromWorkspaceId: fallback.workspaceId })
  })

  it('does not submit recovery when the preview has no eligible entities', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.previewFile(file)
    session.setRecovery(fallback.workspaceId)
    await session.refreshPreview()
    expect(isReviewed(draft(session))).toBe(true)
    await session.apply()
    expect(transport.apply).not.toHaveBeenCalled()
  })

  it('confirms the exact token-enabled dry-run inputs and invalidates a changed plan', async () => {
    const preview = { ...newPreview, planToken: token, projects: [{ ...project, matchedWorkspaceId: workspace.workspaceId }] }
    const transport = mocks(preview)
    const session = createTransferSession(transport)
    await session.previewFile(file)
    transport.apply.mockRejectedValueOnce(new TransferIssue('planChanged'))
    await session.apply()
    expect(transport.apply).toHaveBeenCalledWith(snapshot, expect.any(AbortSignal), undefined, token)
    await session.apply()
    expect(transport.apply).toHaveBeenCalledTimes(1)
    expect(session.getSnapshot()).toMatchObject({ result: null, reviewFeedback: { issue: { label: 'planChanged' } } })
    const newToken = 'b'.repeat(64)
    transport.preview.mockResolvedValueOnce({ ...preview, planToken: newToken })
    await session.refreshPreview()
    await session.apply()
    expect(transport.apply).toHaveBeenLastCalledWith(snapshot, expect.any(AbortSignal), {
      mapping: { p0: workspace.workspaceId }, recoverFromWorkspaceId: null,
    }, newToken)
  })

  it('does not enable recovery on older responses', async () => {
    const session = createTransferSession(mocks(legacyPreview))
    await session.previewFile(file)
    session.setRecovery(fallback.workspaceId)
    expect(draft(session).selection.recoverFromWorkspaceId).toBeNull()
    await session.apply()
    expect(session.getSnapshot()).toMatchObject({ transfer: { notice: 'importDone' } })
  })

  it('does not confirm recovery if a fresh preview is missing the recovery capability', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.previewFile(file)
    session.setRecovery(fallback.workspaceId)
    transport.preview.mockResolvedValueOnce(legacyPreview)
    await session.refreshPreview()
    await session.apply()
    expect(transport.apply).not.toHaveBeenCalled()
    expect(isReviewed(draft(session))).toBe(false)
    session.setRecovery(null)
    expect(draft(session).selection.recoverFromWorkspaceId).toBeNull()
  })

  it('serializes concurrent clicks and requires reconciliation if a commit was unconfirmed', async () => {
    const transport = mocks()
    const pending = deferred<Awaited<ReturnType<TransferTransport['apply']>>>()
    transport.apply.mockReturnValueOnce(pending.promise)
    const session = createTransferSession(transport)
    await session.previewFile(file)
    const attempt = session.apply()
    expect(session.getSnapshot().phase).toBe('importing')
    await session.apply()
    expect(session.cancelPreview()).toBe(false)
    expect(transport.apply).toHaveBeenCalledTimes(1)
    pending.reject(new TypeError('connection lost'))
    await attempt
    await session.apply()
    expect(transport.apply).toHaveBeenCalledTimes(1)
    expect(isReviewed(draft(session))).toBe(false)
    expect(session.getSnapshot()).toMatchObject({ result: null, reviewFeedback: { issue: { label: 'importUnknown' } } })
    await session.refreshPreview()
    expect(isReviewed(draft(session))).toBe(true)
    expect(session.cancelPreview()).toBe(true)
    expect(session.getSnapshot()).toMatchObject({ draft: null, transfer: { notice: 'previewCancelled' } })
  })

  it('aborts in-flight work when closed without delivering downloaded files or stale state', async () => {
    const transport = mocks()
    const pending = deferred<Awaited<ReturnType<TransferTransport['download']>>>()
    const save = vi.fn()
    transport.download.mockReturnValueOnce(pending.promise)
    const session = createTransferSession(transport)
    const observed = vi.fn()
    const unsubscribe = session.subscribe(observed)
    const task = session.download(save)
    const signal = transport.download.mock.calls[0]?.[0]
    expect(signal?.aborted).toBe(false)
    unsubscribe()
    session.dispose()
    expect(signal?.aborted).toBe(true)
    pending.resolve({ filename: 'snapshot.json', blob: new Blob([snapshot]) })
    await task
    expect(save).not.toHaveBeenCalled()
    expect(observed).toHaveBeenCalledTimes(1)
    expect(session.getSnapshot()).toMatchObject({ phase: null, transfer: null })
  })

  it('only queues reviewed IDs from the current page, once, then requires a refresh', async () => {
    const transport = mocks()
    const page = { workspaceId: workspace.workspaceId, after: '', token: 'a'.repeat(64), items: [{ id: 'm1', label: 'A' }], more: false }
    transport.loadWaiting.mockResolvedValue({ groups: [], legacyReview: true, targetProjects: [workspace] })
    transport.previewLegacy.mockResolvedValue(page)
    const receipt = { backupPath: 'prior.json', groupId: 'a'.repeat(40) }
    transport.queueLegacy.mockResolvedValue(receipt)
    const session = createTransferSession(transport)
    await session.loadWaiting()
    await session.previewLegacy(workspace.workspaceId)
    await session.queueLegacy(page, ['m2'])
    await session.queueLegacy({ ...page }, ['m1'])
    expect(transport.queueLegacy).not.toHaveBeenCalled()
    await session.queueLegacy(page, ['m1'])
    await session.queueLegacy(page, ['m1'])
    expect(transport.queueLegacy).toHaveBeenCalledTimes(1)
    expect(session.getSnapshot()).toMatchObject({ legacy: null, legacyBackup: receipt, waitingFresh: false })
  })

  it('only reads the waiting list on request and saves an explicit destination without polling', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.loadWaiting).not.toHaveBeenCalled()
    expect(transport.assignWaiting).not.toHaveBeenCalled()
    await session.loadWaiting()
    await session.assignWaiting('g1', fallback.workspaceId)
    expect(transport.assignWaiting).not.toHaveBeenCalled()
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).toHaveBeenCalledWith('g1', workspace.workspaceId, expect.any(AbortSignal), { destination: null, entities: 2 })
    expect(transport.loadWaiting).toHaveBeenCalledTimes(1)
    expect(session.getSnapshot()).toMatchObject({ waiting: { groups: [{ requestedWorkspaceId: workspace.workspaceId }] }, waitingFeedback: { notice: 'waitingSaved' } })
  })

  it('keeps waiting rows read-only until a fresh reopen or refresh succeeds', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.loadWaiting()
    expect(session.getSnapshot().waitingFresh).toBe(true)
    session.markWaitingStale()
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).not.toHaveBeenCalled()
    transport.loadWaiting.mockRejectedValueOnce(new TypeError('connection lost'))
    await session.loadWaiting()
    expect(session.getSnapshot()).toMatchObject({ waiting: { groups: [{ id: 'g1' }] }, waitingFresh: false })
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).not.toHaveBeenCalled()
    await session.loadWaiting()
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).toHaveBeenCalledTimes(1)
  })

  it('invalidates a stale queue after an unknown assignment outcome', async () => {
    const transport = mocks()
    const session = createTransferSession(transport)
    await session.loadWaiting()
    transport.assignWaiting.mockRejectedValueOnce(new TypeError('connection lost'))
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(session.getSnapshot()).toMatchObject({ waitingFresh: false, waitingFeedback: { issue: { label: 'assignmentUnknown' } } })
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).toHaveBeenCalledTimes(1)
    await session.loadWaiting()
    await session.assignWaiting('g1', workspace.workspaceId)
    expect(transport.assignWaiting).toHaveBeenCalledTimes(2)
  })
})

describe('client slot and locale contract', () => {
  it('uses the host translator, with complete locale dictionaries and translated fallback params', () => {
    expect(Object.keys(DICT.en).sort()).toEqual(Object.keys(DICT.zh).sort())
    const host = vi.fn(() => DICT.en.pendingMemoryCount.replace('{count}', '4'))
    expect(translator(host)('pendingMemoryCount', { count: 4 })).toBe('4 waiting entities')
    expect(host).toHaveBeenCalledWith('pendingMemoryCount', { count: 4 })
    expect(translator(key => key)('pendingMemoryCount', { count: 4 })).toBe('4 个等待中的实体')
  })

  it('builds from the current source and registers only its own bundle slot without shipping React', async () => {
    const built = await build({
      entryPoints: ['plugin/v7/client.ts'], platform: 'browser', bundle: true, format: 'iife', write: false,
      define: { __OMB_CLIENT_ID__: JSON.stringify('oh-my-bigbluefish') }, target: ['chrome120', 'firefox120'], metafile: true,
    })
    expect(Object.values(built.metafile.outputs).flatMap(output => output.imports)).toEqual([])
    type Plugin = { id: string; factory: (require: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } }
    const load = vi.fn<(plugin: Plugin) => void>()
    const code = built.outputFiles[0]?.text ?? ''
    expect(code).not.toContain('document.body.append')
    vm.runInNewContext(code, { __ModuleLoader__: { load }, console })
    const entry = load.mock.calls[0]?.[0]
    expect(load).toHaveBeenCalledTimes(1)
    expect(entry?.id).toBe('oh-my-bigbluefish')
    const require = vi.fn(() => ({ createElement: () => null }))
    const client = entry?.factory(require)
    expect(client?.inject).toEqual(['slots', 'locale'])
    const register = vi.fn()
    const localeRegistered = vi.fn()
    const slotDispose = vi.fn()
    const localeDispose = vi.fn()
    const disposers: (() => void)[] = []
    client?.apply({
      effect: (effect: () => () => void) => { disposers.push(effect()) },
      slots: {
        inject: (key: string, callback: () => void) => { expect(key).toBe('plugins.bundle.config'); callback(); return slotDispose },
        register,
      },
      locale: { register: (...args: unknown[]) => { localeRegistered(...args); return localeDispose }, bind: () => (key: string) => key },
    })
    expect(require).toHaveBeenCalledExactlyOnceWith('react')
    expect(register).toHaveBeenCalledExactlyOnceWith({ name: 'plugins.bundle.config', key: 'oh-my-bigbluefish', locale: 'oh-my-bigbluefish' }, expect.any(Function))
    expect(localeRegistered).toHaveBeenCalledExactlyOnceWith('oh-my-bigbluefish', DICT)
    for (const dispose of disposers.reverse()) dispose()
    expect(slotDispose).toHaveBeenCalledTimes(1)
    expect(localeDispose).toHaveBeenCalledTimes(1)
  })
})
