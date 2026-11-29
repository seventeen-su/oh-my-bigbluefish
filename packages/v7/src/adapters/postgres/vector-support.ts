/**
 * pgvector 版本能力探测。
 *
 * `set local hnsw.iterative_scan = 'relaxed_order'` 需要 pgvector >= 0.8；低版本会直接
 * 报 `unrecognized configuration parameter`，而不是少返回。这里把版本判断集中到一处：
 * - 迁移只告警，不阻断安装；
 * - 向量查询在 0.8+ 用迭代扫描；低版本退化为 exact scan（禁用索引扫描）保证结果完整；
 * - `omb_status` 显示版本与当前模式，避免“明明降级了却看不出来”。
 */

export const PGVECTOR_MIN_VERSION = '0.8.0'

export interface PgvectorSupport {
  /** `pg_extension.extversion`；未安装时 undefined。 */
  readonly version?: string
  /** true 才允许 `hnsw.iterative_scan`。 */
  readonly iterativeScan: boolean
  /** 低版本/缺失时的可读原因。 */
  readonly reason?: string
}

export interface VersionQueryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}

/** 解析 `0.8.0` / `0.8` / `0.10.2`；非法返回 undefined。 */
export function parsePgvectorVersion(raw: string | undefined): readonly number[] | undefined {
  if (raw === undefined) return undefined
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(raw.trim())
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

export function supportsIterativeScan(raw: string | undefined): boolean {
  const parsed = parsePgvectorVersion(raw)
  if (parsed === undefined) return false
  const [major = 0, minor = 0] = parsed
  return major > 0 || minor >= 8
}

/** 把探测结果转成可读能力；缺失/低版本都给出明确 reason。 */
export function describePgvector(version: string | undefined): PgvectorSupport {
  if (version === undefined || version.trim().length === 0) {
    return { iterativeScan: false, reason: 'pgvector 未安装' }
  }
  if (supportsIterativeScan(version)) return { version, iterativeScan: true }
  return {
    version,
    iterativeScan: false,
    reason: `pgvector ${version} < ${PGVECTOR_MIN_VERSION}：hnsw.iterative_scan 不可用，向量通道退化为 exact scan`,
  }
}

export async function probePgvector(db: VersionQueryable): Promise<PgvectorSupport> {
  const result = await db.query("select extversion from pg_extension where extname = 'vector'")
  const raw = result.rows[0]?.['extversion']
  return describePgvector(typeof raw === 'string' ? raw : undefined)
}
