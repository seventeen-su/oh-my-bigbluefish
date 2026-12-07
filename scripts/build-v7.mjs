#!/usr/bin/env node
/**
 * OMB v7 服务端构建：单入口 ESM → lib-gen/v7-g<N>/plugin/v7/index.js。
 * 运行期依赖（pg / pg-boss / quickjs）保持 external，由包依赖安装；
 * 只内联 v7 源码与 zod。
 */
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIB_GEN = join(ROOT, 'lib-gen')
const GENERATION_FILE = join(LIB_GEN, 'v7-build-generation.json')
const MANIFEST = join(ROOT, 'package.json')
const ENTRY = 'plugin/v7/index.ts'
const ARTIFACT = 'plugin/v7/index.js'
const CLIENT_ENTRY = 'plugin/v7/client.ts'
const CLIENT_ARTIFACT = 'client.js'
const PATCH = 'cordis.patch.v7.yml'
const EXPORT_KEY = './v7'
const ROOT_EXPORT_KEY = '.'
const CLIENT_EXPORT_KEY = './client'
const MAX_BYTES = 2 * 1024 * 1024
const MAX_CLIENT_BYTES = 512 * 1024
const ALLOWED_EXTERNAL = [
  /^node:/,
  /^@deepseek-ai\//,
  /^pg$/,
  /^pg-boss$/,
  /^quickjs-emscripten$/,
  /^@jitl\//,
  /^onnxruntime-node$/,
]

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function writeJsonAtomic(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, text, 'utf8')
  try {
    renameSync(temp, file)
  } catch {
    rmSync(temp, { force: true })
    writeFileSync(file, text, 'utf8')
  }
}

function parseArgs(argv) {
  const out = { check: false, json: false }
  for (const arg of argv) {
    if (arg === '--check') out.check = true
    else if (arg === '--json') out.json = true
    else throw new Error(`未知参数：${arg}`)
  }
  return out
}

async function compile(version, outDir) {
  const outfile = `${outDir}/${ARTIFACT}`
  const result = await build({
    entryPoints: [ENTRY],
    absWorkingDir: ROOT,
    outfile,
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
    metafile: true,
    external: ['node:*', '@deepseek-ai/*', 'pg', 'pg-boss', 'quickjs-emscripten', '@jitl/*', 'onnxruntime-node'],
    banner: {
      js: `/*! oh-my-bigbluefish v${version} — OMB v7 服务端产物（scripts/build-v7.mjs 生成，勿手改）。入口 ${ENTRY} */`,
    },
  })
  const output = result.outputFiles?.find(file => file.path === outfile) ?? result.outputFiles?.[0]
  if (output === undefined) throw new Error('esbuild 没有产出 JS')
  const text = output.text
  const record = result.metafile?.outputs?.[outfile] ?? Object.values(result.metafile?.outputs ?? {})[0]
  const imports = (record?.imports ?? []).map(item => item.path)
  return { text, bytes: Buffer.byteLength(text, 'utf8'), imports, inputs: Object.keys(result.metafile?.inputs ?? {}).length, sha256: sha256(text) }
}

async function compileClient(version, outDir, packageName) {
  const outfile = `${outDir}/${CLIENT_ARTIFACT}`
  const result = await build({
    entryPoints: [CLIENT_ENTRY],
    absWorkingDir: ROOT,
    outfile,
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: ['chrome120', 'firefox120'],
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
    metafile: true,
    define: { __OMB_CLIENT_ID__: JSON.stringify(packageName) },
    banner: {
      js: `/*! oh-my-bigbluefish v${version} — 插件页浏览器半侧（scripts/build-v7.mjs 生成，勿手改）。入口 ${CLIENT_ENTRY} */`,
    },
  })
  const output = result.outputFiles?.find(file => file.path === outfile) ?? result.outputFiles?.[0]
  if (output === undefined) throw new Error('esbuild 没有产出浏览器 JS')
  const text = output.text
  return { text, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text) }
}

