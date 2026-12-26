# AGENTS.md

维护者与 AI agent 的操作约束。版本由 `version-manifest.json` 管理；架构见 `docs/ARCHITECTURE.md`，开发流程见 `docs/CONTRIBUTING.md`，安全边界见 `docs/SECURITY.md`。

## 命令

```powershell
pnpm install
pnpm v7:typecheck
pnpm v7:lint
pnpm v7:test          # 单元，不依赖 PostgreSQL
pnpm v7:test:pg       # 真实 PostgreSQL 集成测试
pnpm v7:build
pnpm v7:bench
pnpm v7:deploy        # 默认 dry-run；--apply 才写 DSH profile
```

`OMB_DATABASE_URL` / `OMB_TEST_DATABASE_URL` 由环境提供；插件没有内置数据库连接。测试库名必须含 `test`，禁止指向生产库；生产迁移用独立 `OMB_INSTALL_DATABASE_URL`，`OMB_ADMIN_DATABASE_URL` 仅用于建库或装扩展，运行角色只授必要 DML。

## 分层

```text
domain <- ports <- app/retrieval/recall/jobs <- adapters <- plugin/v7
```

- `domain/` 纯类型/校验/分词/触发派生，不 import `node:*`、`pg`、适配器。
- `ports/` Store、Embedder、JobQueue、DynamicResolver 等窄接口。
- `app/` 用例；`retrieval/` 六通道/RRF/门控/重排；`recall/` T0/T1 装配。
- `adapters/` PostgreSQL、pg-boss、QuickJS、ONNX、DSH 宿主面。
- `plugin/v7/` 唯一组合根；加载期不碰磁盘，错误不抛宿主。

## 硬约束

