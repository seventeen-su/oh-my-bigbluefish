/**
 * 同一宿主上下文内的 OMB 运行时租约。
 *
 * DSH 的热开关/HMR 可能让新旧插件实例短暂重叠：`apply` 先启动新实例，旧实例的
 * disposer 稍后才结束。若每次 `apply` 都新建 store/queue/LISTEN/受管数据库，
 * 就会出现“重新开启后打开复数个实例”。这里按 ctx + 版本 + 配置复用同一个
 * runtime，多个 apply 只增加引用；只有最后一个 disposer 才真正收尾。
 *
 * 不跨 ctx 共享：测试/多宿主即使同进程也各自拥有独立工具与钩子。
 */
import { createHash } from 'node:crypto'
import { OMB_VERSION } from '../../packages/v7/src/version.js'
import type { V7Config } from './config.js'

export interface OmbRuntimeLease {
  readonly dispose: () => Promise<void>
}

interface RuntimeEntry {
  readonly key: string
  refs: number
  disposing: Promise<void> | undefined
  readonly dispose: () => Promise<void>
}

interface HostState {
  current?: RuntimeEntry
}

const states = new WeakMap<object, HostState>()

function keyOf(config: V7Config): string {
  const relevant = {
    version: OMB_VERSION,
    databaseUrl: config.databaseUrl,
    adminDatabaseUrl: config.adminDatabaseUrl,
    embeddingModelDir: config.embeddingModelDir,
    jobs: config.jobs,
    autoMigrate: config.autoMigrate,
    autoUpgrade: config.autoUpgrade,
    installDatabaseUrl: config.installDatabaseUrl,
    managePostgres: config.managePostgres,
    postgresBinDir: config.postgresBinDir,
    postgresDataDir: config.postgresDataDir,
    adoptExisting: config.adoptExisting,
    timeZone: config.timeZone,
    residentBudget: config.residentBudget,
  }
  // 含数据库口令，只作为进程内 WeakMap 键的哈希，不写日志/状态。
  return createHash('sha256').update(JSON.stringify(relevant)).digest('hex')
}

function lease(state: HostState, entry: RuntimeEntry): OmbRuntimeLease {
  let disposal: Promise<void> | undefined
  return {
    dispose: () => {
      if (disposal !== undefined) return disposal
      entry.refs = Math.max(0, entry.refs - 1)
      if (entry.refs > 0) {
        disposal = Promise.resolve()
        return disposal
      }
      entry.disposing ??= Promise.resolve()
        .then(() => entry.dispose())
        .finally(() => {
          if (state.current === entry) state.current = undefined
        })
      disposal = entry.disposing
      return disposal
    },
  }
}

/**
 * 取得或创建该宿主上下文的 runtime。`create` 只在没有同配置活跃实例时调用。
 */
export function acquireOmbRuntime(
  ctx: object,
  config: V7Config,
  create: () => () => Promise<void>,
): OmbRuntimeLease {
  const state = states.get(ctx) ?? {}
  states.set(ctx, state)
  const key = keyOf(config)
  const current = state.current
  if (current !== undefined && current.key === key && current.disposing === undefined) {
    current.refs += 1
    return lease(state, current)
  }
  const entry: RuntimeEntry = {
    key,
    refs: 1,
    disposing: undefined,
    dispose: create(),
  }
  state.current = entry
  return lease(state, entry)
}
