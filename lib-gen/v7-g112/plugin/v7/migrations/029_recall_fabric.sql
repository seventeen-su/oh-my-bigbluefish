-- 只存定位信息和倒排词项，原文、生命周期和项目归属仍以原实体为准。
create table omb.recall_fragment (
  entity_id text not null references omb.entity(id) on delete cascade,
  start_at integer not null check (start_at >= 0),
  span integer not null check (span between 1 and 320),
  terms tsvector not null,
  primary key (entity_id, start_at)
);
create index recall_fragment_terms on omb.recall_fragment using gin (terms);
create table omb.fragment_pending (
  entity_id text primary key references omb.entity(id) on delete cascade
);

-- 短正文沿用实体索引。升级只登记旧长正文，不在 DDL 锁内分词或改写原件。
insert into omb.fragment_pending(entity_id)
select distinct a.entity_id from omb.attribute a join omb.entity e on e.id = a.entity_id
where e.kind = 'memory' and a.name = 'body' and a.value_kind = 'static'
  and jsonb_typeof(a.value) = 'string' and length(a.value #>> '{}') > 180;

-- 在权威属性发生变化时同步失效，包含旧客户端写入、回滚、改名和静态转动态。
create function omb.invalidate_fragment() returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op <> 'INSERT' and old.name = 'body' and old.value_kind = 'static'
     and jsonb_typeof(old.value) = 'string' and length(old.value #>> '{}') > 180 then
    delete from omb.recall_fragment where entity_id = old.entity_id;
    delete from omb.fragment_pending where entity_id = old.entity_id;
  end if;
  if tg_op <> 'DELETE' and new.name = 'body' and new.value_kind = 'static'
     and jsonb_typeof(new.value) = 'string' and length(new.value #>> '{}') > 180 then
    insert into omb.fragment_pending select id from omb.entity where id = new.entity_id and kind = 'memory'
    on conflict do nothing;
  end if;
  return null;
end $$;
create trigger fragment_add after insert on omb.attribute for each row
  when (new.name = 'body' and new.value_kind = 'static' and length(new.value #>> '{}') > 180)
  execute function omb.invalidate_fragment();
create trigger fragment_remove after delete on omb.attribute for each row
  when (old.name = 'body') execute function omb.invalidate_fragment();
create trigger fragment_change after update of name, value, value_kind, ordinal on omb.attribute for each row
  when (old.name = 'body' or new.name = 'body') execute function omb.invalidate_fragment();

-- 类型化层间边：目录按成员位置下钻，状态按修订回溯。历史绝不作为普通关联传播。
-- 只表达位置，不冗余正文。读取时两端都必须走 available_entity_view 和调用方作用域。
create view omb.recall_arc as
  select chain_id as parent_id, member_id as child_id, 'contains'::text as axis, position::bigint as ordinal
    from omb.chain_member
  union all
  select version_of, id, 'revision'::text, revision from omb.entity where version_of is not null;
create index entity_trajectory on omb.entity(version_of, revision desc) where version_of is not null;
