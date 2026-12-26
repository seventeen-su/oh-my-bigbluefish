import { MAX_CHAIN_MEMBERS } from '../domain/chain.js'
import type { StateStatus } from '../domain/entity.js'
import { estimateTokens, normalizeText, tokenize } from '../domain/text.js'
import type { ProfileChainOutline, ResidentProfileSnapshot } from '../ports/store.js'

interface IndexItem {
  readonly id: string
  readonly title?: string
  readonly updatedAt?: string
  readonly pinned?: boolean
}

export interface IndexState extends IndexItem {
  readonly status: StateStatus
  readonly relation: '同任务' | '推定' | '近期'
}

interface IndexInput {
  readonly profiles: ResidentProfileSnapshot
  readonly preferences: readonly IndexItem[]
  readonly states: readonly IndexState[]
  /** 包括被任务条件排除的行；不得改从画像索引重复注入。 */
  readonly stateIds: ReadonlySet<string>
  readonly profileLimit: number
  readonly preferenceLimit: number
  readonly stateLimit: number
  readonly budget: number
  readonly intent: string
}

/** 只存命中词数，不在 trace 里复制用户输入、搜索词或成员正文。 */
export interface IndexReason {
  readonly entityId: string
  readonly via: 'binding' | 'summary' | 'member' | 'sheet' | 'preference' | 'state'
  readonly dimension: string
  readonly reason: '绑定' | '置顶' | '边界' | '意图' | '结构' | IndexState['relation']
  readonly matches: number
}

interface IndexSection {
  readonly name: 'profile' | 'preferences' | 'states'
  readonly owner?: ProfileChainOutline['owner']
  readonly text: string
  readonly entities: readonly IndexItem[]
  readonly selection: readonly IndexReason[]
}

interface Choice {
  readonly why: IndexReason
  readonly label: string
  readonly entity?: IndexItem
  readonly key: string
  readonly order: number
}

interface Lane {
  readonly name: IndexSection['name']
  readonly outline?: ProfileChainOutline
  readonly choices: Choice[]
  readonly picked: Choice[]
  readonly limit: number
  tokens: number
}

// 维度只影响索引的展示和覆盖，不是画像来源、事实分类或用户特征推断。
const DIMENSIONS: readonly [string, RegExp][] = [
  ['边界', /用户边界|禁止|不得|不要|严禁|不允许|不写入?|必须|隐私|保密|\b(?:never|must|privacy|forbidden)\b/iu],
  ['身份', /身份|职业|角色|专业方向|\b(?:identity|occupation)\b/iu],
  ['环境', /环境|系统版本|终端|\b(?:windows|linux|macos|environment|shell|wsl)\b/iu],
  ['架构', /架构|分层|目录|模块职责|\b(?:architecture|layout)\b/iu],
  ['验证', /验证|验收|测试|基准|回归|\b(?:test|tests|lint|benchmark|verification)\b/iu],
  ['交付', /发布|打包|构建|部署|迁移|\b(?:build|release|deploy|migration)\b/iu],
  ['协作', /协作|沟通|提交|分支|审查|\b(?:commit|review|workflow)\b/iu],
  ['表达', /语言|回复|文档|注释|输出|格式|\b(?:style|language|format)\b/iu],
  ['工具', /工具|编辑器|命令|\b(?:toolchain|tools|node|npm|pnpm|powershell|git|python)\b/iu],
]

function dimensionOf(label: string): string {
  return DIMENSIONS.find(([, pattern]) => pattern.test(label))?.[0] ?? '其他'
}

function line(value?: string): string {
  return value?.replace(/\s+/gu, ' ').trim() ?? ''
}

function profileText(outline: ProfileChainOutline, value?: string): string {
  const prefix = outline.owner === 'user' ? /^(?:用户画像\s*[:：]\s*)+/u : /^(?:(?:工作区|项目|本项目)画像\s*[:：]\s*)+/u
  const text = line(value).replace(prefix, '')
  return /^(?:用户|工作区|本项目|项目)画像$/u.test(text) ? '' : text
}

