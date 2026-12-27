/// <reference lib="dom" />

import type { Translate } from './copy.js'
import type { ReactLike } from './panel.js'
import type { Workspace } from './transport.js'

const PAGE_SIZE = 40

function displayName(target: Workspace): string {
  return (target.title?.trim() || target.rootHint.trim() || target.workspaceId).replace(/\s+/gu, ' ')
}

export function workspaceLabel(target: Workspace): string {
  return `${displayName(target)} · ${target.projectId} (${target.workspaceId})`
}

/** 用清单对象的生命周期共享索引，不把工作区名或路径留在持久缓存中。 */
export function workspaceIndex(rows: readonly Workspace[]) {
  const byId = new Map<string, { label: string; identity: string; search: string }>()
  const names = new Map<string, number>()
  for (const row of rows) {
    const key = displayName(row)
    names.set(key, (names.get(key) ?? 0) + 1)
  }
  for (const row of rows) {
    const title = displayName(row)
    const identity = workspaceLabel(row)
    const label = names.get(title) === 1 ? title : `${title} · ${row.workspaceId}`
    byId.set(row.workspaceId, { label, identity, search: `${identity} ${row.rootHint}`.toLowerCase() })
  }
  return { byId, ids: [...byId.keys()] }
}

type Index = ReturnType<typeof workspaceIndex>

/** 长列表只为当前页创建 option。选中项独立保留，过滤和换页均不改变目标。 */
export function workspacePage(index: Index, query: string, page: number, selected: string): {
  page: number; pages: number; count: number; entries: string[]
} {
  const words = query.toLowerCase().trim().split(/\s+/u).filter(Boolean)
  // 展开、翻页和切换选中项的常见路径只切片，不为每一行扫描所有工作区。
  const matches = words.length === 0 ? index.ids : index.ids.filter(id => {
    const text = index.byId.get(id)!.search
    return words.every(word => text.includes(word))
  })
  const count = matches.length
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE))
  if (page >= pages || page < 0) page = 0
  const entries = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  if (selected && index.byId.has(selected) && !entries.includes(selected)) entries.unshift(selected)
  return { page, pages, count, entries }
}

interface PickerProps {
  readonly id: string
  readonly index: Index
  readonly value: string | null | undefined
  readonly disabled: boolean
  readonly unset: string
  readonly label: string
  readonly t: Translate
  readonly onChange: (value: string | null) => void
}

export function createWorkspacePicker(React: ReactLike) {
  const h = React.createElement
  return function WorkspacePicker({ id, index, value, disabled, unset, label, t, onChange }: PickerProps): unknown {
    const [query, setQuery] = React.useState('')
    const [page, setPage] = React.useState(0)
    const searchable = index.ids.length > PAGE_SIZE
    const selected = value ?? ''
    const current = index.byId.get(selected)
    const missing = selected !== '' && current === undefined
    const results = React.useMemo(() => workspacePage(index, searchable ? query : '', searchable ? page : 0, selected),
      [index, searchable, query, page, selected])
    const searchId = `${id}-search`
    return h('div', { className: 'omb-picker' },
      searchable ? h('div', { className: 'omb-filter' },
        h('input', {
          type: 'search', id: searchId, className: 'omb-input', value: query, autoComplete: 'off',
          placeholder: t('findTarget'), 'aria-label': `${label} · ${t('findTarget')}`, 'aria-controls': id,
          onChange: (event: { currentTarget: HTMLInputElement }) => { setQuery(event.currentTarget.value); setPage(0) },
        }),
        h('span', { role: 'status', className: 'omb-meta' }, results.pages === 1 ? t('targetMatches', { count: results.count })
          : `${results.page + 1}/${results.pages}`),
        results.pages === 1 ? null : [-1, 1].map(direction => {
          const next = results.page + direction
          return h('button', {
            key: direction, className: 'omb-btn omb-btn--sm omb-btn--icon', type: 'button',
            disabled: next < 0 || next >= results.pages, 'aria-controls': id,
            'aria-label': `${label} · ${t(direction < 0 ? 'previousPage' : 'nextPage')}`,
            onClick: () => setPage(next),
          }, direction < 0 ? '‹' : '›')
        })) : null,
      h('div', { className: 'omb-select-wrap' },
        h('select', {
          id, className: 'omb-select', value: selected, disabled, 'aria-label': label,
          title: current?.identity ?? (missing ? t('savedTargetMissing', { id: selected }) : unset),
          'aria-invalid': missing || undefined,
          onChange: (event: { currentTarget: HTMLSelectElement }) => onChange(event.currentTarget.value || null),
        }, h('option', { value: '' }, unset),
        missing ? h('option', { value: selected, disabled: true }, t('savedTargetMissing', { id: selected })) : null,
        ...results.entries.map(key => {
          const item = index.byId.get(key)!
          return h('option', { key, value: key, title: item.identity, 'aria-label': item.identity }, item.label)
        }))))
  }
}
