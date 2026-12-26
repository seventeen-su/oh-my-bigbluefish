/**
 * `omb_status` 的实现：每个读数都来自一次真实探测，不读缓存、不伪报健康。
 *
 * 先用运行角色只读核验迁移账本和必要对象，结构未就绪时不读业务表；
 * 数据库恢复时触发被跳过的初始化。投影、LISTEN、宿主面与任务健康分别报告。
 */
import type { PgBossQueue } from '../../packages/v7/src/adapters/pg-boss/index.js'
import type { PostgresStore } from '../../packages/v7/src/adapters/postgres/store.js'
import type { ManagedPostgresStatus } from '../../packages/v7/src/adapters/postgres/managed.js'
import type { OnnxEmbedder } from '../../packages/v7/src/adapters/embedding/index.js'
import type { JobFinalFailureSummary } from '../../packages/v7/src/ports/jobs.js'
import { describeJobHealth } from '../../packages/v7/src/adapters/pg-boss/index.js'
import { ok, type Result } from '../../packages/v7/src/domain/errors.js'
import type { LazyInitializer } from './startup.js'
import type { V7Config } from './config.js'
import type { Supervisor } from './supervisor.js'
import { lastTeardown } from './teardown.js'
import { messageOf } from './messages.js'
import { runtimeUnknownLines } from './event-runtime.js'
import type { CheckpointStats } from '../../packages/v7/src/ports/checkpoints.js'
import { waitingCount } from '../../packages/v7/src/transfer/waiting.js'
import { databaseReadinessMessage, type DatabaseStatus } from './database-state.js'
import type { BootHandle } from './boot.js'
import type { UpgradeStatus } from './upgrade-runtime.js'

export interface StatusDeps {
  readonly config: V7Config
  readonly supervisor: Supervisor
  readonly store: PostgresStore
  readonly embedder: OnnxEmbedder
  readonly queue: PgBossQueue
  readonly startup: LazyInitializer
  readonly databaseStatus: () => Promise<DatabaseStatus>
  readonly upgradeStatus: () => UpgradeStatus
  readonly runtimePermissions: BootHandle['runtimePermissions']
  readonly migrationStatus?: () => 'idle' | 'busy' | 'unavailable' | 'disabled'
  /** 受管 PostgreSQL 句柄；undefined = 配置未启用 managePostgres。 */
  readonly managedDb?: { status(): Promise<ManagedPostgresStatus> } | undefined
  readonly projectionStatusLines: () => Promise<string[]>
  readonly runtimeStatusLines: () => Promise<string[]>
  readonly listenStatusLines: () => string[]
  /** 主动记忆两条提示通道是否真的接上；不把“代码存在”当成“模型看得到”。 */
  readonly promptSurface: () => {
    readonly protocol: boolean
    readonly checkpoint: boolean
    /** T0 常驻注入；它与检查点走不同的 context，任一失败都必须可见。 */
    readonly injection: boolean
    readonly reasons: readonly string[]
  }
}

/** 一行内的自由文本统一压成单行并限长，避免 status 被异常消息撑爆。 */
function oneLine(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length <= 240 ? text : `${text.slice(0, 239)}…`
}

/**
 * 受管 PostgreSQL 的观测读数。
 *
 * `managedDb` 是**真实 `pg_ctl status` 探测**（每次 status 调用一次，不轮询）：
 * - `running/stopped/unknown` 回答“数据库现在到底在不在”；
 * - `managedDbState` 是本进程状态机状态（含 starting/stopping）；
 * - `managedDbOwner` 区分本插件负责的实例与外部实例，避免把“没停外部库”误报成失败。
 */
export async function formatManagedDbLines(dep: StatusDeps['managedDb']): Promise<string[]> {
  if (dep === undefined) return ['managedDb=disabled', 'managedDbOwner=none']
  try {
    const status = await dep.status()
    const owner = status.managed ? 'self' : status.probe === 'running' ? 'external' : 'none'
    return [
      `managedDb=${status.probe}`,
      `managedDbState=${status.state}`,
      `managedDbOwner=${owner}`,
      `managedDbRefs=${status.refs}`,
      ...(status.lastError === undefined ? [] : [`managedDbError=${oneLine(status.lastError)}`]),
    ]
  } catch (error) {
    return ['managedDb=unknown', `managedDbReason=${oneLine(messageOf(error))}`]
  }
}

/**
 * 上一代插件卸载的结果。
 *
 * 组件/总开关关闭后 `omb_status` 不可调用；重新开启时这里能回答“上一代有没有
 * 真的停完”（尤其 DB 是否 stopped、是否有超时/失败步骤），而不是只报当前健康。
 */
