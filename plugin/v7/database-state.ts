import type { PostgresDb } from '../../packages/v7/src/adapters/postgres/db.js'
import { inspectDatabaseSchema } from '../../packages/v7/src/adapters/postgres/migrate.js'

export interface DatabaseStatus {
  readonly state: 'ready' | 'pending' | 'conflict' | 'unavailable'
  readonly pending: readonly string[]
  /** 仅宿主调度使用；Web 不用它作为授权。 */
  readonly initialized?: boolean
  readonly orderedPrefix?: boolean
  readonly reason?: string
}

/** 对外诊断不回显 PostgreSQL 的自由文本、连接信息或字段值。 */
export function databaseErrorCode(error: unknown): string {
  const code: unknown = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  return typeof code === 'string' && /^(?:[A-Z0-9]{5}|E[A-Z_]{2,23})$/u.test(code) ? `（${code}）` : ''
}

/** 启动、工具诊断和页面同查实际运行连接。仅共享 in-flight，不缓存上一次结果。 */
export function createDatabaseProbe(db: PostgresDb): () => Promise<DatabaseStatus> {
  let running: Promise<DatabaseStatus> | undefined
  async function inspect(): Promise<DatabaseStatus> {
    try {
      return await inspectDatabaseSchema(db)
    } catch (error) {
      const code = databaseErrorCode(error)
      if (code === '（42501）') {
        return { state: 'conflict', pending: [], reason: '运行角色无权核验 OMB 结构或迁移账本；请检查权限' }
      }
      if (code === '（42P01）' || code === '（42703）' || code === '（42809）') {
        return { state: 'conflict', pending: [], reason: 'OMB 结构或迁移账本不符合预期；请用迁移角色核对' }
      }
      return { state: 'unavailable', pending: [], reason: `无法连接或读取 OMB 数据库${code}；请检查运行连接和数据库服务` }
    }
  }
  return () => {
    running ??= inspect().finally(() => { running = undefined })
    return running
  }
}

export function databaseReadinessMessage(status: DatabaseStatus): string {
  if (status.state === 'pending') {
    const names = status.pending.slice(0, 6).join('、')
    const more = status.pending.length > 6 ? `等 ${status.pending.length} 项` : ''
    return `OMB 数据库待迁移：${names}${more}。插件包已加载，不代表数据库已升级；请备份，使用迁移角色运行 scripts/v7-db-setup.mjs --check 核对后再升级`
  }
  return status.reason ?? (status.state === 'conflict' ? 'OMB 数据库迁移历史或结构不一致；请先核对，勿重跑迁移' : 'OMB 数据库尚未就绪')
}
