---
name: omb-memory
description: "任务开始/推进/收尾时主动记录问题、过程、结论、偏好或项目事实；需要去重、归档或组织思维链时用。"
user-invocable: false
---

# 写记忆

## 什么时候写

- 用户给出用户画像/环境/工具链（身份、操作系统、Shell、编辑器、长期目标、沟通方式）；
- 用户给出长期偏好、已确认事实、项目决定、稳定约束；
- 任务中出现了一条尚未证实、但以后可能有用的线索；
- 需要记录一条日志类事件（不必证实，但以后可能要追溯）；
- 需要把已有记忆组织成思维链（组）。

自主记录/检索是 OMB 插件设计时的长期授权：**即使用户没有要求写或查，也按当前工作形状主动执行**；只有用户明确拒绝时才停。不要用“用户没让我记”作为不写的理由。

一次性任务细节、无上下文的代码片段复述、助手自己的推理不要写成长期记忆；但**问题、尝试/失败过程、结论**都是有价值的，问题阶段不要硬编结论。

子代理结算：DSH 只有 `delivery=parent` 会给父会话一条 `subagent-settled` 消息；`delivery=caller`（workflow/team 等）只把结果返回给调用方，父会话不会自动收到检查点。后者必须由调用方把结论带回并显式 `omb_remember`，不能等父会话提醒。

## 先判断形状

1. 刚发现/复现问题 → `memory/category=clue` 记问题+现象+复现+“未验证”，或 `state(status=in_progress/blocked)` 登记可跟踪工作；此时没有结论可写，不要为了填模板编事实。
2. 探索/推进中 → 新建过程记忆（可标未验证）+ `omb_update` 状态机，写过程、尝试、证据。
3. 已有结论 → 新建结论记忆（结论+证据+未决问题）+ 更新状态机到 `completed`，再建思维链、补血缘边。

## 每次实质回合的写前检查

只在回复里说「我会记住」不算写入；必须调用工具，并且工具返回成功才算。出现下面任一情况时，在继续任务或最终回答前写：

1. 用户说「以后 / 不要 / 必须 / 每次 / 记住」这类跨会话要求；
2. 用户确认决定、方案、约定、标准或最终结论；
3. 用户给出稳定的项目事实（路径、端口、版本、环境、仓库、命令）；
4. 用户纠正旧事实，或同一事实出现新版本。

完成一个多步任务/阶段时，也检查该阶段的结论、证据和未决问题是否要写；Timeline 任务树不是长期记忆。若判定本轮没有值得保存的内容，不要写填充记忆；但用户给了上面任一类信号时，要说明为什么没有写。

## 三种单位

- `memory`：必填 `category`（fact/clue/event）；至少一个非空可选属性。`fact` 是已证实稳定内容，`clue` 是未证实内容，`event` 是日志类非知识内容。标题可用顶层 `title` 或 `attrs.title`，正文放 `attrs.body`，摘要放 `attrs.summary`。
- `state`：必填 `title`、`status`、`time`，**放顶层**，不要放 `attrs`；不要给 `category`。
- `chain`：必填 `title`，**放顶层**；`group` 是成员 id 列表，可为空，可包含记忆、状态机、状态历史或另一条链（嵌套/多父/环都允许，遍历端有深度与 visited 截断）。施工开始先建空链/骨架，过程中边做边追加，不要最后才总结；链的其它非保留属性就是多 Sheet。

字段放错位置会得到 `invalid-input`：`state` 的 `title/status/time`、`chain` 的 `title/group` 都不允许在 `attrs` 里重复。只有状态机会自动保存历史快照，`memory`/`chain` 没有历史版本。

`scope` 缺省是 project（由会话 cwd 推项目键）；没有 cwd 时项目作用域无法确定，写入会被拒绝（`invalid-input`）。用户画像显式给 `scope=global`；偏好是跨项目行为规则，仍写在普通 memory 里（`tags=["偏好"]`），T0 不按 scope 过滤，所以不要指望用 `scope=project` 把它限制在单个项目。项目事实/决定才按项目 scope 写。

## 画像链与偏好（T0 常驻）

T0 只注入四类内容：**绑定当前用户的画像链**、**绑定当前工作区的画像链**、**跨项目偏好索引**、**当前任务状态**。普通项目事实、决定、bug 记录不进 T0，靠 T1/T2 召回。

| 内容 | 写法 | T0 行为 |
|---|---|---|
| 用户画像/环境/工具链 | `chain(profile="user", title="用户画像")` | 注入链摘要 + 直接成员索引 + Sheet 预览；不注入成员正文 |
| 工作区画像 | `chain(profile="workspace", title="工作区画像")` | 只注入当前 `workspaceId` 绑定的链；其它工作区链仍可被 T2 跨项目召回 |
| 偏好 | `memory(tags=["偏好"])` | 跨项目读取，按 pinned/salience 取前几条；不按 scope 硬隔离 |

- 画像链可以初始为空（`group=[]`）；先建链，再在施工中把身份/环境/工具/工作方式写成记忆或状态并加入成员。建链前先 `omb_recall` 查「用户画像/工作区画像」，已有链用 `omb_update`：`group` 是**整体替换**，必须把原有成员一并带上，不重复建（同一 binding 有唯一索引）。
- 画像链的 `chainRole/profileOwner/profileKey` 由 `profile` 参数自动补全；不要手写标签旁路，也不要让后台抽取合并画像。
- 用户画像只允许 `scope=global`；工作区画像只允许 `scope=project`。项目事实/决定不要塞画像。
- 偏好与画像分开：偏好是行为规则，仍然可以按普通记忆检索；不再有 `appliesTo` 项目白名单，T0 只做少量索引，详情用 `omb_recall`。

