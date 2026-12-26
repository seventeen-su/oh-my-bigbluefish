import { describe, expect, it } from 'vitest'
import type { Expansion } from '../../../../packages/v7/src/domain/link.js'
import { DEFAULT_RETRIEVAL_CONFIG as config } from '../../../../packages/v7/src/retrieval/config.js'
import { collectSeeds } from '../../../../packages/v7/src/retrieval/expand.js'
import { applyExpansions, fuseStageOne } from '../../../../packages/v7/src/retrieval/fuse.js'
import { hit } from './fake.js'

function spread(width: number, strength?: number) {
  const stage = new Map([['fulltext' as const, [hit('a', 1, 1, 'fulltext'), hit('b', 2, 1, 'fulltext')]]])
  const edge = (fromId: string, entityId: string): Expansion => ({
    fromId, entityId, score: 0.5, relation: 'co_recalled', hop: 1, viaLinkId: entityId,
    ...(!strength || fromId === 'b' ? {} : { associationStrength: strength }),
  })
  const edges = Array.from({ length: width }, (_, i) => edge('a', `target${i}`))
  const weights = config.scenarios.manual.weights
  const pool = fuseStageOne(stage, weights, config.rrfK)
  applyExpansions(pool, [...edges, edges[0]!, edge('b', 'other')], collectSeeds(stage, config), new Map(), weights, config)
  return pool
}

describe('同源图扩散', () => {
  it('扇出加倍不突破平方预算，重复路径不计分，不压制另一独立种子', () => {
    const width = 4 * config.seedLimit
    const pool = spread(width)
    expect(pool.get('other')?.link?.decay).toBe(0.5)
    const energy = Array.from({ length: width }, (_, i) => pool.get(`target${i}`)!.link!.decay ** 2)
      .reduce((sum, value) => sum + value, 0)
    expect(energy).toBeCloseTo(config.seedLimit * 0.25)
  })
  it('人工同名边不降权；自动边用证据强度同步限制原始门控和融合', () => {
    const manual = spread(1).get('target0')!
    const weak = spread(1, 0.25).get('target0')!
    expect(manual.link?.decay).toBe(0.5)
    expect(weak.link?.rawScore).toBe(0.125)
    expect(weak.fused).toBeCloseTo(manual.fused / 4, 10)
  })
})