export function formatPreviousTeardownLines(): string[] {
  const last = lastTeardown()
  if (last === undefined) return ['previousTeardown=none']
  const degraded = last.timedOut.length > 0 || last.failed.length > 0
  return [
    `previousTeardown=${degraded ? 'degraded' : 'ok'}`,
    `previousTeardownAt=${last.at}`,
    `previousTeardownManagedDb=${last.managedDbAfter}`,
    `previousTeardownSteps=completed:${last.completed.length} timedOut:${last.timedOut.length} failed:${last.failed.length}`,
    ...(last.timedOut.length === 0 ? [] : [`previousTeardownTimedOut=${last.timedOut.join(',')}`]),
    ...(last.failed.length === 0 ? [] : [`previousTeardownFailed=${last.failed.map(item => `${item.name}:${oneLine(item.reason)}`).join('; ')}`]),
  ]
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

/**
 * 检查点转化率读数：按 item_class/kind/source 分行，不把不同来源混成一个平均数。
 * 事件查询失败时显式 unknown，不伪报 0。
 */
export async function formatCheckpointLines(
  store: Pick<PostgresStore, 'checkpointStats'>,
): Promise<string[]> {
  let stats: CheckpointStats
  try {
    stats = await store.checkpointStats()
  } catch (error) {
    return ['checkpoint=unknown', `checkpointReason=${oneLine(messageOf(error))}`]
  }
  const lines: string[] = []
  let fallback = 0
  for (const row of stats.rows) {
    const written = row.writtenSameTurn + row.writtenCrossTurn
    const rate = row.detected <= 0 ? 0 : written / row.detected
    fallback += row.fallback
    lines.push(
      `checkpointKind=${row.kind} source=${row.source ?? 'unknown'} class=${row.itemClass}`
        + ` detected=${row.detected} shown=${row.shown} writtenSameTurn=${row.writtenSameTurn}`
        + ` writtenCrossTurn=${row.writtenCrossTurn} expired=${row.expired} fallback=${row.fallback}`
        + ` conversion=${percent(rate)}`,
    )
  }
  for (const row of stats.forced) {
    lines.push(`checkpointForced=${row.kind} handled=${row.handled} expired=${row.expired}`)
  }
  lines.push(`checkpointFallback=${fallback}`)
  lines.push(
    `checkpointTrend=${stats.trend.windowHours}h current=${percent(stats.trend.currentRate)}`
      + `(${stats.trend.currentDetected} detected) previous=${percent(stats.trend.previousRate)}`
      + `(${stats.trend.previousDetected} detected)`,
  )
  return lines
}

/** pgvector 能力读数：低版本必须看得出当前是 exact scan 还是不可用。 */
export async function formatPgvectorLines(
  store: Pick<PostgresStore, 'vectorSupport'>,
): Promise<string[]> {
  try {
    // status 是诊断入口：每次重新探测，扩展升级后不用重启进程才能看到新版本。
    const support = await store.vectorSupport(true)
    return [
      `pgvector=${support.version ?? 'missing'}`,
      `vectorMode=${support.iterativeScan ? 'iterative' : support.version === undefined ? 'disabled' : 'exact'}`,
      ...(support.reason === undefined ? [] : [`vectorReason=${oneLine(support.reason)}`]),
    ]
  } catch (error) {
    return ['pgvector=unknown', `vectorReason=${oneLine(messageOf(error))}`]
  }
}

export async function createStatusTool(deps: StatusDeps): Promise<Result<string>> {
  const { config, supervisor, store, embedder, queue, startup } = deps
  // 宿主面读数：每次状态调用做一次真实自检（tools.get），不轮询、不缓存成 7/7。
  const surfaceLines = supervisor.statusLines()
  // 受管 DB 与上一代卸载结果：与 DB 可用性无关，db-down 分支也要如实报。
  const managedLines = await formatManagedDbLines(deps.managedDb)
  const teardownLines = formatPreviousTeardownLines()
  const prompt = deps.promptSurface()
  const promptLines = prompt.protocol && prompt.checkpoint && prompt.injection
    ? ['prompt=protocol+checkpoint+t0']
    : [
        'prompt=degraded',
        ...(prompt.reasons.length === 0 ? [] : [`promptReason=${prompt.reasons.join('; ')}`]),
      ]
  const hostLines = [...surfaceLines, ...managedLines, ...teardownLines, ...promptLines]
  let schema = await deps.databaseStatus()
  const initialized = schema.state !== 'unavailable' && deps.upgradeStatus().state !== 'running'
    && await startup.ensureReady({ force: true })
  const upgrade = deps.upgradeStatus()
  if (schema.state !== 'ready' && (initialized || upgrade.state === 'applied')) {
    schema = await deps.databaseStatus()
  }
  const runtimePermissions = deps.runtimePermissions()
  const schemaLines = [
    `databaseSchema=${schema.state}`,
    `databaseRuntimePermissions=${runtimePermissions}`,
    ...(schema.pending.length === 0 ? [] : [`databasePendingMigrations=${schema.pending.join(',')}`]),
    ...(schema.reason === undefined ? [] : [`databaseSchemaReason=${oneLine(schema.reason)}`]),
    `autoUpgrade=${upgrade.state}`,
    ...(upgrade.reason === undefined ? [] : [`autoUpgradeReason=${oneLine(upgrade.reason)}`]),
  ]
  if (schema.state !== 'ready' || runtimePermissions !== 'ready') {
    const dbReason = schema.state === 'unavailable' ? 'db-down' : schema.state === 'ready' ? 'database-runtime-permissions' : `database-schema-${schema.state}`
    const reason = schema.state === 'ready' ? startup.error ?? '正在复核运行角色权限'
      : schema.state === 'pending' ? upgrade.reason ?? databaseReadinessMessage(schema) : databaseReadinessMessage(schema)
    return ok([
      `db=${schema.state === 'unavailable' ? 'down' : 'ok'}`,
      ...schemaLines,
      'startup=degraded',
      `reason=${reason}`,
      'projection=unknown',
      `projectionReason=${dbReason}`,
      'checkpoint=unknown',
      `checkpointReason=${dbReason}`,
      'pgvector=unknown',
      `vectorReason=${dbReason}`,
      ...runtimeUnknownLines(config.jobs, dbReason),
      ...deps.listenStatusLines(),
      ...describeJobHealth({
        enabled: config.jobs,
        initialized: false,
        failures: queue.handlerFailures(),
        ...(config.jobs ? { finalFailureError: dbReason } : {}),
      }),
      ...hostLines,
    ].join('\n'))
  }
  let finalFailureHealth: {
    finalFailures?: JobFinalFailureSummary
    finalFailureError?: string
  } = {}
  if (config.jobs) {
    try {
      finalFailureHealth = { finalFailures: await queue.finalFailures(5) }
    } catch (error) {
      finalFailureHealth = { finalFailureError: messageOf(error) }
    }
  }
  try {
    const counts = await store.db.query<{ kind: string; count: string }>(
      `select kind, count(*)::text as count from omb.entity where archived_at is null group by kind order by kind`,
    )
    const archived = await store.db.query<{ count: string }>('select count(*)::text as count from omb.entity where archived_at is not null')
    const meta = await store.db.query<{ key: string; value: Record<string, unknown> }>(
      'select key, value from omb.meta order by key',
    )
    const embeddingAvailable = await embedder.available().catch(() => false)
    const embeddingReason = embedder.unavailableReason()
    const migration = deps.migrationStatus?.()
    const countsWaiting = migration === undefined ? undefined : await waitingCount(store.db).catch(() => undefined)
    const lines = [
      'db=ok',
      ...schemaLines,
      ...(migration === undefined ? [] : [`migrationWaiting=${countsWaiting ?? 'unknown'}`, `migrationHostActivity=${migration}`]),
      `entities=${counts.rows.map(row => `${row.kind}:${row.count}`).join(', ') || 'none'}`,
      `archived=${archived.rows[0]?.count ?? '0'}`,
      `embedding=${embeddingAvailable ? embedder.model : 'unavailable'}`,
      ...(embeddingReason === undefined ? [] : [`embeddingReason=${embeddingReason}`]),
      ...(await formatPgvectorLines(store)),
      ...(await formatCheckpointLines(store)),
      `meta=${meta.rows.map(row => `${row.key}:${JSON.stringify(row.value)}`).join(',') || 'none'}`,
      ...describeJobHealth({
        enabled: config.jobs,
        initialized,
        failures: queue.handlerFailures(),
        ...finalFailureHealth,
      }),
      ...(await deps.projectionStatusLines()),
      ...(await deps.runtimeStatusLines()),
      // LISTEN 断连不再静默：connected/reconnects 是运维判断“要不要重启”的第一手读数。
      ...deps.listenStatusLines(),
      ...hostLines,
    ]
    if (!initialized && startup.error !== undefined) {
      lines.push(`startup=degraded`, `reason=${startup.error}`)
    }
    return ok(lines.join('\n'))
  } catch (error) {
    return ok([
      'db=error',
      ...schemaLines,
      `reason=${messageOf(error)}`,
      'projection=unknown',
      'projectionReason=status-query-failed',
      ...runtimeUnknownLines(config.jobs, 'status-query-failed'),
      ...deps.listenStatusLines(),
      ...describeJobHealth({
        enabled: config.jobs,
        initialized,
        failures: queue.handlerFailures(),
        ...finalFailureHealth,
      }),
      ...hostLines,
    ].join('\n'))
  }
}
