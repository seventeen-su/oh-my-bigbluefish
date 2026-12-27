---
name: omb-consolidate
description: "需要查看或回滚后台巩固、核对重叠关系、低活跃记忆再发现与证据来源时用；说明调度和幂等边界。"
user-invocable: false
---

# 后台巩固与审计

**记忆不因时间、低活跃度或内容近似而消失。** 后台不自动归档这些记忆，不用新条目覆盖或补写另一条，也不把推断的相似性当作事实证据。
显式归档、取代、证伪和状态机完成/丢弃时的自动归档各有独立语义；历史归档不会自动恢复。

## 调度模型：事件驱动为主、周期兜底为辅、失败恢复

后台**不再每 10 分钟全表扫一轮**。写入/链接/属性改名/artifact 落库会通过 outbox reaction 立即触发
**定向**任务；durable timer 只负责漏事件兜底与时间驱动维护，进程崩溃后由 timer 行/outbox 租约恢复。

| 任务 | 主路径（事件） | 周期兜底 | 备注 |
|---|---|---|---|
| 抽取 | artifact 落库 → `omb.extract`（artifactId） | 15 分钟 | 只处理该 artifact |
| 重叠关联 | `EntityCreated/EntityPatched` memory → `omb.dedupe`（entityId） | 2 小时 | 只对目标实体做近邻 |
| 冲突 | 同上 → `omb.conflict`（entityId） | 2 小时 | 只与目标实体近邻比较 |
| 线索晋升 | 线索写入或 `EvidenceAdded` → `omb.clue-promote`（entityId） | 2 小时 | 先查该线索自己的引用腐化 |
| 引用腐化 | `EntityPatched` / `AttributeRenamed` → `omb.reference-rot`（entityId） | 2 小时 | 只看指向该实体的引用 |
| 链接建议 | `LinkCreated/LinkUnlinked` → `omb.link-suggest` | 2 小时 | — |
| 再发现 | `omb.forget`（兼容旧调度名） | 6 小时 | 轮换检查低活跃候选 |
| 属性名归并 | 无（语义是低频巡检） | 6 小时 | 只对 ASCII 名可比 |
| 动态刷新 | 写入事件提前一次 | 10 分钟 | 只刷新有过期动态值的实体；`statusRule` 单实体单轮最多 4 个动态属性 |
| 向量补齐 | 写入事件 → `omb.embed` | 30 分钟 | 补齐缺失、失败或模型不匹配的向量 |

`10 分钟`是 `omb.refresh` 的 timer 网格，**不是全表扫描周期**；其他任务的周期见表。
`omb_status` 的 `consolidationModes=` 会报每个任务当前分类（event/time/fallback）。
同一实体的事件按 `singletonKey` 合并，抽取按 artifact 分开投递。同一项目的相同任务或目标首次并发创建时，锁内重查，若已建立则改走版本更新。任务执行完由调度驱动的执行方 rearm 下一期。过期租约不能确认后来认领的任务。后台每次最多刷新同一实体的 4 个动态属性；未完成的标记保留，不能当作已刷新。属性归并跳过同名冲突、历史与归档，不覆盖来源值。共现建议只使用同一次 T1/T2 投递中双方均为 `kept` 的回执。

迁移等待区不是巩固任务。待分配条目不参与召回、重叠关联、再发现或动态刷新；原数据与图谱仍保留。
工作区登记或变更、导入和宿主 Agent 空闲事件唤醒分配器；只对唯一强身份或 owner 明确选定的目标短批分配，不按目录名猜测。遇到锁竞争时有限退避重试，耗尽后等待新事件；保存目标前核对原目标与剩余条数。`jobs=false` 停止自动分配，`omb_status` 的 `migrationWaiting` 和 `migrationHostActivity` 显示实测状态。

## 写入幂等

1. **工具调用 commandId**：`omb_remember`/`omb_update` 用宿主 `callId` 合成稳定键
   （`tool:<tool>:<session>:call:<callId>`）；同一调用重试返回首次回执，不重复修改实体。
   `omb_update` 仍核对授权与等待分配；已归档或组已改动也可回放原修订和历史，不计新写入。
   新工具调用仍须带当前修订；同一调用标识不能换目标或改参数。
2. **内容幂等**：内容指纹 = kind + scope + category + 全部非易失属性（含 title/body/时间属性）。
   完全相同内容复用原实体，**新证据并入原实体证据集**并写 `EvidenceAdded` 事件；
   不同项目/不同时间/不同内容（相似但不等）的事实照常并存。
   `evidence`/`artifactId`/`promoted*` 等溯源属性不参与指纹；`userConfirmed`/`assertedBy` 也只是普通内容，**不是**用户证据。

## 线索晋升必须有真实证据

证据不再来自 `attributes.evidence` 字符串（模型自证无效），而是 `omb.evidence` 账本：

- 字段：`source_type`(user/tool/file/session/verification)、`source_id`、`observed_at`、
  `content_hash`、`confidence`、`verification_status`(unverified/verified/refuted)、`subject_key`；
- **来源独立性**：按 `subject_key` 去重。两个 session 引用同一文件 → 同一 subjectKey → 只算一份；
  同一会话重复写同一内容也只算一份；
- 晋升条件（满足其一）：系统 verification=verified；高置信 user 证据；≥2 个独立来源。
  有 refuted 结论则一律不晋升；单个普通来源不晋升。
- 采用证据是另一条线：Retrieved/Referenced/Utilized/Validated 只从 T0/T1/T2 的真实
  receipt `kept` 派生；access_count 或字符串相似度不是采用。重排和再发现选样看
  `utilityConfidence` 与 refutation，不看“看得多”本身。

### 证据由谁写入

