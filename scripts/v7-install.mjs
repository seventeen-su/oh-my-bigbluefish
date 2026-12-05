#!/usr/bin/env node
/**
 * 安装期初始化：DSH/插件市场安装包时由 `postinstall` 自动执行。
 *
 * 只做一件事：在提供了迁移角色连接时调用 `v7-db-setup.mjs`。没有连接、连接失败
 * 或宿主禁止安装脚本时不让整个安装失败；插件启动时会用显式配置错误提示用户。
 * 需要把初始化失败当成安装失败时设 `OMB_INSTALL_STRICT=1`。
 *
 * 环境变量：
 * - `OMB_INSTALL_DATABASE_URL`：迁移角色连接；安装器只认这个变量，避免把运行态
 *   `OMB_DATABASE_URL` 误当成迁移连接而在 `pnpm install` 时自动执行 DDL
 * - `OMB_ADMIN_DATABASE_URL`：目标库/扩展缺失时的管理连接
 * - `OMB_RUNTIME_ROLE`：可选，迁移后给运行角色补 omb DML/序列权限
 * - `OMB_INSTALL_SETUP=0|false|skip`：明确跳过自动初始化
 * - `OMB_INSTALL_STRICT=1`：初始化失败时以非零退出码结束安装
 */
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SETUP = join(ROOT, 'scripts', 'v7-db-setup.mjs')
const skip = (process.env.OMB_INSTALL_SETUP ?? '').trim().toLowerCase()

function note(message) {
  process.stdout.write(`[v7:install] ${message}\n`)
}

if (skip === '0' || skip === 'false' || skip === 'skip') {
  note('已通过 OMB_INSTALL_SETUP 跳过数据库初始化')
  process.exit(0)
}

const databaseUrl = process.env.OMB_INSTALL_DATABASE_URL
if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  note('跳过数据库初始化：未设置 OMB_INSTALL_DATABASE_URL')
  note('首次启动前请按 docs/SECURITY.md 用迁移角色执行一次 scripts/v7-db-setup.mjs')
  process.exit(0)
}

note('开始数据库初始化（迁移角色）')
const result = spawnSync(process.execPath, [SETUP], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: false,
  env: {
    ...process.env,
    OMB_DATABASE_URL: databaseUrl,
    OMB_INSTALL_DATABASE_URL: databaseUrl,
  },
})

if (result.status === 0) {
  note('数据库初始化完成')
  process.exit(0)
}

const reason = result.error instanceof Error ? result.error.message : `exit ${result.status ?? 'unknown'}`
if (process.env.OMB_INSTALL_STRICT === '1') {
  process.stderr.write(`[v7:install] 数据库初始化失败（${reason}）；OMB_INSTALL_STRICT=1，安装中止。\n`)
  process.exit(1)
}
process.stderr.write(
  `[v7:install] 数据库初始化未完成（${reason}）。安装继续；`
  + '首次启动前按 docs/SECURITY.md 用迁移角色执行一次 scripts/v7-db-setup.mjs。\n',
)
process.exit(0)
