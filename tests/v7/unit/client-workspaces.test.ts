import { describe, expect, it } from 'vitest'
import { workspaceIndex, workspacePage } from '../../../plugin/v7/client/workspaces.js'

describe('工作区选择器', () => {
  const rows = Array.from({ length: 5_000 }, (_, i) => ({
    workspaceId: `ws-${i}`, projectId: `project:${i}`, title: i < 2 ? '同名' : `Repo ${i}`, rootHint: `folder-${i}`,
  }))
  const index = workspaceIndex(rows)

  it('长列表每页最多 40 项，页外选中目标只补一次，翻页不重置目标', () => {
    const page = workspacePage(index, '', 0, 'ws-4999')
    expect(page).toMatchObject({ count: 5_000, page: 0, pages: 125 })
    expect(page.entries).toHaveLength(41)
    expect(page.entries[0]).toBe('ws-4999')
    const last = workspacePage(index, '', 124, 'ws-4999')
    expect(last.entries).toEqual(rows.slice(-40).map(row => row.workspaceId))
    expect(workspacePage(index, '', 125, '')).toMatchObject({ page: 0, pages: 125 })
  })

  it('名称、目录与 ID 可组合过滤，过滤结果不冒充已选项，也不补入已失效目标', () => {
    expect(workspacePage(index, '  rePo  folder-42 PROJECT:4200 ', 0, 'ws-8')).toEqual({
      count: 1, pages: 1, page: 0, entries: ['ws-8', 'ws-4200'],
    })
    expect(workspacePage(index, 'not-found', 1, 'ws-8').entries).toEqual(['ws-8'])
    expect(workspacePage(index, 'not-found', 0, 'absent').entries).toEqual([])
    expect(workspacePage(workspaceIndex([]), '', 10, 'old')).toEqual({ count: 0, pages: 1, page: 0, entries: [] })
  })

  it('短标签保持单行；同名展示工作区编号，未命名时使用目录', () => {
    const choices = workspaceIndex([...rows.slice(0, 2), { ...rows[2]!, title: '  \n  ' }, { ...rows[3]!, title: '测试\n 项目' }]).byId
    expect(choices.get('ws-0')?.label).toBe('同名 · ws-0')
    expect(choices.get('ws-1')?.label).toBe('同名 · ws-1')
    expect(choices.get('ws-2')?.label).toBe('folder-2')
    expect(choices.get('ws-3')?.label).toBe('测试 项目')
    expect(choices.get('ws-3')?.identity).toContain('project:3')
  })
})
