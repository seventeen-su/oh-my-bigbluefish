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
