# AGENTS.md

维护者与 AI agent 的操作约束。当前版本 **7.4.20**；架构见 `docs/ARCHITECTURE.md`，开发流程见 `docs/CONTRIBUTING.md`，安全边界见 `docs/SECURITY.md`。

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

`OMB_DATABASE_URL` / `OMB_TEST_DATABASE_URL` 由环境提供；测试库名必须含 `test`，禁止指向生产库。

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
9. T1 自动召回必须过严格多切面门：项目名不是相关性证据；无锚点时至少 3 个内容切面，有锚点也要达到切面覆盖门槛；注入必须带实体真实 `origin`。
10. 记录会话 y 轮内不自动召回刚写实体；compaction 清该会话冷却；其他会话/子代理按 `sessionId` 独立。
11. 检查点只观察可见正文（排除 reasoning、OMB 工具回显与插件注入），每个检查点只提醒一次；会话开始与压缩后首次注入能力卡；销账必须双向比对写入与候选，没有证据不销账；检测/展示/写入/过期/自动兜底写 `checkpoint_event`。
12. 记忆形状：state 的 `title/status/time`、chain 的 `title/group` 放顶层；chain 的 `group` 创建时必填；顺序是 state → chain → link；只有状态机有历史快照。
13. Skill 是模型实际遵循的协议：生命周期、Evidence、调度、幂等、召回边界变化时必须同步 `skills/` 并用测试锁住。DSH 的 skill catalog 只注入 name+description，完整正文要模型主动调 `skill`；关键 skill 名必须写进常驻协议/会话能力卡，不能指望摘要自动触发。
14. `omb_remember`/`omb_update` 必须用稳定 `callId` 派生 commandId；`systemCommandMeta` 的 UUID 不能成为工具写路径的静默回退。
15. Cordis 组合根必须把显式 `timeZone` 传给 `createRetrievalConfig`；检索层不读本地时区。
16. pgvector <0.8 不得用 `hnsw.iterative_scan`，降级 exact scan 并在迁移/启动/`omb_status` 显示。
17. 动态文件读取默认注入 `fs.realpath`；组合根漏传也必须检查符号链接逃逸。
18. 生产数据库、profile 和真实用户会话不得用于实验。

## 文档与提交

- 只维护当前文档：`README.md`、`docs/ARCHITECTURE.md`、`docs/CONTRIBUTING.md`、`docs/SECURITY.md`、`AGENTS.md`、`THIRD_PARTY_NOTICES.md`。
- 不提交历史计划、审查快照、个人记录、本机绝对路径、会话日志、数据库转储或凭据。
- 提交信息 `type: subject`，空行后编号正文；正文必须真实换行，不能出现字面量 `\n`。
- 作者/提交者：`苏拾柒 <seventeen_su@proton.me>`；维护者可直接 push `main`，第三方走 PR + Merge commit。
- 发布用 annotated tag + GitHub Release，首行标注当前 DSH 适配版本。
- 发布闸门：`typecheck`/`lint`/`test`/`test:pg`/`build` 全过；7.4.20 基线 86 文件/1060 unit、46 文件/485 PG、`g83`/1,696,514 bytes。没跑的检查写“未验证”。
