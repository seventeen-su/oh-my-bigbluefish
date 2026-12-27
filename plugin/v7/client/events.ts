/// <reference lib="dom" />

import type { createDatabaseCheck } from './database-status.js'
import type { TransferSession } from './transfer-model.js'

interface Environment {
  readonly page: EventTarget
  readonly display: EventTarget
  readonly visible: () => boolean
  readonly online: () => boolean
  readonly connect: (url: string) => EventTarget & { close(): void }
}

type Changes = Pick<TransferSession, 'setActivity' | 'invalidateWaiting' | 'targetsChanged' | 'reconcile' | 'markWaitingStale'>
const RETRIES = [1_000, 4_000, 15_000]

/** 仅订阅可见的详情页。通知只表示哪类数据失效，不把事件内容当成业务数据。 */
export function watchPanelEvents(
  database: Pick<ReturnType<typeof createDatabaseCheck>, 'refresh' | 'getSnapshot'>,
  session: Changes, disconnected: (lost: boolean) => void,
  env: Environment = {
    page: document, display: window, visible: () => !document.hidden, online: () => navigator.onLine !== false,
    connect: url => new EventSource(url),
  },
): () => void {
  let active = true
  let live: ReturnType<Environment['connect']> | undefined
  let checking: ReturnType<typeof setTimeout> | undefined
  let fallback: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let needsSync = true
  let connected = false
  let lastSync = -Infinity
  const events = new AbortController()

  function check(): void {
    if (checking !== undefined) return
    checking = setTimeout(() => {
      checking = undefined
      const previous = database.getSnapshot()
      void database.refresh(true).then(() => {
        if (!active || !env.visible()) return
        const current = database.getSnapshot()
        if (previous.kind !== 'checking' && (previous.kind !== 'verified' || previous.state !== 'ready' || previous.missingPermissions)
          && current.kind === 'verified' && current.state === 'ready' && !current.missingPermissions) session.invalidateWaiting(true)
      })
    }, 60)
  }

  function sync(): void {
    needsSync = false
    lastSync = Date.now()
    // 首次握手前也可能已展开列表；未打开且没有预览时，这里不发业务请求。
    session.reconcile()
    check()
  }

  function close(): void {
    clearTimeout(fallback)
    clearTimeout(retry)
    const source = live
    live = undefined
    connected = false
    source?.close()
  }

  function failed(): void {
    const wasConnected = connected
    close() // 不用 EventSource 的无限重连；下一次前台事件可重新建立连接。
    disconnected(true)
    const delay = RETRIES[failures++]
    if (wasConnected) session.markWaitingStale()
    // 已连接的流断开时先等下一次握手；握手仍失败则用普通读取恢复，不要求刷新页面。
    if (needsSync || (wasConnected && delay === undefined)) sync()
    else if (wasConnected) needsSync = true
    if (delay !== undefined && env.online() && env.visible()) retry = setTimeout(connect, delay)
  }

  function connect(): void {
    if (!active || !env.visible() || live !== undefined) return
    if (!env.online()) { disconnected(true); return }
    try {
      const source = env.connect('/omb/transfer/events')
      live = source
      // 代理可能缓冲响应头；不能因流不可用而卡住首次结构检查。
      fallback = setTimeout(() => { if (source === live && !connected) failed() }, 2_500)
      source.addEventListener('open', () => {
        if (source !== live) return
        connected = true
        clearTimeout(fallback)
        disconnected(false)
        sync()
      })
      source.addEventListener('error', () => {
        if (source !== live) return
        if (connected && Date.now() - lastSync > 15_000) failures = 0
        failed()
      })
      source.addEventListener('message', event => {
        if (source !== live) return
        const value: unknown = (event as MessageEvent).data
        switch (value) {
          case 'database': check(); break
          case 'targets': session.targetsChanged(); break
          case 'waiting': session.invalidateWaiting(); break
          case 'activity:idle': session.setActivity('idle'); break
          case 'activity:busy': session.setActivity('busy'); break
          case 'activity:disabled': session.setActivity('disabled'); break
          case 'activity:unavailable': session.setActivity('unavailable'); break
        }
      })
    } catch { failed() }
  }

  function pause(): void {
    close()
    clearTimeout(checking)
    checking = undefined
    session.markWaitingStale()
  }
  function resume(): void {
    if (!env.visible()) return
    if (live === undefined) {
      clearTimeout(retry)
      failures = 0
      needsSync = true
      connect()
    } else if (connected && Date.now() - lastSync > 1_000) {
      // 仍在前台时只复核外部可能修改的结构及上次未成功的读取。
      lastSync = Date.now()
      session.reconcile(true)
      check()
    }
  }
  const options = { signal: events.signal }
  env.page.addEventListener('visibilitychange', () => env.visible() ? resume() : pause(), options)
  env.display.addEventListener('pagehide', pause, options)
  env.display.addEventListener('offline', () => { pause(); disconnected(true) }, options)
  for (const name of ['pageshow', 'online', 'focus']) env.display.addEventListener(name, resume, options)
  // React 开发模式同一轮重建 effect 时，不产生两条订阅。
  queueMicrotask(connect)
  return () => {
    active = false
    events.abort()
    close()
    clearTimeout(checking)
  }
}
