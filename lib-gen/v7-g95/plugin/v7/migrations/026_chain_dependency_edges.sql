-- OMB 7.5.11：把思维链嵌套纳入事件驱动的依赖失效。
--
-- source chain 依赖 target member（origin=nest）；成员被 patch/archive/unarchive 时，
-- 同一写事务标记链的动态属性 stale，outbox reaction 立即触发 omb.refresh，不再等周期兜底。
-- 只新增边类型与回填，不改变 reference/link 语义。

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'omb.dynamic_dependency'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%origin%'
  loop
    execute format('alter table omb.dynamic_dependency drop constraint %I', c.conname);
  end loop;
end $$;

alter table omb.dynamic_dependency
  add constraint dynamic_dependency_origin_check
  check (origin in ('reference', 'link', 'nest'));

-- 回填已有链成员；空链没有边。只对当前有效链回填，历史/归档链等 unarchive 再重建。
insert into omb.dynamic_dependency (
  source_entity_id, source_attr_name, source_ordinal,
  target_entity_id, target_attr_name, origin, relation
)
select cm.chain_id, '', 0, cm.member_id, '', 'nest', ''
from omb.chain_member cm
join omb.entity chain on chain.id = cm.chain_id
where chain.kind = 'chain'
  and chain.archived_at is null
  and chain.lifecycle = 'active'
  and cm.chain_id <> cm.member_id
on conflict do nothing;
