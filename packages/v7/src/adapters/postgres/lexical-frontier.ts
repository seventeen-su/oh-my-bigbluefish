import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'

interface Frequency { readonly digest: string; readonly frequency: number; readonly population: number }

/**
 * 每个 store 只暂存高频词统计摘要，不保存查询、实体、项目或命中；无定时器。
 * 估计过时只影响选路，能否剪枝必须在读取候选的同一快照中证明。
 */
export class LexicalStatistics {
  private hints = new Map<string, Frequency>()
  private expires = 0

  /** undefined 表示需要刷新，空数组直接走完整 OR。 */
  select(terms: readonly string[], size: number): string[] | undefined {
    if (!terms.every(term => /^[\p{L}\p{N}]+$/u.test(term))) return []
    if (performance.now() >= this.expires) return undefined
    if (!this.hints.size) return []
    const candidates: { term: string; hint: Frequency }[] = []
    for (const term of terms) {
      const hint = this.hints.get(createHash('sha256').update(term).digest('hex'))
      if (hint && hint.population * hint.frequency >= size * 8) candidates.push({ term, hint })
    }
    candidates.sort((a, b) => b.hint.frequency - a.hint.frequency)
    // 并集界给出热词交集的估计下界 N·max(0, 1−Σ(1−f))，不假设各词独立。
    let fraction = 1
    const common: string[] = []
    for (const { term, hint } of candidates) {
      fraction -= 1 - hint.frequency
      if (fraction * hint.population < size) break
      common.push(term)
    }
    return common
  }

  async refresh(client: PoolClient): Promise<void> {
    const { rows } = await client.query<Frequency>(
      `select encode(sha256(convert_to(term, 'UTF8')), 'hex') as digest, frequency, c.reltuples as population
       from pg_catalog.pg_stats s join pg_catalog.pg_class c on c.oid = 'omb.entity_view'::regclass,
         unnest(s.most_common_elems::text::text[], s.most_common_elem_freqs) x(term, frequency)
       where s.schemaname = 'omb' and s.tablename = 'entity_view' and s.attname = 'search_tsv'
         and not s.inherited and term is not null and frequency >= 0.1 and c.reltuples * frequency >= 1600
       order by frequency desc, term limit 512`)
    this.hints = new Map(rows.map(row => [row.digest, row]))
    this.expires = performance.now() + (rows.length ? 30_000 : 5_000)
  }
}

/** 只改变候选竞争顺序，绝对门使用未加权的 PostgreSQL 原分。所有词都走绑定参数。 */
export function frontierSql(input: {
  terms: readonly string[]; hot: readonly string[]; anchors: readonly string[]
  filter: string; params: unknown[]; size: number; limit: number; fine: 'ts_rank' | 'ts_rank_cd'
}): string {
  const { terms, hot, anchors, filter, params, size, limit, fine } = input
  const query = (text: string): string => `to_tsquery('simple', $${params.push(text)})`
  const all = query(terms.join(' | '))
  const k = `$${params.push(limit)}`
  const cap = `$${params.push(size)}`
  const anchor = anchors.length ? query(anchors.join(' | ')) : undefined
  const priority = (column: string): string => anchor ? `(${column} @@ ${anchor})` : 'false'
  const sort = 'priority desc, coarse desc, updated_at desc, entity_id asc'
  const scan = (match: string, guard = 'true'): string => `select v.entity_id, v.search_tsv, v.updated_at,
      ${priority('v.search_tsv')} as priority, ts_rank(v.search_tsv, ${all}) as coarse
    from omb.available_entity_view v where ${guard} and v.search_tsv @@ ${match} ${filter}
    order by ${sort} limit ${cap}`
  // 写投影按词去重。仅靠热词的记录最多覆盖 |H| 个不同词；若有足够全覆盖行，
  // 不再给每一条弱匹配做粗排。余词 OR 仍查全库（包含最久远的记忆），不按时间截断。
  // 数据库统计过时、作用域偏斜或热词不共现时，回退完整 OR。两个分支互斥，不重复投票。
  let window = scan(all)
  if (hot.length) {
    const residual = terms.filter(term => !hot.includes(term))
    const sparse = residual.length ? query(residual.join(' | ')) : undefined
    const covered = query(hot.join(' & '))
    const enough = `(select count(*) from plateau) = ${k}`
    window = `with plateau as materialized (
      select v.entity_id, v.search_tsv, v.updated_at, false as priority, ts_rank(v.search_tsv, ${all}) as coarse
      from omb.available_entity_view v where v.search_tsv @@ ${covered}
        ${sparse ? `and not (v.search_tsv @@ ${sparse})` : ''} ${filter}
      order by v.updated_at desc, v.entity_id asc limit ${k}
    ) select * from plateau where ${enough}
      ${sparse ? `union all (${scan(sparse, enough)})` : ''}
      union all (${scan(all, `not (${enough})`)}) order by ${sort} limit ${cap}`
  }
  const documents = `select entity_id, ${fine}(search_tsv, ${all}) as raw, priority
    from (${window}) c order by priority desc, raw desc, updated_at desc, entity_id limit ${k}`
  const words = terms.filter(word => word.length > 1)
  if (!words.length) return documents
  const passage = query(words.join(' | '))
  // 一条证据的优先权不能与另一条证据的高分拼接。普通查询只需要一次 max。
  const best = (score: string, preferred: string): string => anchor
    ? `coalesce(max(${score}) filter (where ${preferred}), max(${score}))` : `max(${score})`
  const preferred = priority('f.terms')
  return `with documents as (${documents}), passages as (
    select f.entity_id, ${best(`ts_rank(f.terms, ${passage})`, preferred)} as raw, bool_or(${preferred}) as priority
    from omb.recall_fragment f join omb.available_entity_view v on v.entity_id = f.entity_id
    where f.terms @@ ${passage} ${filter}
    group by f.entity_id order by priority desc, raw desc, f.entity_id limit ${k}
  ) select entity_id, ${best('raw', 'priority')} as raw from (
    select * from documents union all select * from passages
  ) combined group by entity_id order by bool_or(priority) desc, raw desc, entity_id limit ${k}`
}
