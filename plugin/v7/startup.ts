/**
 * 一次性初始化（数据库迁移、pg-boss、后台任务）的懒重试状态机。
 *
 * 为什么不是 `await ready` + `startupError`：DSH 的 `apply` 是同步组合根，
 * 插件加载时数据库可能还没起来；把首次失败永久缓存会让整个进程在数据库
 * 恢复后仍然不可用，必须重启 DSH 才能重新探测。这里的约定是：
 *
 * - 加载期只发起一次后台初始化，不阻塞宿主；
 * - 失败只记录“上一次错误”，下一次真实调用仍会重试；
 * - 同一时刻只有一个初始化在跑（单飞），避免并发迁移/重复注册队列；
 * - 失败后的普通调用有短暂冷却，防止每个工具调用都打数据库；
 * - `force` 供 `omb_status` 这类探针绕过冷却，立即反映真实恢复。
 */
export interface LazyInitializerOptions {
  readonly initialize: () => Promise<void>
  readonly cooldownMs?: number
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
}

export class LazyInitializer {
  private ready = false
  private closed = false
  private lastError: string | undefined
  private lastAttemptAt = Number.NEGATIVE_INFINITY
  private inflight: Promise<boolean> | undefined

  constructor(private readonly options: LazyInitializerOptions) {}

  get isReady(): boolean {
    return this.ready
  }

  get isClosed(): boolean {
    return this.closed
  }

  get error(): string | undefined {
    return this.lastError
  }

  /**
   * 关闭后不再发起新初始化；已在跑的那一次由调用方/适配器自己收尾，
   * 本类只保证 `ensureReady` 不会在 dispose 之后把资源重新拉起来。
   */
  close(): void {
    this.closed = true
  }

  /**
   * 等待当前 in-flight 初始化落地（成功、失败或取消都算落地）。
   *
   * 关闭插件时必须先等它结束，否则初始化后半段可能在 teardown 关闭连接池之后
   * 才启动投影/队列/LISTEN，表现为“关闭后数据库又被拉起”或多套连接并存。
   */
  async whenIdle(): Promise<void> {
    const current = this.inflight
    if (current === undefined) return
    await current.then(() => undefined, () => undefined)
  }

  /**
   * 确保初始化完成。失败不会把状态永久钉死：调用方下一次仍可重试。
   * @param options.force - 绕过失败冷却（状态探针使用）。
   * @returns 初始化是否成功。
   */
  async ensureReady(options: { readonly force?: boolean } = {}): Promise<boolean> {
    if (this.ready) return true
    if (this.closed) return false
    if (this.inflight !== undefined) return this.inflight
    const now = this.options.now?.() ?? Date.now()
    const cooldownMs = this.options.cooldownMs ?? 1_000
    if (options.force !== true && this.lastError !== undefined && now - this.lastAttemptAt < cooldownMs) {
      return false
    }
    this.lastAttemptAt = now
    // 先建立单飞 promise，再在微任务里启动 initialize：即使 initialize
    // 同步抛错，也不会留下一个已经结束却仍被当成 inflight 的 promise。
    const attempt = Promise.resolve().then(() => this.run())
    this.inflight = attempt
    try {
      return await attempt
    } finally {
      if (this.inflight === attempt) this.inflight = undefined
    }
  }

  private async run(): Promise<boolean> {
    try {
      await this.options.initialize()
      if (this.closed) {
        // initialize 在 dispose 之后才完成：不能把一个已经关闭的实例标成 ready，
        // 但也不覆盖真实错误；调用方应把这次结果当作“已取消”。
        return false
      }
      this.ready = true
      this.lastError = undefined
      return true
    } catch (error) {
      this.lastError = messageOf(error)
      try {
        this.options.onError?.(error)
      } catch {
        // 日志回调本身不能反过来让初始化失败。
      }
      return false
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
