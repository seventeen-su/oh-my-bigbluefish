-- 021_recall_cooldown.sql
--
-- 记录会话内的短期召回冷却：刚被 `omb_remember` / `omb_update` 写进当前会话的实体，
-- 在**同一个 sessionId** 的 y 轮内不再参与自动召回。
--
-- 语义：
--   - 主键 (entity_id, session_id)：同一会话重复记录只保留一行；重复 remember/update
--     用最新 recorded_turn 刷新窗口（upsert），不会产生重复冷却行；
--   - recorded_turn 是写入发生时的宿主轮次。冷却查询条件为
--     `recorded_turn > turn - turns and recorded_turn <= turn`：
--     y=3 时 turn 1 写入 → turn 1/2/3 冷却，turn 4 解冻；
--   - **不建共享计数器**：窗口只由写入时的 recorded_turn 与查询时的 turn 决定；
--   - 不同会话（含子代理会话与母会话）的行互相独立，只能命中自己的 session_id；
--   - 记录时 turn 缺失的调用方**不写行**（见 ports/store.ts 与 plugin/v7/tool-runtime.ts），
--     绝不把缺失 turn 伪造成 0 造成永不过期；
--   - compaction 由组合根调用 `clearSessionCooldown` 删除该会话全部行，立即解冻。
--
-- 索引：
--   - 主键 (entity_id, session_id) 服务按实体+会话 upsert；
--   - (session_id, recorded_turn) 服务冷却查询（只扫一个会话的窗口）。
--
-- 外键到 entity：实体被物理删除时冷却行随级联消失；归档不删除实体，不影响冷却。
create table if not exists omb.recall_cooldown (
  entity_id text not null references omb.entity(id) on delete cascade,
  session_id text not null,
  recorded_turn integer not null check (recorded_turn >= 0),
  recorded_at timestamptz not null default now(),
  primary key (entity_id, session_id)
);

create index if not exists recall_cooldown_session_turn
  on omb.recall_cooldown (session_id, recorded_turn);
