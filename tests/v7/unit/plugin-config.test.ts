import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { isValidTimeZone } from '../../../packages/v7/src/retrieval/timezone.js'
import hostPlugin, { apply, parseConfig } from '../../../plugin/v7/index.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..')

describe('v7 plugin config', () => {
  it('宿主将默认入口作为回调执行并接管清理函数，不把它当成构造器', () => {
    expect(hostPlugin).toBe(apply)
    // 只检测构造能力，不执行入口或连接数据库。
    expect(() => Reflect.construct(Object, [], hostPlugin)).toThrow(TypeError)
  })

  it('给定 urlAllowlist 当解析配置则保留 allowlist 与私网开关', () => {
    const parsed = parseConfig({
      databaseUrl: 'postgres://omb_runtime:secret@127.0.0.1:5432/omb_v7_test',
      urlAllowlist: ['https://example.com/docs'],
      urlAllowPrivateAddresses: true,
      urlTimeoutMs: 1234,
      urlMaxBytes: 2048,
    })
    expect(parsed.problems).toEqual([])
    expect(parsed.config.urlAllowlist).toEqual(['https://example.com/docs'])
    expect(parsed.config.urlAllowPrivateAddresses).toBe(true)
    expect(parsed.config.urlTimeoutMs).toBe(1234)
    expect(parsed.config.urlMaxBytes).toBe(2048)
  })

  it('给定非法 urlAllowlist 当解析配置则报问题并保持关闭', () => {
    const parsed = parseConfig({ urlAllowlist: ['https://example.com', ''] })
    expect(parsed.problems).toContain('urlAllowlist 必须是非空字符串数组')
    expect(parsed.config.urlAllowlist).toEqual([])
  })

  it('给定空配置当解析配置则 url 默认关闭，但数据库连接必须显式配置', () => {
    const parsed = parseConfig({})
    expect(parsed.config.urlAllowlist).toEqual([])
    expect(parsed.config.urlAllowPrivateAddresses).toBe(false)
    expect(parsed.config.databaseUrl).toBe('')
    expect(parsed.problems.some(problem => problem.includes('databaseUrl 未配置'))).toBe(true)
    // 时区永远落到一个显式 IANA 名称上（配置 > 宿主 > UTC），检索模块不需要自己猜。
    expect(isValidTimeZone(parsed.config.timeZone)).toBe(true)
  })

  it('无效显式运行连接不会回落到环境变量或在宿主注册工具', () => {
    vi.stubEnv('OMB_DATABASE_URL', 'postgres://omb_runtime:example@127.0.0.1:5432/omb_test')
    const get = vi.fn()
    try {
      expect(parseConfig({}).databaseProblem).toBeUndefined()
      for (const databaseUrl of ['', 42, 'postgres://127.0.0.1', 'postgres://omb:%XX@127.0.0.1/omb',
        'postgres://omb:omb@127.0.0.1/omb?host=db.example.com']) {
        expect(parseConfig({ databaseUrl }).databaseProblem).toBeDefined()
        expect(() => apply({ get }, { databaseUrl })).toThrow('OMB 数据库连接配置无效')
      }
      expect(get).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  const installUrl = 'postgres://omb_migrator:example@127.0.0.1:5432/omb_test'

  it('默认启用旧库升级，只接收宿主环境的独立迁移连接，不回退到管理或运行连接', () => {
    vi.stubEnv('OMB_AUTO_UPGRADE', undefined)
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', undefined)
    vi.stubEnv('OMB_ADMIN_DATABASE_URL', 'postgres://omb_admin:example@127.0.0.1:5432/omb_test')
    const config = { databaseUrl: 'postgres://omb_runtime:example@127.0.0.1:5432/omb_test', installDatabaseUrl: 'ignored' }
    try {
      expect(parseConfig(config).config.autoUpgrade).toBe(true)
      expect(parseConfig(config).config.installDatabaseUrl).toBeUndefined()
      vi.stubEnv('OMB_INSTALL_DATABASE_URL', ` ${installUrl} `)
      expect(parseConfig(config).config.installDatabaseUrl).toBe(installUrl)
    } finally { vi.unstubAllEnvs() }
  })

  it('显式关闭及非法设置不传入迁移连接，保留配置优先于环境变量', () => {
    vi.stubEnv('OMB_INSTALL_DATABASE_URL', installUrl)
    vi.stubEnv('OMB_AUTO_UPGRADE', '0')
    try {
      expect(parseConfig({}).config.installDatabaseUrl).toBeUndefined()
      expect(parseConfig({ autoUpgrade: true }).config.installDatabaseUrl).toBe(installUrl)
      vi.stubEnv('OMB_AUTO_UPGRADE', '1')
      expect(parseConfig({}).config.installDatabaseUrl).toBe(installUrl)
      expect(parseConfig({ autoUpgrade: false }).config.installDatabaseUrl).toBeUndefined()
      const invalidConfig = parseConfig({ autoUpgrade: 'true' })
      expect(invalidConfig.config.installDatabaseUrl).toBeUndefined()
      expect(invalidConfig.problems).toContain('autoUpgrade 必须是 boolean')
      vi.stubEnv('OMB_AUTO_UPGRADE', 'invalid')
      const invalidEnv = parseConfig({})
      expect(invalidEnv.config.autoUpgrade).toBe(false)
      expect(invalidEnv.config.installDatabaseUrl).toBeUndefined()
      expect(invalidEnv.problems).toContain('OMB_AUTO_UPGRADE 必须是 0/1、true/false')
      vi.stubEnv('OMB_AUTO_UPGRADE', ' ')
      expect(parseConfig({}).config.autoUpgrade).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

  it('给定非 loopback 仍用公开 omb:omb 当解析配置则报错，不允许静默连生产', () => {
    const parsed = parseConfig({ databaseUrl: 'postgres://omb:omb@db.example.com:5432/omb' })
    expect(parsed.problems.some(problem => problem.includes('禁止使用公开的 omb:omb'))).toBe(true)
  })

  it('给定显式 loopback 连接当解析配置则保留，不再需要内置默认值', () => {
    const parsed = parseConfig({ databaseUrl: 'postgres://omb_runtime:secret@127.0.0.1:5432/omb' })
    expect(parsed.config.databaseUrl).toBe('postgres://omb_runtime:secret@127.0.0.1:5432/omb')
    expect(parsed.problems.some(problem => problem.includes('databaseUrl'))).toBe(false)
    // 公开安装默认不初始化数据库。
    expect(parsed.config.autoMigrate).toBe(false)
    // 生产默认不再维护 preference_board 兼容投影，避免偏好写入的额外写放大。
    expect(parsed.config.legacyPreferenceBoard).toBe(false)
  })

  it('给定时区配置当解析配置则保留 IANA 名称，非法值报问题并回落到宿主时区', () => {
    expect(parseConfig({ timezone: 'Asia/Shanghai' }).config.timeZone).toBe('Asia/Shanghai')

    const fallback = parseConfig({})
    const invalid = parseConfig({ timezone: 'Not/AZone' })
    expect(invalid.problems.some(problem => problem.includes('timezone'))).toBe(true)
    expect(invalid.config.timeZone).toBe(fallback.config.timeZone)
    expect(isValidTimeZone(invalid.config.timeZone)).toBe(true)
  })

  it('Cordis 组合根把显式 timeZone 传给 createRetrievalConfig，不在检索层读本地时区', () => {
    const source = readFileSync(join(REPO_ROOT, 'plugin/v7/apply.ts'), 'utf8')
    expect(source).toContain('createRetrievalConfig({ timezone: config.timeZone })')
    expect(source).not.toContain('process.env.TZ')
  })

  it('给定冷却轮数配置/环境变量当解析配置则保留，非法值回落默认 3', () => {
    const saved = process.env.OMB_RECALL_COOLDOWN_TURNS
    delete process.env.OMB_RECALL_COOLDOWN_TURNS
    try {
      expect(parseConfig({}).config.recallCooldownTurns).toBe(3)
      expect(parseConfig({ recallCooldownTurns: 0 }).config.recallCooldownTurns).toBe(0)
      expect(parseConfig({ recallCooldownTurns: 5 }).config.recallCooldownTurns).toBe(5)

      const invalid = parseConfig({ recallCooldownTurns: 21 })
      expect(invalid.problems.some(problem => problem.includes('recallCooldownTurns'))).toBe(true)
      expect(invalid.config.recallCooldownTurns).toBe(3)

      process.env.OMB_RECALL_COOLDOWN_TURNS = '4'
      expect(parseConfig({}).config.recallCooldownTurns).toBe(4)
      // 配置字段优先于环境变量。
      expect(parseConfig({ recallCooldownTurns: 2 }).config.recallCooldownTurns).toBe(2)

      process.env.OMB_RECALL_COOLDOWN_TURNS = 'not-a-number'
      const badEnv = parseConfig({})
      expect(badEnv.problems.some(problem => problem.includes('OMB_RECALL_COOLDOWN_TURNS'))).toBe(true)
      expect(badEnv.config.recallCooldownTurns).toBe(3)
    } finally {
      if (saved === undefined) delete process.env.OMB_RECALL_COOLDOWN_TURNS
      else process.env.OMB_RECALL_COOLDOWN_TURNS = saved
    }
  })
})
