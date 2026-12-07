import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface DeployIssue {
  readonly field: string
  readonly expected: string
  readonly actual: string
  readonly hint: string
}

interface ExpectedBuild {
  readonly version: string
  readonly pointer: string
  readonly generation: string
  readonly clientPointer?: string
}

interface DeployVerifyModule {
  expectedBuildOf(input: {
    packageJson?: Record<string, unknown>
    versionManifest?: Record<string, unknown>
  }): ExpectedBuild
  verifyDeployedArtifacts(input: {
    expected: ExpectedBuild
    deployedPackage?: Record<string, unknown>
    deployedManifest?: Record<string, unknown>
    bundleExists?: boolean
    clientBundleExists?: boolean
  }): { ok: boolean; issues: readonly DeployIssue[] }
  verifyDeployedDirectory(input: {
    deployedDir: string
    expected: ExpectedBuild
  }): { ok: boolean; issues: readonly DeployIssue[] }
  describeDeployIssues(issues: readonly DeployIssue[]): string
}

// 部署脚本是 node ESM（.mjs），不被 tsconfig 类型检查；这里按运行时契约导入。
const verifyUrl = new URL('../../../scripts/lib/deploy-verify.mjs', import.meta.url).href
const verify = await import(verifyUrl) as DeployVerifyModule
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omb-deploy-verify-'))
  tempDirs.push(dir)
  return dir
}

function writeJson(dir: string, name: string, value: unknown): void {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** 从仓库真源读取，避免每次版本 bump 都手改测试常量。 */
const SOURCE_PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
  version: string
  exports: Record<string, string>
}
const SOURCE_MANIFEST = JSON.parse(readFileSync(join(REPO_ROOT, 'version-manifest.json'), 'utf8')) as {
  version: string
}
const SOURCE_POINTER = SOURCE_PACKAGE.exports['./v7'] ?? ''
const EXPECTED: ExpectedBuild = {
  version: SOURCE_MANIFEST.version,
  pointer: SOURCE_POINTER,
  generation: /v7-g(\d+)/.exec(SOURCE_POINTER)?.[1] ?? 'unknown',
}

function packageJson(version = EXPECTED.version, pointer = EXPECTED.pointer, clientPointer?: string): Record<string, unknown> {
  return {
    name: 'oh-my-bigbluefish',
    version,
    ...(clientPointer === undefined ? {} : { dsh: { client: { platform: 'web' } } }),
    exports: {
      './package.json': './package.json',
      './v7': pointer,
      ...(clientPointer === undefined ? {} : { './client': clientPointer }),
    },
    main: pointer,
  }
}

