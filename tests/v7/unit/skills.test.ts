import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../../packages/v7/src/ports/jobs.js'
import { EXPECTED_TOOL_NAMES } from '../../../plugin/v7/supervisor.js'
import {
  OMB_SKILL_NAMES,
  registerSkills,
  type OmbSkillDefinition,
  type OmbSkillProviderControl,
  type OmbSkillProviderLike,
} from '../../../plugin/v7/skills.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const SKILLS_ROOT = join(REPO_ROOT, 'skills')
const TEMP_DIRS: string[] = []

type CreateProvider = (control: OmbSkillProviderControl) => OmbSkillProviderLike

interface FakeHost {
  readonly ctx: { readonly skills: { registerProvider(create: CreateProvider): () => void } }
  readonly creates: CreateProvider[]
}

function fakeHost(disposeProvider: () => void = () => {}): FakeHost {
  const creates: CreateProvider[] = []
  return {
    creates,
    ctx: {
      skills: {
        registerProvider(create: CreateProvider): () => void {
          creates.push(create)
          return disposeProvider
        },
      },
    },
  }
}

interface RecordingLogger {
  readonly logger: Logger
  readonly warnings: string[]
}

function recordingLogger(): RecordingLogger {
  const warnings: string[] = []
  return {
    warnings,
    logger: {
      debug: () => {},
      info: () => {},
      warn: (message: string, details?: unknown) => {
        warnings.push(details === undefined ? message : `${message} ${String(details)}`)
      },
      error: () => {},
    },
  }
}

function providerOf(host: FakeHost, invalidate: () => void = () => {}): OmbSkillProviderLike {
  const create = host.creates[0]
  if (create === undefined) throw new Error('registerSkills 没有调用 registerProvider')
  return create({ signal: new AbortController().signal, invalidate })
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'omb-skills-'))
  TEMP_DIRS.push(root)
  return root
}

async function copySkill(root: string, name: string): Promise<void> {
  await cp(join(SKILLS_ROOT, name), join(root, name), { recursive: true })
}

async function copyAllSkills(root: string): Promise<void> {
  for (const name of OMB_SKILL_NAMES) await copySkill(root, name)
}

async function contentsOf(provider: OmbSkillProviderLike): Promise<Map<string, OmbSkillDefinition>> {
  const observation = await provider.list({})
  const loaded = new Map<string, OmbSkillDefinition>()
  for (const candidate of observation.candidates) {
    const definition = await provider.get(candidate, {})
    if (definition !== undefined) loaded.set(candidate.name, definition)
  }
  return loaded
}

function fabricatedCandidate(name: string): Parameters<OmbSkillProviderLike['get']>[0] {
  return {
    name,
    description: '占位描述',
    invocation: { modelInvocable: true, userInvocable: false },
    source: 'bundled',
    provider: 'omb-v7',
    rank: 600,
    locator: '',
  }
}

