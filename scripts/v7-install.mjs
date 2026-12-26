#!/usr/bin/env node
/** 显式安装辅助入口；只认 OMB_INSTALL_DATABASE_URL 作为 DDL 授权，绝不用运行连接代替。 */
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSameDatabase, describeSchemaFailure } from './v7-schema.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SETUP = join(ROOT, 'scripts', 'v7-db-setup.mjs')
const HELP = `用法：node scripts/v7-install.mjs [--help]
默认不会把数据库未就绪当成包安装失败。仅 OMB_INSTALL_DATABASE_URL 授权迁移。
OMB_DATABASE_URL 可用于只读检查；若也设置迁移连接，两者须指向同一目标。
OMB_INSTALL_SETUP=0|false|skip 显式跳过；OMB_INSTALL_STRICT=1 要求检查或迁移成功。`

function note(message) { console.log(`[v7:install] ${message}`) }
function fail(message) { console.error(`[v7:install] ${message}`) }

function runSetup(env, check = false) {
  const result = spawnSync(process.execPath, check ? [SETUP, '--check'] : [SETUP], {
    cwd: ROOT, stdio: 'inherit', shell: false, env,
  })
  // 子进程的错误、参数和连接信息不转发；setup 已给出安全的诊断。
  return result.status === 0 ? 0 : check && result.status === 2 ? 2 : 1
}

function main(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(HELP)
    return 0
  }
  if (args.length > 0) {
    fail('参数不受支持；用 --help 查看用法。本次未连接数据库。')
    return 1
  }
  const skip = (process.env.OMB_INSTALL_SETUP ?? '').trim().toLowerCase()
  if (skip === '0' || skip === 'false' || skip === 'skip') {
    note('已通过 OMB_INSTALL_SETUP 跳过数据库检查与迁移')
    return 0
  }
  const strict = process.env.OMB_INSTALL_STRICT === '1'
  const result = status => strict ? status : 0
  const migrator = process.env.OMB_INSTALL_DATABASE_URL?.trim()
  const runtime = process.env.OMB_DATABASE_URL?.trim()
  const runtimeEnv = { ...process.env, OMB_INSTALL_DATABASE_URL: '', OMB_DATABASE_URL: runtime ?? '' }
  if (!migrator) {
    if (!runtime) {
      note('数据库未配置：缺少 OMB_DATABASE_URL 和 OMB_INSTALL_DATABASE_URL；未检查、未迁移')
      note('如果运行连接仅配置在插件中，请查看 OMB 数据库状态；首次初始化需要独立迁移角色。')
      return result(1)
    }
    note('使用 OMB_DATABASE_URL 只读检查；未授权执行迁移')
    const status = runSetup(runtimeEnv, true)
    if (status === 2) {
      note('数据库仍有待应用迁移；请备份后用迁移角色显式执行 scripts/v7-db-setup.mjs。')
    } else if (status !== 0) {
      fail('未能验证 OMB_DATABASE_URL 的数据库就绪状态；未执行迁移。')
    }
    return result(status)
  }

  if (runtime) {
    try { assertSameDatabase(migrator, runtime) } catch (error) {
      fail(describeSchemaFailure(error))
      return result(1)
    }
  }
  note('使用显式 OMB_INSTALL_DATABASE_URL 执行数据库迁移')
  const applied = runSetup({ ...process.env, OMB_INSTALL_DATABASE_URL: migrator })
  if (applied !== 0) {
    fail('数据库迁移未完成；请检查上方诊断。包安装与数据库就绪是两回事。')
    return result(1)
  }
  if (!runtime) {
    note('迁移角色目标已就绪；未设置 OMB_DATABASE_URL，尚未验证实际运行连接。')
    return 0
  }
  note('迁移完成；现在通过 OMB_DATABASE_URL 只读复核（不读取插件配置）')
  const verified = runSetup(runtimeEnv, true)
  if (verified !== 0) fail('迁移可能已经提交，但未能验证运行连接就绪；请核对目标与权限。')
  return result(verified)
}

process.exitCode = main(process.argv.slice(2))
