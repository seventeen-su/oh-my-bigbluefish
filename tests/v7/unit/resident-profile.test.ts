import { describe, expect, it } from 'vitest'
import type { EntitySummary } from '../../../packages/v7/src/ports/search.js'
import type {
  ProfileChainOutline,
  ResidentProfileSnapshot,
} from '../../../packages/v7/src/ports/store.js'
import { buildResident } from '../../../packages/v7/src/recall/resident.js'
import type { RecallEngine } from '../../../packages/v7/src/retrieval/engine.js'
import type { RecallResult } from '../../../packages/v7/src/retrieval/types.js'

const NOW = '2026-12-04T00:00:00.000Z'
const WORKSPACE = '/workspace/omb'
const CONTEXT = {
  sessionId: 'session-profile',
  cwd: WORKSPACE,
  projectKey: WORKSPACE,
  projectIdentity: {
    projectId: 'project-omb',
    workspaceId: 'workspace-omb',
    source: 'workspace' as const,
    projectRoot: WORKSPACE,
    workspaceRoot: WORKSPACE,
    legacyProjectKeys: [],
  },
}

function memory(overrides: Partial<EntitySummary> & Pick<EntitySummary, 'id' | 'title' | 'scope'>): EntitySummary {
  return {
    kind: 'memory',
    category: 'fact',
    snippet: '',
    archived: false,
    isCurrent: true,
    lifecycle: 'active',
    updatedAt: NOW,
    historyCount: 0,
    ...overrides,
  }
}

function outline(overrides: Partial<ProfileChainOutline> & Pick<ProfileChainOutline, 'id' | 'title' | 'owner' | 'key'>): ProfileChainOutline {
  return {
    sheets: [],
    members: [],
    updatedAt: NOW,
    ...overrides,
  }
}

function emptyEngine(): RecallEngine {
  return {
    async recall(): Promise<RecallResult> {
      return {
        traceId: 'trc_profile_empty',
        configVersion: 'test',
        scenario: 'session-start',
        query: '当前项目 进行中 阻塞中 等待中',
        hits: [],
        channelErrors: [],
        channels: [],
        expansion: { seeds: 0, expanded: 0, chains: 0 },
        warnings: [],
      }
    },
  } as unknown as RecallEngine
}

const globalPreference = memory({
  id: 'mem_global_pref',
  title: '提交前跑受影响测试',
  scope: { kind: 'global' },
  tags: ['偏好'],
})
const projectPreference = memory({
  id: 'mem_project_pref',
  title: '本项目用 pnpm',
  scope: { kind: 'project', projectKey: WORKSPACE },
  tags: ['偏好'],
})
const otherProjectPreference = memory({
  id: 'mem_other_pref',
  title: 'D:\\Program\\Other 用 npm',
  scope: { kind: 'global' },
  tags: ['偏好'],
})

