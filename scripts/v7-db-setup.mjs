#!/usr/bin/env node
/** 显式初始化或迁移；--check 只读取当前目标的迁移账本、扩展和对象哨兵。 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  describeSchemaFailure,
  ensureMigrationTarget,
  findPackageMigrations,
  inspectSchema,
  loadMigrationFiles,
  quoteIdentifier,
  runSchemaMigrations,
  withSchemaClient,
} from './v7-schema.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HELP = `用法：node scripts/v7-db-setup.mjs [--check | --help]
连接顺序：OMB_INSTALL_DATABASE_URL，未设置时使用 OMB_DATABASE_URL。
--check 只读：0 已就绪；2 已确认有待应用迁移；1 配置、连接或结构错误。
不带参数显式执行迁移；建库或安装扩展需要同一服务端的 OMB_ADMIN_DATABASE_URL。`

function note(message) { console.log(`[v7:db] ${message}`) }
function fail(message) { console.error(`[v7:db] 失败：${message}`) }

async function main(args) {
  const check = args.length === 1 && args[0] === '--check'
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(HELP)
    return 0
  }
  if (args.length !== 0 && !check) {
    fail('参数不受支持；用 --help 查看用法。本次未连接数据库。')
    return 1
  }
  const url = process.env.OMB_INSTALL_DATABASE_URL?.trim() || process.env.OMB_DATABASE_URL?.trim()
  if (!url) {
    fail('未配置 OMB_INSTALL_DATABASE_URL 或 OMB_DATABASE_URL；本次未连接数据库。')
    return 1
  }
  const migrations = loadMigrationFiles(findPackageMigrations(ROOT))
  if (check) {
    const report = await withSchemaClient(url, client => inspectSchema(client, migrations))
    if (report.state === 'conflict') {
      fail(`${report.reason}；本次未写入`)
      return 1
    }
    if (report.state === 'pending') {
      note(`待应用：${report.pending.join(', ')}${report.reason === undefined ? '' : `；${report.reason}`}；本次未写入`)
      return 2
    }
    note('数据库迁移已就绪；本次未写入')
    return 0
  }

  const runtimeRole = process.env.OMB_RUNTIME_ROLE?.trim()
  await ensureMigrationTarget(url, process.env.OMB_ADMIN_DATABASE_URL, migrations)
  const report = await withSchemaClient(url, client => runSchemaMigrations(client, migrations, {
    ...(runtimeRole ? { grant: tx => grantRuntimeRole(tx, runtimeRole) } : {}),
  }))
  note(`已应用 ${report.applied.length} 个迁移；总计 ${report.total} 个`)
  if (runtimeRole) note('已补齐 OMB 运行角色权限')
  if (report.upgrading && report.applied.includes('028_transfer_waiting.sql')) {
    note('已从旧迁移库升级；曾导入默认工作区的记忆可在“等待迁移”中核对，本次未改变归属。')
  }
  const version = /^\d+(?:\.\d+)*(?:[A-Za-z0-9._+-]*)$/u.test(report.vectorVersion ?? '') ? report.vectorVersion : undefined
  const [major = 0, minor = 0] = version?.split('.').map(value => Number.parseInt(value, 10)) ?? []
  note(`pgvector=${version ?? 'unknown'}，vectorMode=${major > 0 || minor >= 8 ? 'iterative' : 'exact'}`)
  return 0
}

/** 在迁移事务内补权限；迁移和授权之间不留下半完成的账本。 */
async function grantRuntimeRole(client, runtimeRole) {
  // 由 GRANT 自身验证角色是否存在；不把任意角色名转发至诊断。
  const role = quoteIdentifier(runtimeRole)
  await client.query(`grant usage on schema omb to ${role}`)
  await client.query(`grant select, insert, update, delete on all tables in schema omb to ${role}`)
  await client.query(`grant usage, select on all sequences in schema omb to ${role}`)
  await client.query(`grant execute on all functions in schema omb to ${role}`)
  await client.query(`alter default privileges in schema omb grant select, insert, update, delete on tables to ${role}`)
  await client.query(`alter default privileges in schema omb grant usage, select on sequences to ${role}`)
  await client.query(`alter default privileges in schema omb grant execute on functions to ${role}`)
}

main(process.argv.slice(2)).then(code => { process.exitCode = code }).catch(error => {
  fail(describeSchemaFailure(error))
  process.exitCode = 1
})
