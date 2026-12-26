import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIdleMigrationQueue } from '../../../plugin/v7/migration-runtime.js'
import { exactPathKeys, matchProject, portablePathId } from '../../../packages/v7/src/transfer/projects.js'
import type { PortableProject } from '../../../packages/v7/src/transfer/types.js'

const REMOTE = 'git-remote:example.com/fixtures/project'
const source: PortableProject = {
  ref: 'p0', identityKind: 'git-remote', projectId: REMOTE, repositoryId: REMOTE,
  workspaceId: 'workspace:old', rootHint: 'project', pathSuffixHash: 'd83d83d83d83d83d',
}
const target = { workspaceId: 'workspace:new', projectId: REMOTE, repositoryId: REMOTE, rootHint: 'recreated' }

describe('迁移工作区认证匹配', () => {
  it('只接受明确的强身份，标题、后缀、最近使用或已被占用的工作区 ID 不消歧', () => {
    expect(matchProject(source, [target])).toBe(target)
    const unrelated = { ...target, workspaceId: source.workspaceId, projectId: 'git-remote:example.com/other/project',
      repositoryId: 'git-remote:example.com/other/project', rootHint: 'project', pathSuffixHash: source.pathSuffixHash }
    expect(matchProject(source, [unrelated])).toBeUndefined()
    expect(matchProject(source, [target, { ...target, workspaceId: 'workspace:another' }])).toBeUndefined()
    const exact = { ...target, workspaceId: source.workspaceId }
    expect(matchProject(source, [target, exact])).toBe(exact)
  })

  it('格式一的完整旧路径指纹可匹配；目录相同但大小写不同不会混淆', () => {
    const root = '/source/example/ExactCase'
    const legacy = { ...source, identityKind: 'legacy-path' as const, projectId: portablePathId(root) }
    const local = { workspaceId: 'workspace:new', projectId: 'workspace:new', rootHint: 'ExactCase', legacyPathIds: exactPathKeys(root, 'workspace:new', []) }
    const distinct = { ...local, legacyPathIds: exactPathKeys(root.toLowerCase(), 'workspace:new', []) }
    const legacyWithoutRepo = { ...legacy }; delete legacyWithoutRepo.repositoryId
    expect(matchProject(legacyWithoutRepo, [local])).toBe(local)
    expect(matchProject(legacyWithoutRepo, [distinct])).toBeUndefined()
  })
})

describe('空闲迁移事件调度', () => {
  afterEach(() => vi.useRealTimers())

  it('短暂锁冲突会重试，持续冲突按退避上限停止，新事件可再次唤醒', async () => {
    vi.useFakeTimers()
    const run = vi.fn(async () => ({ more: false, retry: true }))
    const queue = createIdleMigrationQueue({ idle: () => true, run, onError: vi.fn(), delayMs: 10 })
    queue.request()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(run).toHaveBeenCalledTimes(5)
    expect(vi.getTimerCount()).toBe(0)
    queue.request()
    await vi.advanceTimersByTimeAsync(10)
    expect(run).toHaveBeenCalledTimes(6)
    await queue.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('繁忙不写，空闲只合并一次；不存在合格工作时不固定轮询', async () => {
    vi.useFakeTimers()
    let idle = false
    const run = vi.fn(async () => ({ more: false }))
    const queue = createIdleMigrationQueue({ idle: () => idle, run, onError: vi.fn(), delayMs: 10 })
    queue.request(); queue.request(); queue.activityChanged()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(run).not.toHaveBeenCalled()
    idle = true
    queue.activityChanged(); queue.activityChanged()
    await vi.advanceTimersByTimeAsync(10)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(run).toHaveBeenCalledTimes(1)
    await queue.stop()
  })

  it('忙碌或清单变更使当前批次失效，停止时等正在运行的批次退出', async () => {
    vi.useFakeTimers()
    let idle = true
    let valid: (() => boolean) | undefined
    let release: (result: { more: boolean }) => void = () => { throw new Error('尚未运行') }
    const run = vi.fn((check: () => boolean) => {
      valid = check
      return new Promise<{ more: boolean }>(resolve => { release = resolve })
    })
    const queue = createIdleMigrationQueue({ idle: () => idle, run, onError: vi.fn(), delayMs: 10 })
    queue.request()
    await vi.advanceTimersByTimeAsync(10)
    expect(valid?.()).toBe(true)
    idle = false; queue.activityChanged()
    idle = true; queue.activityChanged()
    expect(valid?.()).toBe(false)
    release({ more: false })
    await vi.advanceTimersByTimeAsync(20)
    expect(run).toHaveBeenCalledTimes(2)
    expect(valid?.()).toBe(true)
    queue.request()
    expect(valid?.()).toBe(false)
    const stop = queue.stop()
    release({ more: true })
    await stop
    await vi.advanceTimersByTimeAsync(100)
    expect(run).toHaveBeenCalledTimes(2)
  })
})