1. 单 PostgreSQL；`omb.attribute` 是属性唯一真源，`entity_view` 同事务派生；归档不物理删除；`supersedes` 是生命周期，当前召回排除 superseded/retracted。
2. 热路径零 LLM；嵌入用本地 ONNX，不可用标 `unavailable`，不伪造；RRF 常数 60，融合分不是概率，门控不达标宁可返回空；中文单字回退用 `chars text[] + GIN`，不依赖 CJK `pg_trgm`。
3. 动态代码只在 QuickJS：无宿主/网络/文件，100ms/16MB/32KB。
4. 状态更新必须带 `expectedRevision`；审计 actor/source 由宿主派生；项目实体禁止跨项目修改/回滚，但可读/引用/链接；回滚在工具层和事务层双检。
5. T0/T1/T2 必须写逐实体 receipt；adoption 只能由 receipt 的 kept/quarantined 派生，不能从 `recall_event` 推断。
6. 后台任务用事件、timer、CAS、outbox，不新增固定轮询；`dispose` 必须等后台任务、LISTEN、连接池、宿主钩子收尾；迁移发布后不再修改。
7. 10 个巩固任务必须保留真实 workflow definition；timer 只 `startRun`，step 与队列共用同一个 runner。
8. 召回有总 deadline，后处理只用剩余预算；无绝对相关证据返回空，不注入 header/空壳。
9. T1 自动召回必须过严格多切面门：项目名不是相关性证据；不同来源、不同意图的切面不能混合计数；无锚点时至少 3 个内容切面，有锚点也要达到切面覆盖门槛；注入必须带实体真实 `origin`。
10. 记录会话 y 轮内不自动召回刚写实体；compaction 清该会话冷却；其他会话/子代理按 `sessionId` 独立。
11. 检查点只观察可见正文（排除 reasoning、OMB 工具回显与插件注入），每个检查点只提醒一次；会话开始与压缩后首次注入能力卡；待办/强制提醒受轮次与步数双时效约束（3 轮/12 步先到者），过期后不再展示；销账必须双向比对写入与候选，没有证据不销账；检测/展示/写入/过期/自动兜底写 `checkpoint_event`。
12. 记忆形状：state 的 `title/status/time`、chain 的 `title/group` 放顶层；chain 的 `group` 可为空、可嵌套链（多父/环合法）；追加用 `appendGroup` 和 `expectedRevision`；`group` 更新是整体替换，必须包含全部现有成员，只传新增成员会删除其余成员；顺序是 state → chain → link；只有状态机有历史快照。
13. Skill 是模型实际遵循的协议：生命周期、Evidence、调度、幂等、召回边界变化时必须同步 `skills/` 并用测试锁住。DSH 的 skill catalog 只注入 name+description，完整正文要模型主动调 `skill`；关键 skill 名必须写进常驻协议/会话能力卡，不能指望摘要自动触发。
14. `omb_remember`/`omb_update` 必须用稳定 `callId` 派生 commandId；`systemCommandMeta` 的 UUID 不能成为工具写路径的静默回退。
15. Cordis 组合根必须把显式 `timeZone` 传给 `createRetrievalConfig`；检索层不读本地时区。
16. pgvector <0.8 不得用 `hnsw.iterative_scan`，降级 exact scan 并在迁移/启动/`omb_status` 显示。
17. 动态文件读取默认注入 `fs.realpath`；组合根漏传也必须检查符号链接逃逸。
18. T0 画像只读显式画像链：`kind=chain`、`attrs.chainRole=profile`、`profileOwner=user|workspace`、`profileKey`（用户 `default`；工作区 `workspaceId`）；用户链 `scope=global`、工作区链 `scope=project`，允许空链。T0 只注入绑定当前用户/工作区的链摘要、直接成员索引与 Sheet 预览，不注入成员正文；禁止标签画像/看板旁路与后台提取合并。不因低显著度或模糊重叠归档、合并任何原件。工作区画像只放跨会话稳定约定，任务明细写普通 memory；偏好用普通 memory `tags=["偏好"]`，可从行为提炼但正文必须保留证据；读取兼容 `tags`/`tag`/`标签`。项目事实/决定不进 T0。T0 直读画像/偏好有独立 250ms 预算，超时由服务端取消。
19. T2 手动召回先过绝对证据门（全文/锚点/连续单字，或向量 ≥0.60；向量 0.52–0.60 需同时有词法通道；结构通道只认显式 status/time），再按 0.55×最高分过滤；全部过滤返回 `weak-relevance` 与“无强相关记忆”，T1 空结果不注入。
20. 生产数据库、profile 和真实用户会话不得用于实验。
21. 链嵌套只用 `group`/`chain_member`，允许链嵌链、多父与环，遍历必须 visited + 深度上限（8）；动态 `reference` 仍是计算依赖，解析栈必须检测环并限制深度（8），两类关系不得混用。嵌套成员变更写 `origin='nest'` 依赖边，与 reference/link 共用同写事务失效与事件刷新。
22. 上下文注入遵循三态：空则完全无内容（不注入 header/空壳）；需要反馈的空结果给明确提示（如 T2“无强相关记忆”）；应当动态生成的内容按当前绑定/结构/预算生成，不每轮重复固定大段。
23. 待分配实体保留元数据和图谱，以 `transfer_binding` 与可用视图隔离常规读取和巩固；新读写路径不得绕过等待标记。自动分配只认当前宿主清单的强身份和空闲信号。可移植动态表达式不继承源缓存和宿主执行能力。旧迁移账本只决定是否开放核对；无快照的未知来源批次必须逐项确认、备份并手动指定目标。
24. `029` 的片段与目录均为派生索引。召回必须走可见视图复核；一个实体多个窗口不重复投票，严格门不能跨窗口凑切面。目录只沿 `contains`，状态历史只沿 `revision`。变更写路径要覆盖回滚、导入、旧库回填与中断续建。
25. 兼容 billion-context 时不代理模型请求，不接管上下文压缩。已知压缩工具、解压回放与摘要不得作为用户要求、采用或外部验证。新增工具或协议必须量化默认提示开销。
26. 共现以真实 T1/T2 展示、每会话至多一次为统计单位；保留对照机会与完整比较族。版本化推断链接不创建动态依赖、不传递，撤销后不自动重建。候选剪枝须在同一快照验证过滤条件；检索优先级不改写原始门控分。能力卡与检查点共用 800 字符，只有完整展示才计 shown。
27. 市场包安装与数据库就绪分开，不使用 `postinstall` 执行 DDL。Web 结构检查仅同源 owner 可读，不触发启动或迁移。后台默认使用已有的独立受限迁移连接；只升级经过同库证明、账本达到 `011` 且为已发布前缀的既有数据库。当前宿主的 Agent（含子 Agent）须可核验且空闲；唤醒或卸载取消未提交的迁移。迁移在一个串行事务内复核和应用，提交后用运行角色复核结构和权限才恢复记忆；不提升权限，不阻塞 Agent 或非 OMB 工具。

## 文档与提交

- 只维护当前文档：`README.md`、`docs/ARCHITECTURE.md`、`docs/CONTRIBUTING.md`、`docs/SECURITY.md`、`AGENTS.md`、`THIRD_PARTY_NOTICES.md`。
- 文档和注释里的版本号只用于 `since`、迁移编号或已发布事实；不要写“当前 7.x.y”式的旧版本，也不要把旧版本号当通用示例。
- 项目许可证以 `LICENSE`、`COPYRIGHT`、`package.json` 的 `GPL-3.0-only` 为准。
- 不提交历史计划、审查快照、个人记录、本机绝对路径、会话日志、数据库转储或凭据。
- 提交信息 `type: subject`，空行后编号正文；正文必须真实换行，不能出现字面量 `\n`。
- 作者/提交者：`苏拾柒 <seventeen_su@proton.me>`；维护者可直接 push `main`，第三方走 PR + Merge commit。
- 发布用 annotated tag + GitHub Release，首行标注当前 DSH 适配版本。
- 发布闸门：`typecheck`/`lint`/`test`/`test:pg`/`build` 和构建一致性检查全过；没跑的检查写“未验证”。
