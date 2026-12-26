-- 热词覆盖上界相同的记录只需沿稳定顺序取前 k 项。其余查询继续使用全文 GIN。
create index if not exists entity_view_recall_frontier
  on omb.entity_view (updated_at desc, entity_id asc)
  where is_current and archived_at is null;
