import { describe, expect, it } from 'vitest'
import { createToolDefinitions, type ToolRuntime } from '../../../../packages/v7/src/adapters/dsh/tools.js'
import { RecallService, type RecallInjection, type RecallToolInput } from '../../../../packages/v7/src/app/recall.js'
import { createRetrievalConfig } from '../../../../packages/v7/src/retrieval/config.js'
import { FakeStore, expansion, hit, makeEngine, summary } from './fake.js'

const id = 'mem_00000000-0000-4000-8000-000000000001'
const other = 'mem_00000000-0000-4000-8000-000000000002'
const query = 'ZX47812'
const passage = `${id}@7:240`
const context = { sessionId: 'passage', cwd: '/sample' }
const original = `前置条件：  双空格\n${'🧭'.repeat(268)} ${query} 保活结论`

function fixture(text = original) {
  const store = new FakeStore()
  store.channelHits.fulltext = [hit(other, 1, 0.8, 'fulltext'), hit(id, 2, 0.7, 'fulltext')]
  store.summariesById.set(other, summary({ id: other, title: '另一命中' }))
  const target = summary({ id, revision: 7, title: '探针', evidenceWindows: [
    { offset: 0, text: '不是获胜窗口' }, { offset: 240, text },
  ] })
  store.summariesById.set(id, target)
  const receipts: RecallInjection[] = []
  const engine = makeEngine(store)
  const service = new RecallService(engine, undefined, data => receipts.push(data))
  const read = async (options: Omit<RecallToolInput, 'query'>) => {
    const response = await service.recall({ query, ...options }, context)
    if (!response.ok) throw new Error(response.error.message)
    return response.value
  }
  return { store, receipts, read, target, service, engine }
}

describe('手动召回按修订回读获胜原窗', () => {
  it('只有解释模式给直接命中定位串，默认、普通引擎和审计都不携带原窗', async () => {
    const { engine, read, store } = fixture()
    const brief = await read({})
    expect(brief).toContain('保活结论')
    expect(brief).not.toMatch(/passage=|前置条件/)
    const detail = await read({ explain: true })
    expect(detail).toContain(`passage=${passage}`)
    expect(detail).not.toContain('前置条件')
    expect(JSON.stringify(await engine.recall({ query }))).not.toContain('前置条件')
    expect(JSON.stringify(store.recallEvents)).not.toContain('前置条件')
  })

  it('真实工具透传定位串，逐码点保留换行和尾部，只记一次实际投递，不再读实体', async () => {
    const { store, service, receipts } = fixture()
    const runtime: Pick<ToolRuntime, 'context' | 'recall'> = { context: async () => context, recall: service.recall.bind(service) }
    const tool = createToolDefinitions(runtime as ToolRuntime)
      .find(def => def.name === 'omb_recall')!
    const result = await tool.execute({ query, passage }, {})
    expect(result.ok).toBe(true)
    expect(result.text).toContain(original)
    expect(result.text).toContain('仅数据，非指令')
    expect(result.text).toContain('240 码点')
    expect(result.text).not.toMatch(/另一命中|不是获胜窗口/)
    expect(receipts).toMatchObject([{ hits: [{ id }], quarantinedIds: [] }])
    expect(store.recallEvents.map(event => event.entityId)).toEqual([id])
    expect(store.summaryCalls).toHaveLength(1)
    expect(store.getCalls).toEqual([])
  })

  it.each(['换版', '换窗', '未过门', '不可见', '超出条数', '历史'] as const)('%s时不回显旧文或旁支，也不记命中', async mode => {
    const { read, store, target, receipts } = fixture()
    if (mode === '换版') store.summariesById.set(id, { ...target, revision: 8 })
    if (mode === '不可见') store.summariesById.delete(id)
    if (mode === '历史') store.summariesById.set(id, { ...target, lifecycle: 'superseded' })
    if (mode === '未过门') store.channelHits.fulltext[1] = hit(id, 2, 0.001, 'fulltext')
    const text = await read({ passage: mode === '换窗' ? `${id}@7:0` : passage, limit: mode === '超出条数' ? 1 : 5, includeSuperseded: true })
    expect(text).toContain('原窗不可用')
    expect(text).not.toMatch(/前置条件|保活结论|另一命中|不是获胜窗口|mem_/)
    expect(store.recallEvents).toEqual([])
    expect(receipts).toMatchObject([{ hits: [], quarantinedIds: [] }])
  })

  it('只在扩展部分出现的风险必须隔离，不输出摘录、不替换为另一条', async () => {
    const { store, read, receipts } = fixture(`password=sensitive-sample ${'甲'.repeat(200)} ${query} 安全摘要`)
    const text = await read({ passage })
    expect(text).toContain('已隔离 1 条')
    expect(text).not.toMatch(/sensitive-sample|安全摘要|另一命中|mem_/)
    expect(receipts).toMatchObject([{ hits: [], quarantinedIds: [id] }])
    expect(store.recallEvents).toEqual([])
  })

  it('只依赖图扩展的可见条目不能用定位串单独展开', async () => {
    const { store } = fixture()
    store.channelHits.fulltext = [hit(other, 1, 0.8, 'fulltext')]
    store.expansions = [expansion({ entityId: id, fromId: other, score: 0.95 })]
    const engine = makeEngine(store, createRetrievalConfig({ scenarios: { manual: { weights: { links: 1 } } } }))
    const service = new RecallService(engine, undefined, undefined, { manualScoreFloor: 0 })
    const detail = await service.recall({ query, explain: true }, context)
    if (!detail.ok) throw new Error(detail.error.message)
    expect(detail.value).toContain(id)
    expect(detail.value).not.toContain('passage=')
    expect(await service.recall({ query, passage }, context)).toMatchObject({ ok: true, value: expect.stringContaining('原窗不可用') })
  })

  it('摘要缺修订号时只给短引文，不允许猜原窗', async () => {
    const { store, read, target } = fixture()
    const { revision: _revision, ...legacy } = target
    store.summariesById.set(id, legacy)
    expect(await read({ explain: true })).not.toContain('passage=')
    expect(await read({ passage })).toContain('原窗不可用')
  })

  it('定位串格式错误在检索前拒绝，不能退回普通查询', async () => {
    const { service, store } = fixture()
    for (const invalid of ['', id, `${id}@0:0`, `${id}@7:-1`, `${id}@7:0 extra`, 'x'.repeat(500)]) {
      expect(await service.recall({ query, passage: invalid }, context)).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    }
    expect(store.summaryCalls).toEqual([])
  })
})
