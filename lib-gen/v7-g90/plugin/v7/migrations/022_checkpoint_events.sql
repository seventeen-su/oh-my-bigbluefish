-- 022_checkpoint_events.sql
--
-- 主动记忆检查点的持久化与写入侧转化率：
--   1. checkpoint_session：整个会话的待办信号/强制检查点/去重状态，按 session 原子存取；
--      进程重启或插件热重载后，下一次 pre-step 先恢复再展示，不再从空账本开始。
--   2. checkpoint_event：检查点生命周期事件（检测/展示/同轮写入/跨轮写入/过期/自动兜底），
--      用于按信号类型和来源计算转化率，不参与召回。
--
-- 判定口径：
--   - written_* 只由成功的 omb_remember/omb_update 产生，且必须与信号摘录通过
--     `matchWrittenSignal` 的 token 覆盖门槛；任意写入不算“已写”。
--   - fallback 表示写入发生时该检查点从未展示过（模型自己兜底），不是失败。
--   - forced 类（compaction/task-completed/subagent-settled）单独按 handled/expired 统计。
--
-- 保留：事件表只追加；默认保留 90 天由 `omb_status`/启动清理，避免无限增长。
create table if not exists omb.checkpoint_session (
  session_id text primary key,
  revision bigint not null default 1 check (revision > 0),
  state jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists omb.checkpoint_event (
  id bigserial primary key,
  checkpoint_key text not null,
  session_id text not null,
  item_class text not null check (item_class in ('signal', 'forced')),
  kind text not null,
  source text,
  event text not null check (event in (
    'detected',
    'shown',
    'written_same_turn',
    'written_cross_turn',
    'expired',
    'fallback'
  )),
  turn integer,
  step integer,
  seq bigint,
  excerpt text,
  excerpt_hash text,
  entity_ids text[] not null default '{}',
  written_entity_id text,
  match_score real,
  created_at timestamptz not null default now()
);

create index if not exists checkpoint_event_session_created
  on omb.checkpoint_event (session_id, created_at desc);

create index if not exists checkpoint_event_kind_event
  on omb.checkpoint_event (kind, event, created_at desc);

create index if not exists checkpoint_event_key
  on omb.checkpoint_event (session_id, checkpoint_key);

-- 低版本 pgvector 不能使用 hnsw.iterative_scan（0.8 才支持）。迁移不阻断安装，
-- 但明确告警，启动/omb_status 会据此禁用向量通道而不是静默少返回。
do $$
declare
  version_text text;
begin
  select extversion into version_text from pg_extension where extname = 'vector';
  if version_text is null then
    raise warning 'OMB: pgvector 未安装，向量通道将不可用';
  elsif string_to_array(version_text, '.')::int[] < array[0, 8] then
    raise warning 'OMB: pgvector % 低于 0.8，hnsw.iterative_scan 不可用；向量通道将禁用', version_text;
  end if;
end $$;
