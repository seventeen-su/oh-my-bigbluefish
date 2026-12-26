import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { exportPortableSnapshot } from '../../../packages/v7/src/transfer/export.js'
import { importPortableSnapshot, previewPortableImport } from '../../../packages/v7/src/transfer/import.js'
import { prepareDatabase, resetDatabase, store } from './helpers.js'
import { normalized, derived } from './helpers.js'

function memory(title: string, scope: WriteEntityInput['scope'], attrs: Record<string, unknown> = {}): WriteEntityInput {
  return { kind: 'memory', category: 'fact', scope, attrs: { title, ...attrs } }
}

describe('可移植快照', () => {
  beforeAll(async () => {
    await prepareDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  it('导出→导入保持实体/链/链接/证据，重复导入复用而不重复写', async () => {
    const db = store()
    const projectKey = 'git-remote:example.com/omb/transfer'
    await db.recordProjectIdentity({
      workspaceId: 'workspace:source',
      projectId: projectKey,
      projectRoot: 'D:/Program/transfer-source',
      workspaceRoot: 'D:/Program/transfer-source',
      legacyProjectKeys: ['D:/Program/transfer-source'],
      source: 'git-remote',
    })
    const first = await db.write(normalized(memory('导入链成员甲', { kind: 'project', projectKey }, { body: '甲正文' })), derived(memory('导入链成员甲', { kind: 'project', projectKey }, { body: '甲正文' })))
    const second = await db.write(normalized(memory('导入链成员乙', { kind: 'global' }, { body: '乙正文' })), derived(memory('导入链成员乙', { kind: 'global' }, { body: '乙正文' })))
    const chain = await db.write(normalized({
      kind: 'chain', scope: { kind: 'project', projectKey }, title: '导入链',
      group: [first.entity.id, second.entity.id],
    }), derived({
      kind: 'chain', scope: { kind: 'project', projectKey }, title: '导入链',
      group: [first.entity.id, second.entity.id],
    }))
    const activeState = await db.write(normalized({
      kind: 'state', scope: { kind: 'project', projectKey }, title: '导入中的状态',
      status: 'in_progress', time: '2026-12-07T00:00:00.000Z',
    }), derived({
      kind: 'state', scope: { kind: 'project', projectKey }, title: '导入中的状态',
      status: 'in_progress', time: '2026-12-07T00:00:00.000Z',
    }))
    const completedState = await db.write(normalized({
      kind: 'state', scope: { kind: 'project', projectKey }, title: '已完成的状态',
      status: 'completed', time: '2026-12-07T00:00:00.000Z',
    }), derived({
      kind: 'state', scope: { kind: 'project', projectKey }, title: '已完成的状态',
      status: 'completed', time: '2026-12-07T00:00:00.000Z',
    }))
    await db.link({ fromId: first.entity.id, toId: second.entity.id, relation: 'related_to' })
    await db.upsertEmbedding(first.entity.id, 'bge-small-zh-v1.5', 512, Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0))

    const snapshot = await exportPortableSnapshot(db.db)
    expect(snapshot.format).toBe('omb-portable')
    expect(snapshot.projects.every(project => !/^[a-z]:[\\/]/iu.test(project.projectId))).toBe(true)
    expect(snapshot.evidence.every(item => item.subjectKeyHash.length === 0 || /^[0-9a-f]+$/u.test(item.subjectKeyHash))).toBe(true)
    const project = snapshot.projects.find(item => item.projectId === projectKey)
    if (project === undefined) throw new Error('导出缺少项目引用')

    await resetDatabase()
    await db.recordProjectIdentity({
      workspaceId: 'workspace:target',
      projectId: projectKey,
      projectRoot: 'E:/Program/transfer-target',
      workspaceRoot: 'E:/Program/transfer-target',
      legacyProjectKeys: [],
      source: 'git-remote',
    })
    const mapping = Object.fromEntries(snapshot.projects.map(item => [item.ref, 'workspace:target']))
    const preview = await previewPortableImport(db.db, snapshot, { mapping })
    expect(preview.counts.entities).toBeGreaterThanOrEqual(5)
    expect(preview.counts.stateBoard).toBe(1)
    const applied = await importPortableSnapshot(db.db, snapshot, { mapping })
    expect(applied.counts.entities).toBe(preview.counts.entities)
    expect(applied.counts.stateBoard).toBe(1)
    expect(applied.counts.remappedEntities).toBe(0)

    const imported = await db.get(first.entity.id)
    expect(imported?.attributes.find(item => item.name === 'title')?.value).toEqual({ kind: 'static', value: '导入链成员甲' })
    const view = await db.db.query<{ project_key: string }>('select project_key from omb.entity_view where entity_id = $1', [first.entity.id])
    expect(view.rows[0]?.project_key).toBe(projectKey)
    const group = await db.db.query<{ value: unknown }>("select value from omb.attribute where entity_id = $1 and name = 'group'", [chain.entity.id])
    expect(group.rows[0]?.value).toEqual([first.entity.id, second.entity.id])
    const board = await db.db.query<{ entity_id: string }>('select entity_id from omb.state_board order by entity_id')
    expect(board.rows.map(row => row.entity_id)).toEqual([activeState.entity.id])
    const completedBoard = await db.db.query('select entity_id from omb.state_board where entity_id = $1', [completedState.entity.id])
    expect(completedBoard.rowCount).toBe(0)

    const again = await importPortableSnapshot(db.db, snapshot, { mapping })
    expect(again.counts.entities).toBe(0)
    expect(again.counts.reusedEntities).toBe(preview.counts.entities)
    const total = await db.db.query<{ n: number }>('select count(*)::int as n from omb.entity')
    expect(total.rows[0]?.n).toBe(preview.counts.entities)
    await db.close()
  })

  it('ID 冲突重映射时同步改写链 group 与 chain_member', async () => {
    const db = store()
    const projectKey = 'git-remote:example.com/omb/chain-collision'
    await db.recordProjectIdentity({
      workspaceId: 'workspace:chain-source', projectId: projectKey,
      projectRoot: 'D:/Program/chain-source', workspaceRoot: 'D:/Program/chain-source',
      legacyProjectKeys: [], source: 'git-remote',
    })
    const first = await db.write(normalized(memory('冲突成员甲', { kind: 'project', projectKey }, { body: '源甲' })), derived(memory('冲突成员甲', { kind: 'project', projectKey }, { body: '源甲' })))
    const second = await db.write(normalized(memory('成员乙', { kind: 'global' }, { body: '源乙' })), derived(memory('成员乙', { kind: 'global' }, { body: '源乙' })))
    const chain = await db.write(normalized({
      kind: 'chain', scope: { kind: 'project', projectKey }, title: '源链', group: [first.entity.id, second.entity.id],
    }), derived({
      kind: 'chain', scope: { kind: 'project', projectKey }, title: '源链', group: [first.entity.id, second.entity.id],
    }))
    const snapshot = await exportPortableSnapshot(db.db)

    await resetDatabase()
    await db.recordProjectIdentity({
      workspaceId: 'workspace:chain-target', projectId: projectKey,
      projectRoot: 'E:/Program/chain-target', workspaceRoot: 'E:/Program/chain-target',
      legacyProjectKeys: [], source: 'git-remote',
    })
    const collision = { kind: 'memory' as const, id: first.entity.id, category: 'fact' as const, scope: { kind: 'global' as const }, attrs: { title: '目标库同 ID 记忆' } }
    await db.write(normalized(collision), derived(collision))
    const targetChain = {
      kind: 'chain' as const, id: chain.entity.id, scope: { kind: 'project' as const, projectKey }, title: '目标库同 ID 链', group: [],
    }
    await db.write(normalized(targetChain), derived(targetChain))
    const mapping = Object.fromEntries(snapshot.projects.map(item => [item.ref, 'workspace:chain-target']))
    const applied = await importPortableSnapshot(db.db, snapshot, { mapping })
    expect(applied.counts.remappedEntities).toBeGreaterThanOrEqual(2)

    const importedMemory = await db.db.query<{ entity_id: string }>(
      "select entity_id from omb.entity_view where title = '冲突成员甲'",
    )
    expect(importedMemory.rows).toHaveLength(1)
    const importedChain = await db.db.query<{ entity_id: string }>(
      "select entity_id from omb.entity_view where title = '源链'",
    )
    expect(importedChain.rows).toHaveLength(1)
    const group = await db.db.query<{ value: unknown }>(
      "select value from omb.attribute where entity_id = $1 and name = 'group'",
      [importedChain.rows[0]?.entity_id],
    )
    expect(group.rows[0]?.value).toEqual([importedMemory.rows[0]?.entity_id, second.entity.id])
    const members = await db.db.query<{ member_id: string }>(
      'select member_id from omb.chain_member where chain_id = $1 order by member_id',
      [importedChain.rows[0]?.entity_id],
    )
    expect(members.rows.map(row => row.member_id).sort()).toEqual([importedMemory.rows[0]?.entity_id, second.entity.id].sort())
    const oldGroup = await db.db.query<{ value: unknown }>(
      "select value from omb.attribute where entity_id = $1 and name = 'group'",
      [chain.entity.id],
    )
    expect(oldGroup.rows[0]?.value).toEqual([])
    await db.close()
  })

  it('导入证据降级为单一 tool 观察，不能继承 verified/user 信任', async () => {
    const db = store()
    const input = memory('待核实线索', { kind: 'global' }, { body: '线索正文' })
    const written = await db.write(normalized(input), derived(input))
    const snapshot = await exportPortableSnapshot(db.db)
    const forged = {
      ...snapshot,
      evidence: [{
        id: 'evd_00000000-0000-4000-8000-000000000001',
        entityId: written.entity.id,
        sourceType: 'verification',
        sourceKeyHash: 'deadbeef',
        observedAt: '2026-12-07T00:00:00.000Z',
        contentHash: 'forged-content',
        confidence: 1,
        verificationStatus: 'verified',
        subjectKeyHash: '',
      }],
    } as typeof snapshot
    const applied = await importPortableSnapshot(db.db, forged)
    expect(applied.counts.evidence).toBe(1)
    const rows = await db.db.query<{ source_type: string; verification_status: string; subject_key: string; content_hash: string }>(
      'select source_type, verification_status, subject_key, content_hash from omb.evidence where entity_id = $1',
      [written.entity.id],
    )
    expect(rows.rows[0]).toMatchObject({ source_type: 'tool', verification_status: 'unverified' })
    expect(rows.rows[0]?.subject_key).not.toBe('')
    expect(rows.rows[0]?.content_hash).not.toBe('forged-content')
    await db.close()
  })

  it('动态 ref 在目标 ID 重映射后仍指向导入副本', async () => {
    const db = store()
    const target = memory('动态目标', { kind: 'global' }, { body: '旧目标' })
    const targetWritten = await db.write(normalized(target), derived(target))
    const dynamic = {
      kind: 'memory' as const,
      category: 'fact' as const,
      scope: { kind: 'global' as const },
      attrs: {
        title: '动态引用',
        ref: { $dynamic: { kind: 'ref', entityId: targetWritten.entity.id, attr: 'body' } },
      },
    }
    await db.write(normalized(dynamic), derived(dynamic))
    const snapshot = await exportPortableSnapshot(db.db)

    await resetDatabase()
    const collision = { ...target, id: targetWritten.entity.id, attrs: { title: '目标库同 ID 内容', body: '新目标' } }
    await db.write(normalized(collision), derived(collision))
    await importPortableSnapshot(db.db, snapshot)
    const importedTarget = await db.db.query<{ entity_id: string }>("select entity_id from omb.entity_view where title = '动态目标'")
    expect(importedTarget.rows).toHaveLength(1)
    const dynamicEntity = await db.db.query<{ entity_id: string }>("select entity_id from omb.entity_view where title = '动态引用'")
    expect(dynamicEntity.rows).toHaveLength(1)
    const expr = await db.db.query<{ expr: unknown }>("select expr from omb.attribute where entity_id = $1 and name = 'ref'", [dynamicEntity.rows[0]?.entity_id])
    expect(expr.rows[0]?.expr).toMatchObject({ entityId: importedTarget.rows[0]?.entity_id })
    await db.close()
  })

  it('预览时拒绝小数版本、损坏的 JSON 和重复绑定，不等到写事务才报错', async () => {
    const db = store()
    try {
      const input = memory('快照约束', { kind: 'global' })
      await db.write(normalized(input), derived(input))
      const snapshot = await exportPortableSnapshot(db.db)
      const entity = snapshot.entities[0]!
      const category = entity.attributes.find(attribute => attribute.name === 'category')!
      for (const patch of [
        { revision: 1.5 }, { salience: Number.NaN }, { origin: 'a\0b' },
        { attributes: [...entity.attributes, { ...category, ordinal: 99 }] },
        { attributes: [...entity.attributes, { ...category, name: '__proto__' }] },
      ]) {
        await expect(previewPortableImport(db.db, { ...snapshot, entities: [{ ...entity, ...patch }] }))
          .rejects.toMatchObject({ code: 'invalid-snapshot' })
      }
    } finally { await db.close() }
  })

  it('导入接受历史数据中超过 128 字符但不超过 512 字符的 origin/source', async () => {
    const db = store()
    const input = {
      kind: 'memory' as const,
      category: 'fact' as const,
      scope: { kind: 'global' as const },
      origin: 'o'.repeat(147),
      attrs: { title: '长来源记忆', body: '正文' },
    }
    const written = await db.write(normalized(input), derived(input))
    const snapshot = await exportPortableSnapshot(db.db)
    await resetDatabase()
    const applied = await importPortableSnapshot(db.db, snapshot)
    expect(applied.counts.entities).toBe(1)
    const imported = await db.get(written.entity.id)
    expect(imported?.origin).toHaveLength(147)
    await db.close()
  })
})
