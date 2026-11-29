import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { migrateDatabase, truncateAll } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import type { HostToolDefinition } from '../../../packages/v7/src/adapters/dsh/host.js'
import { sessionFromExec } from '../../../packages/v7/src/adapters/dsh/host.js'
import { createToolDefinitions } from '../../../packages/v7/src/adapters/dsh/tools.js'
import { RememberService } from '../../../packages/v7/src/app/remember.js'
import type { RecallService } from '../../../packages/v7/src/app/recall.js'
import { UpdateService } from '../../../packages/v7/src/app/update.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import { deriveSearchText, deriveTriggers, normalizeWrite } from '../../../packages/v7/src/domain/validation.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import type { DerivedWrite } from '../../../packages/v7/src/ports/store.js'
import { databaseNameOf, isDisposableDatabaseName } from '../../../packages/v7/src/security/trust.js'
import { createToolRuntime } from '../../../plugin/v7/tool-runtime.js'

/**
 * 记录会话逐会话冷却（021 `omb.recall_cooldown`）的真实 PostgreSQL 证据。
 *
 * 用户确认的语义：
 * - 刚记录的记忆在**记录会话**内 y 轮不参与自动召回；记录会话之外的其他会话不受限；
 * - 子代理会话与母会话、不同会话之间按 sessionId 完全独立（没有共享计数器）；
 * - compaction 后 `clearSessionCooldown` 立即解冻，且只清该会话；
 * - turn 缺失时不写任何行（不把缺失伪造成 0 造成永久冷却）。
 */

const TEST_DATABASE_URL = process.env.OMB_TEST_DATABASE_URL
  ?? 'postgres://omb:omb@127.0.0.1:5432/omb_v7_test_741_cooldown'

// 显式声明破坏性用途；truncateAll 仍会在连接前按库名拒绝生产库（ADR-0010）。
const testDatabaseName = databaseNameOf(TEST_DATABASE_URL)
if (testDatabaseName !== undefined && isDisposableDatabaseName(testDatabaseName)) {
  process.env.OMB_ALLOW_DESTRUCTIVE ??= '1'
}

const FIXED_NOW = '2026-11-29T00:00:00.000Z'
const clock: Clock = { now: () => new Date(FIXED_NOW), iso: () => FIXED_NOW }
/** 测试固定 y=3：turn 1 写入 → turn 1/2/3 冷却，turn 4 解冻。 */
const COOLDOWN_TURNS = 3

function normalized(input: WriteEntityInput) {
  const result = normalizeWrite(input)
  if (!result.ok) throw new Error(`测试输入非法：${JSON.stringify(result.errors)}`)
  return result.value
}

function derived(input: WriteEntityInput): DerivedWrite {
  const value = normalized(input)
  return {
    searchText: deriveSearchText(value.attributes),
    triggers: deriveTriggers(value.attributes),
  }
}

async function writeMemory(db: PostgresStore, title: string): Promise<string> {
  const input: WriteEntityInput = {
    kind: 'memory',
    category: 'fact',
    scope: { kind: 'global' },
    attrs: { title, body: `冷却测试：${title}` },
  }
  const written = await db.write(normalized(input), derived(input))
  return written.entity.id
}

async function cooldownRows(
  db: PostgresStore,
  sessionId: string,
): Promise<Array<{ entity_id: string; recorded_turn: number }>> {
  const rows = await db.db.query<{ entity_id: string; recorded_turn: number }>(
    `select entity_id, recorded_turn
       from omb.recall_cooldown
      where session_id = $1
      order by entity_id`,
    [sessionId],
  )
  return rows.rows
}