function validateClient(built, packageName) {
  const problems = []
  if (!built.text.includes('__ModuleLoader__')) problems.push('浏览器产物缺少 __ModuleLoader__ 注册')
  if (!built.text.includes('plugins.bundle.config')) problems.push('浏览器产物缺少 plugins.bundle.config 注册')
  if (!built.text.includes(`id: ${JSON.stringify(packageName)}`)) problems.push('浏览器产物缺少裸包名注册 id')
  if (built.text.includes('__OMB_CLIENT_ID__')) problems.push('浏览器产物残留未替换的 __OMB_CLIENT_ID__')
  if (built.bytes > MAX_CLIENT_BYTES) problems.push(`浏览器产物 ${built.bytes} bytes 超过上限 ${MAX_CLIENT_BYTES}`)
  return problems
}


function validate(built) {
  const problems = []
  for (const source of built.imports) {
    if (!ALLOWED_EXTERNAL.some(pattern => pattern.test(source))) {
      problems.push(`外部依赖不在白名单：${source}`)
    }
  }
  const hasDefault = /export\s*\{[^}]*\bas default\b[^}]*\}/.test(built.text) || /export\s+default\b/.test(built.text)
  if (!hasDefault) problems.push('产物缺少 default apply 导出')
  if (!/export\s*\{[^}]*\bapply\b[^}]*\}/.test(built.text)) problems.push('产物缺少具名 apply 导出')
  if (!built.text.includes('OMB v7 服务端产物')) problems.push('产物缺少构建 banner')
  if (built.bytes > MAX_BYTES) problems.push(`产物 ${built.bytes} bytes 超过上限 ${MAX_BYTES}`)
  return problems
}

function generationRecord() {
  const raw = readJson(GENERATION_FILE)
  return {
    generation: typeof raw?.generation === 'number' && raw.generation > 0 ? Math.floor(raw.generation) : 0,
    outDir: typeof raw?.outDir === 'string' ? raw.outDir : undefined,
    bytes: typeof raw?.bytes === 'number' ? raw.bytes : undefined,
    sha256: typeof raw?.sha256 === 'string' ? raw.sha256 : undefined,
    clientBytes: typeof raw?.clientBytes === 'number' ? raw.clientBytes : undefined,
    clientSha256: typeof raw?.clientSha256 === 'string' ? raw.clientSha256 : undefined,
  }
}

function checkGeneration(record, built, client) {
  if (record.generation === 0) return []
  const problems = []
  if (record.bytes !== built.bytes || record.sha256 !== built.sha256) {
    problems.push('host 产物与 generation record 不一致；源码修改后需要重新 pnpm v7:build')
  }
  if (record.clientBytes !== client.bytes || record.clientSha256 !== client.sha256) {
    problems.push('浏览器产物与 generation record 不一致；源码修改后需要重新 pnpm v7:build')
  }
  return problems
}

function checkPatchName(manifest) {
  const patchPath = join(ROOT, PATCH)
  if (!existsSync(patchPath)) return [`缺少 ${PATCH}；浏览器半侧只能挂在裸包名 loader row 上`]
  const text = readFileSync(patchPath, 'utf8')
  const row = /-\s+id:\s*omb-v7\b([\s\S]*?)(?=\n\s*-\s+id:|\s*$)/u.exec(text)
  const name = /(?:^|\n)\s+name:\s*['"]?([^'"\s]+)['"]?\s*(?:\n|$)/u.exec(row?.[1] ?? '')?.[1]
  return name === manifest?.name
    ? []
    : [`${PATCH} 的 omb-v7 row name=${String(name)} ≠ package.json name=${String(manifest?.name)}；DSH 只给裸包名挂 client bundle`]
}

