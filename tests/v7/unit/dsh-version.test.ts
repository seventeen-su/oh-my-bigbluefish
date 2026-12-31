import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, delimiter, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  name: string
  version: string
  engines: { dsh: string }
}

const patchPath = fileURLToPath(new URL('../../../cordis.patch.v7.yml', import.meta.url))

// 普通单测不安装宿主。可显式传入一个或多个隔离 npm 安装根，直接跑发布物的检查器。
const dshInstalls = (process.env.OMB_DSH_TEST_INSTALL_DIRS ?? '').split(delimiter).filter(Boolean)

const targetVersion = '0.4.0-rc.2'
const admittedVersions = [
  '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5',
  '0.2.3-alpha.1', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4',
  '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5',
  '0.3.1-rc.1', '0.3.1', '0.3.2-rc.1',
  '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', targetVersion,
  // 构造的边界值只验证比较器，不代表对应宿主已发布或通过运行验证。
  '0.4.0', '0.4.1-alpha.1', '0.5.0-rc.1', '0.5.0',
] as const

describe('DSH 声明兼容范围', () => {
  it('保持双端包含的版本要求，包括最低预发行版', () => {
    expect(manifest.engines.dsh).toBe('>=0.2.2-rc.2 <=0.5.0')
  })

  it('安装说明与适配目标和包声明一致', () => {
    const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8')
    expect(readme).toContain(`DSH \`${targetVersion}\``)
    expect(readme).toContain(`\`${manifest.engines.dsh}\``)
  })

  for (const location of dshInstalls) {
    it(`使用发布的 DSH 检查器验证边界与预发行语义 (${basename(location)})`, async () => {
      const require = createRequire(resolve(location, 'package.json'))
      const modulePath = pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href
      const { evaluatePluginCompatibility, getDshRuntimeVersion, loadOverlayPatches } = await import(modulePath) as {
        evaluatePluginCompatibility(manifest: object, exemptions?: object, version?: string): unknown
        getDshRuntimeVersion(): string
        loadOverlayPatches(binName: string, path: string): unknown
      }
      expect(evaluatePluginCompatibility(manifest), getDshRuntimeVersion()).toBeUndefined()
      for (const version of admittedVersions) {
        expect(evaluatePluginCompatibility(manifest, {}, version), version).toBeUndefined()
      }
      for (const version of ['0.2.2-rc.1', '0.5.1-alpha.1', '0.5.1']) {
        expect(evaluatePluginCompatibility(manifest, {}, version), version).toMatchObject({
          requirements: { 'engines.dsh': manifest.engines.dsh },
          exempted: false,
        })
      }
      expect(loadOverlayPatches('dsh', patchPath)).toEqual([{
        insert: [{ id: 'omb-v7', name: manifest.name, inject: ['tools', 'skills', 'systemPrompt'] }],
      }])
    })
  }
})
