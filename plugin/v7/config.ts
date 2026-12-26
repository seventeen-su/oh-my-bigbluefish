/**
 * 插件配置解析：从宿主传入的 `rawConfig` 读字段、给默认值、收集问题。
 *
 * 纯函数：不读环境变量以外的外部状态（环境变量只在缺省时兜底，与旧实现一致），
 * 不做 IO、不持有状态；`apply` 只消费结果，问题以 `problems` 返回给组合根记日志。
 *
 * 时区是例外中的显式项：检索的「今天/昨天/前天」按日历日算，必须知道用哪个 IANA 时区。
 * 解析顺序是 `timezone` 配置 > 宿主时区（`Intl` 解析出的系统时区）> `UTC`，
 * 结果作为显式参数传给 `createRetrievalConfig`，检索模块自己绝不读本地时区。
 */
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '../../packages/v7/src/retrieval/timezone.js'

export interface V7Config {
  readonly databaseUrl: string
  readonly adminDatabaseUrl?: string
  readonly embeddingModelDir?: string
  readonly residentBudget: number
  /**
   * 记录会话冷却轮数（y）：刚被 `omb_remember` / `omb_update` 写入的实体在同一会话
   * 内 y 轮不参与自动召回；其他会话（含子代理会话）不受影响。0 表示关闭。
   *
   * 配置字段优先，其次环境变量 `OMB_RECALL_COOLDOWN_TURNS`，默认 3。
   * 冷却窗口由 021 `omb.recall_cooldown` 的 recorded_turn 计算，没有共享计数器。
   */
  readonly recallCooldownTurns: number
  readonly jobs: boolean
  readonly autoMigrate: boolean
  /** 默认自主升级可验证的旧库；显式关闭仍生效。不建库，也不使用运行角色执行迁移。 */
  readonly autoUpgrade?: boolean
  /** 只从宿主环境读取，不作为浏览器或工具配置项。 */
  readonly installDatabaseUrl?: string
  /**
   * 是否继续维护 `preference_board` 兼容读模型。生产默认 false：
   * 画像/偏好由 store 直读，继续投影只会产生写放大；只有旧兼容读取器才需要打开。
   */
  readonly legacyPreferenceBoard: boolean
  readonly managePostgres: boolean
  readonly postgresBinDir?: string
  readonly postgresDataDir?: string
  readonly postgresLogPath?: string
  readonly adoptExisting: boolean
  /** 检索日历日时区（IANA）：配置显式值，缺省取宿主时区，再缺省 `UTC`。 */
  readonly timeZone: string
  /** 空数组表示 url 动态值保持关闭；配置后仍需 allowlist + 私网/环回排除。 */
  readonly urlAllowlist: readonly string[]
  readonly urlAllowPrivateAddresses: boolean
  readonly urlTimeoutMs: number
  readonly urlMaxBytes: number
}

export interface ParsedV7Config {
  readonly config: V7Config
  readonly problems: readonly string[]
  /** 无可用的运行连接时，宿主拒绝加载而不是构造默认连接池。 */
  readonly databaseProblem?: string
}

/**
 * 数据库连接必须显式配置。此前内置 `postgres://omb:omb@127.0.0.1:5432/omb`
 * 会让公开安装的用户在未配置时静默连到公开口令；现在缺配置直接报问题，
 * 不构造任何数据库连接。
 */
function databaseUrlProblem(connectionString: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(connectionString)
  } catch {
    return 'databaseUrl 不是合法的 URL'
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return 'databaseUrl 必须是 postgres:// 或 postgresql:// 连接串'
  }
  if (parsed.pathname.replace(/^\//, '').trim().length === 0) {
    return 'databaseUrl 缺少数据库名'
  }
  try {
    const params = Object.fromEntries(parsed.searchParams)
    const host = (params['host'] || decodeURIComponent(parsed.hostname)).replace(/^\[|\]$/g, '').toLowerCase()
    const user = params['user'] || decodeURIComponent(parsed.username)
    const password = params['password'] || decodeURIComponent(parsed.password)
    if (host.trim().length === 0) return 'databaseUrl 缺少数据库地址'
    decodeURI(parsed.pathname)
    const local = host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.startsWith('/')
    if (!local && user === 'omb' && password === 'omb') {
      return '非 loopback 数据库禁止使用公开的 omb:omb 默认凭据'
    }
  } catch {
    return 'databaseUrl 含非法 URL 编码'
  }
  return undefined
}

/** 记录会话冷却默认轮数；与 021 的窗口语义配套（turn 1 写入 → turn 4 解冻）。 */
export const DEFAULT_RECALL_COOLDOWN_TURNS = 3

/**
 * 记录会话冷却轮数的环境变量兜底：`OMB_RECALL_COOLDOWN_TURNS`（0-20）。
 * 非法值记 problem 并回落到默认 3，不悄悄关闭冷却；配置字段优先于环境变量。
 */
function recallCooldownTurnsFromEnv(problems: string[]): number {
  const raw = process.env.OMB_RECALL_COOLDOWN_TURNS
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_RECALL_COOLDOWN_TURNS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 20) {
    problems.push('OMB_RECALL_COOLDOWN_TURNS 必须是 0-20 的整数')
    return DEFAULT_RECALL_COOLDOWN_TURNS
  }
  return value
}

/** 宿主时区探测：只在组合根做一次，解析失败回落到显式 UTC。 */
export function detectHostTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return zone !== undefined && isValidTimeZone(zone) ? zone : DEFAULT_TIME_ZONE
  } catch {
    return DEFAULT_TIME_ZONE
  }
}

