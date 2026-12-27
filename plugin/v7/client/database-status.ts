/// <reference lib="dom" />

import { OMB_VERSION } from '../../../packages/v7/src/version.js'
import type { DatabaseStatus } from '../database-state.js'
import type { Key } from './copy.js'

type UpgradeDisplay = 'waiting-agents' | 'waiting-host' | 'retrying' | 'running' | 'failed' | 'not-configured'

type CheckResult =
  | { readonly kind: 'verified'; readonly state: DatabaseStatus['state']; readonly pending: readonly string[];
    readonly upgrade?: UpgradeDisplay; readonly missingPermissions?: true }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'version-mismatch' }

export type DatabaseCheck = CheckResult | { readonly kind: 'checking' }

/** Only a matching version's typed, successful response may establish schema readiness. */
export async function readDatabaseStatus(signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<CheckResult> {
  try {
    const response = await fetcher('/omb/transfer/database', {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { accept: 'application/json' }, signal,
    })
    if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return { kind: 'unknown' }
    }
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'unknown' }
    const { ok, version, state, pending, upgrade, permissions } = body as Record<string, unknown>
    if (ok !== true || typeof version !== 'string') return { kind: 'unknown' }
    if (version !== OMB_VERSION) return { kind: 'version-mismatch' }
    if ((state !== 'ready' && state !== 'pending' && state !== 'conflict' && state !== 'unavailable')
      || !Array.isArray(pending) || !pending.every((name: unknown): name is string => typeof name === 'string' && /^\d{3,}_[a-z0-9_]+\.sql$/u.test(name))
      || (state === 'ready' && pending.length !== 0) || (state === 'pending' && pending.length === 0)) return { kind: 'unknown' }
    // 文案只取本地枚举，不显示响应中的自由文本。
    const knownUpgrade = upgrade === 'waiting-agents' || upgrade === 'waiting-host' || upgrade === 'retrying' || upgrade === 'running'
      || upgrade === 'failed' || upgrade === 'not-configured' ? upgrade : undefined
    return { kind: 'verified', state, pending,
      ...(knownUpgrade === undefined ? {} : { upgrade: knownUpgrade }),
      ...(permissions === 'missing' ? { missingPermissions: true } : {}),
    }
  } catch {
    return { kind: 'unknown' }
  }
}

const INITIAL: DatabaseCheck = { kind: 'checking' }

/** 只接收最后一次事件触发的检查；重验时保持状态行稳定。 */
export function createDatabaseCheck(read: (signal: AbortSignal) => Promise<CheckResult> = readDatabaseStatus) {
  let snapshot: DatabaseCheck = INITIAL
  let current: AbortController | undefined
  const listeners = new Set<() => void>()
  const update = (value: DatabaseCheck): void => {
    if (value === snapshot) return
    snapshot = value
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async refresh(background = false): Promise<void> {
      current?.abort()
      const controller = new AbortController()
      current = controller
      if (!background) update(INITIAL)
      let result: CheckResult
      try {
        result = await read(controller.signal)
      } catch {
        result = { kind: 'unknown' }
      }
      if (current !== controller) return
      current = undefined
      if (snapshot.kind === 'verified' && result.kind === 'verified' && result.state === snapshot.state
        && result.upgrade === snapshot.upgrade && result.missingPermissions === snapshot.missingPermissions
        && result.pending.join(',') === snapshot.pending.join(',')) return
      update(result)
    },
    dispose(): void {
      current?.abort()
      current = undefined
      snapshot = INITIAL
    },
  }
}

export function databaseCheckLabel(check: DatabaseCheck): { label: Key; tone?: 'good' | 'wait' | 'error' } {
  if (check.kind === 'checking') return { label: 'databaseChecking' }
  if (check.kind === 'unknown') return { label: 'databaseStatusUnknown', tone: 'wait' }
  if (check.kind === 'version-mismatch') return { label: 'databaseVersionMismatch', tone: 'wait' }
  switch (check.state) {
    case 'ready': return check.missingPermissions
      ? { label: 'databasePermissionsMissing', tone: 'error' } : { label: 'databaseReady', tone: 'good' }
    case 'pending': {
      const labels: Record<UpgradeDisplay, Key> = {
        'waiting-agents': 'databaseWaitingAgents', 'waiting-host': 'databaseWaitingHost', retrying: 'databaseUpgradeRetrying',
        running: 'databaseUpgradeRunning', failed: 'databaseUpgradeFailed', 'not-configured': 'databaseUpgradeNotConfigured',
      }
      return { label: check.upgrade === undefined ? 'databasePending' : labels[check.upgrade], tone: 'wait' }
    }
    case 'conflict': return { label: 'databaseConflict', tone: 'error' }
    case 'unavailable': return { label: 'databaseUnavailable', tone: 'wait' }
  }
}
