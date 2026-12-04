-- OMB 7.5.0：把 T0 的偏好读模型扩展为「常驻画像板」。
--
-- 只新增列/索引，旧行保持有效；`kind` 缺省为 preference，现有全局偏好不需要回填。
-- 画像（profile）永远是全局事实；偏好可以是全局（跨项目）或项目内（scope=project）。
-- 源真值仍是 omb.attribute / entity_view，本表只是可重建的派生读模型。

alter table omb.preference_board
  add column if not exists kind text not null default 'preference';

alter table omb.preference_board
  add column if not exists project_key text;

-- 全局偏好的适用项目白名单；空/NULL = 旧语义（跨项目）。项目偏好不使用该列。
alter table omb.preference_board
  add column if not exists applies_to text[];

alter table omb.preference_board
  drop constraint if exists preference_board_kind_check;

alter table omb.preference_board
  add constraint preference_board_kind_check
  check (kind in ('profile', 'preference'));

-- T0 一次读当前项目的偏好与全局画像：kind 前导，scope/project_key 收窄，salience 排序。
create index if not exists preference_board_resident
  on omb.preference_board (kind, scope, project_key, salience desc, updated_at desc);
