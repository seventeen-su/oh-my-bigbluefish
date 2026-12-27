/**
 * 懒初始化编排：把数据库迁移、投影链路、pg-boss 队列、事件运行时、巩固调度的启动
 * 串成一次性初始化，交给 `LazyInitializer` 做单飞 + 失败重试 + 冷却。
 *
 * 为什么不是一个大的 `await ready`：DSH 的 `apply` 是同步组合根，插件加载时数据库可能
 * 还没起来；把首次失败永久缓存会让整个进程在数据库恢复后仍然不可用，必须重启 DSH
 * 才能重新探测。这里的约定是：
 *
 * - 加载期只发起一次后台初始化，不阻塞宿主；
 * - 失败只记录“上一次错误”，下一次真实调用仍会重试；
 * - 分步幂等：迁移成功后不再重跑；队列注册/启动失败后只补未完成的部分。
 */
import { migrateDatabase, runtimeSchemaPermissionsReady } from '../../packages/v7/src/adapters/postgres/migrate.js'
import type { PostgresStore } from '../../packages/v7/src/adapters/postgres/store.js'
import type { ManagedPostgresHandle } from '../../packages/v7/src/adapters/postgres/managed.js'
import type { PostgresMaintenance } from '../../packages/v7/src/adapters/postgres/maintenance.js'
import type { OnnxEmbedder } from '../../packages/v7/src/adapters/embedding/index.js'
import type { PgBossQueue } from '../../packages/v7/src/adapters/pg-boss/index.js'
import { registerConsolidationJobs, registerEmbedJob } from '../../packages/v7/src/jobs/index.js'
import type { DynamicService } from '../../packages/v7/src/app/dynamic.js'
import type { UpdateService } from '../../packages/v7/src/app/update.js'
import { err, type Result } from '../../packages/v7/src/domain/errors.js'
import type { Clock } from '../../packages/v7/src/ports/clock.js'
import type { Logger } from '../../packages/v7/src/ports/jobs.js'
import { LazyInitializer } from './startup.js'
import { messageOf, withTimeout } from './messages.js'
import type { V7Config } from './config.js'
import type { ConsolidationRuntime } from './consolidation.js'
import type { EventRuntime } from './event-runtime.js'
import type { ProjectionRuntime } from './projection.js'
import { createDatabaseProbe, databaseReadinessMessage, type DatabaseStatus } from './database-state.js'
import { upgradeExistingSchema } from './schema-upgrade.js'
import type { UpgradeActivity } from './upgrade-activity.js'
import { createUpgradeRuntime, type UpgradeStatus } from './upgrade-runtime.js'

export interface BootDeps {
  readonly config: V7Config
  readonly logger: Logger
  readonly clock: Clock
  readonly lifecycle: ManagedPostgresHandle | undefined
  readonly store: PostgresStore
  readonly databaseStatus: () => Promise<DatabaseStatus>
  readonly upgradeActivity: UpgradeActivity
  readonly embedder: OnnxEmbedder
  readonly queue: PgBossQueue
  readonly maintenance: PostgresMaintenance
  readonly updateService: UpdateService
  readonly dynamicService: DynamicService
  readonly projection: ProjectionRuntime
  readonly eventRuntime: EventRuntime
  readonly consolidation: ConsolidationRuntime
  readonly onReady?: () => void
  readonly onDatabaseChange?: (migrated?: boolean) => void
}

export interface BootHandle {
  readonly startup: LazyInitializer
  upgradeStatus(): UpgradeStatus
  runtimePermissions(): 'unknown' | 'ready' | 'missing'
  /** Agent 通路不等待迁移。初始化早期仅短等只读核验，已知不兼容立即略过。 */
  memoryReady(): boolean | Promise<boolean>
  /** 工具调用前的就绪检查：未就绪返回可重试的 `db-unavailable`，而不是把错误抛给宿主。 */
  requireReady(): Promise<Result<never> | undefined>
  /**
   * 关闭启动闸门并等待 in-flight 初始化落地；返回的 Promise 供 teardown 的
   * `boot` 阶段 await，避免初始化后半段在资源关闭后才启动。
   */
  dispose(): Promise<void>
}

