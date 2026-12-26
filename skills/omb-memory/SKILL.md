---
name: omb-memory
description: "记录问题、尝试、结论或用户纠正，维护画像和偏好，去重、建链或取代旧事实时用。"
user-invocable: false
---

# 写记忆

## 先判断形状

按任务主动记录和检索，除非用户明确拒绝。**问题、尝试/失败过程、结论**分别留下可接手的证据。不要写内部推理、凭据、无上下文的日志或填充内容。

- **知道了什么** → `omb_remember(kind="memory", category="clue", attrs={"body":"现象、复现条件、未验证"})`。未证实用 `clue`，发生过的尝试用 `event`，已证实结论用 `fact`。至少一个非空属性；标题用 `title` 或 `attrs.title`，摘要用 `attrs.summary`，不以摘要覆盖原文。
- **还要做什么** → `state` 跟踪同一目标，顶层 `title/status/time`，无 `category`。进度改原 id，只有状态机留历史。完成不等于结论已验证；独立保存事实与未决问题。详见 `omb-state`。
- **哪些内容放在一起** → 先登记任务，再 `omb_remember(kind="chain", title="排障记录", group=[])` 建骨架。边做边用 `omb_update(id, expectedRevision, appendGroup=[新增id])` 追加，最后用 `omb_link` 补来源或依赖。链不是事实，也不是进度。

## 更新和去重

有复用可能时先用 `omb_recall` 查重。已有记录改用 `omb_update`，所有更新都要 `expectedRevision`，取最近写入回执或 `omb_history(id, limit=0)` 的 `revision`。冲突先重读再合并，不猜版本。跨项目可读和引用，不能修改其它项目的记录。

- 链追加保留旧成员并去重。仅重排或移除才用 `group` **整体替换**：先查完整列表，漏传即删除，`[]` 清空。不能与 `appendGroup` 同传。链可嵌套、多父、成环，不能直接包含自己。链的自定义属性是 Sheet；嵌套不是动态引用。
- 条件不同的结论可并存，`omb_link(from, to, relation="possible_conflict")` 标冲突。`supersedes` 不是普通关系标记：从新指向旧，旧条目退出普通召回，无需再归档。被证伪且无替代用 `omb_admin(action="retract", targetId=旧id)`，结果为 `retracted`。取代与证伪不能互相覆盖；撤销查 `omb-consolidate`。
- 同一工具调用重试复用 `callId`，不重复提交。新调用命中相同内容可复用原实体并入证据，不覆盖旧内容。相似建议不是写入；“相似建议暂不可用”仍是已提交。按成功回执的 id 和本次内容核对，不因同名、同版本或同任务就认定已保存。

## 项目画像与常规记忆

- 用户跨项目身份、环境和工具链用 `chain(profile="user", title="用户画像")`，自动全局绑定。工作区画像用 `chain(profile="workspace", title="工作区画像")`，只放下个会话仍须遵守的架构、命令、测试或协作约定。先查已有链，每阶段把新稳定约定追加进去。不用标签模拟画像。
- 任务流水、项目事实和决定写普通 `memory`（默认当前项目）。常驻仅选画像摘要、直接成员索引和短预览，以及少量偏好和任务状态，不注入成员正文。索引去重，没展示不等于删除。版本发布报告不是偏好。
- **偏好可以从行为中提炼**：明确长期要求或反复选择、纠正，用普通 `memory` 的 `attrs.tags=["偏好"]`，跨项目读取。`attrs.body` 写证据、推断依据与置信度。不把问句当成新的偏好声明，不从一次指令或敏感特征推断。用户纠正时更新或取代旧说法。

## 证据与边界

`attrs.userConfirmed` 等自报字段不产生用户证据；同一文件或会话不重复算独立来源。`omb_update` 修改内容不自动增加证据。每阶段和压缩前核对新增结论、纠正和未决事项。Timeline 不能代替记忆；子代理 `delivery=parent` 由父会话代写，`delivery=caller` 由调用方带回并显式写入。

`attrs` 用 JSON，键去空白后不可重复或以 `$` 开头，`null` 补丁删除可选属性。`{"$dynamic":{...}}` 支持 ref、template、regex、file、code、task 和已获准的 url；代码与正则在限额沙箱执行。跨项目读取不借用当前文件根。迁移归属不明时由 Web 管理页核对，不能猜归属；暂停的表达式和旧缓存不是当前事实，确认环境后才显式替换。
