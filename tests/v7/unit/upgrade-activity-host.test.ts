import { createRequire } from 'node:module'
import { basename, delimiter, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { HostContextLike } from '../../../packages/v7/src/adapters/dsh/host.js'
import { createUpgradeActivity, type UpgradeAgentActivity } from '../../../plugin/v7/upgrade-activity.js'

const installs = (process.env.OMB_DSH_TEST_INSTALL_DIRS ?? '').split(delimiter).filter(Boolean)

interface FixtureAgent {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly ctx: FixtureHost
  readonly inbox: { readonly nextStep: readonly unknown[] }
  inject(message: unknown): void
  followup(message: unknown): void
  whenIdle(): Promise<void>
}

interface FixtureHandle {
  readonly agent: FixtureAgent
  dispose(): Promise<void>
}

interface FixtureFiber {
  dispose(): Promise<void>
}

interface FixtureHost extends HostContextLike {
  plugin(plugin: unknown, config?: object): PromiseLike<FixtureFiber>
  readonly fiber: FixtureFiber
  readonly agents: {
    create(options: {
      sessionId: string
      meta?: { parentSession: string; origin: 'subagent'; delegationDepth: number }
      agentOptions?: { provider: string; model: string }
    }): Promise<FixtureHandle>
    get(id: string): FixtureAgent | undefined
    list(): readonly FixtureAgent[]
  }
  on(event: string, listener: (...args: never[]) => unknown, options?: unknown): () => void
}

function importsFrom(location: string): (name: string) => Promise<unknown> {
  const fromInstall = createRequire(resolve(location, 'package.json'))
  const base = '@deepseek-ai/dsh-base'
  let fromCli = fromInstall
  try { fromInstall.resolve(base) } catch {
    fromCli = createRequire(fromInstall.resolve('@deepseek-ai/dsh/package.json'))
  }
  const fromBase = createRequire(fromCli.resolve(base))
  return (name: string) => {
    let entry: string
    try { entry = fromBase.resolve(name) } catch { entry = fromCli.resolve(name) }
    return import(pathToFileURL(entry).href)
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function exerciseLoop(location: string): Promise<void> {
  const load = importsFrom(location)
  const { Context } = await load('@deepseek-ai/cordis') as { Context: new () => FixtureHost }
  const llm = await load('@deepseek-ai/dsh-llm') as {
    default: unknown
    createUserMessage(input: { source: { kind: string }; content: { type: 'text'; text: string }[] }): unknown
  }
  const core = async (name: string): Promise<unknown> => (await load(`@deepseek-ai/dsh-${name}`) as { default: unknown }).default
  const host = new Context()
  const activity = createUpgradeActivity(host)
  const observed: UpgradeAgentActivity[] = []
  const unwatch = activity.watch(() => { observed.push(activity.status()) })
  const opening = deferred<FixtureAgent>()
  const releaseOpening = deferred<void>()
  const step = deferred<void>()
  const releaseStep = deferred<void>()
  onTestFinished(async () => {
    releaseOpening.resolve()
    releaseStep.resolve()
    unwatch()
    await host.fiber.dispose()
  })

  // 独立 Context 只挂内存 SessionStore，不挂 Loader、持久化、LLM 提供者或网络服务。
  expect(activity.status()).toBe('unavailable')
  await host.plugin(llm.default)
  await host.plugin(await core('session'))
  await host.plugin(await core('session-projection'))
  await host.plugin(await core('system-prompt'), { personaPrefix: 'Isolated OMB activity fixture' })
  await host.plugin(await core('tools'))
  await host.plugin(await load('@deepseek-ai/dsh-tool-executor-native'))
  const registryFiber = await host.plugin(await core('agent'))
  await host.plugin(await core('agent-loop'), { agents: [] })
  await setImmediate()
  expect(observed.at(-1)).toBe('idle')

  const parent = await host.agents.create({ sessionId: 'omb-isolated-parent' })
  await setImmediate()
  expect(activity.status()).toBe('idle')

  const childId = 'omb-isolated-child'
  // 后注册的 prepend 监听器先于 OMB；注册表出现句柄时，串行发布还没走到 OMB。
  host.on('agent/created', ({ agent }: { agent: FixtureAgent }) => {
    if (agent.id !== childId) return undefined
    opening.resolve(agent)
    return releaseOpening.promise
  }, { global: true, prepend: true })
  const creating = parent.agent.ctx.agents.create({
    sessionId: childId,
    meta: { parentSession: parent.agent.id, origin: 'subagent', delegationDepth: 1 },
    agentOptions: { provider: 'fixture', model: 'unused' },
  })
  const live = await Promise.race([opening.promise, creating.then(() => {
    throw new Error('AgentLoop 创建未等待串行监听')
  })])
  expect(host.agents.get(childId)).toBe(live)
  expect(host.agents.list()).toContain(live)
  expect(live.status).toBe('idle')
  expect(activity.status()).toBe('busy')
  releaseOpening.resolve()
  const child = await creating
  expect(child.agent).toBe(live)
  await setImmediate()
  expect(observed.at(-1)).toBe('idle')

  const message = (text: string): unknown => llm.createUserMessage({
    source: { kind: 'plugin:omb-activity-fixture' },
    content: [{ type: 'text', text }],
  })
  live.inject(message('Parked input'))
  await setImmediate()
  expect(live.inbox.nextStep).toHaveLength(1)
  expect(activity.status()).toBe('idle')

  // 真实驱动进入运行，但在模型入口前自行收尾；测试始终不调用提供者。
  live.ctx.on('agent/pre-step', async () => {
    step.resolve()
    await releaseStep.promise
    return { kind: 'reject' }
  })
  live.followup(message('Start a turn'))
  expect(live.status).toBe('running')
  expect(observed.at(-1)).toBe('busy')
  await Promise.race([step.promise, live.whenIdle().then(() => {
    throw new Error('AgentLoop 未经过测试的 pre-step 屏障')
  })])
  expect(activity.status()).toBe('busy')
  releaseStep.resolve()
  await live.whenIdle()
  await setImmediate()
  expect(observed.at(-1)).toBe('idle')

  await child.dispose()
  expect(host.agents.get(childId)).toBeUndefined()
  await parent.dispose()
  expect(host.agents.list()).toEqual([])
  expect(observed.at(-1)).toBe('idle')
  await registryFiber.dispose()
  expect(observed.at(-1)).toBe('unavailable')
  expect(activity.status()).toBe('unavailable')
}

describe('后台数据库升级的实际 DSH Agent 活动契约', () => {
  if (installs.length === 0) it.skip('显式指定 DSH 安装后执行隔离 AgentLoop', () => {})
  for (const location of installs) {
    it(`识别串行创建、静置输入、运行和自然空闲，跟随注册表卸载 (${basename(location)})`, () => exerciseLoop(location))
  }
})
