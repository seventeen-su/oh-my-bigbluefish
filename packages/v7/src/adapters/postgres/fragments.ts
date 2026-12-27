import { tokenize } from '../../domain/text.js'
import { MAX_EVIDENCE_CODEPOINTS } from '../../ports/search.js'
import type { PostgresDb } from './db.js'

interface Fragment { start_at: number; span: number; terms: string }

/** 与 SQL substring 一样按 Unicode 码点寻址。优先完整段落、其次句子，交叠覆盖跨边界锚点。 */
export function splitEvidence(body: string): Fragment[] {
  const chars = Array.from(body)
  if (chars.length <= 180) return []
  const rows: Fragment[] = []
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + MAX_EVIDENCE_CODEPOINTS, chars.length)
    if (end < chars.length) {
      let sentence = 0
      for (let i = end - 1; i >= start + 191; i--) {
        const char = chars[i] as string
        if (char === '\n') { sentence = i + 1; break }
        if (!sentence && /[。！？!?；;]/u.test(char)) sentence = i + 1
      }
      end = sentence || end
    }
    const text = chars.slice(start, end).join('')
    // 实体索引已覆盖单字。片段层保留完整词及相邻双字，避免热单字污染候选窗。
    const terms = tokenize(text, 640).filter(word => word.length > 1 && word.length <= 96).join(' ')
    rows.push({ start_at: start, span: end - start, terms })
    if (end === chars.length) break
    start = end - 80
  }
  return rows
}

/** 锁定原件的事务才可消费标记。只派生静态正文；动态缓存或未变的重投影没有标记。 */
export async function projectBody(client: { query(text: string, params: unknown[]): Promise<unknown> }, id: string, body: unknown): Promise<void> {
  if (typeof body !== 'string' || body.length <= 180) return
  const rows = splitEvidence(body)
  if (!rows.length) return
  await client.query(`with claimed as (
      delete from omb.fragment_pending p using omb.attribute a
      where p.entity_id = $1 and a.entity_id = p.entity_id and a.name = 'body'
        and a.value_kind = 'static' and a.value = to_jsonb($2::text) returning p.entity_id
    ) insert into omb.recall_fragment (entity_id, start_at, span, terms)
      select c.entity_id, f.start_at, f.span, to_tsvector('simple', f.terms)
      from claimed c cross join jsonb_to_recordset($3::jsonb) as f(start_at int, span int, terms text)`,
  [id, body, JSON.stringify(rows)])
}

/** 旧库按短事务续建；写入者始终先锁 entity，不在持有 pending 行锁时反向等待。 */
export async function backfillFragments(db: PostgresDb, batch = 8): Promise<number> {
  return db.transactionWithin(2_000, async client => {
    const { rows } = await client.query<{ id: string; body: string }>(
      `select e.id, a.value #>> '{}' as body from omb.fragment_pending p
       join omb.entity e on e.id = p.entity_id
       join omb.available_entity_view v on v.entity_id = e.id
       join omb.attribute a on a.entity_id = p.entity_id and a.name = 'body'
       where a.value_kind = 'static' and jsonb_typeof(a.value) = 'string'
       order by p.entity_id limit $1 for update of e skip locked`, [Math.min(16, Math.max(1, Math.floor(batch)))])
    for (const row of rows) await projectBody(client, row.id, row.body)
    return rows.length
  })
}
