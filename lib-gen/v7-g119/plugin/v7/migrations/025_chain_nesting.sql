-- OMB 7.5.11：思维链允许嵌套链与多属性 Sheet；画像链改为显式 binding。
--
-- 1) chain_member 的按链有序读取索引：T0 画像索引 / 召回同组标题都按 position 排序。
-- 2) 画像链唯一 binding：同一用户或同一工作区只允许一条当前有效的画像链。
--    属性真源仍是 omb.attribute，本索引只约束 entity_view 的派生绑定列。
-- 3) 嵌套链的递归展开需要 member_id 入边索引；001 已有 chain_member_member。
--
-- 迁移只新增索引，不改变旧行；空链没有 chain_member 行，仍由 entity/title 承载。

create index if not exists chain_member_chain_position
  on omb.chain_member (chain_id, position, member_id);

-- 只约束显式画像链；普通链的 attrs 不参与该唯一性。
create unique index if not exists entity_view_profile_binding
  on omb.entity_view ((attrs->>'profileOwner'), (attrs->>'profileKey'))
  where kind = 'chain'
    and archived_at is null
    and is_current
    and attrs->>'chainRole' = 'profile';
