import type { QueryResult, QueryResultRow } from 'pg'

/**
 * outbox 唤醒信号的独立小模块。
 *
 * 单独成文件是为了打断 `writer-audit.ts` 与 `outbox.ts` 的循环依赖：
 * writer-audit 在业务事件/审计写入后需要 `notifyOutbox`，而 outbox 的人工重放审计
 * 需要 writer-audit 的 `insertAudit`（hash chain）。把 NOTIFY 原语放在两者都能依赖的
 * 底层模块，避免 ESM 运行时出现半初始化模块。
 */

/** 提交后由 writer/append 发出的低延迟提示；它只是唤醒信号，不承载队列语义。 */
export const OUTBOX_NOTIFY_CHANNEL = 'omb_outbox'

/** 适配器内部的最小执行器：Pool、PoolClient 与 PostgresDb 都满足。 */
export interface OutboxQueryExecutor {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>
}

/**
 * 在给定执行器（通常是 writer 的事务客户端）上发 NOTIFY。
 * 事务提交时 PostgreSQL 才投递；回滚则提示消失。
 */
export async function notifyOutbox(executor: OutboxQueryExecutor, eventId?: number): Promise<void> {
  await executor.query('select pg_notify($1, $2)', [
    OUTBOX_NOTIFY_CHANNEL,
    eventId === undefined ? '' : String(eventId),
  ])
}