describe('记录会话冷却 Store（021，真实 PostgreSQL）', () => {
  let db: PostgresStore

  beforeAll(async () => {
    await migrateDatabase(TEST_DATABASE_URL)
    db = new PostgresStore(TEST_DATABASE_URL)
  })

  beforeEach(async () => {
    await truncateAll(TEST_DATABASE_URL)
  })

  afterAll(async () => {
    await db?.close()
  })

  it('同会话 turn=1 记录后 turn 1/2/3 冷却、turn 4 解冻', async () => {
    const id = await writeMemory(db, '冷却窗口边界')
    await db.markSessionCooldown('session-main', [id], 1)

    for (const turn of [1, 2, 3]) {
      expect(await db.cooldownEntityIds('session-main', turn, COOLDOWN_TURNS)).toEqual([id])
    }
    expect(await db.cooldownEntityIds('session-main', 4, COOLDOWN_TURNS)).toEqual([])
  })

  it('另一会话 turn=1 立即可见，冷却只按 sessionId 命中', async () => {
    const id = await writeMemory(db, '跨会话隔离')
    await db.markSessionCooldown('session-owner', [id], 1)

    expect(await db.cooldownEntityIds('session-other', 1, COOLDOWN_TURNS)).toEqual([])
    expect(await db.cooldownEntityIds('session-owner', 1, COOLDOWN_TURNS)).toEqual([id])
  })

  it('子代理会话与母会话互不影响', async () => {
    const parentEntity = await writeMemory(db, '母会话记录')
    const childEntity = await writeMemory(db, '子代理记录')
    await db.markSessionCooldown('session-parent', [parentEntity], 1)
    await db.markSessionCooldown('session-parent/subagent', [childEntity], 1)

    expect(await db.cooldownEntityIds('session-parent', 1, COOLDOWN_TURNS)).toEqual([parentEntity])
    expect(await db.cooldownEntityIds('session-parent/subagent', 1, COOLDOWN_TURNS)).toEqual([childEntity])
    // 子代理看不到母会话刚写的内容，反之亦然。
    expect(await db.cooldownEntityIds('session-parent/subagent', 1, COOLDOWN_TURNS)).not.toContain(parentEntity)
    expect(await db.cooldownEntityIds('session-parent', 1, COOLDOWN_TURNS)).not.toContain(childEntity)
  })

  it('不同 session 行独立，clearSessionCooldown 只清指定 session', async () => {
    const id = await writeMemory(db, '逐会话清理')
    await db.markSessionCooldown('session-a', [id], 1)
    await db.markSessionCooldown('session-b', [id], 1)

    await db.clearSessionCooldown('session-a')

    expect(await db.cooldownEntityIds('session-a', 1, COOLDOWN_TURNS)).toEqual([])
    expect(await db.cooldownEntityIds('session-b', 1, COOLDOWN_TURNS)).toEqual([id])
    expect(await cooldownRows(db, 'session-a')).toEqual([])
    expect(await cooldownRows(db, 'session-b')).toEqual([{ entity_id: id, recorded_turn: 1 }])
  })

  it('compaction 清理后同一 turn 立即解冻，且不碰其他会话', async () => {
    const id = await writeMemory(db, '压缩解冻')
    await db.markSessionCooldown('session-compacted', [id], 1)
    await db.markSessionCooldown('session-other', [id], 1)
    expect(await db.cooldownEntityIds('session-compacted', 1, COOLDOWN_TURNS)).toEqual([id])

    // 组合根在 compaction/start（最早可观察点）调用；同一 turn 立即解冻。
    await db.clearSessionCooldown('session-compacted')
    expect(await db.cooldownEntityIds('session-compacted', 1, COOLDOWN_TURNS)).toEqual([])
    expect(await db.cooldownEntityIds('session-other', 1, COOLDOWN_TURNS)).toEqual([id])
  })

  it('重复标记幂等：同 turn 重复只保留一行，后一次 turn 刷新窗口', async () => {
    const id = await writeMemory(db, '重复 remember 幂等')
    await db.markSessionCooldown('session-main', [id], 1)
    await db.markSessionCooldown('session-main', [id], 1)

    expect(await cooldownRows(db, 'session-main')).toEqual([{ entity_id: id, recorded_turn: 1 }])
    expect(await db.cooldownEntityIds('session-main', 4, COOLDOWN_TURNS)).toEqual([])

    // 去重后的重复 remember 发生在 turn 2：窗口从 turn 2 重算，turn 4 仍冷却、turn 5 解冻。
    await db.markSessionCooldown('session-main', [id], 2)
    expect(await cooldownRows(db, 'session-main')).toEqual([{ entity_id: id, recorded_turn: 2 }])
    expect(await db.cooldownEntityIds('session-main', 4, COOLDOWN_TURNS)).toEqual([id])
    expect(await db.cooldownEntityIds('session-main', 5, COOLDOWN_TURNS)).toEqual([])
  })

  it('实体 id 先去重，不存在的 id 不会让整批冷却失败', async () => {
    const id = await writeMemory(db, '批量去重')
    const missing = 'mem_00000000-0000-4000-8000-000000000000'
    await db.markSessionCooldown('session-main', [id, id, missing, '  '], 1)

    expect(await cooldownRows(db, 'session-main')).toEqual([{ entity_id: id, recorded_turn: 1 }])
    expect(await db.cooldownEntityIds('session-main', 1, COOLDOWN_TURNS)).toEqual([id])
  })

  it('turn 缺失/非法策略：适配器拒绝而不是静默写 0；turns<=0 关闭冷却', async () => {
    const id = await writeMemory(db, '非法 turn')
    await expect(db.markSessionCooldown('session-main', [id], Number.NaN))
      .rejects.toMatchObject({ error: { code: 'invalid-input' } })
    await expect(db.markSessionCooldown('session-main', [id], -1))
      .rejects.toMatchObject({ error: { code: 'invalid-input' } })
    await expect(db.cooldownEntityIds('session-main', Number.NaN, COOLDOWN_TURNS))
      .rejects.toMatchObject({ error: { code: 'invalid-input' } })

    expect(await cooldownRows(db, 'session-main')).toEqual([])
    expect(await db.cooldownEntityIds('session-main', 1, 0)).toEqual([])
  })

  it('轮次回退的陈旧行不冷却（recorded_turn > turn 不作为永久冷却）', async () => {
    const id = await writeMemory(db, '轮次回退')
    await db.markSessionCooldown('session-main', [id], 5)

    // 防御路径：compaction 重置轮次但漏了 clear 时，只会失效，不会永久冷却。
    expect(await db.cooldownEntityIds('session-main', 1, COOLDOWN_TURNS)).toEqual([])
    expect(await db.cooldownEntityIds('session-main', 5, COOLDOWN_TURNS)).toEqual([id])
  })
})