export function parseConfig(raw: unknown): ParsedV7Config {
  const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const problems: string[] = []
  const stringValue = (key: string): string | undefined => {
    const value = record[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.trim().length === 0) {
      problems.push(`${key} 必须是非空字符串`)
      return undefined
    }
    return value
  }
  const boolValue = (key: string, fallback: boolean): boolean => {
    const value = record[key]
    if (value === undefined) return fallback
    if (typeof value !== 'boolean') {
      problems.push(`${key} 必须是 boolean`)
      return fallback
    }
    return value
  }
  const boolEnv = (key: string, fallback: boolean): boolean => {
    const raw = process.env[key]
    if (raw === undefined || raw.trim().length === 0) return fallback
    if (raw === '1' || raw === 'true') return true
    if (raw === '0' || raw === 'false') return false
    problems.push(`${key} 必须是 0/1、true/false`)
    return fallback
  }
  const numberValue = (key: string, fallback: number, min: number, max: number): number => {
    const value = record[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      problems.push(`${key} 必须在 ${min}-${max} 之间`)
      return fallback
    }
    return Math.floor(value)
  }
  const stringArrayValue = (key: string): readonly string[] => {
    const value = record[key]
    if (value === undefined) return []
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim().length > 0)) {
      problems.push(`${key} 必须是非空字符串数组`)
      return []
    }
    return value
  }
  // 提供了显式设置但填错时，不悄悄切到环境变量中的另一个库。
  const databaseUrl = (Object.hasOwn(record, 'databaseUrl')
    ? stringValue('databaseUrl') ?? '' : process.env.OMB_DATABASE_URL ?? '').trim()
  const adminDatabaseUrl = stringValue('adminDatabaseUrl') ?? process.env.OMB_ADMIN_DATABASE_URL
  const databaseProblem = databaseUrl.length === 0
    ? 'databaseUrl 未配置：请设置 databaseUrl 或 OMB_DATABASE_URL；不再提供默认连接'
    : databaseUrlProblem(databaseUrl)
  if (databaseProblem !== undefined) problems.push(databaseProblem)
  // 缺省启用；保留显式关闭。已提供但无效的选项不应用新的缺省值。
  const autoUpgrade = Object.hasOwn(record, 'autoUpgrade') ? boolValue('autoUpgrade', false)
    : process.env.OMB_AUTO_UPGRADE === undefined || boolEnv('OMB_AUTO_UPGRADE', false)
  const installDatabaseUrl = autoUpgrade ? process.env.OMB_INSTALL_DATABASE_URL?.trim() || undefined : undefined
  const embeddingModelDir = stringValue('embeddingModelDir') ?? process.env.OMB_EMBEDDING_MODEL
  const managePostgres = boolValue('managePostgres', false)
  const postgresBinDir = stringValue('postgresBinDir') ?? process.env.OMB_PG_BIN_DIR
  const postgresDataDir = stringValue('postgresDataDir') ?? process.env.OMB_PG_DATA_DIR
  const postgresLogPath = stringValue('postgresLogPath') ?? process.env.OMB_PG_LOG_PATH
  const hostTimeZone = detectHostTimeZone()
  const configuredTimeZone = stringValue('timezone')
  let timeZone = hostTimeZone
  if (configuredTimeZone !== undefined) {
    if (isValidTimeZone(configuredTimeZone)) timeZone = configuredTimeZone
    else problems.push(`timezone 必须是可解析的 IANA 名称（如 Asia/Shanghai），已回落到宿主时区 ${hostTimeZone}`)
  }
  if (managePostgres && (postgresBinDir === undefined || postgresDataDir === undefined)) {
    problems.push('managePostgres=true 时必须同时配置 postgresBinDir 和 postgresDataDir')
  }
  return {
    config: {
      databaseUrl,
      ...(adminDatabaseUrl !== undefined ? { adminDatabaseUrl } : {}),
      ...(installDatabaseUrl !== undefined ? { installDatabaseUrl } : {}),
      ...(embeddingModelDir !== undefined ? { embeddingModelDir } : {}),
      ...(postgresBinDir !== undefined ? { postgresBinDir } : {}),
      ...(postgresDataDir !== undefined ? { postgresDataDir } : {}),
      ...(postgresLogPath !== undefined ? { postgresLogPath } : {}),
      residentBudget: numberValue('residentBudget', 600, 100, 2000),
      recallCooldownTurns: numberValue(
        'recallCooldownTurns',
        recallCooldownTurnsFromEnv(problems),
        0,
        20,
      ),
      jobs: boolValue('jobs', true),
      // 公开安装默认不初始化数据库；首次安装由维护者执行 v7:db:setup，或在明确信任的
      // 开发库显式设 autoMigrate=true。
      autoMigrate: boolValue('autoMigrate', false),
      autoUpgrade,
      legacyPreferenceBoard: boolValue(
        'legacyPreferenceBoard',
        boolEnv('OMB_LEGACY_PREFERENCE_BOARD', false),
      ),
      managePostgres,
      adoptExisting: boolValue('adoptExisting', false),
      timeZone,
      urlAllowlist: stringArrayValue('urlAllowlist'),
      urlAllowPrivateAddresses: boolValue('urlAllowPrivateAddresses', false),
      urlTimeoutMs: numberValue('urlTimeoutMs', 5_000, 250, 60_000),
      urlMaxBytes: numberValue('urlMaxBytes', 256 * 1024, 1024, 4 * 1024 * 1024),
    },
    problems,
    ...(databaseProblem === undefined ? {} : { databaseProblem }),
  }
}
