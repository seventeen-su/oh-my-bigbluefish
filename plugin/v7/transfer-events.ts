import type { ServerResponse } from 'node:http'
import type { DshAgentActivity } from './dsh-compat.js'

export type TransferChange = 'database' | 'waiting' | 'targets' | `activity:${DshAgentActivity | 'disabled'}`

// 只写固定字面量；拒绝把宿主事件、错误、项目和会话信息当作 SSE 数据转发。
const FRAMES: Record<TransferChange, string> = {
  database: 'data: database\n\n',
  waiting: 'data: waiting\n\n',
  targets: 'data: targets\n\n',
  'activity:busy': 'data: activity:busy\n\n',
  'activity:idle': 'data: activity:idle\n\n',
  'activity:disabled': 'data: activity:disabled\n\n',
  'activity:unavailable': 'data: activity:unavailable\n\n',
}
const MAX_STREAMS = 16

interface Subscriber {
  send(frame: string): void
  close(): void
}

/** 不排队、不轮询。慢连接断开后由客户端重连并重新读取当前快照。 */
export function createTransferEvents(onEmpty: () => void) {
  const subscribers = new Set<Subscriber>()
  return {
    get active() { return subscribers.size !== 0 },
    open(res: ServerResponse, signal: AbortSignal): boolean {
      if (subscribers.size >= MAX_STREAMS) return false
      if (res.destroyed || res.writableEnded) return true

      const release = (): boolean => {
        if (!subscribers.delete(subscriber)) return false
        signal.removeEventListener('abort', close)
        res.off('close', release)
        res.off('finish', release)
        res.off('error', drop)
        if (subscribers.size === 0) onEmpty()
        return true
      }
      const drop = (): void => {
        release()
        try { res.destroy() } catch { /* 已断开的响应不影响其他订阅。 */ }
      }
      const close = (): void => {
        if (!release() || res.destroyed || res.writableEnded) return
        try { res.end() } catch { drop() }
      }
      const subscriber = {
        close,
        send(frame: string) {
          if (signal.aborted || res.destroyed || res.writableEnded) return close()
          try { if (!res.write(frame)) drop() } catch { drop() }
        },
      }
      subscribers.add(subscriber)
      // IncomingMessage.close 也会在 GET 请求体正常读完时发生；订阅跟随响应和 Peer。
      res.once('close', release)
      res.once('finish', release)
      res.once('error', drop)
      signal.addEventListener('abort', close, { once: true })
      try {
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-store, no-transform')
        res.setHeader('x-content-type-options', 'nosniff')
        res.setHeader('referrer-policy', 'no-referrer')
        res.setHeader('x-accel-buffering', 'no')
        res.flushHeaders()
        subscriber.send(': connected\n\n')
      } catch { drop() }
      return true
    },
    send(change: TransferChange): void {
      const frame = FRAMES[change]
      if (typeof frame !== 'string') return
      for (const subscriber of subscribers) subscriber.send(frame)
    },
    close(): void { for (const subscriber of subscribers) subscriber.close() },
  }
}
