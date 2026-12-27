/**
 * OMB v7 组合根：装配适配器 → 服务 → 运行时 → 宿主面，返回同步 disposer。
 *
 * 装配顺序：配置/日志/自检 → 数据库/嵌入/队列 → 服务与检索 → T1 会话态 →
 * 巩固调度 → 投影链路 → 事件运行时 → 懒初始化（加载期只发起、不等待）→ 工具/事件/钩子 →
 * 卸载收尾。每个职责拆在独立模块里（config/hooks/t1-session/runtime/status/teardown），
 * 本文件只保留 wiring 与顺序。
 *
 * 不变量：加载期不因数据库不可用而抛；错误在首次真实调用时返回可重试错误；
 * `apply` 同步返回 disposer；钩子注册失败只记进 Supervisor，不抛宿主。
 */
import { realpath } from 'node:fs/promises'
import { readBoundedFile } from '../../packages/v7/src/adapters/dynamic/file.js'
import { OnnxEmbedder } from '../../packages/v7/src/adapters/embedding/index.js'
import { DefaultDynamicResolver } from '../../packages/v7/src/adapters/dynamic/index.js'
import { PostgresStore } from '../../packages/v7/src/adapters/postgres/store.js'
import { PostgresMaintenance } from '../../packages/v7/src/adapters/postgres/maintenance.js'
import { getManagedPostgresPool } from '../../packages/v7/src/adapters/postgres/managed.js'
import { PostgresJobFailureLog } from '../../packages/v7/src/adapters/postgres/jobs.js'
import { PgBossQueue } from '../../packages/v7/src/adapters/pg-boss/index.js'
import { PostgresTimerStore } from '../../packages/v7/src/adapters/postgres/timer.js'
import { createDshTaskReader } from '../../packages/v7/src/adapters/dsh/tasks.js'
import { createLogger, createPromptSink, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'
import { registerTools } from '../../packages/v7/src/adapters/dsh/tools.js'
import { DynamicService } from '../../packages/v7/src/app/dynamic.js'
import { RecallService } from '../../packages/v7/src/app/recall.js'
import { RememberService } from '../../packages/v7/src/app/remember.js'
import { UpdateService } from '../../packages/v7/src/app/update.js'
import { RecallEngine } from '../../packages/v7/src/retrieval/engine.js'
import { createRetrievalConfig } from '../../packages/v7/src/retrieval/config.js'
import type { Clock } from '../../packages/v7/src/ports/clock.js'
import type { CheckpointJournal } from '../../packages/v7/src/ports/checkpoints.js'
import { Supervisor } from './supervisor.js'
import { registerSkills } from './skills.js'
import { registerMemoryProtocol } from './memory-protocol.js'
import { parseConfig } from './config.js'
import { createBoot, createSchemaMonitor } from './boot.js'
import { createUpgradeActivity } from './upgrade-activity.js'
import { createConsolidationRuntime } from './consolidation.js'
import { createEventRuntime, type EventRuntime } from './event-runtime.js'
import { createProjectionRuntime } from './projection.js'
import { createHostHooks } from './hooks.js'
import { createIdentityWiring } from './identity.js'
import { createStatusTool, type StatusDeps } from './status.js'
import { createToolRuntime } from './tool-runtime.js'
import { createT1Session } from './t1-session.js'
import { createDisposer } from './teardown.js'
import { createTransferRoutes } from './transfer-routes.js'
import { createMigrationRuntime } from './migration-runtime.js'
import type { LazyInitializer } from './startup.js'
import { acquireOmbRuntime } from './instance.js'
import type { ParsedV7Config } from './config.js'

/**
 * 宿主入口：配置/租约层。同一 ctx + 版本 + 配置的重复 `apply` 复用同一个 runtime，
 * 避免热开关重叠时两套 store/queue/LISTEN/受管数据库同时存活。
 * 必须不可构造：Loader 解包默认导出后，Cordis 会用 `new` 调用可构造的入口，
 * 而构造器分支不接管返回的 disposer。箭头函数让宿主等待回调返回的异步清理。
 */
export const apply = (ctx: HostContextLike, rawConfig?: unknown): (() => Promise<void>) => {
  const parsed = parseConfig(rawConfig)
  // 配置缺失是部署错误，不是数据库暂时不可用：不要带着空 DSN 构造 pg.Pool
  // （空连接串会被 node-postgres 当作本机默认连接）。让宿主明确显示插件失败。
  if (parsed.databaseProblem !== undefined) {
    throw new Error(`OMB 数据库连接配置无效：${parsed.databaseProblem}`)
  }
  const runtime = acquireOmbRuntime(ctx as object, parsed.config, () => applyRuntime(ctx, parsed))
  return runtime.dispose
}

function applyRuntime(ctx: HostContextLike, parsed: ParsedV7Config): () => Promise<void> {
  const logger = createLogger(ctx)
  // 宿主面自检：记录承诺注册的 7 个工具 / 4 个钩子与真实结果，供 omb_status 报读数。
  const supervisor = new Supervisor({ ctx, logger })
  for (const problem of parsed.problems) logger.warn(`配置问题：${problem}`)
  const config = parsed.config
  const clock: Clock = { now: () => new Date(), iso: () => new Date().toISOString() }
  // 受管 PostgreSQL 走进程级池：同一 dataDir 在热重载/组件开关重叠时只有一个生命周期，
  // 最后一个引用释放才停；旧代迟到的 ensureStarted 由 handle 拒绝。
  const managedDb = config.managePostgres && config.postgresBinDir !== undefined && config.postgresDataDir !== undefined
    ? getManagedPostgresPool().acquire({
        binDir: config.postgresBinDir,
        dataDir: config.postgresDataDir,
        adoptExisting: config.adoptExisting,
        ...(config.postgresLogPath !== undefined ? { logPath: config.postgresLogPath } : {}),
      })
    : undefined
  const store = new PostgresStore(config.databaseUrl, {
    legacyPreferenceBoard: config.legacyPreferenceBoard,
  })
  const embedder = new OnnxEmbedder({ ...(config.embeddingModelDir !== undefined ? { modelDir: config.embeddingModelDir } : {}) })
  const queue = new PgBossQueue({
    connectionString: config.databaseUrl,
    failureLog: new PostgresJobFailureLog(store.db),
    logger,
  })
  const rememberService = new RememberService({
    store,
    embedder,
    ...(config.jobs ? { jobs: queue } : {}),
    clock,
    logger,
  })
  // schema 没有 stale 列（001_init.sql 的 omb.embedding 只有 model/dims/embedding）：
  // 更新正文后先删旧向量行，让 vector 通道在 omb.embed 重建完成前拿不到旧文本的向量。
  const updateService = new UpdateService({
    store,
    embedder,
    ...(config.jobs ? { jobs: queue } : {}),
    clock,
    logger,
  })
  const dynamicService = new DynamicService({
    store,
    resolver: new DefaultDynamicResolver({
      realpath,
      ...(config.urlAllowlist.length > 0
        ? {
            url: {
              enabled: true,
              allowlist: config.urlAllowlist,
              allowPrivateAddresses: config.urlAllowPrivateAddresses,
              timeoutMs: config.urlTimeoutMs,
              maxBytes: config.urlMaxBytes,
            },
          }
        : {}),
    }),
    clock,
    readFile: readBoundedFile,
    taskReader: createDshTaskReader(ctx),
  })
  const retrievalConfig = createRetrievalConfig({ timezone: config.timeZone })
  const engine = new RecallEngine({
    store,
    embedder,
    clock,
    // 日历日时区是显式配置：缺省取宿主时区（组合根解析一次），检索模块自己不读本地时区。
    config: retrievalConfig,
  })

  // 未完成启动时连会话关闭带来的检查点清理也不访问旧库；已就绪的实例在卸载时仍可排空。
  const startupRef: { current?: LazyInitializer } = {}
  const checkpointJournal: CheckpointJournal = {
    load: async sessionId => startupRef.current?.isReady ? store.loadCheckpointSession(sessionId) : undefined,
    save: async (sessionId, state, events) => {
      if (startupRef.current?.isReady) await store.saveCheckpointSession(sessionId, state, events)
    },
    clear: async sessionId => {
      if (startupRef.current?.isReady) await store.clearCheckpointSession(sessionId)
    },
  }
  const session = createT1Session({ store, logger, checkpointJournal })
  const recallService = new RecallService(
    engine,
    dynamicService,
    injection => session.rememberPendingRecall(injection),
    {
      manualScoreFloor: retrievalConfig.manualScoreFloor,
      manualVectorStrongFloor: retrievalConfig.manualVectorStrongFloor,
      manualVectorConsensusFloor: retrievalConfig.manualVectorConsensusFloor,
    },
  )

  const maintenance = new PostgresMaintenance(store.db)
  // timer 适配器无状态：worker 与 durable 调度共用一个实例，避免两套连接/两套语义。
  const timerStore = new PostgresTimerStore(store.db)

  // 运行时未启动时 status 的 reason：读 `startup.error`，不缓存第二份错误。
  const startupError = (): string | undefined => startupRef.current?.error

  // 巩固调度必须先于事件运行时构造：timer handler 要注入 TimerWorker 的 handlers。
  // `queries`/`updateService`/动态刷新/嵌入器同时交给 workflow step 与后台 handler，
  // 保证两个入口调用的是同一份执行体。
  const consolidation = createConsolidationRuntime({
    store,
    queue,
    clock,
    logger,
    timerStore,
    queries: maintenance,
    updateService,
    dynamic: dynamicService,
    embedder,
    startupError,
  })
  // 投影的 LISTEN 重连对账落在事件运行时上；用 holder 打破二者构造顺序（运行时才调用）。
  const handles: { event?: EventRuntime } = {}
  const projection = createProjectionRuntime({
    databaseUrl: config.databaseUrl,
    store,
    clock,
    logger,
    startupError,
    onReconnect: () => handles.event?.scheduleReconcile(),
  })
  const eventRuntime = createEventRuntime({
    databaseUrl: config.databaseUrl,
    jobsEnabled: config.jobs,
    store,
    embedder,
    queue,
    clock,
    logger,
    timerStore,
    // 真实业务 workflow 定义（forget + 9 个巩固任务）；绑定后 timer 到期才有地方 start run。
    workflowDefinitions: consolidation.workflows,
    bindConsolidationWorkflow: consolidation.bindWorkflowStart,
    consolidationTimerHandler: consolidation.timerHandler,
    consolidationStatusLines: consolidation.statusLines,
    projectionNotifier: projection.notifier,
    startupError,
  })
  handles.event = eventRuntime

  // 加载期只发起、不等待初始化；失败由下一次真实调用重试。
  let routeHandle: ReturnType<typeof createTransferRoutes> | undefined
  const schema = createSchemaMonitor(store.db, () => routeHandle?.notify?.('database'))
  const migration = createMigrationRuntime(ctx, {
    db: store.db, logger, enabled: config.jobs,
    ready: async () => startupRef.current?.isReady === true && !startupRef.current.isClosed,
    watching: () => routeHandle?.watching === true,
    notify: change => routeHandle?.notify?.(change),
  })
  const boot = createBoot({
    config,
    logger,
    clock,
    lifecycle: managedDb,
    store,
    databaseStatus: schema.observe,
    upgradeActivity: createUpgradeActivity(ctx),
    embedder,
    queue,
    maintenance,
    updateService,
    dynamicService,
    projection,
    eventRuntime,
    consolidation,
    onReady: migration.request,
    onDatabaseChange: schema.onChange,
  })
  startupRef.current = boot.startup
  try {
    ctx.inject?.(['workspaceRegistry'], () => {
      migration.workspaceChanged()
      return migration.workspaceChanged
    })
    if (config.jobs) ctx.inject?.(['agents'], () => {
      migration.agentChanged()
      migration.request()
      return migration.agentChanged
    })
  } catch (error) {
    logger.debug('等待区可选宿主服务未立即就绪', error)
  }

  const statusDeps: StatusDeps = {
    config,
    supervisor,
    store,
    embedder,
    queue,
    startup: boot.startup,
    databaseStatus: schema.observe,
    upgradeStatus: boot.upgradeStatus,
    runtimePermissions: boot.runtimePermissions,
    migrationStatus: migration.status,
    managedDb,
    projectionStatusLines: () => projection.statusLines(),
    runtimeStatusLines: () => eventRuntime.runtimeStatusLines(),
    listenStatusLines: () => eventRuntime.listenStatusLines(),
    promptSurface: () => ({
      protocol: protocol.available,
      checkpoint: checkpointSink.available,
      injection: promptSink.available,
      reasons: [
        ...(protocol.reason === undefined ? [] : [`protocol: ${protocol.reason}`]),
        ...(checkpointSink.reason === undefined ? [] : [`checkpoint: ${checkpointSink.reason}`]),
        ...(promptSink.reason === undefined ? [] : [`injection: ${promptSink.reason}`]),
      ],
    }),
  }
  // 只在 `omb_status` 被真实调用时探测；不在加载期跑状态查询。
  const status = () => createStatusTool(statusDeps)

  // 项目身份解析器是单一实例：工具、pre-step、事件捕获共用同一份缓存，
  // 不重复跑 git；解析出的身份登记到 omb.project_identity 供旧 projectKey 兼容匹配。
  const identities = createIdentityWiring({ store, logger, onRegistered: migration.request })

  const runtime = createToolRuntime({
    requireReady: () => boot.requireReady(),
    rememberService,
    updateService,
    recallService,
    store,
    clock,
    status,
    resolveContext: identities.resolveContext,
  })

  const tools = registerTools(ctx, runtime, logger)
  supervisor.recordToolRegistration(tools)
  // 4 篇功能说明走宿主 skills provider；加载期不读盘，由 provider 惰性读取。
  const skillsOff = registerSkills(ctx, logger)
  const protocol = registerMemoryProtocol(ctx, logger)
  const promptSink = createPromptSink(ctx)
  if (!promptSink.available) logger.warn(`提示注入未接线：${promptSink.reason ?? '未知原因'}`)
  // 检查点单独一条 context，紧跟在 T0 后；T0 的数据头不能承载行为要求。
  const checkpointSink = createPromptSink(ctx, {
    name: 'omb-v7:memory-checkpoint',
    orderOffset: 6,
    required: true,
  })
  if (!checkpointSink.available) logger.warn(`记忆检查点未接线：${checkpointSink.reason ?? '未知原因'}`)

  const hooks = createHostHooks({
    ctx,
    supervisor,
    logger,
    config,
    store,
    ...(config.jobs ? { queue } : {}),
    engine,
    promptSink,
    checkpointSink,
    session,
    memoryReady: boot.memoryReady,
    boards: () => projection.residentBoardsOptions(),
    resolveContext: identities.resolveContext,
    resolveIdentity: identities.resolveIdentity,
  })
  // 插件页导出/导入：webServer 是可选宿主面，等它就绪后再注册精确路由；
  // 没有 Web 宿主时保持不可用，不影响 headless/desktop 的 OMB 功能。
  let routesDisposed = false
  const draining = new Set<Promise<void>>()
  const retireRoutes = (): void => {
    routeHandle?.dispose()
    const pending = routeHandle?.drain?.()
    routeHandle = undefined
    if (pending !== undefined) {
      draining.add(pending)
      void pending.then(() => draining.delete(pending), () => draining.delete(pending))
    }
  }
  const transferRoutes = {
    dispose: () => { routesDisposed = true; retireRoutes() },
    drain: async () => { await Promise.allSettled(draining) },
  }
  const installRoutes = (scope: HostContextLike): (() => void) | undefined => {
    if (routesDisposed) return
    retireRoutes()
    const handle = createTransferRoutes(scope, {
      db: store.db, logger, ready: async () => await boot.requireReady() === undefined, databaseStatus: schema.read,
      upgradeStatus: boot.upgradeStatus, runtimePermissions: boot.runtimePermissions, targets: migration.targets,
      targetsSignature: migration.targetsSignature, requestAssignment: migration.request, activity: migration.status,
    })
    routeHandle = handle
    if (routesDisposed) retireRoutes()
    return () => { if (routeHandle === handle) retireRoutes() }
  }
  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['webServer'], installRoutes) } catch (error) { logger.warn('迁移路由注入失败', error) }
  } else {
    installRoutes(ctx)
  }
  // 注册期事实落一条摘要日志：工具数/钩子数 + 未接线原因（audit R01）。
  supervisor.logWiringSummary()

  return createDisposer({
    logger,
    tools,
    capture: hooks.capture,
    skillsOff,
    protocolOff: protocol.dispose,
    promptSink,
    checkpointSink,
    hooks: hooks.offs,
    session,
    boot,
    eventRuntime,
    projection,
    queue,
    embedder,
    store,
    managedDb,
    transferRoutes,
    migration,
  })
}
