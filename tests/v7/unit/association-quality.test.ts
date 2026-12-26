import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { associationPlans, associationScore, RECEIPT_WINDOW } from '../../../packages/v7/src/jobs/association.js'
import { handleLinkSuggest } from '../../../packages/v7/src/jobs/consolidate.js'
import type { CoRecallBasket, MaintenanceQueries } from '../../../packages/v7/src/ports/maintenance.js'

function basket(ids: string, at = 100): CoRecallBasket {
  return { at, kind: 't1', projectKey: '', members: [...ids].sort().map(id => ({ id, revision: 1, since: 0 })) }
}

const repeat = (ids: string, n: number) => Array.from({ length: n }, () => basket(ids))

describe('共同召回的配对机会与有界统计', () => {
  it('用组合数直接核对单侧精确尾（含更极端表）、多重检验和小样本收缩', () => {
    const input = { opportunities: 40, left: 10, right: 10, count: 8, tests: 6 }
    const result = associationScore(input)
    expect(result?.adjustedP).toBeCloseTo((45 * 435 + 10 * 30 + 1) / 847660528 * 6, 12)
    expect(result?.strength).toBeCloseTo(220 / 300 * 8 / 12)
    expect(associationScore({ ...input, tests: 500 })).toBeUndefined()
    expect(associationScore({ ...input, count: 2 })).toBeUndefined()
    expect(associationScore({ ...input, left: 11, count: 12 })).toBeUndefined()
    expect(associationScore({ ...input, opportunities: RECEIPT_WINDOW + 1 })).toBeUndefined()
    const extreme = associationScore({ opportunities: RECEIPT_WINDOW, left: 1024, right: 1024, count: 1024, tests: 1 })
    expect(extreme?.adjustedP).toBeGreaterThan(0)
    expect(extreme?.strength).toBeLessThan(1)
  })

  it('热门同行项即使次数第一也不过门；先检验再限量，校正包含零共现对', () => {
    const sample = [...repeat('abh', 10), ...repeat('cdh', 15), ...repeat('efh', 15)]
    const plans = associationPlans(sample, 50)
    expect(associationPlans(sample, 1)).toEqual(plans.slice(0, 1))
    expect(plans.every(plan => !plan.members.some(m => m.id === 'h'))).toBe(true)
    expect(plans.find(plan => plan.members[0]?.id === 'a')?.edges[0]?.basis).toMatchObject({
      count: 10, opportunities: 40, left: 10, right: 10, tests: 21,
    })
    expect(associationPlans(repeat('ab', 100), 50)).toEqual([])
  })

  it('不同项目、投递种类、宽度及出生前的会话都不能充当负对照', () => {
    const focus = repeat('ab', 10)
    const controls = repeat('cd', 10)
    expect(associationPlans([...focus, ...controls], 50)).toHaveLength(2)
    for (const unrelated of [controls.map(b => ({ ...b, projectKey: 'p' })), controls.map(b => ({ ...b, kind: 't2' as const })), repeat('cde', 10)]) {
      expect(associationPlans([...focus, ...unrelated], 50)).toEqual([])
    }
    const newVersion = focus.map(b => ({ ...b, members: b.members.map(m => ({ ...m, since: 99 })) }))
    const plans = associationPlans([...newVersion, ...controls.map(b => ({ ...b, at: 98 }))], 50)
    expect(plans.some(p => p.members.some(m => m.id === 'a'))).toBe(false)
  })

  it('三边分别富集也不拼接为组；同一三元投递重复且全部边达标才生成组', () => {
    const sample = [...repeat('ab', 20), ...repeat('ac', 20), ...repeat('bc', 20), ...repeat('xy', 140)]
    const separate = associationPlans(sample, 50)
    expect(separate.some(plan => plan.group)).toBe(false)
    expect(separate.map(p => p.edges[0]!.a + p.edges[0]!.b)).toEqual(expect.arrayContaining(['ab', 'ac', 'bc']))
    const together = associationPlans([...repeat('abc', 12), ...repeat('xyz', 12)], 50)
    expect(together[0]?.group).toEqual({ key: 'a|b|c', count: 12 })
    expect(together[0]?.edges).toHaveLength(3)
  })

  it('弱证据只有一次批读；大量强候选也只交付一次有界复核，不按对读写', async () => {
    const coRecallWindow = vi.fn(async () => repeat('ab', 100))
    const applyAssociation = vi.fn<MaintenanceQueries['applyAssociation']>(async () => ({ linked: 0, grouped: 0 }))
    const queries = { coRecallWindow, applyAssociation } as unknown as MaintenanceQueries
    await handleLinkSuggest({ queries })
    expect(coRecallWindow).toHaveBeenCalledOnce()
    expect(applyAssociation).not.toHaveBeenCalled()
    const many = Array.from({ length: 80 }, (_, i) => repeat(String.fromCharCode(300 + 2 * i, 301 + 2 * i), 8)).flat()
    // 79 对已占用，最后一对仍能进入建议；全体机会保留用于对照和校正。
    const mostlyOccupied = many.map((b, i) => ({ ...b, members: b.members.map(m => ({ ...m, occupied: i < 79 * 8 })) }))
    const remaining = associationPlans(mostlyOccupied, 50)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.edges[0]?.basis).toMatchObject({ opportunities: 640, tests: 12720 })
    coRecallWindow.mockResolvedValueOnce(many)
    await handleLinkSuggest({ queries })
    expect(coRecallWindow).toHaveBeenCalledTimes(2)
    expect(applyAssociation).toHaveBeenCalledOnce()
    expect(applyAssociation.mock.calls[0]?.[0]).toHaveLength(50)
  })

  it('技能记录会话、对照、审计与人工撤销边界', async () => {
    const skill = await readFile(new URL('../../../skills/omb-consolidate/SKILL.md', import.meta.url), 'utf8')
    for (const term of ['每个会话', 'Fisher', 'Bonferroni', '三元', '不自动重建', 'association']) expect(skill).toContain(term)
    expect(skill).not.toContain('共同召回 ≥2 次')
  })
})
