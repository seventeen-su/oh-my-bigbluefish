-- 迁移来源与当前绑定分开保存；不重写现有项目归属、属性或审计历史。
create table omb.transfer_group (
  id text primary key,
  source_project jsonb not null check (jsonb_typeof(source_project) = 'object'),
  requested_workspace_id text,
  created_at timestamptz not null default now()
);

create table omb.transfer_binding (
  entity_id text primary key references omb.entity(id) on delete cascade,
  source_key text unique not null,
  group_id text references omb.transfer_group(id),
  original_project_key text,
  original_profile_key text,
  assigned_at timestamptz,
  workspace_id text,
  created_at timestamptz not null default now(),
  check (group_id is not null or assigned_at is not null)
);

create index transfer_binding_waiting on omb.transfer_binding (group_id, entity_id)
  where assigned_at is null;

-- 等待项仍保留属性、证据、生命周期、链成员与链接；常规读取与巩固只使用可用投影。
create view omb.available_entity_view as
  select v.* from omb.entity_view v
  left join omb.transfer_binding b on b.entity_id = v.entity_id and b.assigned_at is null
  where b.entity_id is null;