afterEach(async () => {
  for (const root of TEMP_DIRS.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('registerSkills', () => {
  it('给定宿主 skills 服务当注册则同步捕获 provider，且注册期不读盘', async () => {
    const root = await tempRoot()
    let providerDisposed = false
    const host = fakeHost(() => { providerDisposed = true })
    const { logger, warnings } = recordingLogger()

    const dispose = registerSkills(host.ctx, logger, { skillRoot: root })

    // 注册只发生一次；此时 root 还是空目录，任何加载期读盘都会把「四项都不存在」固化。
    expect(host.creates).toHaveLength(1)
    expect(warnings).toEqual([])
    expect(typeof dispose).toBe('function')

    // 注册后把四篇说明放进去，list 才第一次读盘并看到它们。
    await copyAllSkills(root)
    const observation = await providerOf(host).list({})
    expect(observation.complete).toBe(true)
    expect(observation.candidates.map(candidate => candidate.name)).toEqual([...OMB_SKILL_NAMES])

    dispose()
    expect(providerDisposed).toBe(true)
  })

  it('给定仓库四篇功能说明当 list/get 则返回名称、描述、正文与调用策略', async () => {
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger)
    const provider = providerOf(host)

    const observation = await provider.list({})
    expect(observation.complete).toBe(true)
    expect(observation.candidates.map(candidate => candidate.name)).toEqual([...OMB_SKILL_NAMES])
    expect(observation.candidates.map(candidate => candidate.description)).toEqual([
      '记录问题、尝试、结论或用户纠正，维护画像和偏好，去重、建链或取代旧事实时用。',
      '查上次决定、旧事实、任务进度或错误签名，按 id 读当前版本和链成员，解释召回或空结果时用。',
      '跟踪同一任务的开始、推进、阻塞与完成，查状态快照、处理版本冲突或重新开启任务时用。',
      '需要查看或回滚后台巩固、核对重叠关系、低活跃记忆再发现与证据来源时用；说明调度和幂等边界。',
    ])
    for (const candidate of observation.candidates) {
      expect(candidate.provider).toBe('omb-v7')
      expect(candidate.source).toBe('bundled')
      expect(candidate.rank).toBe(600)
      expect(candidate.invocation).toEqual({ modelInvocable: true, userInvocable: false })
      const definition = await provider.get(candidate, {})
      expect(definition).toBeDefined()
      expect(definition?.name).toBe(candidate.name)
      expect(definition?.description).toBe(candidate.description)
      expect(definition?.content.startsWith('# ')).toBe(true)
      expect(definition?.content).not.toContain('---\nname:')
    }
    const contents = await contentsOf(provider)
    expect(contents.get('omb-memory')?.content).toContain('# 写记忆')
    expect(contents.get('omb-memory')?.content).toContain('项目画像与常规记忆')
    expect(contents.get('omb-memory')?.content).toContain('偏好可以从行为中提炼')
    expect(contents.get('omb-recall')?.content).toContain('# 召回')
    expect(contents.get('omb-state')?.content).toContain('# 状态机')
    expect(contents.get('omb-consolidate')?.content).toContain('# 后台巩固与审计')
  })

  it('给定缺一篇 SKILL.md 当 list 则降级为三条候选且不抛宿主', async () => {
    const root = await tempRoot()
    await mkdir(root, { recursive: true })
    await copyAllSkills(root)
    await rm(join(root, 'omb-state', 'SKILL.md'))

    let invalidations = 0
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger, { skillRoot: root })
    const provider = providerOf(host, () => { invalidations += 1 })

    const observation = await provider.list({})
    expect(observation.candidates.map(candidate => candidate.name)).toEqual([
      'omb-memory',
      'omb-recall',
      'omb-consolidate',
    ])
    // ENOENT 在文件出现前不会自愈：目录仍算完整，只是少一条，避免每轮重读。
    expect(observation.complete).toBe(true)

    await expect(provider.get(fabricatedCandidate('omb-state'), {})).resolves.toBeUndefined()
    expect(invalidations).toBe(1)
    // 已有的三篇仍可正常加载。
    await expect(provider.get(observation.candidates[0]!, {})).resolves.toMatchObject({ name: 'omb-memory' })
  })

  it('给定 SKILL.md 是目录当 list 则标记不完整，get 返回 undefined 且不抛', async () => {
    const root = await tempRoot()
    await mkdir(root, { recursive: true })
    await copyAllSkills(root)
    await rm(join(root, 'omb-state', 'SKILL.md'))
    await mkdir(join(root, 'omb-state', 'SKILL.md'))

    let invalidations = 0
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger, { skillRoot: root })
    const provider = providerOf(host, () => { invalidations += 1 })

    const observation = await provider.list({})
    expect(observation.candidates).toHaveLength(3)
    // EISDIR 可能随环境消失：目录必须标记不完整，让注册表下一轮重试。
    expect(observation.complete).toBe(false)

    await expect(provider.get(fabricatedCandidate('omb-state'), {})).resolves.toBeUndefined()
    expect(invalidations).toBe(1)

    // 失败不会被缓存成「完整」：第二次 list 仍是不完整。
    const second = await provider.list({})
    expect(second.complete).toBe(false)
  })

  it('给定宿主没有 skills 服务当注册则 warn 并返回空 disposer', () => {
    const { logger, warnings } = recordingLogger()
    const dispose = registerSkills({}, logger)
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('技能说明未注册')
    expect(warnings[0]).toContain('skills')

    expect(() => registerSkills(undefined)).not.toThrow()
  })

  it('给定 registerProvider 重名抛错当注册则 warn 并返回空 disposer', () => {
    const host = {
      skills: {
        registerProvider(): () => void {
          throw new Error('a skill provider named "omb-v7" is already registered')
        },
      },
    }
    const { logger, warnings } = recordingLogger()
    const dispose = registerSkills(host, logger)
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
    expect(warnings[0]).toContain('registerProvider 失败')
    expect(warnings[0]).toContain('already registered')
  })
})

