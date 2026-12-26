import { describe, expect, it } from 'vitest'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { normalizeWrite } from '../../../packages/v7/src/domain/validation.js'
import { chainSheetsOf, chainSummaryOf } from '../../../packages/v7/src/domain/chain.js'

const CHAIN_ID = 'ch_018f2a00-0000-7000-8000-000000000001'
const OTHER_ID = 'mem_018f2a00-0000-7000-8000-000000000002'

function chain(overrides: Partial<Extract<WriteEntityInput, { kind: 'chain' }>> = {}): WriteEntityInput {
  return {
    kind: 'chain',
    id: CHAIN_ID,
    scope: { kind: 'global' },
    title: '施工链',
    group: [],
    ...overrides,
  }
}

describe('思维链结构契约', () => {
  it('允许初始空链，并允许把链作为成员（嵌套）', () => {
    const empty = normalizeWrite(chain())
    expect(empty.ok).toBe(true)
    if (empty.ok) {
      expect(empty.value.group).toEqual([])
      expect(empty.value.attributes.find(attribute => attribute.name === 'group')?.value).toEqual({
        kind: 'static',
        value: [],
      })
    }

    const nested = normalizeWrite(chain({ group: [OTHER_ID] }))
    expect(nested.ok).toBe(true)
    if (nested.ok) expect(nested.value.group).toEqual([OTHER_ID])
  })

  it('成员去重后的属性真源与成员表输入一致；空白不能绕过画像作用域', () => {
    const result = normalizeWrite(chain({ group: [OTHER_ID, OTHER_ID] }))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.group).toEqual([OTHER_ID])
      expect(result.value.attributes.find(attr => attr.name === 'group')?.value).toEqual({ kind: 'static', value: [OTHER_ID] })
    }
    expect(normalizeWrite(chain({ attrs: { ' chainRole ': 'profile', ' profileOwner ': 'workspace', ' profileKey ': 'w' } })).ok).toBe(false)
    expect(normalizeWrite(chain({ attrs: { key: 'first', ' key ': 'second' } })).ok).toBe(false)
    expect(normalizeWrite(chain({ confidence: Number.NaN })).ok).toBe(false)
  })

  it('拒绝直接自包含，但不在 domain 层拒绝多节点环', () => {
    const self = normalizeWrite(chain({ group: [CHAIN_ID] }))
    expect(self.ok).toBe(false)
    if (!self.ok) expect(self.errors.some(issue => issue.field === 'group')).toBe(true)

    const cycleA = normalizeWrite(chain({ group: [OTHER_ID] }))
    expect(cycleA.ok).toBe(true)
  })

  it('画像链是显式 binding：用户只能 global，工作区只能 project', () => {
    const user = normalizeWrite(chain({
      attrs: { chainRole: 'profile', profileOwner: 'user', profileKey: 'default', summary: 'Windows' },
    }))
    expect(user.ok).toBe(true)

    const badUser = normalizeWrite(chain({
      scope: { kind: 'project', projectKey: '/workspace' },
      attrs: { chainRole: 'profile', profileOwner: 'user', profileKey: 'default' },
    }))
    expect(badUser.ok).toBe(false)

    const workspace = normalizeWrite(chain({
      scope: { kind: 'project', projectKey: '/workspace' },
      attrs: { chainRole: 'profile', profileOwner: 'workspace', profileKey: 'workspace-1' },
    }))
    expect(workspace.ok).toBe(true)

    const missingKey = normalizeWrite(chain({
      attrs: { chainRole: 'profile', profileOwner: 'user' },
    }))
    expect(missingKey.ok).toBe(false)
  })

  it('多属性 Sheet 只暴露业务属性，保留元数据与摘要不重复当 Sheet', () => {
    const attrs = {
      chainRole: 'profile',
      profileOwner: 'user',
      profileKey: 'default',
      summary: '一句摘要',
      identity: '苏拾柒',
      toolchain: 'PowerShell 7',
    }
    expect(chainSheetsOf(attrs as never)).toEqual([
      { name: 'identity', preview: '苏拾柒' },
      { name: 'toolchain', preview: 'PowerShell 7' },
    ])
    expect(chainSummaryOf(attrs as never)).toBe('一句摘要')
  })
})
