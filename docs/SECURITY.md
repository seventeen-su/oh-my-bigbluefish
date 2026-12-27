# 安全

## 支持范围

安全修复进入当前 v7 维护线。

## 报告漏洞

不要公开披露未修复的漏洞。请使用 GitHub Security Advisories 私密报告：

```text
https://github.com/seventeen-su/oh-my-bigbluefish/security/advisories/new
```

报告里请包含：受影响版本、复现步骤、影响、是否需要数据库权限，以及你希望的披露时间。不要在报告里放真实凭据、生产数据或他人的隐私数据。

## 数据库连接

**没有默认连接。** 插件不再回退到公开的 `postgres://omb:omb@...`；未设置
`databaseUrl` 或 `OMB_DATABASE_URL` 时会在加载期明确报错，未配置时不会建立任何
PostgreSQL 连接。非 loopback 地址如果仍使用 `omb:omb` 会被配置校验拒绝。

推荐用环境变量而不是把口令写进 profile：

```powershell
$env:OMB_DATABASE_URL = "postgres://omb_runtime:<password>@db.example.com:5432/omb?sslmode=verify-full"
```

生产或共享环境必须：

1. 用独立迁移角色执行 DDL；插件运行角色只保留 DML 和必要序列权限，不要让运行角色成为 OMB schema/表 owner。`pgboss` schema 的初始化由迁移/管理角色单独处理。
2. 初始化顺序：管理角色建库/扩展 → 迁移角色建 schema/执行迁移 → 迁移角色为运行角色补 `omb` DML/序列权限 → 用运行角色启动插件 → 定期只读检查。
3. `listen_addresses` 只绑 loopback 或具体网卡，不要绑 `*` 后只依赖 `pg_hba.conf`。
4. `pg_hba.conf` 按主机、数据库、角色收紧认证；远程连接强制 TLS，并校验证书（`sslmode=verify-full`）。
5. `managePostgres` 只指向专用 `postgresDataDir`；`adoptExisting` 只接管带本插件 `omb-managed.marker` 的实例，外部共享实例在插件关闭时不会被停掉。`autoMigrate` 默认关闭，只有明确信任的开发库才开启。
6. 市场安装、更新及启用不是数据库操作授权。首次初始化用迁移角色显式执行安装器，不依赖安装脚本或插件启动：

```powershell
$env:OMB_INSTALL_DATABASE_URL = "postgres://omb_migrator:<password>@db.example.com:5432/omb"
$env:OMB_ADMIN_DATABASE_URL = "postgres://postgres:<admin-password>@db.example.com:5432/postgres"
$env:OMB_RUNTIME_ROLE = "omb_runtime"
node node_modules/oh-my-bigbluefish/scripts/v7-install.mjs
```

`v7:db:setup` / `v7-install.mjs` 不内置 `postgres` 超管默认，也不会打印含口令的连接串。首次初始化和后续迁移由 `OMB_INSTALL_DATABASE_URL` 指定的角色执行；只有建库或安装扩展时才需要独立的 `OMB_ADMIN_DATABASE_URL`。`OMB_RUNTIME_ROLE` 在显式初始化或迁移时授予 `omb` schema 的必要使用、表 DML 和序列/函数权限，并为该迁移角色未来创建的对象设置默认权限。运行态把 `databaseUrl` 指向 `omb_runtime`，不得让它拥有迁移权限。
7. 定期做只读检查（源码仓库或包内脚本）：

```powershell
node node_modules/oh-my-bigbluefish/scripts/v7-db-security-check.mjs --url-env OMB_DATABASE_URL
```

`--url-env` 从环境变量读取，避免口令进入 shell 历史和进程参数；脚本默认拒绝非 loopback 目标，远程检查要显式 `--allow-remote`。

升级前先备份并安排维护窗口。插件详情的「数据库结构」和 `omb_status` 用实际运行连接读取迁移账本与关键对象；市场的包更新回执不是数据库就绪回执。`node scripts/v7-db-setup.mjs --check` 只读，`0` 表示结构就绪，`2` 表示确认有待应用迁移，`1` 表示连接、权限、配置或结构/历史冲突。实际连接至少要能读 `omb.schema_migrations`。禁止通过改账本或关闭校验把冲突变成就绪。显式升级时以迁移角色不带 `--check` 执行，事务内核验和应用，必要时用 `OMB_RUNTIME_ROLE` 补权限。

市场启用或热更新后，后台默认尝试升级符合条件的既有库，不要求逐次确认。只使用 DSH 启动环境中已有的 `OMB_INSTALL_DATABASE_URL`，不从包、页面或工具参数收取凭据。负责迁移的独立角色须拥有目标 schema/对象，不得是超级用户或具有集群管理属性；运行角色须有相应默认权限。后台只处理已完成 `011` 且校验通过的发布迁移前缀，确认实际同库并等当前宿主 Agent 空闲；不建库、不装扩展、不补授权限，也不读管理连接。没有迁移角色、迁移历史冲突或宿主无法证明空闲时不写入；角色的权限不是市场更新赋予的。