function versionManifest(version = EXPECTED.version): Record<string, unknown> {
  return { major: 7, version, description: 'test' }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('部署后版本守卫 expectedBuildOf', () => {
  it('package.json 与 version-manifest.json 一致时返回版本与构建代际', () => {
    expect(verify.expectedBuildOf({
      packageJson: packageJson(),
      versionManifest: versionManifest(),
    })).toEqual(EXPECTED)
  })

  it('声明 dsh.client 时必须同时声明 exports["./client"]，并返回浏览器指针', () => {
    const clientPointer = './lib-gen/v7-g100/client.js'
    expect(verify.expectedBuildOf({
      packageJson: packageJson(EXPECTED.version, EXPECTED.pointer, clientPointer),
      versionManifest: versionManifest(),
    })).toMatchObject({ clientPointer })
    expect(() => verify.expectedBuildOf({
      packageJson: {
        name: 'oh-my-bigbluefish',
        version: EXPECTED.version,
        dsh: { client: { platform: 'web' } },
        exports: { './v7': EXPECTED.pointer },
      },
      versionManifest: versionManifest(),
    })).toThrow(/exports\["\.\/client"\]/u)
  })

  it('版本漂移或缺少 exports["./v7"] 时直接失败，不产生一次错误部署', () => {
    expect(() => verify.expectedBuildOf({
      packageJson: packageJson('7.3.0'),
      versionManifest: versionManifest(),
    })).toThrow(/版本漂移/u)
    expect(() => verify.expectedBuildOf({
      packageJson: { name: 'oh-my-bigbluefish', version: EXPECTED.version, exports: {} },
      versionManifest: versionManifest(),
    })).toThrow(/exports\["\.\/v7"\]/u)
  })
})

describe('部署后版本守卫 verifyDeployedArtifacts', () => {
  it('目标 package/manifest/bundle 与构建一致时通过', () => {
    const result = verify.verifyDeployedArtifacts({
      expected: EXPECTED,
      deployedPackage: packageJson(),
      deployedManifest: versionManifest(),
      bundleExists: true,
    })
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
    expect(verify.describeDeployIssues(result.issues)).toBe('')
  })

  it('目标版本/清单/构建指针/bundle 任一落后都会给出可操作的字段与期望值', () => {
    const result = verify.verifyDeployedArtifacts({
      expected: EXPECTED,
      deployedPackage: packageJson('7.3.0', './lib-gen/v7-g67/plugin/v7/index.js'),
      deployedManifest: versionManifest('7.3.0'),
      bundleExists: false,
    })
    expect(result.ok).toBe(false)
    const fields = result.issues.map(issue => issue.field)
    expect(fields).toEqual([
      'profile package.json version',
      'profile version-manifest.json version',
      'profile package.json exports["./v7"]',
      'deployed bundle',
    ])
    expect(result.issues[0]).toMatchObject({ expected: EXPECTED.version, actual: '7.3.0' })
    expect(verify.describeDeployIssues(result.issues)).toContain(`期望 ${EXPECTED.version}，实际 7.3.0`)
    expect(verify.describeDeployIssues(result.issues)).toContain('重新 pnpm v7:build')
  })

  it('声明 client 指针时缺少部署产物会给出独立问题', () => {
    const clientPointer = './lib-gen/v7-g100/client.js'
    const expected = { ...EXPECTED, clientPointer }
    const missing = verify.verifyDeployedArtifacts({
      expected,
      deployedPackage: packageJson(EXPECTED.version, EXPECTED.pointer, clientPointer),
      deployedManifest: versionManifest(),
      bundleExists: true,
      clientBundleExists: false,
    })
    expect(missing.ok).toBe(false)
    expect(missing.issues.map(issue => issue.field)).toContain('deployed client bundle')
    expect(verify.verifyDeployedArtifacts({
      expected,
      deployedPackage: packageJson(EXPECTED.version, EXPECTED.pointer, clientPointer),
      deployedManifest: versionManifest(),
      bundleExists: true,
      clientBundleExists: true,
    }).ok).toBe(true)
  })

  it('目标文件缺失不抛文件系统错误，按版本不匹配返回', () => {
    const result = verify.verifyDeployedArtifacts({ expected: EXPECTED, bundleExists: true })
    expect(result.ok).toBe(false)
    expect(result.issues.map(issue => issue.actual)).toContain('<missing>')
  })
})

describe('部署后版本守卫目录校验（临时目录，不写 profile）', () => {
  it('读取真实文件布局：一致通过；手改 version-manifest 后失败', () => {
    const deployedDir = tempDir()
    writeJson(deployedDir, 'package.json', packageJson())
    writeJson(deployedDir, 'version-manifest.json', versionManifest())
    const bundlePath = join(deployedDir, EXPECTED.pointer.replace(/^\.\//, ''))
    mkdirSync(dirname(bundlePath), { recursive: true })
    writeFileSync(bundlePath, 'export const apply = () => {}\n')

    expect(verify.verifyDeployedDirectory({ deployedDir, expected: EXPECTED })).toMatchObject({ ok: true, issues: [] })

    // 模拟“页面还显示旧版”：部署目录的清单被旧版本覆盖。
    writeJson(deployedDir, 'version-manifest.json', versionManifest('7.3.0'))
    const after = verify.verifyDeployedDirectory({ deployedDir, expected: EXPECTED })
    expect(after.ok).toBe(false)
    expect(after.issues).toEqual([
      expect.objectContaining({
        field: 'profile version-manifest.json version',
        expected: EXPECTED.version,
        actual: '7.3.0',
      }),
    ])
  })

  it('v7-deploy.mjs dry-run 读取临时 profile 但不写盘，输出构建版本并做源版本校验', () => {
    const profileDir = tempDir()
    writeJson(profileDir, 'package.json', { name: 'dsh-profile-test', private: true })
    // 干净克隆可能没有 lib-gen：给脚本一个临时构建根，只放这次 dry-run 需要的
    // package.json/version-manifest/bundle，测试不再依赖仓库当前是否构建过。
    const buildRoot = tempDir()
    writeJson(buildRoot, 'package.json', packageJson())
    writeJson(buildRoot, 'version-manifest.json', versionManifest())
    const bundlePath = join(buildRoot, EXPECTED.pointer.replace(/^\.\//, ''))
    mkdirSync(dirname(bundlePath), { recursive: true })
    writeFileSync(bundlePath, 'export const apply = () => {}\n')

    const result = spawnSync(process.execPath, ['scripts/v7-deploy.mjs'], {
      cwd: REPO_ROOT,
      env: { ...process.env, OMB_PROFILE_DIR: profileDir, OMB_DEPLOY_ROOT: buildRoot },
      encoding: 'utf8',
      timeout: 60_000,
      shell: false,
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`DRY-RUN generation=${EXPECTED.generation} version=${EXPECTED.version}`)
    expect(result.stdout).toContain('dry-run 完成')
    // dry-run 不写 profile：临时 profile 里仍然只有测试写入的 package.json。
    expect(readdirSync(profileDir)).toEqual(['package.json'])
  })
})

