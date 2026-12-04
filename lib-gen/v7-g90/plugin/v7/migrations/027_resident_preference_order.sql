-- OMB 7.5.11：T0 跨项目偏好索引的稳定排序。
--
-- preference 标签在 entity_view.attrs，排序字段 pinned/salience/updated_at 在 entity；
-- 用 entity 的活跃部分索引承接 Top-K 排序，再与 entity_view 的 GIN 标签过滤 join。
-- 不复制标签到 entity，避免属性真源出现第二份。

create index if not exists entity_resident_order
  on omb.entity (pinned desc, salience desc, updated_at desc, id)
  where archived_at is null
    and is_current
    and lifecycle = 'active';
