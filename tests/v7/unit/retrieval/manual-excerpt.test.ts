import { describe, expect, it } from 'vitest'
import { RecallService } from '../../../../packages/v7/src/app/recall.js'
import { FakeStore, hit, makeEngine, summary } from './fake.js'

const id = 'mem_00000000-0000-4000-8000-000000000001'

async function recall(query: string, ...windows: string[]) {
  const store = new FakeStore()
  store.channelHits.fulltext = [hit(id, 1, 0.8, 'fulltext')]
  store.summariesById.set(id, summary({ id, revision: 7, title: '探针',
    evidenceWindows: windows.map((text, i) => ({ offset: i * 240, text })),
  }))
  const service = new RecallService(makeEngine(store))
  const result = await service.recall({ query, explain: true }, { sessionId: 'manual-excerpt', cwd: '/sample' })
  if (!result.ok) throw new Error(result.error.message)
  expect(store.summaryCalls).toHaveLength(1)
  expect(store.getCalls).toEqual([])
  return result.value
}

describe('手动召回短摘录', () => {
  it('仅变更局部证据位置，不改变候选的排序、融合或重排分数', async () => {
    const store = new FakeStore()
    const peer = 'mem_00000000-0000-4000-8000-000000000002'
    store.channelHits.fulltext = [hit(id, 1, 0.8, 'fulltext'), hit(peer, 2, 0.6, 'fulltext')]
    store.summariesById.set(peer, summary({ id: peer, snippet: 'ZX47812 同级证据' }))
    const engine = makeEngine(store)
    const scores = async (text: string) => {
      store.summariesById.set(id, summary({ id, evidenceWindows: [{ offset: 0, text }] }))
      const result = await engine.recall({ query: 'ZX47812', manualGate: {
        relativeFloor: 0.55, vectorStrong: 0.6, vectorConsensus: 0.52, status: false, time: false,
      } })
      expect(result.hits).toHaveLength(2)
      return result.hits.map(row => [row.entityId, row.score, row.fusedScore, row.rawScores])
    }
    const decoys = 'ZX478120 '.repeat(8) + '甲'.repeat(140)
    expect(await scores(decoys + ' ZX47812')).toEqual(await scores('ZX47812 ' + decoys))
  })

  it.each([
    ['ZX47812', 'ZX478120 '],
    ['ECONNRESET', 'XECONNRESET '],
    ['HTTP 503', '工单 503 '],
    ['src/worker.ts', 'src/worker.ts.bak '],
    ['连接池', '接池……连接。'],
  ])('%s 的八处子串或乱序碰撞不挤掉真实命中', async (query, decoy) => {
    const text = decoy.repeat(8) + '甲'.repeat(124) + `🧭 ${query} 命中结论`
    const result = await recall(query, text)
    expect(result).toContain('…' + Array.from(text).slice(-96).join(''))
    expect(result).toContain(`正文偏移：${Array.from(text).length - 96} 码点`)
  })

  it('另一窗口的完整路径优先于首窗的密集词袋', async () => {
    const text = '🧭'.repeat(200) + ' src\\worker.ts 修复位置'
    const result = await recall('src/worker.ts 连接池', '误导 src/worker.ts.bak 接池……连接', text)
    expect(result).toContain('…' + Array.from(text).slice(-96).join(''))
    expect(result).toContain(`passage=${id}@7:240`)
    expect(result).not.toContain('误导')
  })

  it('没有完整短语时仍可用实际出现的分词定位', async () => {
    const result = await recall('连接池', '甲'.repeat(180) + '连接 中断')
    expect(result).toContain('连接 中断')
  })
})
