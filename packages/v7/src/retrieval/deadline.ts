/**
 * 召回管线总 deadline：把「整条召回」而不是「单个 provider/查询」放进同一个预算。
 *
 * 为什么需要它：阶段一/图扩展本来各有 deadline，但 summaries、priorFeatures、
 * recall_event、markAccessed 这些后处理是裸 await——一条慢查询就能让 1.5s 的 T1
 * 预算失效，而宿主只看到「召回还没返回」，既不能解释也无法取消。
 *
 * 约定：
 * - 预算用**单调时钟**（`performance.now()`）度量，不受系统时间跳变影响；
 * - 每一步在开始前检查剩余预算，预算不足就不启动（读与写都不发起）；
 * - 已经发出的 Promise 用 race 兜住，超时后附加空 catch，避免 unhandled rejection；
 *   适配器自己的 `timeoutMs`（PostgreSQL 事务级 statement_timeout）负责服务端取消，
 *   这里只保证调用方不再继续等；
 * - 超时是**可解释**的结果，不是静默失败：调用方把 label 写进 warning/emptyReason。
 *
 * 纯逻辑，不 import `node:*`，可在 retrieval 层单测（`performance` 是运行时全局）。
 */

export interface Deadline {
  /** 整条管线预算（ms）。 */
  readonly budgetMs: number
  /** 剩余预算（ms；可以为负）。 */
  remainingMs(): number
}

export type DeadlineStep<T> =
  | { readonly status: 'ok'; readonly value: T; readonly elapsedMs: number }
  | { readonly status: 'deadline'; readonly message: string; readonly remainingMs: number }

/**
 * 从「现在」开始计算一个预算。
 *
 * `startedAtPerf` 允许调用方在进入管线前就记录起点（例如 engine 在编译计划之前），
 * 避免把编译/参数校验的时间算成免费额度。
 */
export function createDeadline(budgetMs: number, startedAtPerf = performance.now()): Deadline {
  const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0
  return {
    budgetMs: budget,
    remainingMs: () => budget - (performance.now() - startedAtPerf),
  }
}

function timeoutPromise(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`deadline ${ms}ms`)), Math.max(1, Math.ceil(ms)))
    ;(timer as { unref?: () => void }).unref?.()
  })
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * 在剩余预算内执行一步；预算不足时**不启动** work。
 *
 * `work` 收到本次可用的毫秒数（四舍五入到 ≥1），应当把它传给适配器做服务端取消；
 * race 只是调用方不再等待，不能替代服务端取消。
 */
export async function runWithinDeadline<T>(
  deadline: Deadline,
  label: string,
  work: (timeoutMs: number) => Promise<T>,
): Promise<DeadlineStep<T>> {
  const remaining = deadline.remainingMs()
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return {
      status: 'deadline',
      message: `${label} 未启动：召回总预算 ${deadline.budgetMs}ms 已用尽`,
      remainingMs: remaining,
    }
  }
  const timeoutMs = Math.max(1, Math.floor(remaining))
  const startedAt = performance.now()
  const timeout = timeoutPromise(timeoutMs)
  let settled: T | undefined
  let failure: unknown
  const pending = (async () => {
    try {
      settled = await work(timeoutMs)
    } catch (error) {
      failure = error
    }
  })()
  try {
    await Promise.race([pending, timeout.promise])
  } catch {
    // 超时：底层 Promise 可能仍在跑，挂空 catch 防止 unhandled rejection。
    void pending.catch(() => {})
    return {
      status: 'deadline',
      message: `${label} 超出剩余预算 ${timeoutMs}ms`,
      remainingMs: deadline.remainingMs(),
    }
  } finally {
    timeout.cancel()
  }
  if (failure !== undefined) throw failure
  return { status: 'ok', value: settled as T, elapsedMs: performance.now() - startedAt }
}