function checkPointer(manifest, record) {
  const problems = []
  const pointer = manifest?.exports?.[EXPORT_KEY]
  if (typeof pointer !== 'string' || !/^\.\/lib-gen\/v7-g[1-9][0-9]*\/plugin\/v7\/index\.js$/.test(pointer)) {
    problems.push(`package.json exports["${EXPORT_KEY}"] 未指向 v7 产物`)
  }
  if (manifest?.exports?.[ROOT_EXPORT_KEY] !== pointer) problems.push(`package.json exports["."] 未与 v7 产物同步`)
  const clientPointer = manifest?.exports?.[CLIENT_EXPORT_KEY]
  if (typeof clientPointer !== 'string' || !/^\.\/lib-gen\/v7-g[1-9][0-9]*\/client\.js$/.test(clientPointer)) {
    problems.push(`package.json exports["${CLIENT_EXPORT_KEY}"] 未指向浏览器产物`)
  }
  if (manifest?.dsh?.client?.platform !== 'web') problems.push('package.json dsh.client.platform 必须是 web')
  if (!Array.isArray(manifest?.files) || !manifest.files.includes(PATCH)) {
    problems.push(`package.json files 缺少 ${PATCH}`)
  }
  if (record.generation > 0 && typeof pointer === 'string') {
    const expected = `./lib-gen/${record.outDir}/${ARTIFACT}`
    if (pointer !== expected) problems.push(`exports 指针与代数文件不一致：${pointer} != ${expected}`)
    if (!existsSync(join(ROOT, pointer.slice(2)))) problems.push(`exports 指向的产物不存在：${pointer}`)
    const expectedClient = `./lib-gen/${record.outDir}/${CLIENT_ARTIFACT}`
    if (clientPointer !== expectedClient) problems.push(`浏览器 exports 指针与代数文件不一致：${clientPointer} != ${expectedClient}`)
    if (!existsSync(join(ROOT, expectedClient.slice(2)))) problems.push(`浏览器 exports 指向的产物不存在：${expectedClient}`)
  }
  return problems
}