describe('skills 分发清单', () => {
  it('给定仓库 skills 目录当检查则只剩四个功能说明', async () => {
    const entries = (await readdir(SKILLS_ROOT, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(entries).toEqual([...OMB_SKILL_NAMES].sort())
  })

  it('给定 package.json files 当检查则不含八个旧过程卡', async () => {
    const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as { files?: unknown }
    expect(Array.isArray(manifest.files)).toBe(true)
    const files = manifest.files as string[]
    expect(files).toContain('skills')
    const legacy = ['omb-cite', 'omb-conflict', 'omb-depth', 'omb-failure', 'omb-goal', 'omb-honesty', 'omb-options', 'omb-testable']
    for (const name of legacy) {
      expect(files.some(entry => entry.includes(name))).toBe(false)
    }
  })

  it('给定 deploy 脚本当检查则技能复制清单只含四个功能说明', async () => {
    const deploy = await readFile(join(REPO_ROOT, 'scripts', 'v7-deploy.mjs'), 'utf8')
    const match = /for \(const skill of \[([^\]]*)\]\)/.exec(deploy)
    expect(match).not.toBeNull()
    const copied = [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map(item => item[1])
    expect(copied).toEqual([...OMB_SKILL_NAMES])
  })
})

describe('skills 说明与实现一致', () => {
  it('给定四篇说明当提取 omb_ 引用则只引用真实存在且都有说明的工具', async () => {
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger)
    const contents = await contentsOf(providerOf(host))

    const mentioned = new Set<string>()
    for (const definition of contents.values()) {
      for (const match of definition.content.matchAll(/omb_[a-z][a-z0-9_]*/g)) mentioned.add(match[0])
    }
    // 说明里不许出现不存在的工具名，否则模型会调用一个没有注册的工具。
    expect([...mentioned].sort()).toEqual([...EXPECTED_TOOL_NAMES].sort())
  })

  it('给定四篇说明当检查旧漂移说法则已改写为当前实现', async () => {
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger)
    const contents = await contentsOf(providerOf(host))

    for (const definition of contents.values()) {
      expect(definition.content).not.toContain('从 `omb_recall` 或 `omb_history` 拿')
      expect(definition.content).not.toContain('每次更新自动写历史版本')
      expect(definition.content).not.toContain('旧条目保留，不物理删除')
      expect(definition.content).not.toContain('supersedes 只是普通关系')
      expect(definition.content).not.toContain('userConfirmed=true` | user')
    }
    const state = contents.get('omb-state')?.content ?? ''
    expect(state).toContain('`expectedRevision` 是必填')
    expect(state).toContain('只有状态机更新会自动写历史快照')
    expect(state).toContain('不是全表扫描')
    expect(state).toContain('同一宿主调用的重试可读回原修订与历史')
    const recall = contents.get('omb-recall')?.content ?? ''
    expect(recall).toContain('只有父链实际展示时才折叠组内成员')
    expect(recall).toContain('父链被隔离或省略不会吞掉独立命中')
    expect(recall).toContain('「所属链」')
    expect(recall).toContain('严格门')
  })

  it('默认路径区分进度与证据，提示追加、只读版本、冲突和按需解释', async () => {
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger)
    const skills = await contentsOf(providerOf(host))
    const body = (name: string) => skills.get(name)?.content ?? ''
    const memory = body('omb-memory')
    const state = body('omb-state')
    const recall = body('omb-recall')
    expect(memory.length + state.length + recall.length).toBeLessThan(5000)
    for (const text of [memory, state, recall]) {
      expect(text).toContain('appendGroup')
      expect(text).toContain('omb_history(id, limit=0)')
    }
    expect(memory).toContain('漏传即删除')
    expect(state).toContain('一个目标用一个 state id')
    expect(state).toContain('不要直接加一重试')
    expect(recall).toContain('explain=true')
    expect(recall).toContain('只有实际可见命中才计曝光')
  })

  it('生命周期、证据、幂等与调度说明和实现一致', async () => {
    const host = fakeHost()
    registerSkills(host.ctx, recordingLogger().logger)
    const contents = await contentsOf(providerOf(host))
    const memory = contents.get('omb-memory')?.content ?? ''
    expect(memory).toContain('不是普通关系标记')
    expect(memory).toContain('userConfirmed')
    expect(memory).toContain('同一工具调用')
    expect(memory).toContain('retracted')
    expect(memory).toContain('先判断形状')
    expect(memory).toContain('问题、尝试/失败过程、结论')
    expect(memory).toContain('profile="user"')
    expect(memory).toContain('跨项目读取')
    const recall = contents.get('omb-recall')?.content ?? ''
    expect(recall).toContain('最低相关度')
    expect(recall).toContain('无强相关记忆')
    expect(recall).toContain('至少 3 个内容切面')
    const consolidate = contents.get('omb-consolidate')?.content ?? ''
    expect(consolidate).toContain('content_overlap')
    expect(consolidate).toContain('两边都无内容词时，正文规范化后必须相同')
    expect(consolidate).toContain('不自动归档')
    expect(consolidate).toContain('不是全表扫描周期')
    expect(consolidate).toContain('utilityConfidence')
    expect(consolidate).toContain('不产生** user 证据')
    const state = contents.get('omb-state')?.content ?? ''
    expect(state).toContain('不是全表扫描')
  })
})

