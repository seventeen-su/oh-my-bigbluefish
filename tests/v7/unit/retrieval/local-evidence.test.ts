import { describe, expect, it } from 'vitest'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../../packages/v7/src/retrieval/config.js'
import { locateEvidence } from '../../../../packages/v7/src/retrieval/local-evidence.js'
import { extractRecallFacets, requiredFacetHits } from '../../../../packages/v7/src/retrieval/strict.js'
import { summary } from './fake.js'

const settings = DEFAULT_RETRIEVAL_CONFIG.strictRecall
const offset = 73

function locate(query: string, text: string) {
  const extraction = extractRecallFacets({ query, config: settings })
  const required = requiredFacetHits(extraction.facets.length, settings)
  const row = summary({ id: 'sample', evidenceWindows: [{ offset, text }] })
  return locateEvidence(row, { ...extraction, enabled: true, settings, required }, [])
}

describe('局部证据摘录', () => {
  it('中文短语部分通过时定位实际连续子串，不退回窗口头部', () => {
    const text = '灰度 回滚 ' + '甲'.repeat(180) + '连接池 管理'
    const result = locate('连接池泄漏 服务端故障 异步队列', '甲'.repeat(180) + '连接池 服务端 异步队')
    expect(result.assessment?.passed).toBe(true)
    expect(result.summary.snippet).toContain('连接池 服务端 异步队')
    expect(locate('连接池泄漏 灰度 回滚', text).summary.snippet).toContain('灰度 回滚')
  })

  it.each([
    ['ECONNRESET', 'XECONNRESET ', '重试 ECONNRESET 成功'],
    ['task-42', 'task-420 ', '核对 task-42 完成'],
    ['v1.2.3', 'v1.2.3-rc1 ', '发布 v1.2.3 完成'],
    ['HTTP 503', '工单 503 ', '响应码：503 暂不可用'],
    ['src/pool.ts', 'src/pool.ts.bak ', '修改 src\\pool.ts 完成'],
  ])('%s 的前八处伪命中不能挤掉窗口尾部的有效锚点', (query, decoy, anchor) => {
    const prefix = decoy.repeat(8) + '🧭'.repeat(112)
    const result = locate(query, prefix + anchor)

    expect(result.assessment).toMatchObject({ passed: true, anchors: 1 })
    expect(result.summary.snippet).toBe('…' + Array.from(prefix + anchor).slice(-96).join(''))
    expect(result.offset).toBe(offset + Array.from(prefix + anchor).length - 96)
    expect(locate(query, prefix).assessment?.passed).toBe(false)
  })

  it('兼容字符展开与 emoji 不改变原文引文和码点偏移', () => {
    const prefix = 'ﬃ🧭'.repeat(64)
    const anchor = 'ＳＲＣ\\oﬃce.ts'
    const text = prefix + anchor + '终'.repeat(100)
    const result = locate('src/office.ts', text)

    expect(result.assessment?.passed).toBe(true)
    const start = Array.from(prefix).length - Math.floor((96 - Array.from(anchor).length) / 3)
    expect(result.offset).toBe(offset + start)
    expect(result.summary.snippet).toBe(`…${Array.from(text).slice(start, start + 96).join('')}…`)
  })
})
