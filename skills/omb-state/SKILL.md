---
name: omb-state
description: "任务开始/推进/阻塞/完成，或需要状态机、历史版本、建链顺序时用；状态、归档与历史规则。"
user-invocable: false
---

# 状态机

## 什么时候用

- 一个目标/任务开始、推进、等待、阻塞、完成或丢弃；
- 用户问「现在做到哪了」「还有什么没闭环」；
- 需要查某个状态机的历史版本；
- 需要把任务和记忆/报告/其它状态机连起来。

## 状态值

`completed` 已完成、`in_progress` 进行中、`waiting` 等待中、`blocked` 阻塞中、`not_started` 未开启、`discarded` 已丢弃。

- 状态机必填 `title`、`status`、`time`，不要给 `category`。
- `completed`/`discarded` 写入或更新时自动归档；其它状态需要 `omb_admin action=archive` 手动归档。
- 归档独立于状态：归档后不出现在普通检索，已有链接/组仍能解析；但不能再 `omb_update`，先 `omb_admin action=unarchive targetId=...`。
- 可选动态属性 `statusRule`（regex/code 等）由后台 `omb.refresh` 求值：失效、过期或报错的缓存不推进状态；结果必须是上面六态之一，与当前状态不同时按新状态走一次更新（生成历史；完成/丢弃仍自动归档）。`omb.refresh` 是 durable timer 的 10 分钟网格，不是全表扫描；写入事件会提前触发一次该实体。单实体单轮最多刷新 4 个动态属性，`statusRule` 可能排到下一轮。

## 更新

- `omb_update` 的 `expectedRevision` 是必填：用最近一次 `omb_remember`/`omb_update` 返回的 `revision`。
- 版本对不上会返回 `conflict`，错误信息里带上「实际 N」，下一次用这个 N 重试即可；不要凭空猜版本号。
- `status/title/time` 放在顶层，不要放 `attrs`。
- 只有状态机更新会自动写历史快照；记忆和思维链没有历史版本。
- 历史**不可回滚**，只能查看或引用；状态变化要同时更新证据/备注属性，别只改状态。

## 建链顺序

施工开始就可以先建 `chain` 骨架（`title`，`group=[]`），之后每写一条过程/歧路/状态机就 `omb_update(id, expectedRevision, group=[...])` 更新。`group` 是**整体替换**（先删后插），必须包含全部现有成员；只传新增成员会删掉其余成员。先 `omb_recall`/`expand=chain` 取当前成员与 revision，再拼完整数组；不要等最后才建链总结。`chain` 允许嵌套链、多父与环，遍历端有深度/visited 截断；嵌套只是 `group` 属性层，不要和 `omb_link` 或动态引用混为一谈。不要把状态机塞进 `attrs.group`。

## 历史

`omb_history(id)` 返回生命周期事实（当前有效/已被谁于何时取代/有效期）与状态机快照列表（`rev=` 是当时的版本号，不是当前版本），历史版本可被 `omb_link` 链接、被动态 `ref` 引用、加入思维链组；普通检索只显示当前版本并标 `历史：N 个版本`，`includeSuperseded` 才返回被取代/被证伪的旧条目。

## 链接

- 用 `omb_link` 建关系：`depends_on` 依赖、`derived_from` 来源、`possible_conflict` 冲突（双向；手工 `unlinkId` 取消后不再自动标记）、`merged_into`/`merged_from` 合并。
- `supersedes` 是生命周期操作，不是普通边：`omb_link from=新条目 to=旧条目 relation=supersedes`（或 `omb_admin action=supersede targetId=旧 newId=新`）。同一事务里旧条目变成 `superseded`、写有效期并退出普通召回；不要再 archive，撤销取代用 `omb_admin rollback`，不能单独 `unlinkId` 取消。旧结论是被证伪而不是被替代时用 `omb_admin action=retract targetId=...`。
- `directed` 缺省 true；已有链接端点归档后仍能解析，但不能再建新链接（除非 `allowArchived=true`）。
