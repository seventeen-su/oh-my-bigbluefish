---
name: omb-state
description: "跟踪同一任务的开始、推进、阻塞与完成，查状态快照、处理版本冲突或重新开启任务时用。"
user-invocable: false
---

# 状态机

**一个目标用一个 state id。** 它回答“做到哪一步、何时变化、下一步是什么”。问题、尝试和可复用结论是 `memory`；成员顺序归 `chain`。三者都有 revision，只有状态机更新会自动写历史快照。

1. 先查已有任务。新目标用 `omb_remember(kind="state", title="核对回滚", status="in_progress", time=实际时间)`。时间用带时区的 ISO 8601。三个字段放顶层，不给 `category`。
2. 推进同一个 id：`omb_update(id, expectedRevision, status="blocked", time=实际时间, attrs={"note":"缺少测试快照；收到后复测"})`。写明阻塞原因、解除条件，或验证结果和下一步。状态值为 `not_started`、`in_progress`、`waiting`、`blocked`、`completed`、`discarded`。
3. `expectedRevision` 是必填，取写入回执或 `omb_history(id, limit=0)` 的当前 `revision`。遇到 `conflict` 先核对并发修改和任务是否仍需推进，再按新版本合并；不要直接加一重试。
4. 有多步过程时按 **state → chain → link** 组织。开工先建链骨架，过程用 `appendGroup` 追加；`group` 是整体替换。用 `omb_link` 补依赖或来源。结论另写 `memory(category="fact")`，不靠任务完成证明事实。详见 `omb-memory`。

`completed`/`discarded` 写入即自动归档，普通检索不再显示。同一宿主调用的重试可读回原修订与历史，不会重新推进；若不确定新调用前是否已完成，先查 `omb_history(id, limit=0)`。重新开启先 `omb_admin(action="unarchive", targetId=id)`，重读版本再改状态。归档不等于取代或证伪。`omb_history(id)` 的 `rev=` 指当时的快照，不能作为当前 revision；快照只读，可引用，不可回滚。

动态 `attrs.statusRule` 只在求值成功、结果为不同的合法状态时触发推进；失效、过期或报错的缓存不推进状态。后台刷新由写入事件和定时任务驱动，不是全表扫描，也不保证立即生效。
