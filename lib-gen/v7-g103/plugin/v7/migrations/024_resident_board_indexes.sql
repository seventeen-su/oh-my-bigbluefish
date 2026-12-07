-- OMB 7.5.0：T0 常驻板的读取顺序索引。
--
-- 全局板按 kind DESC（profile > preference 的词序）→ salience → updated_at；
-- 项目板按 project_key → salience。两者都带 entity_id 保证稳定序。

create index if not exists preference_board_global_order
  on omb.preference_board (scope, kind desc, salience desc, updated_at desc, entity_id);

create index if not exists preference_board_project_order
  on omb.preference_board (scope, project_key, salience desc, updated_at desc, entity_id);
