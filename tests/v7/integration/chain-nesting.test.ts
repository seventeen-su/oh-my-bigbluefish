import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { derived, normalized, prepareDatabase, resetDatabase, store } from './helpers.js'

describe('思维链嵌套、空链与多 Sheet', () => {
  beforeAll(async () => {
    await prepareDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterAll(async () => {
    await resetDatabase()
  })

  it('链可初始为空；允许链嵌链、成员多父与环路遍历截断', async () => {
    const db = store()
    const memory = (title: string): WriteEntityInput => ({
      kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs: { title, body: title },
    })
    const a = await db.write(normalized(memory('成员A')), derived(memory('成员A')))
    const b = await db.write(normalized(memory('成员B')), derived(memory('成员B')))

    const emptyInput: WriteEntityInput = {
      kind: 'chain', scope: { kind: 'global' }, title: '空链', group: [],
    }
    const empty = await db.write(normalized(emptyInput), derived(emptyInput))
    expect(empty.entity.attributes.find(attribute => attribute.name === 'group')?.value).toEqual({
      kind: 'static',
      value: [],
    })

    const innerInput: WriteEntityInput = {
      kind: 'chain', scope: { kind: 'global' }, title: '内层链', group: [a.entity.id, b.entity.id],
    }
    const inner = await db.write(normalized(innerInput), derived(innerInput))
    const outerInput: WriteEntityInput = {
      kind: 'chain', scope: { kind: 'global' }, title: '外层链', group: [inner.entity.id],
    }
    const outer = await db.write(normalized(outerInput), derived(outerInput))

    // 环：内层链反过来包含外层链；展开从 A 出发必须终止，且仍能看到 B/外层。
    const cyclic: WriteEntityInput = {
      kind: 'chain', id: inner.entity.id, scope: { kind: 'global' }, title: '内层链',
      group: [a.entity.id, b.entity.id, outer.entity.id],
    }
    await db.patch(normalized(cyclic), { id: inner.entity.id, expectedRevision: 1 }, derived(cyclic))

    const fromA = await db.expand([a.entity.id], 1)
    expect(fromA.some(item => item.entityId === b.entity.id)).toBe(true)
    expect(fromA.some(item => item.chainId === inner.entity.id || item.chainId === outer.entity.id)).toBe(true)

    const chainIds = await db.chainIdsFor([a.entity.id])
    expect(chainIds).toEqual(expect.arrayContaining([inner.entity.id, outer.entity.id]))

    // 多次调用仍然有界，不会因 A↔B 环死循环。
    const again = await db.expand([a.entity.id], 1)
    expect(again.length).toBeLessThan(50)
    await db.close()
  })

  it('chain 的多个非保留属性作为 Sheet 出现在摘要里', async () => {
    const db = store()
    const input: WriteEntityInput = {
      kind: 'chain',
      scope: { kind: 'global' },
      title: '多 Sheet 链',
      group: [],
      attrs: {
        identity: '苏拾柒',
        toolchain: 'PowerShell 7',
        notes: '用户画像链',
      },
    }
    const written = await db.write(normalized(input), derived(input))
    const summary = (await db.summaries([written.entity.id]))[0]
    expect(summary?.sheets).toEqual(expect.arrayContaining([
      { name: 'identity', preview: '苏拾柒' },
      { name: 'toolchain', preview: 'PowerShell 7' },
    ]))
    await db.close()
  })
})