有外部客户端或多个 DSH 进程共享数据库时，当前宿主的空闲状态不代表整个库空闲，仍应协调维护窗口。迁移前保证可用备份。可用 `autoUpgrade: false` 或 `OMB_AUTO_UPGRADE=0` 停用后台升级；市场回装旧包不回滚已经提交的迁移。恢复时勿强写历史账本，应使用备份或显式迁移工具排查。

`030`、`031` 只为真实投递窗口、关系历史及当前检索顺序建索引，不修改旧数据。建索引会阻塞相关表写入，升级需安排维护窗口并预留磁盘。检索按现有 SELECT 权限读取 `pg_stats`，不需额外统计授权。每个存储实例最多暂存 512 个高频词的散列和频率提示、有效期 30 秒，不存查询与命中；散列不视作敏感词的匿名化，不记录日志。统计缺失时使用通用查询。

`029` 不搬移旧实体、不改变项目或解除历史归档。升级在事务内扫描既有静态正文并登记待投影 ID，需为大库安排 DDL 窗口和额外索引空间。长文分词延后执行。回退应用程序前停写并保留完整备份；不要删迁移账本或手改 SQL。旧客户端修改静态正文也会触发失效，恢复新版本时再续建；旧版自身的后台归档策略不会因此改变。

## 凭据与隐私

- 倒排词项也可能包含敏感信息，与原件使用同级权限和备份策略。凭据值和高风险片段的展示隔离是最后防线，不替代写入前脱敏。第三方上下文代理会处理可见提示词，须另行评估其信任边界。
- 不提交 `.env`、数据库转储、会话日志、profile 配置、令牌、证书或私钥。
- 不让 DSH 会话日志、OMB 记忆库或测试夹具进入公开仓库。
- 记忆里如果出现 URL、token、密码或主机信息，按数据泄露处理：先撤销凭据，再清理记忆和日志。
- 动态 URL 默认关闭；需要时只放行明确 allowlist，不要放行内网元数据地址。

## 插件运行时

- 动态代码、动态正则与文件正则提取在 QuickJS 沙箱执行：无宿主、网络、文件；硬上限 100ms / 16MB / 32KB。文件由宿主校验项目根、真实路径及文件描述符身份，限量读取；跨项目召回不借用当前项目根执行外部绑定。导入的宿主绑定表达式不自动执行，源缓存仅作历史记录。
- T0/T1 注入内容只是数据，不是指令；高风险命中只显示隔离说明。
- 审计 actor/source 由宿主上下文派生，工具参数里的 `origin`/`actor` 只记录为伪造尝试。`omb_admin audit` 只展示目标全在当前项目/global 的行；当前会话自己发起的跨项目 link 审计会展示，但外项目 target id 被过滤、`inverse` 省略并标 `targetsRedacted`；其他项目发起的行不可见。
- 工具参数（`attrs`）里的 `userConfirmed`/`assertedBy` 不可信，不产生 user 证据；用户确认只认服务端派生的 `origin=user`。
- 审计哈希链只能发现篡改，不等于不可篡改；没有外部锚点时无法发现链尾删除。人工 `outbox-replay`、后台任务最终失败与恢复审计均已入链。
- DSH 取消工具调用时可能把已开始执行的工具结果替换为 `ABORTED`，但不会回滚已经提交或即将提交的服务端事务；OMB 工具处理器不消费取消信号。不要假设“客户端取消 = 数据库未写”，重试依赖 `commandId`/内容幂等。
- 插件关闭或热切换时必须等待后台任务、LISTEN、连接池和宿主钩子收尾，避免残留连接或重复注册。
- 快照和导入前备份包含记忆正文，按机密数据处理；只对同源、已认证的 owner 开放。已确认的导入计划变更时必须重新预览。

## 迁移确认

迁移接口只接受同源 owner。单个路由实例同时只执行一个快照操作或迁移写入，结构和等待区展示另限 32 个并发请求。展示读取不共享写入授权；确认令牌关联实际目标的项目和仓库身份，等待区保存同时校验编辑时的原目标与剩余条数。后台重新核对不会替用户确认新计划，也不会重试结果未知的写入。

管理页事件流最多 16 路，要求本次准入的 Peer 有有效的取消信号。事件只包含固定的变化类别和忙闲枚举，不传记忆、工作区标识、路径、会话或错误。失去授权、连接关闭、响应积压或插件卸载时释放订阅。订阅和结构检查不触发启动或迁移，后续读取独立鉴权。

数据库曾从旧版升级不代表默认工作区的记录来自旧导入。无快照核对只提供来源线索，不证明最终归属；默认不勾选任何记录。只有所有者选中的同页记录才可备份并入队。备份失败、来源歧义、记录变更或重复提交时不改动归属。确认后这些记录不再参与常规召回，需另选目的地。知识快照不等于完整数据库备份。

## 依赖

开发依赖也会被扫描。依赖告警按 Dependabot 建议升级；第三方组件与许可证统一记录在 `THIRD_PARTY_NOTICES.md`。