/** 历史版本完成报告可能误带偏好标签，但不凭版本号排除置顶或明确规则。 */
function isReleaseReport(title: string): boolean {
  if (/^(?:偏好|约定|用户边界|preference|policy)\s*[:：]/iu.test(title)) return false
  return /(?:^|[^\d.])v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\s*(?:已(?:完成|发布|部署|上线|验收)|发布完成|released|shipped)(?:$|[\s:：，,。；;（(])/iu.test(title)
}

function evidenceTerms(value: string): string[] {
  return tokenize(value.slice(0, 1024), 256).filter(term => term.length > 1
    && !/^(?:用户|画像|偏好|工作|项目|任务|当前|请帮|我们|需要|使用|the|and|for|this|with|to|of|\d+)$/u.test(term))
}

function makeLanes(input: IndexInput): Lane[] {
  const intent = new Set(evidenceTerms(input.intent))
  const pinnedIds = new Set(input.preferences.filter(item => item.pinned).map(item => item.id))
  const lanes: Lane[] = []
  const lane = (name: Lane['name'], limit: number, outline?: ProfileChainOutline): Lane => {
    const result = { name, limit, ...(outline ? { outline } : {}), choices: [], picked: [], tokens: 0 }
    lanes.push(result)
    return result
  }
  function add(
    target: Lane, via: IndexReason['via'], item: IndexItem, label: string,
    state?: Pick<IndexState, 'relation' | 'status'>,
  ): void {
    if (!label || label.length > 500) return
    const dimension = state?.status ?? dimensionOf(label)
    const matches = intent.size ? evidenceTerms(label).filter(term => intent.has(term)).length : 0
    const reason = state?.relation ?? (pinnedIds.has(item.id) ? '置顶' : dimension === '边界' ? '边界' : matches ? '意图' : '结构')
    const why = { entityId: item.id, via, dimension, matches, reason } as const
    const metadata = via === 'summary' || via === 'sheet'
    const key = metadata ? `${item.id}:${via}:${label}` : state ? item.id : normalizeText(label)
    const suffix = state?.relation ?? (reason === '置顶' ? reason : dimension === '其他' ? '' : dimension)
    const text = metadata ? label : `${state ? `[${state.status}] ` : ''}${label}（${item.id}${suffix ? `｜${suffix}` : ''}）`
    target.choices.push({ why, key, label: text, order: target.choices.length, ...(metadata ? {} : { entity: item }) })
  }

  const outlines = [input.profiles.user, input.profiles.workspace].filter((item): item is ProfileChainOutline => !!item)
  const roots = new Set(outlines.map(item => item.id))
  for (const outline of outlines) {
    const group = lane('profile', 7, outline)
    // chainSummaryOf 可能回退到首张 Sheet；保留带键的预览，不重复无键值。
    const summary = profileText(outline, outline.summary)
    const sheets = outline.sheets.filter(sheet => sheet.name !== 'body' && line(sheet.name) && line(sheet.preview))
    if (!sheets.some(sheet => line(sheet.preview) === summary)) add(group, 'summary', outline, summary)
    for (const member of outline.members.slice(0, MAX_CHAIN_MEMBERS)) {
      if (roots.has(member.id) || input.stateIds.has(member.id)) continue
      add(group, 'member', member, line(member.title))
    }
    for (const sheet of sheets) add(group, 'sheet', outline, `${line(sheet.name)}=${line(sheet.preview)}`)
  }
  const rules = lane('preferences', input.preferenceLimit)
  for (const item of input.preferences) {
    const title = line(item.title)
    if (!item.pinned && isReleaseReport(title)) continue
    add(rules, 'preference', item, title.replace(/^(?:偏好\s*[:：]\s*)+/u, ''))
  }
  const states = lane('states', input.stateLimit)
  for (const state of input.states) add(states, 'state', state, line(state.title), state)
  return lanes
}

function render(lane: Lane, choices: readonly Choice[]): string {
  const outline = lane.outline
  if (!outline) {
    const prefix = lane.name === 'preferences' ? '偏好：' : '当前状态：'
    return prefix + choices.map(choice => choice.label).join('；')
  }
  const role = outline.owner === 'user' ? '用户画像' : '工作区画像'
  const title = profileText(outline, outline.title)
  const head = choices.find(choice => choice.why.via === 'summary')?.label ?? (title.length <= 60 ? title : '')
  const members = choices.filter(choice => choice.why.via === 'member').map(choice => choice.label)
  const sheets = choices.filter(choice => choice.why.via === 'sheet').map(choice => choice.label)
  return `${role}${head ? `：${head}` : ''}（${outline.id}）`
    + (members.length ? `；索引：${members.join('、')}` : '')
    + (sheets.length ? `；Sheet：${sheets.join('；')}` : '')
}

/**
 * 每个非空角色先竞争一个位置，再共享余量；保护显式边界和置顶，不以任务词作硬门。
 * 同档优先未覆盖维度与意图命中；完全相同时保持链顺序、库端显著度顺序或状态顺序。
 */
function priority(lane: Lane, choice: Choice): number {
  const { reason, matches, dimension } = choice.why
  const protection = reason === '边界' || reason === '置顶' ? 3 : reason === '同任务' ? 2 : reason === '推定' ? 1 : 0
  const newDimension = !lane.picked.some(row => row.why.dimension === dimension)
  return (lane.picked.length ? 0 : 100) + protection * 20 + (newDimension ? 5 : 0)
    + Math.min(4, matches) * 2 - lane.picked.length
}

export function selectResidentIndexes(input: IndexInput): IndexSection[] {
  const lanes = makeLanes(input)
  const seen = new Set<string>()
  const labels = new Set<string>()
  // 只有比整个内容窗口还大的首项才留给装配器登记 dropped，不能挤占已选角色。
  const overflows = new Map<Lane, Choice>()
  const large = new Set<Choice>()
  const roles = Math.max(1, lanes.filter(lane => lane.choices.length).length)
  const share = (input.budget + 1) / roles - 1
  for (const lane of lanes) {
    for (const choice of lane.choices) {
      const cost = estimateTokens(render(lane, [choice]))
      if (cost > share) large.add(choice)
      if (!lane.outline && !choice.order && cost > input.budget) overflows.set(lane, choice)
    }
  }
  let remaining = input.budget
  let profiles = 0
  // 只移除确已装入的重复项。超预算跳过单项，不截断标题、ID 或改变否定语义。
  while (remaining > 0) {
    let best: { lane: Lane; choice: Choice; rank: number } | undefined
    for (const lane of lanes) {
      if (lane.picked.length >= lane.limit || (lane.outline && !lane.picked.length && profiles >= input.profileLimit)) continue
      const membersFull = lane.outline && lane.picked.filter(item => item.why.via === 'member').length >= 4
      const sheetsFull = lane.outline && lane.picked.filter(item => item.why.via === 'sheet').length >= 2
      for (const choice of lane.choices) {
        if (labels.has(choice.key) || (choice.entity && seen.has(choice.entity.id))) continue
        if ((membersFull && choice.why.via === 'member') || (sheetsFull && choice.why.via === 'sheet')) continue
        // 首轮同档优先能在角色均份内展示的短索引；余量共享时取消这项折扣。
        const rank = priority(lane, choice) - (!lane.picked.length && large.has(choice) ? 10 : 0)
        if (!best || rank > best.rank) best = { lane, choice, rank }
      }
    }
    if (!best) break
    const { lane, choice } = best
    lane.choices.splice(lane.choices.indexOf(choice), 1)
    const tokens = estimateTokens(render(lane, [...lane.picked, choice]))
    const separator = !lane.picked.length && remaining < input.budget ? 1 : 0
    const cost = tokens - lane.tokens + separator
    if (cost > remaining) continue
    if (lane.outline && !lane.picked.length) profiles++
    lane.tokens = tokens
    remaining -= cost
    lane.picked.push(choice)
    labels.add(choice.key)
    if (choice.entity) seen.add(choice.entity.id)
  }

  return lanes.flatMap(lane => {
    if (!lane.picked.length) {
      const overflow = overflows.get(lane)
      if (!overflow?.entity || seen.has(overflow.entity.id)) return []
      lane.picked.push(overflow)
    }
    const outline = lane.outline
    // 无意图时展示顺序稳定；选择优先级不改变画像原有的人工编排。
    if (!input.intent) lane.picked.sort((a, b) => a.order - b.order)
    const text = render(lane, lane.picked)
    const selection = lane.picked.map(choice => choice.why)
    const entities = lane.picked.flatMap(choice => choice.entity ? [choice.entity] : [])
    if (outline) {
      entities.unshift(outline)
      selection.unshift({ entityId: outline.id, dimension: outline.owner, reason: '绑定', via: 'binding', matches: 0 })
    }
    // 摘要替代链标题、前缀折叠时也只允许用真正可见的标题作为后续采用证据。
    const visible = entities.map(({ id, title, updatedAt }) => ({
      id,
      ...(title && text.includes(title) ? { title } : {}),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    }))
    return [{ name: lane.name, ...(outline ? { owner: outline.owner } : {}), text, entities: visible, selection }]
  })
}
