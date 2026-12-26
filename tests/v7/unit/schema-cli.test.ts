import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertSameDatabase, findPackageMigrations, loadMigrationFiles } from '../../../scripts/v7-schema.mjs'

function cli(script: 'v7-install' | 'v7-db-setup', args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
    encoding: 'utf8', timeout: 5_000,
    env: { ...process.env, OMB_DATABASE_URL: '', OMB_INSTALL_DATABASE_URL: '', OMB_ADMIN_DATABASE_URL: '',
      OMB_RUNTIME_ROLE: '', OMB_INSTALL_STRICT: '', OMB_INSTALL_SETUP: '', ...env },
  })
  if (result.error !== undefined) throw result.error
  return { code: result.status, out: result.stdout + result.stderr }
}

const runtime = 'postgres://runtime:private-runtime@127.0.0.1:6543/omb_cli_test'
const migrator = 'postgres://migrator:private-migrator@127.0.0.1:6543/omb_cli_test'

describe('数据库检查 CLI 契约', () => {
  it('帮助、未知参数和缺连接不会启动检查或迁移；仅已知 pending 可用退出码 2', () => {
    expect(cli('v7-db-setup', ['--help'], { OMB_INSTALL_DATABASE_URL: 'not-a-dsn' })).toMatchObject({ code: 0, out: expect.stringContaining('只读') })
    expect(cli('v7-db-setup', ['--check', '--apply'], { OMB_INSTALL_DATABASE_URL: 'not-a-dsn' })).toMatchObject({ code: 1, out: expect.stringContaining('本次未连接') })
    expect(cli('v7-db-setup', ['--check'])).toMatchObject({ code: 1, out: expect.stringContaining('未配置') })
  })

  it('仅迁移授权可触发安装器写入；strict 缺配置失败，显式 skip 总先行', () => {
    expect(cli('v7-install')).toMatchObject({ code: 0, out: expect.stringContaining('数据库未配置') })
    expect(cli('v7-install', [], { OMB_INSTALL_STRICT: '1' })).toMatchObject({ code: 1, out: expect.stringContaining('数据库未配置') })
    expect(cli('v7-install', [], { OMB_INSTALL_STRICT: '1', OMB_INSTALL_SETUP: 'skip', OMB_INSTALL_DATABASE_URL: 'not-a-dsn' }))
      .toMatchObject({ code: 0, out: expect.stringContaining('跳过数据库检查与迁移') })
    const bad = cli('v7-install', [], { OMB_INSTALL_STRICT: '1', OMB_DATABASE_URL: runtime, OMB_INSTALL_DATABASE_URL: `${migrator}?port=6542` })
    expect(bad).toMatchObject({ code: 1, out: expect.stringContaining('目标不同；未执行自动迁移') })
    expect(bad.out).not.toMatch(/private-(runtime|migrator)|postgres:\/\//u)
    expect(cli('v7-install', [], { OMB_DATABASE_URL: runtime, OMB_INSTALL_DATABASE_URL: `${migrator}?host=127.0.0.2` })).toMatchObject({ code: 0, out: expect.stringContaining('未执行自动迁移') })
  })

  it('按 node-postgres 实际端口、主机及库名判等，不把不同角色当不同库', () => {
    expect(() => assertSameDatabase(runtime, migrator)).not.toThrow()
    expect(() => assertSameDatabase(runtime, `${migrator}?port=6542`)).toThrow('目标不同')
    expect(() => assertSameDatabase(runtime, `${migrator}?host=127.0.0.2`)).toThrow('目标不同')
    expect(() => assertSameDatabase(runtime, `${migrator}_other`)).toThrow('目标不同')
    expect(() => assertSameDatabase(
      'postgresql:///omb_cli_test?host=%2Ftmp%2FA&port=6543',
      'postgresql:///omb_cli_test?host=%2Ftmp%2Fa&port=6543',
    )).toThrow('目标不同')
  })

  it('发布物选择 manifest 绑定的代际，源码有目录则维持源码优先，不接受空的发布迁移', async () => {
    const root = await mkdtemp(join(tmpdir(), 'omb-cli-publication-'))
    try {
      const published = join(root, 'lib-gen/v7-g2/plugin/v7/migrations')
      await mkdir(published, { recursive: true })
      await mkdir(join(root, 'lib-gen/v7-g9/plugin/v7/migrations'), { recursive: true })
      await writeFile(join(root, 'package.json'), JSON.stringify({ exports: { './v7': './lib-gen/v7-g2/plugin/v7/index.js' } }))
      expect(findPackageMigrations(root)).toBe(published)
      expect(() => loadMigrationFiles(published)).toThrow('迁移文件不完整')
      const source = join(root, 'packages/v7/src/adapters/postgres/migrations')
      await mkdir(source, { recursive: true })
      expect(findPackageMigrations(root)).toBe(source)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