const tools = new Map<string, HostToolDefinition>()

function execFor(sessionId: string, turn?: number): unknown {
  return {
    agent: { session: { id: sessionId } },
    callId: `call-${randomUUID()}`,
    ...(turn === undefined ? {} : { turn }),
  }
}

function contextOf(exec: unknown) {
  return sessionFromExec(exec)
}

function tool(name: string): HostToolDefinition {
  const definition = tools.get(name)
  if (definition === undefined) throw new Error(`缺少工具：${name}`)
  return definition
}

async function callTool(
  name: string,
  args: unknown,
  exec: unknown,
): Promise<{ ok: boolean; text: string }> {
  return tool(name).execute(args, exec)
}

async function okTool(name: string, args: unknown, exec: unknown): Promise<string> {
  const result = await callTool(name, args, exec)
  if (!result.ok) throw new Error(`${name} 应成功，实际：${result.text}`)
  return result.text
}

function entityIdOf(text: string): string {
  const match = /(?:mem|st|ch)_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/u.exec(text)
  if (match === null) throw new Error(`工具结果里没有实体 id：${text}`)
  return match[0]
}

function rememberArgs(title: string) {
  return {
    kind: 'memory',
    category: 'fact',
    scope: 'global',
    title,
    attrs: { body: `记录会话冷却工具测试：${title}` },
  }
}

