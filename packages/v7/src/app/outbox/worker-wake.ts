import type { Clock } from '../../ports/clock.js'

const MAX_SLEEP_MS = 2_000_000_000

/** 单消费循环的唤醒闩锁。查下一到期时间期间的通知和 stop 也必须生效。 */
export class WorkerWake {
  private pending = false
  private contentionMs = 0
  private resume: (() => void) | undefined
  private readonly idleWaiters = new Set<() => void>()

  wake(): void {
    if (this.resume === undefined) this.pending = true
    else this.resume()
  }

  stop(): void {
    this.wake()
    this.resolveIdle()
  }

  whenIdle(): Promise<void> {
    if (this.resume !== undefined) return Promise.resolve()
    return new Promise(resolve => { this.idleWaiters.add(resolve) })
  }

  async waitForNext(store: { nextDueAt(): Promise<string | undefined> }, clock: Clock): Promise<void> {
    if (this.pending) {
      this.pending = false
      return
    }
    const due = await store.nextDueAt()
    const at = due === undefined ? Number.NaN : Date.parse(due)
    const remaining = at - clock.now().getTime()
    // 空批次仍见已到期行通常表示 SKIP LOCKED 跳过了并发事务；退避避免零延迟自旋。
    this.contentionMs = remaining <= 0 ? Math.min(1_000, this.contentionMs * 2 || 10) : 0
    // 此处到安装 resume 之间不能再有 await；wait 会复查查询期间到达的 wake。
    return this.wait(Number.isFinite(remaining) ? Math.max(this.contentionMs, remaining) : undefined)
  }

  /** 没有到期行时只等通知；出错时也能用单次、可中断的退避。 */
  wait(delayMs?: number): Promise<void> {
    if (this.pending) {
      this.pending = false
      return Promise.resolve()
    }
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      this.resume = () => {
        if (timer !== undefined) clearTimeout(timer)
        this.resume = undefined
        resolve()
      }
      if (delayMs !== undefined) {
        timer = setTimeout(this.resume, Math.min(delayMs, MAX_SLEEP_MS))
        timer.unref?.()
      }
      this.resolveIdle()
    })
  }

  private resolveIdle(): void {
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }
}