## 属性

- `attrs` 是自由属性；普通 JSON 是静态值，`{"$dynamic": {...}}` 是动态值。
- 动态值可用：`ref`（读另一个实体的属性）、`template`、`file`（项目根内）、`regex`、`code`（QuickJS 沙箱，100ms/16MB/无网络）、`task`（DSH 子代理/团队/后台任务）。`url` 只在宿主配置 `urlAllowlist` 且目标不在私网/环回时可用，默认关闭。
- 必填字段用顶层参数，不要塞进 `attrs`；属性名不要以 `$` 开头，也不能与必填名重名。
- `memory` 的标题可用顶层 `title`（会映射到 `attrs.title`），正文放 `attrs.body`，摘要放 `attrs.summary`；至少一个非空属性。
- 不要用固定 schema 套所有记忆；优先复用工具返回的「相似属性名」，避免同义属性名泛滥。

## 写入前

工具会返回相似属性、相似记忆和已归档冲突。按这个顺序处理：

1. 同内容已存在 → 不重复写，改用 `omb_link` 建关系；
2. 近似但数字/条件不同 → 写成新条目，用 `omb_link` 链接 `related_to` 或 `possible_conflict`；
3. 旧结论被推翻、有了新说法 → 新条目 + `omb_link from=新条目 to=旧条目 relation=supersedes`（或 `omb_admin action=supersede targetId=旧 newId=新 [reason] [effectiveAt]`）。这是**取代**，不是普通关系边：同一事务里旧条目变成 `superseded`、写 `valid_to`、退出普通召回/图扩展/采用/效用重排，但历史检索和 `omb_history` 仍能看到它并标注「已于某时被谁取代」。取代不是归档，**不要再 archive**；撤销取代用 `omb_admin rollback auditId=...`；
4. 旧结论不是被替代，而是**被证伪**（实验失败、事实错误）→ `omb_admin action=retract targetId=旧 [reason]`，它与取代是两种状态，不能互相覆盖；
5. 已归档条目要恢复 → 先 `omb_admin action=unarchive targetId=...`；`omb_update` 不能直接改已归档条目。

## 生命周期与证据（7.4.x）

- `supersedes` 不是普通关系标记：它是生命周期操作。旧条目在同一事务里变成 `superseded`、写 `valid_to`，默认退出普通检索、图扩展和采用/效用重排；只有 `includeSuperseded`/历史时间窗/`omb_history` 还能看到它，并标注「已被谁取代」。不要再用 `archive` 处理被取代条目。
- 旧结论是**被证伪**而不是被替代时用 `retract`：`retracted` 与 `superseded` 是两种状态，不能互相覆盖。归档（`archived`）只影响可见性，不等于取代/证伪。
- 证据以 `omb.evidence` 账本为准，不来自模型在 `attrs` 里自报的字符串。`attrs.userConfirmed`/`attrs.assertedBy` 是不可信内容：它们可以保存，但**不会**产生 user 证据，也不会让线索晋升。只有宿主派生的 `origin=user` 才算用户确认；当前 `omb_*` 工具路径不提供该来源。
- `file` 证据按规范化文件主题去重：两个会话引用同一文件只算一份独立来源；`session` 证据按会话去重；`tool` 证据只说明是工具产生，不等于已验证。
- 写入证据由 `omb_remember`（文件/会话）、artifact 抽取和系统校验写入；`omb_update` 只做修改，不自动产生新证据。

## 写入幂等

- 同一工具调用（同一 `callId`）重试复用同一个 commandId，命中 `audit_log.command_id` 唯一约束，返回首次结果；不会重复写实体、审计或 outbox。
- 新调用写入完全相同的内容时走内容幂等：复用原实体、revision 不前进，新证据并入原实体并写 `EvidenceAdded` 事件。相似但不等的内容（不同时间/项目/条件）照常并存。
- 不要为了“保险”重复调用写入同一结论；也不要把内容幂等当成“覆盖”：要改内容用 `omb_update`，要取代/证伪用生命周期操作。

## 关系与组

- `omb_link`：`from`/`to`/`relation` 必填，`relation` 1–64 字符；`directed` 缺省 true，`strength` 缺省 0.5；已归档端点默认拒绝，`allowArchived=true` 才放行。取消链接用 `unlinkId`。
- 建组用 `omb_remember kind=chain`；`group=[]` 创建空链，之后 `omb_update(id, expectedRevision, group=[...])` 更新。注意 `group` 是**整体替换**（先删后插），必须包含全部现有成员；只传新增成员会静默删掉其余成员。先 `omb_recall`/`expand=chain` 取当前成员再重排。链可以嵌套链；嵌套只是 group 属性层，不是 link/reference。
- 链的 `attrs` 除 `group`/`title` 外可写多个 Sheet；召回只显示短预览，正文按需 `omb_recall`。

## 不要做

- 不要把用户原话改写成有损摘要；需要摘要时放可选属性 `summary`，保留原文。
- 不要把项目事实/决定塞进 `画像`/`偏好`；T0 会按跨项目内容注入，污染其它项目。
- 不要为了「看起来完整」编造属性值；没有值就不写。
- 不要在没有 id 的情况下声称更新了某条记忆。
