# Oh-My-bigbluefish

[![powered by DSH](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

Oh-My-bigbluefish 是运行在 DSH 中的记忆增强插件。它将记忆、状态和思维链统一保存在 PostgreSQL，使 DSH 能在多轮对话中持续理解上下文、延续任务并复用历史结论。

**7.6 是数据库配置的破坏性升级**：不再有内置 `omb:omb` 连接，必须显式配置 `databaseUrl`/`OMB_DATABASE_URL`；`autoMigrate` 默认关闭。升级步骤见下方“安装”和 [docs/SECURITY.md](docs/SECURITY.md#数据库连接)。

## 用途

- 保存事实、线索和事件，并按项目或全局范围隔离。
- 召回历史结论、当前状态、错误签名和相关链接。
- 使用状态机跟踪任务进度，保留状态变化历史。
- 将零散记忆组织为思维链和关联组。
- 后台抽取线索、检查冲突、提示相关记录。低活跃或内容近似都不自动归档，不覆盖原件。
- 提供 7 个工具和 4 篇技能说明，覆盖记忆、召回、状态和后台巩固。
- 通过常驻记忆协议和“未记录信号”检查点提醒模型主动写入；检查点只展示一次并带 3 轮/12 步双时效，避免长期污染上下文。
- 检查点状态持久化，重启/热重载后继续；`omb_status` 按信号类型和来源显示检测→展示→写入转化率，以及压缩/任务/子代理检查点的 handled/expired。

## 设计与架构

**记录时只做一个选择**：要留下证据，写 `memory`；要跟踪同一个目标的进展，更新 `state`；一组相关记录需要一起查，建 `chain`。例如，排障日志属于记忆，“阻塞→进行中”是状态变化，关联日志与进度的是目录。无需给模型安排摘要层或搬运冷热数据。

读的时候，系统可以在长记忆中定位一段原文、从状态回溯前一次修订，或沿嵌套目录找相关证据。保留原件与选择展示是两件事：相似度只用于寻找线索，显著度不决定生死。明确取代、证伪、归档和完成任务仍按各自的生命周期处理。要保留互相修正的两份结论，请分别写入再用 `supersedes` 连接，不要就地覆盖正文。

插件使用单库属性化模型。一个实体由若干属性组成，属性是唯一真源。实体视图在同一次数据库事务中派生，检索、投影和审计都读取这份派生结果。

### 三种认知单位

| 单位 | 作用 | 关键特征 |
|---|---|---|
| 记忆 | 记录事实、线索和事件 | 可引用、可链接、可召回 |
| 状态 | 表示任务、目标或对象的当前状态 | 有状态值和历史版本，版本变化可追溯 |
| 思维链 | 把多个记忆和状态组织成一条推理或任务线 | 有序成员，可空、可嵌套链、可多 Sheet |

记忆回答“知道什么”。状态回答“现在处于什么阶段”。思维链回答“这些信息如何串成一条线”。

三者共享同一套实体、属性和链接模型。状态是长期存在的实体，每次状态推进生成新的历史版本。思维链是带顺序的组，成员可以指向记忆、状态或另一条链；嵌套允许环，遍历端截断。引用关系记录在统一的引用表中，检索时可以沿链接扩展；引用与嵌套是两套关系。

### 数据流

```text
属性写入
  ├─ 同事务派生实体视图
  ├─ 写入引用、链接和触发键
  └─ 写入审计与 outbox 事件

实体视图
  ├─ trigger 触发匹配
  ├─ fulltext 全文检索
  ├─ single_char 单字回退
  ├─ vector 向量检索
  ├─ time 时间窗口
  └─ state_board 状态看板
        │
        ▼
  图扩展 → RRF 融合 → 原始分门控 → 场景重排
        │
        ▼
  T0 常驻上下文 / T1 事件召回 / T2 主动检索
```

T0 注入四类内容：绑定当前用户的画像链、绑定当前工作区的画像链、跨项目偏好索引与当前任务状态；画像链允许初始为空，只展示摘要/成员索引/Sheet 预览，不一股脑搬成员正文；偏好跨项目读取，不按 scope 过滤。普通项目事实/决定只走 T1/T2。T1 按当前问题或工具结果召回。并列问题分别核对，不把不同问题里的关键词凑成命中；当前 T0 已展示的索引不再重复投递。T2 由 `omb_recall` 主动调用，空结果返回“无强相关记忆”而不是用低分条目凑数。主动记忆检查点走独立的 `systemPrompt.context`，不混进 T0 的“仅数据”块；常驻行为要求走 `systemPrompt.section`。

T1 从合格候选中选至多三条互补证据，减少同一内容的多种复述。后台按不同会话的真实共同展示与对照机会判断关联，同一会话重复召回不增加支持。推断链接不是事实，不会删除或合并原件。

能力卡和检查点共享 800 字符。检查点只提醒新增信息。计划、提交索引、已记录的验收复述不会仅因出现“触发”、版本号或提交号就被当成新结论。成功写入按实际内容逐项核对；工具返回的相似记忆不算已写入。

工作区画像只放能跨会话复用的稳定约定（架构边界、目录职责、命令、测试/发布流程、协作方式），随开发阶段增量更新；一次性任务、临时 bug 和流水账写普通 `memory`。偏好写在普通 `memory` 的 `tags=["偏好"]` 中，跨项目读取；可以从用户反复选择、纠正和工作方式中提炼，但正文要保留证据/推断依据/置信度，不把一次指令或敏感推断写成长期偏好。工具读取同时兼容 `tags`、`tag`、`标签` 三种历史写法。

### 后台与可靠性

插件使用 PostgreSQL 保存任务、outbox、投影水位、timer 和工作流状态。后台任务由 LISTEN/NOTIFY 和到期 timer 唤醒，不使用固定轮询。实体写入与 outbox 在同一个事务提交。投影失败会保留待处理任务并在水位超龄时回退到写模型。

审计日志使用哈希链：逐行复算能发现行被改动或中间行被删除，但只能做到篡改可发现（tamper-evident），不等于不可篡改存储；没有外部锚点时也无法发现链尾删除。单步回滚会检查实体版本，拒绝覆盖更新后的修改。动态 URL 默认关闭，动态代码只在 QuickJS 沙箱中执行。

## 安装

宿主版本范围由 `engines.dsh` 声明为 `>=0.2.2-rc.2 <=0.3.1`；适配目标为 DSH `0.3.0-rc.5`。

1. 打开 DSH 的插件管理。
2. 粘贴仓库地址 `https://github.com/seventeen-su/oh-my-bigbluefish`。
3. 安装并启用插件；安装时允许执行安装脚本，安装器会自动初始化数据库，完成后重启 DSH。

安装包包含运行产物、数据库迁移和嵌入模型，不需要构建步骤、下载脚本或手动复制文件。**没有内置数据库连接**：运行态必须显式设置 `databaseUrl` 或 `OMB_DATABASE_URL`，否则插件会明确报配置错误而不是静默连接 `omb:omb`。首次安装由安装器调用 `scripts/v7-install.mjs` 做一次性初始化，使用三组显式变量：

- `OMB_INSTALL_DATABASE_URL`：迁移角色连接，负责建 schema 和迁移；安装器只认这个变量，不会拿运行态 `OMB_DATABASE_URL` 自动执行 DDL。
- `OMB_ADMIN_DATABASE_URL`：目标库不存在或缺少 `vector`/`pg_trgm` 时使用的独立管理连接。
- `OMB_RUNTIME_ROLE`：可选；设置后安装器为该运行角色补齐 `omb` 表的 DML/序列权限。

如果宿主禁止执行安装脚本，或环境里没有管理连接，安装仍会完成，但不会建库/迁移；此时按 [docs/SECURITY.md](docs/SECURITY.md#数据库连接) 用迁移角色执行一次 `scripts/v7-db-setup.mjs`。`autoMigrate` 默认关闭，只有明确信任的开发库才设 `autoMigrate: true`。

数据库要求：PostgreSQL 17（测试基线）以及 `vector`、`pg_trgm` 扩展。`pgvector >= 0.8` 时向量通道使用 `hnsw.iterative_scan`；0.6/0.7 会退化为 exact scan（结果完整但更慢），`omb_status` 会显示 `vectorMode=exact` 与原因；未安装时显示 `pgvector=missing` 并禁用向量通道。

## 配置

没有默认连接。二选一：

- 插件配置里设置 `databaseUrl`（不要提交含口令的 profile）；
- 或启动 DSH 前设置 `OMB_DATABASE_URL`（推荐，避免口令写进 profile）。

示例（把 `<password>`、库名、主机换成你的）：

```text
postgres://omb_runtime:<password>@127.0.0.1:5432/omb
```

生产或共享环境必须按 [docs/SECURITY.md](docs/SECURITY.md#数据库连接) 使用独立迁移/运行角色、收紧监听/认证/TLS，并让运行角色只保留 DML 权限；`v7:db:setup` 会让执行迁移的角色成为 schema/表 owner，不能把运行角色当迁移角色。

常用配置：

- `autoMigrate`：启动时自动升级数据库结构，默认关闭；只对明确信任的开发库开启。
- `legacyPreferenceBoard`：继续维护 `preference_board` 兼容读模型，默认关闭；只有旧兼容读取器需要时开启。默认关闭可避免每次偏好写入的额外投影写放大。
- `managePostgres`：让插件管理专用便携 PostgreSQL；只对专用 `postgresDataDir` 开启，不要指向共享/生产实例。`adoptExisting` 只接管带本插件 marker 的实例，外部实例关闭时不会被停掉。
- `jobs`：启用后台巩固任务与空闲迁移分配。
- `embeddingModel`：嵌入模型目录，默认使用包内模型。
- `recallCooldownTurns`：记录会话内刚写入实体的自动召回冷却轮数，默认 3；`0` 关闭。
- `urlAllowlist`：允许动态 URL 读取的域名列表，默认关闭。

## 导出与导入

Web 宿主的 OMB 插件详情页提供 **知识快照**和**迁移等待区**。`omb-portable` JSON 包含可移植的实体、属性、链接、链成员、证据、向量和项目身份，不包含会话、完整审计、看板、任务等运行态。导出与浏览器导入的快照上限都是 64 MiB。

- **导入**：选择快照，审阅目标和计数，再确认。目标或候选发生变化时需要重新预览。正常导入不覆盖已有实体；ID 冲突时新建副本并重绑定结构关系。写入前生成知识快照备份（`OMB_BACKUP_DIR` 可配置）；完整回滚点需要另做 `pg_dump`。导入证据记为未验证的工具观察，不继承源环境的信任。
- **等待区**：无唯一强身份的项目不会跳过，也不会放入默认工作区。等待期间保留原结构和来源，不参与召回与巩固。项目新建、重建或登记后，当宿主 Agent 空闲且 `jobs` 开启时再匹配；同名项目不是匹配依据。也可明确指定剩余条目的目的地，已经归属的条目不会随之移动。
- **恢复旧落点**：使用误归属发生前的原始快照，在预览的恢复选项里选中旧落点。只有 ID、内容、版本和生命周期等可与当前行核对的项目记录会原地进入等待区，保留 ID；无法核对、已修改或无原始快照的条目不自动改归属。
- **没有原始快照**：若数据库迁移账本显示曾从 `028` 之前升级（对应 7.7.0 引入等待区之前），在等待区打开“核对旧版导入记录”。选当时的默认工作区，查看候选，每页最多 24 条；只勾选确定要迁往同一项目的记录。确认后先备份，再把勾选项原地转入等待区。刷新后找到“刚核对的批次”，手动保存目标。没有明确目标时保留等待，不按工作区名称、目录或正文猜测。仅列出有可核验旧导入证据、未发现本地修改的当前静态项目记忆；状态、链、动态属性和证据不足的记录仍需原快照核对。升级本身不搬动记忆。
- **动态属性**：快照中能安全解析的声明式引用按目标 ID 重绑定，源缓存不作为当前值。文件、URL、任务、代码以及无法核对的表达式原样保留但不执行。确认目标环境后，可用已授权的更新明确替换表达式。

迁移路由只接受同源、经过认证的 owner 请求。

## 使用

插件在会话中自动注入常驻记忆和事件记忆，并根据任务需要调用工具：

- `omb_remember`：保存记忆、状态或思维链。
- `omb_recall`：默认给短引文和 ID；需要依据、正文偏移或关联详情时加 `explain=true`。
- `omb_update`：带 `expectedRevision` 修改记忆、推进状态，或用 `appendGroup` 追加链成员。`group` 仍是整体替换。
- `omb_link`：建立实体之间的链接。
- `omb_history`：查看状态历史；`limit=0` 只查当前修订及结构，适用于三种实体。
- `omb_status`：查看数据库、队列、投影和工作流状态。
- `omb_admin`：审计、回滚、归档和重放死信。

**与 [billion-context](https://github.com/ranxianglei/billion-context) 共用**：由它负责会话压缩，OMB 只处理长期记忆，不接管代理、压缩或恢复，不要求启用 DSH 原生压缩。按 `0.1.219` 清单识别压缩工具和回放标识；这不是对其他版本、定制工具名或代理链路的兼容保证。

DSH 会加载 4 篇技能说明：`omb-memory`、`omb-recall`、`omb-state`、`omb-consolidate`。

## 维护

运行状态通过 `omb_status` 查看。检查点相关读数包括：

- `checkpointKind=<kind> source=<source> class=<signal|forced> ... conversion=<百分比>`：按类型/来源的检测、展示、同轮/跨轮写入、过期、未展示即写入（fallback）。
- `checkpointForced=<reason> handled=<n> expired=<n>`：压缩、任务完成、子代理结算分别统计。
- `checkpointTrend=24h ...`：当前窗口与前一窗口的总体转化率。
- `pgvector=<版本>`、`vectorMode=<iterative|exact|disabled>`：向量能力与降级状态。
- `migrationWaiting`、`migrationHostActivity`：等待实体计数与宿主活动状态。

数据库备份（含记忆正文，按机密数据保存；`.dump` 已在 `.gitignore` 中）：

```powershell
pg_dump -Fc -d omb -f omb-backup.dump
```

数据库恢复不要直接覆盖在役库：先停 DSH，恢复到新库名核对，再切连接并重跑检查。`pg_restore --clean --if-exists` 只用于可丢弃的副本。

部署、权限变更或恢复后，做一次只读连接安全检查（单次执行，不修改数据库）：

```powershell
node node_modules/oh-my-bigbluefish/scripts/v7-db-security-check.mjs --url-env OMB_DATABASE_URL
```

`--url-env` 从环境变量读取口令，避免进入 shell 历史和进程参数；源码仓库里也可用 `node scripts/v7-db-security-check.mjs --url-env OMB_DATABASE_URL`。脚本只查系统目录，默认拒绝非 loopback 目标；远程检查需显式 `--allow-remote`，`--help` 可看检查项与退出码。

升级前按 [数据库连接](docs/SECURITY.md#数据库连接) 备份并准备迁移角色；用 `v7-db-setup.mjs --check` 只读检测缺失的迁移，再运行不带 `--check` 的命令应用升级。安装器获得明确的 `OMB_INSTALL_DATABASE_URL` 时会自动执行同一套升级。迁移 `028` 新增等待区；`029` 新增目录关系视图和长文片段索引，不重写旧实体；`030` 和 `031` 只增建索引。首次启动在后台分批续建，`omb_status` 的 `fragmentPending` 是可见待处理条数；未续建时仍能按原索引查阅。升级不会重新激活旧归档。数据库运行角色默认不执行 DDL；升级完成后以运行角色启动 DSH。

## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：当前架构、数据流、检索与生命周期。
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)：环境、PR 规则、提交前检查。
- [docs/SECURITY.md](docs/SECURITY.md)：数据库连接、凭据与漏洞报告。

## 许可证

Copyright (C) 2026 苏拾柒

本项目使用 GNU General Public License version 3 only，SPDX 标识为 `GPL-3.0-only`。完整许可证文本见 `LICENSE`。

插件依赖和随包分发的 BGE-small-zh-v1.5 嵌入模型使用各自的许可证。依赖清单、模型归属和许可证文本见 `THIRD_PARTY_NOTICES.md` 与 `licenses/`。

