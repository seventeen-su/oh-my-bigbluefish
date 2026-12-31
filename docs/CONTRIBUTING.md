# 参与开发

## 环境

- Node.js 24+
- pnpm 11+
- PostgreSQL 17 + `vector`、`pg_trgm` 扩展；`pgvector >= 0.8` 才使用迭代扫描，低版本按 exact scan 运行

```powershell
pnpm install
```

### 本地首次初始化

以下连接串只用于本机 loopback 开发；公开安装必须显式配置，不能依赖内置默认。全新 PostgreSQL 先由管理角色创建角色、库和扩展（在 `psql` 中执行一次）：

```sql
create role omb_migrator login password '<migrator-password>';
create role omb_runtime login password '<runtime-password>';
create database omb owner omb_migrator;
\c omb
create extension if not exists vector;
create extension if not exists pg_trgm;
```

然后设置迁移连接并执行初始化。`v7:db:setup` 用 `OMB_INSTALL_DATABASE_URL`（迁移角色）建 schema/迁移；`OMB_RUNTIME_ROLE` 可选，用于把 `omb` 表的 DML/序列权限一次授给运行角色：

```powershell
$env:OMB_ADMIN_DATABASE_URL = "postgres://postgres:<admin-password>@127.0.0.1:5432/postgres"
$env:OMB_INSTALL_DATABASE_URL = "postgres://omb_migrator:<migrator-password>@127.0.0.1:5432/omb"
$env:OMB_RUNTIME_ROLE = "omb_runtime"
pnpm v7:db:setup
```

之后运行态和测试分别使用运行角色/测试库；测试库名必须含 `test`，不要把测试指向生产库：

```powershell
$env:OMB_DATABASE_URL = "postgres://omb_runtime:<runtime-password>@127.0.0.1:5432/omb"
$env:OMB_TEST_DATABASE_URL = "postgres://omb_migrator:<migrator-password>@127.0.0.1:5432/omb_v7_test"
```

`v7:db:setup` 不再内置 `postgres` 超管默认；目标库/扩展缺失时才需要 `OMB_ADMIN_DATABASE_URL`。

`pnpm v7:bench` 必须显式指定 `OMB_BENCH_DATABASE_URL`，库名含独立的 `test` 或 `bench` 段。基准默认清空夹具并重建索引，复用模式仍会写入；只使用可丢弃的隔离库。小规模运行只能验证流程，不能作为全量性能达标证据。

片段、状态与目录变更需复测 `tests/v7/integration/recall-fabric.test.ts` 的旧库升级、分批续建和业务行一致性，以及 `tests/v7/unit/evidence-pack.test.ts` 的窗口、预算和压缩回放。标准基准主要衡量普通短写路径，不代替长文、密集图谱或真实会话的负载测试。报告首轮和复用的实际值，不调整预算掩盖超限。

### 市场安装与迁移验收

包管理只负责落盘与加载，OMB 不注册 `postinstall`。宿主详情页提供只读结构检查。`v7:db:setup --check` 通过实际连接读取同一快照下的账本与必要对象，不依赖包安装输出，也不隐式写入。`v7:install` 保留作显式运维入口：只有 `OMB_INSTALL_DATABASE_URL` 可授权它执行迁移，仅有 `OMB_DATABASE_URL` 时只检查。自动化脚本中设置 `OMB_INSTALL_STRICT=1`，使未验证返回非零；`OMB_INSTALL_SETUP=0` 是明确跳过，不证明数据库就绪。

## 分支与 PR

- `main` 受保护：只有维护者可以直接 push；第三方开发者请 fork 后提交 PR。
- PR 必须由维护者审核并批准后合并。
- 合并使用 **Merge commit**：保留 PR 中每个提交的作者、committer、提交信息和 SHA 语义，不 squash、不 rebase。
- 不要强推已推送的 PR 分支；需要更新时追加提交。
- PR 标题和提交信息使用 `type: subject`，空行后写编号正文：

```text
fix: 修复某条召回路径的重复注入

1. 复现条件与根因。
2. 修复方式与影响范围。
3. 新增回归测试。
```

正文必须使用真实换行，不能出现字面量 `\n`。

## 提交前检查

```powershell
pnpm v7:typecheck
pnpm v7:lint
pnpm v7:test
pnpm v7:test:pg
pnpm v7:build
```

PR 应同时包含失败复现和修复后的回归测试。没有跑过的检查不要写成已验证。

宿主适配变更先构建，再将 `OMB_DSH_TEST_INSTALL_DIRS` 指向可解析 DSH 依赖的安装目录（多目录用平台路径分隔符）。`tests/v7/unit/dsh-version.test.ts` 使用宿主检查器验证兼容范围，`tests/v7/unit/dsh-workspace-host.test.ts` 在临时目录挂载真实工作区注册表，核对旧版路径和默认环境主目录变更。`tests/v7/unit/upgrade-activity-host.test.ts` 验证真实 AgentLoop 的运行、创建、忙闲和卸载事件。这些测试不启动或修改用户 profile。

在隔离库运行 `tests/v7/integration/plugin-lifecycle.test.ts`，用实际 Loader 核对发布物装配、禁用、连接回收、重新启用和技能正文。升级改变时同时覆盖 `tests/v7/integration/schema-readiness.test.ts` 与 `tests/v7/integration/market-upgrade.test.ts`，用独立角色核对只读状态、默认迁移、异库拒绝、唤醒撤回、原行保留与提交后的权限复核。

召回改动用脱敏的固定候选回放同时检查漏报和误报，再用隔离 PostgreSQL 验证宿主投递。固定候选的命中率不代表线上检出率。旧导入恢复同时覆盖新建库、旧库跨迁移边界、过期确认、事务回滚和二次提交。

## 代码规则

- 保持 `domain <- ports <- app/retrieval/recall/jobs <- adapters <- plugin/v7` 的依赖方向。
- 不把宿主机、网络、文件系统能力带进 `domain`；动态代码只能在 QuickJS 沙箱执行。
- 热路径不调用 LLM；嵌入不可用时标 `unavailable`，不要伪造向量。
- 写路径必须保持属性、视图、审计和 outbox 同事务。
- 状态更新必须带 `expectedRevision`；冲突要返回完整差异。
- 后台任务用事件、timer 和 CAS，不要新增固定轮询。
- 新增数据库迁移后不要修改已发布迁移文件；迁移校验和变化会被拒绝。

## 文档与隐私

- 只维护当前实现相关的最小文档：`docs/ARCHITECTURE.md`、`docs/CONTRIBUTING.md`、`docs/SECURITY.md` 和 README。
- 不提交历史计划、审查快照、个人工作记录或大段本机探测日志。
- 不提交本机绝对路径、用户名、会话日志、数据库转储、密钥、令牌或 profile 私有配置。
- 示例路径使用 `<workspace>`、`<home>` 或环境变量，不要写具体机器目录。
- 许可证和第三方组件清单统一维护在 `THIRD_PARTY_NOTICES.md`。

## 报告问题

- 功能缺陷：提交 issue，附最小复现、预期行为和实际行为。
- 安全问题：不要公开细节，按 [SECURITY.md](SECURITY.md) 的方式私密报告。
