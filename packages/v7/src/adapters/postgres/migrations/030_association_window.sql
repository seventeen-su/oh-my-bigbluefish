-- 先截取有会话的检索回执，再从既有 (trace_id, entity_id) 主键取有限行；窗口不扫描历史命中。
create index if not exists adoption_receipt_association_window
  on omb.adoption_receipt (created_at desc, trace_id desc)
  where injected and kind in ('t1', 't2') and session_id is not null and btrim(session_id) <> '';

-- 人工取消和审计回滚会软归档链接，现有 active partial index 看不到这类否决。
create index if not exists link_co_recalled_history
  on omb.link (from_id, to_id) where relation = 'co_recalled';
