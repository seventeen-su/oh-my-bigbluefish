import { describe, expect, it, vi } from 'vitest'
import type { AttributeValue } from '../../../packages/v7/src/domain/dynamic-spec.js'
import type { Entity } from '../../../packages/v7/src/domain/entity.js'
import { handleAttrAlias, handleRefresh, type ConsolidationDeps } from '../../../packages/v7/src/jobs/consolidate.js'

const at = '2026-01-01T00:00:00.000Z'
const fresh = {
  kind: 'dynamic', spec: { kind: 'template', template: 'completed' }, cachedAt: at, cachedValue: 'completed',
} as const

function harness(rule: AttributeValue) {
  const entity: Entity = {
    id: 'st_rule', kind: 'state', revision: 7, origin: 'model', lifecycle: 'active', isCurrent: true,
    createdAt: at, updatedAt: at, pinned: false, salience: 0.5, adoptionCount: 0, accessCount: 0,
    attributes: [{ name: 'statusRule', ordinal: 0, required: false, source: 'model', value: rule }],
  }
  const refreshById = vi.fn(async () => entity)
  const update = vi.fn(async () => ({ ok: true }))
  const deps = {
    clock: { now: () => new Date(at), iso: () => at },
    dynamic: { refreshById }, updateService: { update },
    queries: { dependencyTargets: async () => [{ entityId: entity.id }] },
  } as unknown as ConsolidationDeps
  return { deps, refreshById, update }
}

describe('巩固写入保护', () => {
  const unavailable: AttributeValue[] = [
    { ...fresh, lastError: '解析失败' },
    { ...fresh, stale: true },
    { ...fresh, cachedAt: '2025-12-31T23:55:00.000Z' },
    { ...fresh, cachedAt: 'invalid' },
    { ...fresh, spec: { kind: 'migrated', reason: 'host-bound', original: { valueKind: 'dynamic' } } },
    { kind: 'static', value: 'completed' },
  ]
  it.each(unavailable)('不可用或非动态的 statusRule 不得推进状态：%o', async rule => {
    const { deps, update } = harness(rule)
    expect(await handleRefresh(deps, { entityId: 'st_rule' })).toMatchObject({ statusUpdated: 0 })
    expect(update).not.toHaveBeenCalled()
  })

  it('依赖刷新同样限四个属性，成功规则按原 revision 做 CAS，不改写实体出处', async () => {
    const { deps, refreshById, update } = harness(fresh)
    expect(await handleRefresh(deps, { dependencyRoot: 'mem_root' })).toMatchObject({ statusUpdated: 1 })
    expect(refreshById).toHaveBeenCalledWith('st_rule', { force: false, max: 4 })
    expect(update).toHaveBeenCalledWith({ id: 'st_rule', expectedRevision: 7, status: 'completed' }, {
      actor: 'system:refresh', source: 'system:refresh',
    })
  })

  it('定向刷新写库失败交给队列重试，不伪报成功', async () => {
    const { deps, refreshById } = harness(fresh)
    refreshById.mockRejectedValueOnce(new Error('cache write failed'))
    await expect(handleRefresh(deps, { entityId: 'st_rule' })).rejects.toThrow('cache write failed')
  })

  it('归并只计入 writer 实际改名的行，不再逐实体重复重建视图', async () => {
    const rebuildView = vi.fn()
    const deps = {
      store: { rebuildView },
      queries: {
        attrAliasCandidates: async () => [{ name: 'topic', alias: 'topics', usage: 1 }],
        renameAttribute: async () => ['mem_a', 'mem_b'],
      },
    } as unknown as ConsolidationDeps
    expect(await handleAttrAlias(deps)).toEqual({ renamed: 2 })
    expect(rebuildView).not.toHaveBeenCalled()
  })
})
