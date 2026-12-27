import { describe, expect, it } from 'vitest'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../../packages/v7/src/retrieval/config.js'
import { locateEvidence, manualPatterns } from '../../../../packages/v7/src/retrieval/local-evidence.js'
import { extractRecallFacets, requiredFacetHits } from '../../../../packages/v7/src/retrieval/strict.js'
import { summary } from './fake.js'

const settings = DEFAULT_RETRIEVAL_CONFIG.strictRecall

describe.each(['T1', 'T2'])('%s 密集命中摘录', mode => {
  function locate(query: string, text: string) {
    const row = summary({ id: 'dense', evidenceWindows: [{ offset: 0, text }] })
    if (mode === 'T2') return locateEvidence(row, undefined, [], manualPatterns(query, settings))
    const extraction = extractRecallFacets({ query, config: settings })
    const required = requiredFacetHits(extraction.facets.length, settings)
    return locateEvidence(row, { ...extraction, enabled: true, settings, required }, [])
  }

  it('第九处真实错误码与对象共现，优于前八处孤立命中', () => {
    const text = 'ECONNRESET '.repeat(8) + '甲'.repeat(150) + ' ECONNRESET 连接池 最终结论'
    const result = locate('ECONNRESET 连接池', text)
    expect(result.offset).toBe(text.length - 96)
    expect(result.summary.snippet).toContain('ECONNRESET 连接池 最终结论')
  })

  it('相同起点或终点的不同词都计入覆盖，密集重复不加分', () => {
    const text = '连接 接池 队列'.repeat(20) + '🧭'.repeat(110) + '连接池 最终结论'
    const result = locate('连接 接池 连接池 队列', text)
    expect(result.offset).toBe(Array.from(text).length - 96)
    expect(result.summary.snippet).toContain('连接池 最终结论')
  })

  it('跨度正好 92 码点可共同计分，再多一个码点只能单独计分', () => {
    const prefix = 'ECONNRESET ' + '甲'.repeat(110) + ' '
    const query = 'ECONNRESET 连接池'
    const text = (gap: number) => prefix + 'ECONNRESET' + '🧭'.repeat(gap) + '连接池' + '乙'.repeat(90)
    expect(locate(query, text(79)).offset).toBe(prefix.length - 1)
    expect(locate(query, text(80)).offset).toBe(0)
  })

  it('同词同跨度倒序排列时，权重相加顺序不影响取较早位置', () => {
    const first = '灰度 回滚 连接池'
    const result = locate(first, first + '甲'.repeat(150) + '连接池 回滚 灰度')
    expect(result.offset).toBe(0)
    expect(result.summary.snippet).toContain(first)
  })
})
