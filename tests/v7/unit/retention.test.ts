import { describe, expect, it, vi } from 'vitest'
import type { Entity, Scope } from '../../../packages/v7/src/domain/entity.js'
import { normalizeWrite } from '../../../packages/v7/src/domain/validation.js'
import { handleDedupeFor, runForget, type ConsolidationDeps } from '../../../packages/v7/src/jobs/consolidate.js'
import { linkBestOverlap, type OverlapDeps } from '../../../packages/v7/src/jobs/overlap.js'
import { createConsolidationJobRunners } from '../../../packages/v7/src/jobs/runners.js'
import type { OverlapBasis, OverlapTarget } from '../../../packages/v7/src/ports/maintenance.js'

const now = new Date('2026-01-01T00:00:00Z')
const clock = { now: () => now, iso: () => now.toISOString() }
const project = { kind: 'project', projectKey: 'project-a' } as const
const body = '检查动态缓存的依赖关系与失效传播'

function memory(text: string | null = body, scope: Scope = project, title = '更新规则'): Entity {
  const attrs: Record<string, string> = text === null ? { title } : { title, body: text }
  const result = normalizeWrite({ kind: 'memory', category: 'fact', scope, attrs })
  if (!result.ok) throw new Error('测试记忆校验失败')
  return {
    ...result.value, revision: 1, lifecycle: 'active', isCurrent: true, accessCount: 0, adoptionCount: 0,
    createdAt: now.toISOString(), updatedAt: now.toISOString(), salience: 0.1,
  }
}

function setup(source: Entity, ...candidates: Entity[]) {
  const entities = [source, ...candidates]
  const hits = entities.map(({ id }, rank) => ({ entityId: id, rank: rank + 1, rawScore: 1, channel: 'fulltext' }))
  const pairs = new Set<string>()
  const linkOverlap = vi.fn(async (a: OverlapTarget, b: OverlapTarget, _basis: OverlapBasis) => {
    const key = [a.id, b.id].sort().join('|')
    if (pairs.has(key)) return false
    pairs.add(key)
    return true
  })
  const archive = vi.fn(async () => { throw new Error('再发现不应调用归档') })
  const store = {
    archive,
    get: vi.fn(async (id: string) => entities.find(item => item.id === id)),
    fulltext: vi.fn(async () => hits),
    vector: vi.fn(async () => hits.map(hit => ({ ...hit, rawScore: 0.95, channel: 'vector' }))),
  }
  const queries = { linkOverlap, rediscoveryCandidates: vi.fn(async () => [source]) }
  return { store, queries, clock }
}

const embedder = { model: 'fixture', dims: 2, available: async () => true, embed: async () => [[0, 1]] }