/** 仅启动和 omb_status 主动报告结构变化；页面共享在途查询，但不能因自身读取再触发读取。 */
export function createSchemaMonitor(db: PostgresStore['db'], notify: () => void) {
  let probe = createDatabaseProbe(db)
  let previous: string | undefined
  return {
    read: () => probe(),
    async observe() {
      const current = probe
      const result = await current()
      if (current !== probe) return probe()
      const next = JSON.stringify([result.state, result.pending])
      const changed = previous !== undefined && previous !== next
      previous = next
      if (changed) notify()
      return result
    },
    onChange(migrated = false) {
      // COMMIT 后新建一代单飞查询。旧代迟到的结果不能覆盖复核，也不能清空新代的在途查询。
      if (migrated) {
        probe = createDatabaseProbe(db)
        previous = undefined
      }
      notify()
    },
  }
}

export function createBoot(deps: BootDeps): BootHandle {
  const { config, logger, clock, store, embedder, queue } = deps
  let migrated = false
  let schemaVerified = false
  let embedJobRegistered = false
  let consolidationJobsRegistered = false
  let queueStarted = false
  const stopping = new AbortController()
  let lastSchema: DatabaseStatus | undefined
  let permissions: ReturnType<BootHandle['runtimePermissions']> = 'unknown'
  const url = config.installDatabaseUrl
  const upgrade = createUpgradeRuntime({
    enabled: config.autoUpgrade !== false,
    activity: deps.upgradeActivity,
    logger,
    ...(url === undefined ? {} : { migrate: (signal, assertIdle) => upgradeExistingSchema(store.db, url, signal, assertIdle) }),
    onChange: state => deps.onDatabaseChange?.(state === 'applied'),
    onSettled() {
      // 不复用已经看到旧账本的那次核验；提交后由运行角色独立检查再恢复读写。
      void startup.whenIdle().then(() => startup.ensureReady({ force: true }))
    },
  })

  /** 每一步之前/之后都检查关闭信号：dispose 之后不再迁移、不再注册、不再启动。 */
  const assertOpen = (): void => { stopping.signal.throwIfAborted() }

  function readinessMessage(schema: DatabaseStatus): string {
    const status = upgrade.status()
    return schema.state === 'pending' && status.reason !== undefined ? status.reason : databaseReadinessMessage(schema)
  }

  async function verifySchema(): Promise<void> {
    const schema = await deps.databaseStatus()
    assertOpen()
    lastSchema = schema
    upgrade.observe(schema)
    if (schema.state !== 'ready') throw new Error(readinessMessage(schema))
    const allowed = await runtimeSchemaPermissionsReady(store.db)
    assertOpen()
    const previous = permissions
    permissions = allowed ? 'ready' : 'missing'
    if (permissions !== previous) deps.onDatabaseChange?.()
    if (!allowed) throw new Error('OMB 迁移账本已就绪，但运行角色缺少必要的读写权限')
  }

  const startup = new LazyInitializer({
    cooldownMs: 1_000,
    onError: error => {
      if (stopping.signal.aborted) return
      if (upgrade.inProgress()) logger.debug('OMB 正等待后台数据库升级')
      else logger.error(`v7 启动失败（下次调用会重试）：${messageOf(error)}`)
    },
    initialize: async () => {
      // 分步幂等：迁移成功后不再重跑；队列注册/启动失败后只补未完成的部分。
      // 这样数据库在插件启动后才恢复时，不需要重启 DSH。
      assertOpen()
      await deps.lifecycle?.ensureStarted()
      assertOpen()
      if (config.autoMigrate && config.autoUpgrade === false && !migrated) {
        const report = await migrateDatabase(config.databaseUrl, config.adminDatabaseUrl)
        assertOpen()
        if (report.applied.length > 0) deps.onDatabaseChange?.(true)
        if (report.applied.includes('028_transfer_waiting.sql') && report.applied.length < report.total) {
          logger.warn('检测到旧迁移库：曾用默认工作区接收导入时，可在等待迁移中核对旧记录；未自动移动记忆。')
        }
        if (report.vector?.iterativeScan === false) {
          // 迁移不阻断安装：低版本走 exact scan，但必须让运维看见降级原因。
          logger.warn(`pgvector 降级：${report.vector.reason ?? '未知原因'}`)
        }
        // 事件表只追加；启动时做一次有界清理（不是固定轮询），90 天足够看趋势。
        void Promise.all([
          store.pruneCheckpointEvents(90),
          store.pruneCheckpointSessions(30),
        ]).catch(error => {
          logger.warn('清理过期检查点状态失败', { reason: messageOf(error) })
        })
        migrated = true
      }
      assertOpen()
      if (!schemaVerified) {
        await verifySchema()
        schemaVerified = true
      }
      assertOpen()
      // 投影不依赖后台任务开关：jobs=false 也要维护读模型/提供 lag 读数。
      if (!deps.projection.started) await deps.projection.start()
      assertOpen()
      if (!config.jobs) return
      if (!embedJobRegistered) {
        await registerEmbedJob(queue, { store, embedder })
        embedJobRegistered = true
      }
      assertOpen()
      if (!consolidationJobsRegistered) {
        const registered = await registerConsolidationJobs(queue, {
          store,
          queries: deps.maintenance,
          updateService: deps.updateService,
          clock,
          logger,
          dynamic: deps.dynamicService,
          embedder,
        }, { scheduler: deps.consolidation.scheduler })
        deps.consolidation.setRegisteredJobs(registered)
        consolidationJobsRegistered = true
      }
      assertOpen()
      if (!queueStarted) {
        await queue.start()
        queueStarted = true
      }
      assertOpen()
      // 事件运行时必须在投影之后（task-42）且在队列启动之后：reaction 要往已启动的队列入队。
      await deps.eventRuntime.start()
      assertOpen()
      // 没有固定 loop：启动只做一次**幂等**排期——已 armed 的 timer 原样保留（崩溃期间
      // 逾期的到期后立刻执行），缺失的才补一条立即到期的。之后由 timer 到期 + 任务
      // 执行完的 rearm 续期；不再有 setInterval/固定节拍。
      await deps.consolidation.ensure()
      assertOpen()
      deps.onReady?.()
    },
  })

  async function requireReady(): Promise<Result<never> | undefined> {
    if (!startup.isClosed) {
      if (startup.isReady) return undefined
      if (!upgrade.inProgress()) {
        if (await startup.ensureReady()) return undefined
      } else if (upgrade.status().state !== 'running') {
        // 外部也可能在等待期完成迁移；真实调用只触发一次有冷却的后台核验。
        void startup.ensureReady()
      }
    }
    return err({
      code: 'db-unavailable',
      message: lastSchema?.state === 'pending' ? readinessMessage(lastSchema) : startup.error ?? '数据库尚未就绪',
      retryable: true,
    })
  }

  // 加载期只发起、不等待；失败由下一次真实调用重试。
  void startup.ensureReady()

  let disposal: Promise<void> | undefined
  return {
    startup,
    upgradeStatus: upgrade.status,
    runtimePermissions: () => permissions,
    memoryReady() {
      if (startup.isClosed) return false
      if (startup.isReady) return true
      if (startup.error !== undefined || upgrade.inProgress() || lastSchema?.state === 'pending') return false
      return withTimeout(startup.ensureReady(), 250).then(ready => ready === true && !startup.isClosed)
    },
    requireReady,
    dispose() {
      if (disposal !== undefined) return disposal
      startup.close()
      stopping.abort(new Error('v7 启动已被 dispose 取消'))
      // 先取消迁移，再等只读核验和迁移连接各自收尾；后续资源不会重新启动。
      disposal = Promise.all([upgrade.dispose(), startup.whenIdle()]).then(() => undefined)
      return disposal
    },
  }
}