it('技能明确召回、动态缓存、后台投递和冲突保护的协议边界', async () => {
  const body = (name: string) => readFile(join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8')
  const recall = await body('omb-recall')
  expect(recall).toContain('同一实体在同一通道只计一票')
  expect(recall).toContain('实际来源种子')
  expect(recall).toContain('同组不能替代链接来源')
  expect(recall).toContain('同组预览只列当前有效、未归档的标题')
  expect(recall).toContain('实际主题才是相关性证据')
  expect(recall).toContain('不能用散落双字拼接')
  expect(recall).toContain('同一部分命中不重复计票')
  expect(recall).toContain('`passage=定位串`')
  expect(recall).toContain('沿用原查询和筛选')
  expect(recall).toContain('原窗不可用时重新查询')
  expect(recall).toContain('并列意图分别核对')
  expect(recall).toContain('等待分配的条目不参与常规召回')
  expect(recall).toContain('`db-unavailable` 看 `omb_status` 的 `databaseSchema`、`autoUpgrade` 和 `databaseRuntimePermissions`')
  expect(recall).toContain('不是无强相关记忆')
  expect(recall).toContain('继续非记忆任务，不循环重试、不用工具启动迁移')
  const memory = await body('omb-memory')
  expect(memory).toContain('跨项目读取不借用')
  expect(memory).toContain('相似建议暂不可用')
  expect(memory).toContain('不把问句当成新的偏好声明')
  expect(memory).toContain('相似建议不是写入')
  expect(memory).toContain('版本发布报告不是偏好')
  expect(await body('omb-state')).toContain('失效、过期或报错的缓存不推进状态')
  const consolidate = await body('omb-consolidate')
  expect(consolidate).toContain('双方均为 `kept`')
  expect(consolidate).toContain('首次并发创建时，锁内重查')
  expect(consolidate).toContain('仍核对授权与等待分配')
  expect(consolidate).toContain('已归档或组已改动也可回放原修订和历史')
  expect(consolidate).toContain('跳过同名冲突')
  expect(consolidate).toContain('模型不匹配的向量')
  expect(consolidate).toContain('锁内复核两端版本，在同一事务')
})