| 生产者 | 场景 | source_type |
|---|---|---|
| 工具写路径 | `omb_remember` 调用（无文件引用） | session（同会话重复只算一份） |
| 工具写路径 | 内容引用文件路径 | file（按文件主题去重） |
| 宿主用户来源 | `context.origin=user`（不是 attrs） | user |
| artifact 抽取 | goal/task/子代理报告落库后 | session（无文件）/ file（有文件） |
| 系统 | 线索晋升时写结论 | verification（verified/refuted） |

`attrs.userConfirmed=true` / `attrs.assertedBy='user'` 是可伪造输入，**不产生** user 证据；当前 `omb_*` 工具路径没有宿主 `origin=user`，所以模型不能靠 attrs 自证用户确认。
`omb_update` 目前只带稳定 commandId，不产生新证据；证据只由 remember、artifact 抽取、系统校验写入。

## 后台会做什么

- 抽取：`goal/*` → 状态机；`team/*`/`task/*` → 状态机；`subagent/*`/`job/*` → 线索记忆。`delivery=caller` 的子代理结果不会自动回到父会话，调用方需显式写回；后台只处理已落库的 artifact。
- 重叠关联：事件只看目标，定时兜底检查最近 30 条非置顶的有效记忆。限定同项目或同为全局、同分类，用全文和可用的本地向量找近邻。至少共享 3 个内容词，词集 Jaccard ≥0.82；向量 cosine ≥0.90 时仍需 Jaccard ≥0.60。正文词集 Jaccard 还须 ≥0.5；两边都无内容词时，正文规范化后必须相同。数字、否定、结构属性冲突，动态/多值字段或反证会阻止关联。
- 只尝试最相近的一对，锁内复核两端版本，在同一事务建立无向 `content_overlap`、写审计和事件。每端至多 2 条自动边；只作一跳提示，版本变化后不沿旧提示扩展，不影响动态计算。审计 `action=link` 记录匹配依据；手动取消或回滚后不自动重建。原文、版本与证据各自保留。
- 再发现：低活跃度只决定检查窗口；显著度低于 0.35 的候选按期轮换，默认每期 30 条，跳过置顶、偏好、画像链成员（含嵌套，深度 8）。与新旧记忆使用同一重叠判据；没有可靠匹配就保留原状。旧 workflow 和 checkpoint 名 `forget` / `archive` 仅用于兼容，实际检查数看 `scanned`，新增关系看 `linked`，`archived` 恒为 0。
- 冲突：只比较最近 30 条当前有效的事实类记忆；属性值矛盾时写双向 `possible_conflict`；
  `omb_link unlinkId=...` 取消后写抑制表。
- 链接建议：`co_recalled` 只提示共同展示，不代表采用、验证或事实。最近 2048 条有会话的 T1/T2 注入回执中，每个会话只取最新一条；只看同次 `kept`。超过 12 行、混合项目或包含不可见、过期版本、链的投递不参与。无足够对照就不建边。
  - 同作用域、同 T1/T2 种类、同展示条数作对照，只计两端当前版本都已存在的机会。至少 12 次机会、3 个共同会话，频率至少是独立预期的 2 倍且双方各至少一半机会共同展示；单侧 Fisher 精确检验按窗口内各层全部可能实体对做 Bonferroni 校正后须 ≤0.01。强度为 φ 相关系数乘 `共同会话数/(共同会话数+4)`，不是概率。
  - 一轮至多写一对或一组三元关系。只有完整三元投递重复至少 3 个会话、占每对共同会话至少一半且三边分别达标，才在原作用域建链；不沿连通路径拼组。已有共现端点、已有链接或同组、反证、人工取消或回滚都会阻止相应自动关系，不自动重建。审计 `action=link` 的 `after.association` 记录汇总依据；边与组各有独立逆操作，撤边不会删除组或改动原件。
- 属性名归并：只对 ASCII 属性名可比（pg_trgm 对中文恒 0），中文同义名不会自动归并；
  改名后逐实体重建视图/引用。
- 向量补齐与动态刷新（含 `statusRule` 自动推进状态）。
- 生命周期：被取代（`superseded`）、被证伪（`retracted`）、已归档的条目都不参与重叠关联/冲突/线索晋升/
  成组/再发现/向量补齐——它们是历史证据，后台不能把它们改写成当前事实。

## 什么时候看审计

- 用户问「为什么这条被关联/归档/改了/晋升了」；
- 需要撤销某次后台写；
- 需要确认宿主面/队列是否健康。

## 工具

- `omb_admin action=audit [limit]`：列最近审计；结果里的 `action=evidence` 行是内容幂等的证据并入，不是新的写入；
- `omb_admin action=rollback auditId=N`：按 inverse 回滚一次；回滚本身也记审计；
- `omb_admin action=replay outboxId=N|topic=...`：重放 dead outbox 行；
- `omb_status`：数据库、实体计数、归档数、嵌入、队列、事件运行时与巩固调度分类的实测读数。

## 回滚边界

- 支持：写入撤销（归档该实体）、归档/取消归档、建链/取消链接、patch 恢复旧属性与 revision、取代回滚（`unsupersede`：恢复旧条目当前有效并归档取代链接）、证伪回滚（`unretract`）；
- 一次只回滚一条审计；复杂合并按审计记录逐条处理；
- 证据并入（`EvidenceAdded`）没有 inverse，不随 rollback 删除；回滚不是「时间旅行」，
  后续写入不会被自动撤销；不要声称回滚了整个会话。
- 取代（`unsupersede`）/证伪（`unretract`）都是可回滚审计；`supersedes` 关系不能单独
  `unlinkId` 取消（会破坏生命周期一致性）。