function publish({ built, client, version, manifestText, record }) {
  const manifest = JSON.parse(manifestText)
  const recordText = existsSync(GENERATION_FILE) ? readFileSync(GENERATION_FILE, 'utf8') : undefined
  const generation = record.generation + 1
  const outDir = `v7-g${generation}`
  const exportPath = `./lib-gen/${outDir}/${ARTIFACT}`
  const clientPath = `./lib-gen/${outDir}/${CLIENT_ARTIFACT}`
  const target = join(LIB_GEN, outDir)
  const stage = join(LIB_GEN, `.v7-stage-${process.pid}`)
  const next = {
    ...manifest,
    main: exportPath,
    exports: {
      ...(manifest.exports ?? {}),
      [ROOT_EXPORT_KEY]: exportPath,
      [EXPORT_KEY]: exportPath,
      [CLIENT_EXPORT_KEY]: clientPath,
    },
    files: [...new Set([...(Array.isArray(manifest.files) ? manifest.files : []), PATCH])],
  }
  try {
    rmSync(stage, { recursive: true, force: true })
    mkdirSync(join(stage, 'plugin', 'v7'), { recursive: true })
    writeFileSync(join(stage, ARTIFACT), built.text, 'utf8')
    writeFileSync(join(stage, CLIENT_ARTIFACT), client.text, 'utf8')
    // 把迁移放在产物旁边：GitHub/npm 安装没有仓库源码，启动时仍能直接找到 001–010。
    cpSync(
      join(ROOT, 'packages/v7/src/adapters/postgres/migrations'),
      join(stage, 'plugin', 'v7', 'migrations'),
      { recursive: true },
    )
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    renameSync(stage, target)
    writeJsonAtomic(GENERATION_FILE, {
      generation,
      outDir,
      entry: ENTRY,
      artifact: ARTIFACT,
      clientEntry: CLIENT_ENTRY,
      clientArtifact: CLIENT_ARTIFACT,
      clientBytes: client.bytes,
      clientSha256: client.sha256,
      bytes: built.bytes,
      sha256: built.sha256,
      version,
      node: process.version,
      builtAt: new Date().toISOString(),
    })
    writeJsonAtomic(MANIFEST, next)
    const verify = readJson(MANIFEST)
    if (verify?.exports?.[EXPORT_KEY] !== exportPath) throw new Error('package.json 回读不一致')
    if (verify?.exports?.[ROOT_EXPORT_KEY] !== exportPath) throw new Error('package.json 根导出回读不一致')
    if (verify?.exports?.[CLIENT_EXPORT_KEY] !== clientPath) throw new Error('package.json 浏览器导出回读不一致')
    if (!existsSync(join(target, ARTIFACT))) throw new Error('产物回读失败')
    if (!existsSync(join(target, CLIENT_ARTIFACT))) throw new Error('浏览器产物回读失败')
  } catch (error) {
    writeFileSync(MANIFEST, manifestText, 'utf8')
    if (recordText !== undefined) writeFileSync(GENERATION_FILE, recordText, 'utf8')
    rmSync(stage, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
    throw error
  }
  const removed = []
  for (const entry of readdirSync(LIB_GEN, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const stale = (/^v7-g[1-9][0-9]*$/.test(entry.name) && entry.name !== outDir) || /^\.v7-stage-[0-9]+$/.test(entry.name)
    if (!stale) continue
    try {
      rmSync(join(LIB_GEN, entry.name), { recursive: true, force: true })
      removed.push(entry.name)
    } catch (error) {
      process.stderr.write(`[build:v7] 旧代删除失败 ${entry.name}: ${messageOf(error)}\n`)
    }
  }
  return { generation, outDir, exportPath, clientPath, artifactPath: join(target, ARTIFACT), clientArtifactPath: join(target, CLIENT_ARTIFACT), removed }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const manifestText = readFileSync(MANIFEST, 'utf8')
  const manifest = JSON.parse(manifestText)
  const version = typeof manifest.version === 'string' ? manifest.version : '7.0.0'
  const record = generationRecord()
  const outDir = `v7-g${record.generation + 1}`
  const built = await compile(version, outDir)
  const packageName = typeof manifest.name === 'string' ? manifest.name : 'oh-my-bigbluefish'
  const client = await compileClient(version, outDir, packageName)
  const problems = [...validate(built), ...validateClient(client, packageName), ...checkPatchName(manifest)]
  if (options.check) {
    const pointerProblems = checkPointer(manifest, record)
    const all = [...problems, ...pointerProblems, ...checkGeneration(record, built, client)]
    const summary = { ok: all.length === 0, bytes: built.bytes, clientBytes: client.bytes, inputs: built.inputs, externals: [...new Set(built.imports)], problems: all }
    if (options.json) process.stdout.write(`${JSON.stringify(summary)}\n`)
    else {
      for (const problem of all) process.stderr.write(`[build:v7] 问题：${problem}\n`)
      process.stdout.write(`[build:v7] check ${all.length === 0 ? 'PASS' : 'FAIL'} bytes=${built.bytes} clientBytes=${client.bytes} inputs=${built.inputs}\n`)
    }
    if (all.length > 0) process.exitCode = 1
    return
  }
  if (problems.length > 0) throw new Error(problems.join('；'))
  const published = publish({ built, client, version, manifestText, record })
  const summary = {
    ok: true,
    generation: published.generation,
    outDir: published.outDir,
    exportsPointer: published.exportPath,
    clientPointer: published.clientPath,
    artifactPath: published.artifactPath,
    clientArtifactPath: published.clientArtifactPath,
    bytes: built.bytes,
    clientBytes: client.bytes,
    inputs: built.inputs,
    sha256: built.sha256,
    clientSha256: client.sha256,
    externals: [...new Set(built.imports)],
    removed: published.removed,
  }
  if (options.json) process.stdout.write(`${JSON.stringify(summary)}\n`)
  else {
    process.stdout.write(`[build:v7] OK generation=${published.generation} bytes=${built.bytes} clientBytes=${client.bytes} inputs=${built.inputs}\n`)
    process.stdout.write(`[build:v7] exports["${EXPORT_KEY}"] → ${published.exportPath}\n`)
    process.stdout.write(`[build:v7] exports["${CLIENT_EXPORT_KEY}"] → ${published.clientPath}\n`)
  }
}

main().catch(error => {
  process.stderr.write(`[build:v7] 失败：${messageOf(error)}\n`)
  process.exitCode = 1
})