describe('非破坏性再发现与近似关联', () => {
  it('旧的队列载荷、同一 workflow 重放和反向写入只产生一个关系，保留时间与执行键', async () => {
    const a = memory()
    const b = memory(`${body}。`)
    const deps = setup(a, b)
    const context = { now, commandId: 'old:archive', signal: new AbortController().signal }
    const result = await runForget(deps, context)
    expect(result).toEqual({ archived: 0, linked: 1, scanned: 1, skipped: 0, commandId: 'old:archive', at: now.toISOString() })
    expect(deps.store.fulltext).toHaveBeenCalledWith(expect.objectContaining({ category: 'fact', scope: 'project', projectKey: project.projectKey }))
    expect(deps.queries.linkOverlap).toHaveBeenCalledWith(a, b, expect.objectContaining({ mode: 'rediscover', jaccard: 1 }))
    const runners = createConsolidationJobRunners(deps as unknown as ConsolidationDeps)
    expect(await runners['omb.forget']({ trigger: 'omb.consolidation', job: 'omb.forget', limit: 3 }, context))
      .toEqual({ archived: 0, linked: 0, scanned: 1, skipped: 0 })
    expect(deps.queries.rediscoveryCandidates).toHaveBeenLastCalledWith(3, 0.35, Math.floor(now.getTime() / 21_600_000))
    expect(await handleDedupeFor(deps as unknown as ConsolidationDeps, b.id)).toEqual({ merged: 0, linked: 0 })
    expect(deps.store.archive).not.toHaveBeenCalled()
  })

  it('不采信同模板标题、弱正文、冲突数字或否定含义；向量高分也不例外', async () => {
    const title = '项目配置指南 开发约定与验收测试操作手册'
    const first = memory('需要在 8080 端口启用本地代理', project, title)
    const deps = setup(first, ...['打包所有维护脚本', '需要在 8888 端口启用本地代理', '不需要在 8080 端口启用本地代理']
      .map(text => memory(text, project, title)))
    expect(await linkBestOverlap({ ...deps, embedder }, first, 'dedupe')).toBe(false)
    expect(deps.store.vector).toHaveBeenCalledOnce()
    expect(deps.queries.linkOverlap).not.toHaveBeenCalled()
  })

  it.each([
    ['甲', '乙', false],
    ['！', '？', false],
    ['甲', null, false],
    [null, '甲', false],
    ['甲', '甲', true],
    ['Ａ', 'a', true],
    [null, null, true],
  ] as const)('同模板标题且正文无内容词时，%s 与 %s 的关联应为 %s', async (left, right, expected) => {
    const title = '项目配置指南 开发约定与验收测试操作手册'
    const a = memory(left, project, title)
    const deps = setup(a, memory(right, project, title))
    expect(await linkBestOverlap({ ...deps, embedder }, a, 'dedupe')).toBe(expected)
    expect(deps.queries.linkOverlap).toHaveBeenCalledTimes(expected ? 1 : 0)
  })

  it('近邻重读后仍校验项目、生命周期、置顶、反证和版本，过滤过期与等待区条目', async () => {
    const a = memory()
    const deps = setup(a,
      memory(body, { kind: 'global' }), memory(body, { kind: 'project', projectKey: 'project-b' }),
      { ...memory(), lifecycle: 'retracted' }, { ...memory(), lifecycle: 'superseded' },
      { ...memory(), archivedAt: now.toISOString() }, { ...memory(), isCurrent: false },
      { ...memory(), pinned: true }, { ...memory(), refutationRate: 0.5 },
    )
    expect(await linkBestOverlap(deps, a, 'dedupe')).toBe(false)
    deps.queries.rediscoveryCandidates.mockResolvedValue([{ ...a, revision: 2 }, memory()])
    expect(await runForget(deps)).toMatchObject({ archived: 0, linked: 0, scanned: 2, skipped: 2 })
    expect(deps.queries.linkOverlap).not.toHaveBeenCalled()
  })

  it('保留可解释的向量与词法联合判据；强向量可补充不同措辞但不单独成证', async () => {
    const a = memory('alpha beta gamma delta epsilon zeta')
    const b = memory('alpha beta gamma delta epsilon eta')
    const deps = setup(a, b)
    expect(await linkBestOverlap(deps, a, 'dedupe')).toBe(false)
    expect(await linkBestOverlap({ ...deps, embedder }, a, 'dedupe')).toBe(true)
    expect(deps.queries.linkOverlap).toHaveBeenCalledWith(a, b, { mode: 'dedupe', sharedTerms: 8, jaccard: 0.8, cosine: 0.95 })
  })

  it('嵌入不可用时仍能按全文选最强候选，不把多个近邻全部相连', async () => {
    const a = memory()
    const best = memory(`${body}。`)
    const deps = setup(a, memory(`${body}操作`), best)
    const unavailable: OverlapDeps = { ...deps, embedder: { ...embedder, embed: async () => { throw new Error('unavailable') } } }
    expect(await linkBestOverlap(unavailable, a, 'dedupe')).toBe(true)
    expect(deps.queries.linkOverlap).toHaveBeenCalledOnce()
    expect(deps.queries.linkOverlap).toHaveBeenCalledWith(a, best, expect.objectContaining({ jaccard: 1 }))
    expect(deps.store.vector).not.toHaveBeenCalled()
  })

  it('取消发生在选择前或匹配中时不落边', async () => {
    const a = memory()
    const b = memory(`${body}。`)
    const deps = setup(a, b)
    await expect(runForget(deps, { signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled')
    expect(deps.queries.rediscoveryCandidates).not.toHaveBeenCalled()
    const controller = new AbortController()
    deps.store.get.mockImplementation(async id => {
      if (id === a.id) return a
      controller.abort(new Error('cancelled'))
      return b
    })
    await expect(runForget(deps, { signal: controller.signal })).rejects.toThrow('cancelled')
    expect(deps.queries.linkOverlap).not.toHaveBeenCalled()
  })
})