describe('T0 画像链与跨项目偏好', () => {
  it('角色竞争：在 180 token 内从前六条以外选到边界与意图，四类索引都有完整回执', async () => {
    const member = (id: string, title: string) => ({ id, title, kind: 'memory' as const, updatedAt: NOW })
    const fillers = Array.from({ length: 8 }, (_, i) => member(`mem_env_${i}`, `终端环境约定 ${i}`))
    const user = outline({
      id: 'ch_user', owner: 'user', key: 'default', title: '用户画像：用户画像：开发',
      summary: '长摘要'.repeat(60),
      members: [...fillers, member('mem_boundary', '禁止在生产环境执行实验')],
    })
    const workspace = outline({
      id: 'ch_space', owner: 'workspace', key: 'workspace-omb', title: '工作区画像：交付',
      members: [...fillers, member('mem_target', 'CUDA 驱动验收流程')],
    })
    const built = await buildResident(emptyEngine(), CONTEXT, 180, undefined, undefined, undefined, {
      reader: { readResidentBoards: async () => ({ preference: [], state: [
        { entityId: 'st_here', status: 'blocked', title: '调试驱动', taskId: 'a', updatedAt: NOW },
      ] }) },
    }, {
      intent: '请检查 CUDA 驱动，唯一上下文暗号', taskId: 'team:a',
      residentProfiles: async () => ({ user, workspace }),
      residentPreferences: async () => [globalPreference],
    })
    const ids = built.receipt.entities?.map(item => item.entityId) ?? []
    expect(ids).toEqual(expect.arrayContaining(['ch_user', 'ch_space', 'mem_boundary', 'mem_target', globalPreference.id, 'st_here']))
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(built.text).toContain(`（${id}`)
    expect(built.receipt.usedTokens).toBeLessThanOrEqual(180)
    expect(built.text).not.toContain('长摘要')
    expect(built.text).not.toContain('用户画像：用户画像')
    expect(built.text).toContain('｜边界')
    expect(built.text).toContain('｜同任务')
    const selected = built.trace.sections.flatMap(section => section.selection ?? [])
    expect(selected.find(row => row.entityId === 'mem_target')).toMatchObject({ reason: '意图', matches: 2, dimension: '验证' })
    expect(selected.find(row => row.entityId === 'mem_boundary')).toMatchObject({ reason: '边界', matches: 0 })
    expect(JSON.stringify(built)).not.toContain('唯一上下文暗号')
  })

  it('静默场景按不同维度取代表，后排 Sheet 也可胜出；摘要回退值不重复', async () => {
    const titles = ['终端环境甲', '终端环境乙', '终端环境丙', '终端环境丁', '架构分层', '验收流程', '提交审查']
    const workspace = outline({
      id: 'ch_space', owner: 'workspace', key: 'workspace-omb', title: '工作区画像',
      members: titles.map((title, i) => ({ id: `mem_${i}`, title, updatedAt: NOW, kind: 'memory' })),
      summary: 'shell-one',
      sheets: [{ name: 'shell', preview: 'shell-one' }, { name: 'fallback', preview: 'shell-two' },
        { name: 'release', preview: '签名验收' }],
    })
    const read = (intent?: string) => buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => ({ workspace }), intent,
    })
    const silent = await read()
    const choices = silent.trace.sections.find(section => section.owner === 'workspace')?.selection ?? []
    const dimensions = choices.filter(row => row.via === 'member').map(row => row.dimension)
    expect(new Set(dimensions).size).toBe(4)
    expect(silent.text.split('shell-one')).toHaveLength(2)
    const focused = await read('核对 release 签名')
    expect(focused.text).toContain('release=签名验收')
    expect(focused.text).not.toContain('fallback=shell-two')
    expect(focused.text).toEqual((await read('核对 release 签名')).text)
  })

  it('拒绝错位 binding、旧看板与标签画像，冷却、无标题成员和跨画像自环不能旁路注入', async () => {
    const user = outline({
      id: 'ch_user', owner: 'user', key: 'default', title: '用户画像',
      members: [
        { id: 'ch_user', kind: 'chain', title: '环', updatedAt: NOW },
        { id: 'mem_cooled', kind: 'memory', title: '冷却', updatedAt: NOW },
        { id: 'mem_untitled', kind: 'memory', updatedAt: NOW },
      ],
    })
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      excludeEntityIds: new Set(['mem_cooled']),
      residentProfiles: async () => ({ user, workspace: outline({ id: 'ch_wrong', owner: 'workspace', key: 'wrong', title: '工作区画像', summary: '另一个工作区' }) }),
      residentPreferences: async () => [
        { ...globalPreference, id: 'mem_untitled', title: undefined, snippet: '不要读这个正文' },
        { ...globalPreference, id: 'mem_cooled' },
        { ...globalPreference, id: 'mem_old', lifecycle: 'superseded' },
      ],
    })
    expect(built.text).toBe('')
    expect(built.receipt.entities).toEqual([])
    const legacy = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, {
      reader: { readResidentBoards: async () => ({ profile: [{ entityId: 'ch_old', title: '旧画像' }], state: [], preference: [] }) },
    }, { residentMemories: async () => ({ profile: [globalPreference], preferences: [] }) })
    expect(legacy.text).toBe('')
  })

  it('偏好先保留边界和置顶，再让意图命中替代同义重复；不把非当前规则带入回执', async () => {
    const rules = ['输出简洁', '偏好：输出简洁', '偏好：文档附表', '禁止上传客户附件', '使用 sqlite 临时库', '代码注释用中文']
      .map((title, i) => ({ ...globalPreference, id: `mem_rule_${i}`, title, pinned: i === 5 }))
    const read = (intent: string, preferenceLimit: number) => buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      intent, preferenceLimit, residentPreferences: async limit => rules.slice(0, limit),
    })
    const focused = await read('检查 sqlite 临时库', 3)
    expect(focused.preferenceHits.map(item => item.id).sort()).toEqual(['mem_rule_3', 'mem_rule_4', 'mem_rule_5'])
    const unfiltered = await read('', 6)
    expect(unfiltered.preferenceHits).toHaveLength(5)
    expect(unfiltered.text.split('输出简洁')).toHaveLength(2)
    expect(unfiltered.receipt.entities?.some(item => item.entityId === 'mem_rule_1')).toBe(false)
  })

  it('首选偏好超长时用下一条补位，不虚记首项的曝光', async () => {
    const huge = { ...globalPreference, title: '一项非常长的偏好'.repeat(200) }
    const built = await buildResident(emptyEngine(), CONTEXT, 400, undefined, undefined, undefined, undefined, {
      preferenceLimit: 1, residentPreferences: async limit => [huge, projectPreference].slice(0, limit),
    })
    expect(built.preferenceHits.map(hit => hit.id)).toEqual([projectPreference.id])
    expect(built.receipt.entities?.some(item => item.entityId === huge.id)).toBe(false)
  })

  it('按用户/工作区 binding 注入画像链索引，不注入成员正文', async () => {
    const profiles: ResidentProfileSnapshot = {
      user: outline({
        id: 'ch_profile_user',
        title: '用户画像',
        owner: 'user',
        key: 'default',
        summary: 'Windows 11 + PowerShell',
        sheets: [{ name: 'environment', preview: 'Windows 11' }],
        members: [
          { id: 'mem_profile_member', kind: 'memory', title: '常用工具链', updatedAt: NOW },
        ],
      }),
      workspace: outline({
        id: 'ch_profile_workspace',
        title: '本项目画像',
        owner: 'workspace',
        key: 'workspace-omb',
        summary: 'OMB 仓库',
        members: [{ id: 'st_profile_state', kind: 'state', title: '进行中的画像任务', status: 'in_progress', updatedAt: NOW }],
      }),
    }
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => profiles,
      residentPreferences: async () => [globalPreference, otherProjectPreference, projectPreference],
    })

    expect(built.text).toContain('用户画像：Windows 11 + PowerShell')
    expect(built.text).toContain('工作区画像：OMB 仓库')
    expect(built.text).toContain('索引：常用工具链')
    expect(built.text).not.toContain('常用工具链的正文')
    expect(built.text).toContain('偏好：提交前跑受影响测试')
    // 1.2：不按 scope/project 硬隔离；其它项目的偏好仍然跨项目可见。
    expect(built.text).toContain('D:\\Program\\Other 用 npm')
    expect(built.text).toContain('本项目用 pnpm')
    expect(built.profileHits.map(hit => hit.id)).toEqual([
      'ch_profile_user',
      'mem_profile_member',
      'ch_profile_workspace',
      'st_profile_state',
    ])
  })

  it('真实噪声回放：标题和成员不重复，误打偏好标签的发布事件让位给规则，保留置顶', async () => {
    const report = { ...projectPreference, title: 'Sample 1.2.3 已完成：画像与授权', id: 'mem_report' }
    const pinned = { ...report, id: 'mem_kept', pinned: true }
    const rule = { ...projectPreference, title: '偏好：从 1.2.3 开始使用隔离构建' }
    const built = await buildResident(emptyEngine(), CONTEXT, 700, undefined, undefined, undefined, undefined, {
      preferenceLimit: 2,
      residentProfiles: async () => ({ user: outline({ id: 'ch_self', title: '用户画像：开发', owner: 'user', key: 'default',
        members: [{ id: globalPreference.id, title: globalPreference.title, kind: 'memory', updatedAt: NOW }],
      }) }),
      residentPreferences: async limit => [report, globalPreference, rule, pinned].slice(0, limit),
    })
    expect(built.text).not.toContain('用户画像：用户画像')
    expect(built.text).not.toContain('偏好：偏好：')
    expect(built.text.split(globalPreference.id)).toHaveLength(2)
    expect(built.text).not.toContain(report.id)
    expect(built.preferenceHits.map(hit => hit.id)).toEqual([rule.id, pinned.id])
    expect(built.receipt.entities?.filter(item => item.entityId === globalPreference.id)).toHaveLength(1)
  })

  it('超长画像成员不挤掉其余成员，回执只保留展示出来的索引', async () => {
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => ({
        user: outline({
          id: 'ch_budget', title: '用户画像', owner: 'user', key: 'default',
          members: [
            { id: 'mem_too_long', title: '超长'.repeat(1000), kind: 'memory', updatedAt: NOW },
            { id: 'mem_short', title: '短标题', kind: 'memory', updatedAt: NOW },
          ],
        }),
      }),
      residentPreferences: async () => [],
    })
    expect(built.text).toContain('短标题')
    expect(built.text).not.toContain('mem_too_long')
    expect(built.receipt.entities?.map(item => item.entityId)).toEqual(['ch_budget', 'mem_short'])
  })

  it('空画像链不产生画像段；偏好仍按跨项目索引注入', async () => {
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => ({
        user: outline({ id: 'ch_empty', title: '用户画像', owner: 'user', key: 'default' }),
      }),
      residentPreferences: async () => [globalPreference],
    })

    expect(built.text).not.toContain('用户画像')
    expect(built.text).toContain('偏好：提交前跑受影响测试')
    expect(built.trace.sections.some(section => section.name === 'profile')).toBe(false)
  })

  it('没有画像/偏好/状态时不注入 header 或空壳', async () => {
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => ({}),
      residentPreferences: async () => [],
    })

    expect(built.text).toBe('')
    expect(built.profileHits).toEqual([])
    expect(built.preferenceHits).toEqual([])
  })

  it('T0 直读超时立即回退，不把首次注入拖到外层 1.5s', async () => {
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      directTimeoutMs: 20,
      residentProfiles: async () => new Promise<ResidentProfileSnapshot>(() => {}),
      residentPreferences: async () => new Promise<readonly EntitySummary[]>(() => {}),
    })

    expect(built.text).toBe('')
    expect(built.trace.sections.some(section => (
      section.name === 'profile' || section.name === 'preferences'
    ))).toBe(false)
  })

  it('画像链有 Sheet 时只给短预览，不把全部属性当正文', async () => {
    const built = await buildResident(emptyEngine(), CONTEXT, 600, undefined, undefined, undefined, undefined, {
      residentProfiles: async () => ({
        user: outline({
          id: 'ch_sheets',
          title: '用户画像',
          owner: 'user',
          key: 'default',
          sheets: [
            { name: 'identity', preview: '苏拾柒' },
            { name: 'toolchain', preview: 'PowerShell 7' },
          ],
        }),
      }),
      residentPreferences: async () => [],
    })

    expect(built.text).toContain('Sheet：identity=苏拾柒；toolchain=PowerShell 7')
    expect(built.profileHits.map(hit => hit.id)).toEqual(['ch_sheets'])
  })
})
