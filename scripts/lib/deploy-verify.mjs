/**
 * 部署后版本守卫：确认写进 DSH profile 的 OMB 包与当前构建是同一版本/同一代。
 *
 * 背景：`v7-deploy.mjs` 只做 bundle smoke import 时，旧 profile 里的 package.json /
 * version-manifest.json 可以落后于刚 build 的 `lib-gen/v7-gN`，页面或状态仍显示旧版，
 * 且 smoke 只证明“能 import”，不证明“是当前构建”。
 *
 * 本模块只做纯比对 + 读文件，不写任何 profile；`v7-deploy.mjs` 在 --apply 复制完成后
 * 调用，失败即退出并给出应检查的字段。测试用临时目录，不碰生产 profile。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 从构建源的 package.json + version-manifest.json 得到部署应满足的版本/构建指针。
 *
 * `version-manifest.json` 是版本单一真源；package.json 的 version 必须与它一致，
 * 否则先失败（不发一次版本漂移的部署）。exports['./v7'] 决定构建代际。
 */
export function expectedBuildOf(input) {
  const packageVersion = input.packageJson?.version
  const manifestVersion = input.versionManifest?.version
  if (typeof manifestVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifestVersion)) {
    throw new Error(`version-manifest.json 缺少合法 version：${String(manifestVersion)}`)
  }
  if (packageVersion !== manifestVersion) {
    throw new Error(`版本漂移：package.json=${String(packageVersion)} ≠ version-manifest.json=${manifestVersion}；先运行 node scripts/version.mjs --write`)
  }
  const pointer = input.packageJson?.exports?.['./v7']
  if (typeof pointer !== 'string' || pointer.trim().length === 0) {
    throw new Error('package.json 没有 exports["./v7"]；先 pnpm v7:build')
  }
  const clientPointer = input.packageJson?.exports?.['./client']
  const declaresClient = input.packageJson?.dsh?.client !== undefined
  if (declaresClient && (typeof clientPointer !== 'string' || clientPointer.trim().length === 0)) {
    throw new Error('package.json 声明 dsh.client 但缺少 exports["./client"]；先 pnpm v7:build')
  }
  const generation = /v7-g(\d+)/.exec(pointer)?.[1] ?? 'unknown'
  return {
    version: manifestVersion,
    pointer,
    ...(typeof clientPointer === 'string' && clientPointer.trim().length > 0 ? { clientPointer } : {}),
    generation,
  }
}

/**
 * 比对部署目标里的 package.json / version-manifest.json / bundle 是否存在。
 *
 * @param {{
 *   expected: { version: string, pointer: string, generation: string },
 *   deployedPackage?: Record<string, unknown>,
 *   deployedManifest?: Record<string, unknown>,
 *   bundleExists?: boolean,
 * }} input
 * @returns {{ ok: boolean, issues: ReadonlyArray<{ field: string, expected: string, actual: string, hint: string }> }}
 */
export function verifyDeployedArtifacts(input) {
  const issues = []
  const expected = input.expected
  const deployedPackage = input.deployedPackage
  const deployedManifest = input.deployedManifest
  const actualVersion = typeof deployedPackage?.version === 'string' ? deployedPackage.version : '<missing>'
  if (actualVersion !== expected.version) {
    issues.push({
      field: 'profile package.json version',
      expected: expected.version,
      actual: actualVersion,
      hint: 'profile 里的 oh-my-bigbluefish/package.json 不是本次构建；重新 --apply 并确认没有旧包覆盖',
    })
  }
  const actualManifestVersion = typeof deployedManifest?.version === 'string'
    ? deployedManifest.version
    : '<missing>'
  if (actualManifestVersion !== expected.version) {
    issues.push({
      field: 'profile version-manifest.json version',
      expected: expected.version,
      actual: actualManifestVersion,
      hint: 'version-manifest.json 与构建版本不一致；重新复制版本清单后重启 DSH',
    })
  }
  const exportsRecord = deployedPackage?.exports
  const actualPointer = exportsRecord !== null && typeof exportsRecord === 'object'
    ? exportsRecord['./v7']
    : undefined
  if (actualPointer !== expected.pointer) {
    issues.push({
      field: 'profile package.json exports["./v7"]',
      expected: expected.pointer,
      actual: typeof actualPointer === 'string' ? actualPointer : '<missing>',
      hint: 'profile 指向旧构建代际；重新 pnpm v7:build 后 --apply，勿手改 profile',
    })
  }
  if (typeof expected.clientPointer === 'string') {
    const actualClient = exportsRecord !== null && typeof exportsRecord === 'object'
      ? exportsRecord['./client']
      : undefined
    if (actualClient !== expected.clientPointer) {
      issues.push({
        field: 'profile package.json exports["./client"]',
        expected: expected.clientPointer,
        actual: typeof actualClient === 'string' ? actualClient : '<missing>',
        hint: 'profile 浏览器半侧指向旧构建代际；重新 pnpm v7:build 后 --apply',
      })
    }
  }
  if (expected.clientPointer !== undefined && input.clientBundleExists !== true) {
    issues.push({
      field: 'deployed client bundle',
      expected: expected.clientPointer,
      actual: '<missing>',
      hint: '部署目标缺少 exports["./client"] 指向的浏览器产物；检查复制是否被跳过',
    })
  }
  if (input.bundleExists !== true) {
    issues.push({
      field: 'deployed bundle',
      expected: expected.pointer,
      actual: '<missing>',
      hint: '部署目标缺少 exports["./v7"] 指向的 bundle；检查复制是否被跳过或 profile 权限不足',
    })
  }
  return { ok: issues.length === 0, issues }
}

/**
 * 读取部署目录并校验（供 `v7-deploy.mjs` 与测试共用）。
 * 缺失的 JSON 文件按版本不匹配处理，不抛文件系统错误。
 */
export function verifyDeployedDirectory(input) {
  const deployedDir = input.deployedDir
  const deployedPackage = readJsonIfExists(join(deployedDir, 'package.json'))
  const deployedManifest = readJsonIfExists(join(deployedDir, 'version-manifest.json'))
  const pointer = input.expected.pointer
  const bundleExists = existsSync(join(deployedDir, pointer.replace(/^\.\//, '')))
  const clientPointer = input.expected.clientPointer
  const clientBundleExists = typeof clientPointer === 'string'
    ? existsSync(join(deployedDir, clientPointer.replace(/^\.\//, '')))
    : undefined
  return verifyDeployedArtifacts({
    expected: input.expected,
    ...(deployedPackage === undefined ? {} : { deployedPackage }),
    ...(deployedManifest === undefined ? {} : { deployedManifest }),
    bundleExists,
    ...(clientBundleExists === undefined ? {} : { clientBundleExists }),
  })
}

/** 人读的问题列表；空数组返回空串。 */
export function describeDeployIssues(issues) {
  if (issues.length === 0) return ''
  return issues.map(issue => `- ${issue.field}: 期望 ${issue.expected}，实际 ${issue.actual}。${issue.hint}`).join('\n')
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