describe('记录会话冷却工具运行时（真实 PostgreSQL）', () => {
  let db: PostgresStore

  beforeAll(async () => {
    await migrateDatabase(TEST_DATABASE_URL)
    db = new PostgresStore(TEST_DATABASE_URL)
    const runtime = createToolRuntime({
      requireReady: async () => undefined,
      rememberService: new RememberService({ store: db, clock }),
      updateService: new UpdateService({ store: db, clock }),
      // recall 与本套件无关；最小替身避免拉起检索/动态依赖。
      recallService: {
        recall: async () => ({ ok: true as const, value: 'recall-stub' }),
      } as unknown as RecallService,
      store: db,
      clock,
      status: async () => ({ ok: true as const, value: 'status-stub' }),
      resolveContext: async exec => contextOf(exec),
    })
    for (const definition of createToolDefinitions(runtime)) tools.set(definition.name, definition)
  })

  beforeEach(async () => {
    await truncateAll(TEST_DATABASE_URL)
  })

  afterAll(async () => {
    await db?.close()
  })

  it('omb_remember 成功后标记当前 session/turn', async () => {
    const text = await okTool('omb_remember', rememberArgs('工具标记'), execFor('session-tool', 1))
    const id = entityIdOf(text)

    expect(await cooldownRows(db, 'session-tool')).toEqual([{ entity_id: id, recorded_turn: 1 }])
    expect(await db.cooldownEntityIds('session-tool', 1, COOLDOWN_TURNS)).toEqual([id])
    // 其他会话不受影响，立即可见。
    expect(await db.cooldownEntityIds('session-other', 1, COOLDOWN_TURNS)).toEqual([])
  })

  it('去重 remember 仍标记，并在新 turn 刷新窗口（幂等单行）', async () => {
    const first = await okTool('omb_remember', rememberArgs('去重仍标记'), execFor('session-tool', 1))
    const second = await okTool('omb_remember', rememberArgs('去重仍标记'), execFor('session-tool', 2))

    expect(second).toContain('内容相同，已复用原实体')
    expect(entityIdOf(second)).toBe(entityIdOf(first))
    expect(await cooldownRows(db, 'session-tool')).toEqual([{ entity_id: entityIdOf(first), recorded_turn: 2 }])
    expect(await db.cooldownEntityIds('session-tool', 4, COOLDOWN_TURNS)).toEqual([entityIdOf(first)])
    expect(await db.cooldownEntityIds('session-tool', 5, COOLDOWN_TURNS)).toEqual([])
  })

  it('turn 缺失时 remember 仍成功但不写冷却行（不伪造 0）', async () => {
    const text = await okTool('omb_remember', rememberArgs('缺 turn 不冷却'), execFor('session-tool'))
    expect(text).toContain('已写入')
    expect(await cooldownRows(db, 'session-tool')).toEqual([])
    expect(await db.cooldownEntityIds('session-tool', 1, COOLDOWN_TURNS)).toEqual([])
  })

  it('omb_update 成功后也标记当前 session/turn，且不误伤其他会话', async () => {
    const id = await writeMemory(db, '待更新实体')
    const before = await db.get(id)
    if (before === undefined) throw new Error('实体不存在')

    const text = await okTool(
      'omb_update',
      { id, expectedRevision: before.revision, attrs: { body: '更新后的正文' } },
      execFor('session-updater', 2),
    )
    expect(text).toContain('已更新')
    expect(await cooldownRows(db, 'session-updater')).toEqual([{ entity_id: id, recorded_turn: 2 }])
    expect(await db.cooldownEntityIds('session-updater', 2, COOLDOWN_TURNS)).toEqual([id])
    expect(await db.cooldownEntityIds('session-other', 2, COOLDOWN_TURNS)).toEqual([])
  })

  it('子代理会话与母会话通过工具写入时互不影响', async () => {
    const parentText = await okTool('omb_remember', rememberArgs('母会话工具记录'), execFor('session-parent', 1))
    const childText = await okTool('omb_remember', rememberArgs('子代理工具记录'), execFor('session-child', 1))
    const parentId = entityIdOf(parentText)
    const childId = entityIdOf(childText)

    expect(await db.cooldownEntityIds('session-parent', 1, COOLDOWN_TURNS)).toEqual([parentId])
    expect(await db.cooldownEntityIds('session-child', 1, COOLDOWN_TURNS)).toEqual([childId])
    expect(parentId).not.toBe(childId)
  })

  it('冷却写失败只降级：记忆写入仍成功且不留下半行', async () => {
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'markSessionCooldown') {
          return async (): Promise<void> => {
            throw new Error('cooldown table unavailable')
          }
        }
        const value = Reflect.get(target, property, receiver) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    }) as PostgresStore

    const runtime = createToolRuntime({
      requireReady: async () => undefined,
      rememberService: new RememberService({ store: failing, clock }),
      updateService: new UpdateService({ store: failing, clock }),
      recallService: {
        recall: async () => ({ ok: true as const, value: 'recall-stub' }),
      } as unknown as RecallService,
      store: failing,
      clock,
      status: async () => ({ ok: true as const, value: 'status-stub' }),
      resolveContext: async exec => contextOf(exec),
    })
    const rememberTool = createToolDefinitions(runtime).find(item => item.name === 'omb_remember')
    if (rememberTool === undefined) throw new Error('缺少 omb_remember')

    const result = await rememberTool.execute(rememberArgs('冷却失败降级'), execFor('session-degraded', 1))
    expect(result.ok).toBe(true)
    expect(result.text).toContain('已写入')
    expect(await cooldownRows(db, 'session-degraded')).toEqual([])
  })
})
