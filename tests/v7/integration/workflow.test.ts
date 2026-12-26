import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  TimerWorker,
  WorkflowRuntime,
  type TimerHandler,
  type TimerStore,
  type WorkflowDefinition,
  type WorkflowRuntimeOptions,
  type WorkflowStore,
} from '../../../packages/v7/src/app/workflow/index.js'
import {
  createForgetWorkflow,
  FORGET_STEP,
  FORGET_WORKFLOW,
} from '../../../packages/v7/src/app/workflow/business.js'
import type { ForgetStepRequest } from '../../../packages/v7/src/app/workflow/business.js'
import { handleForget, runForget } from '../../../packages/v7/src/jobs/consolidate.js'
import type { ConsolidationDeps } from '../../../packages/v7/src/jobs/consolidate.js'
import {
  CONSOLIDATION_JOBS,
  createConsolidationJobRunners,
  createConsolidationWorkflows,
  type ConsolidationJobContext,
  type ConsolidationJobName,
  type ConsolidationJobRunner,
} from '../../../packages/v7/src/jobs/index.js'
import { UpdateService } from '../../../packages/v7/src/app/update.js'
import type { WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import type { JsonValue } from '../../../packages/v7/src/domain/json.js'
import type { Clock } from '../../../packages/v7/src/ports/clock.js'
import type { Embedder } from '../../../packages/v7/src/ports/embedding.js'
import { PostgresDb } from '../../../packages/v7/src/adapters/postgres/db.js'
import { PostgresMaintenance } from '../../../packages/v7/src/adapters/postgres/maintenance.js'
import { migrateDatabase } from '../../../packages/v7/src/adapters/postgres/migrate.js'
import { PostgresStore } from '../../../packages/v7/src/adapters/postgres/store.js'
import {
  PostgresTimerNotifier,
  PostgresTimerStore,
  TIMER_CLAIM_SQL,
} from '../../../packages/v7/src/adapters/postgres/timer.js'
import {
  PostgresWorkflowStore,
  WORKFLOW_CLAIM_SQL,
} from '../../../packages/v7/src/adapters/postgres/workflow.js'
import { derived, normalized } from './helpers.js'

/** 独立测试库：不读写 omb_v7_test / 生产库；008 的 workflow/timer 表由本套件自己建。 */
const DATABASE_URL = process.env.OMB_WORKFLOW_TEST_DATABASE_URL
  ?? process.env.OMB_TEST_DATABASE_URL
  ?? 'postgres://omb:omb@127.0.0.1:5432/omb_v7_test_workflow'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const CHILD_TIMEOUT_MS = 20_000

const clock: Clock = { now: () => new Date(), iso: () => new Date().toISOString() }

let db: PostgresDb
let store: PostgresWorkflowStore
let timerStore: PostgresTimerStore

interface ExplainRow {
  'QUERY PLAN': unknown
}

interface PlanNode {
  node: string
  relation?: string
  index?: string
}

interface RunRow {
  id: string
  status: string
  step: string | null
  state: JsonValue
  attempts: number
  next_run_at: Date | null
  last_error: string | null
}

async function reset(): Promise<void> {
  await db.query('truncate table omb.workflow_run, omb.timer, omb.audit_log restart identity cascade')
}

async function runs(): Promise<RunRow[]> {
  const result = await db.query<RunRow>(
    'select id, status, step, state, attempts, next_run_at, last_error from omb.workflow_run order by id',
  )
  return result.rows
}

async function runRow(runId: string): Promise<RunRow> {
  const result = await db.query<RunRow>(
    'select id, status, step, state, attempts, next_run_at, last_error from omb.workflow_run where id = $1',
    [runId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new Error(`没有 workflow_run：${runId}`)
  return row
}

/**
 * 步骤副作用：带重放稳定 commandId 的幂等写。`command_id` 有部分唯一索引，
 * 同一逻辑步骤重放（崩溃/租约过期/人工重放）只会留下一行。
 */
async function effect(commandId: string): Promise<boolean> {
  const result = await db.query(
    `insert into omb.audit_log (actor, action, command_id)
     values ('test', 'workflow-step', $1)
     on conflict (command_id) where command_id is not null do nothing`,
    [commandId],
  )
  return result.rowCount === 1
}

async function effectCount(commandId: string): Promise<number> {
  const result = await db.query<{ count: number }>(
    'select count(*)::int as count from omb.audit_log where command_id = $1',
    [commandId],
  )
  return result.rows[0]?.count ?? 0
}

/** 把 run 的下次可领取时间提前，避免测试等真实退避时间。 */
async function makeDue(runId: string): Promise<void> {
  await db.query("update omb.workflow_run set next_run_at = now() - interval '1 second' where id = $1", [runId])
}

function definition(steps: WorkflowDefinition['steps'], overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return { name: 'probe', version: 1, initial: { n: 0 }, steps, ...overrides }
}

function runtimeOf(options: WorkflowRuntimeOptions = {}): WorkflowRuntime {
  return new WorkflowRuntime(
    { store, clock },
    { batchSize: 10, leaseMs: 30_000, retry: { maxAttempts: 3, baseDelayMs: 1_000, factor: 2, maxDelayMs: 5_000 }, ...options },
  )
}

function timerWorkerOf(handlers: readonly TimerHandler[], wake?: PostgresTimerNotifier): TimerWorker {
  return new TimerWorker(
    { store: timerStore, handlers, clock, ...(wake !== undefined ? { wake } : {}) },
    { batchSize: 10, leaseMs: 5_000, retry: { maxAttempts: 2, baseDelayMs: 100, factor: 2, maxDelayMs: 1_000 } },
  )
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error('等待条件超时')
    await new Promise<void>(resolve => {
      // 有上界的条件轮询：25ms 只是重试间隔，不是用睡眠当同步/断言（test-sleep 已显式豁免）。
      // check:ignore-next-line test-sleep
      setTimeout(resolve, 25)
    })
  }
}

function collectPlanNodes(plan: unknown, nodes: PlanNode[] = []): PlanNode[] {
  if (Array.isArray(plan)) {
    for (const item of plan) collectPlanNodes(item, nodes)
    return nodes
  }
  if (typeof plan !== 'object' || plan === null) return nodes
  const record = plan as Record<string, unknown>
  if (typeof record['Node Type'] === 'string') {
    nodes.push({
      node: record['Node Type'],
      ...(typeof record['Relation Name'] === 'string' ? { relation: record['Relation Name'] } : {}),
      ...(typeof record['Index Name'] === 'string' ? { index: record['Index Name'] } : {}),
    })
  }
  if (Array.isArray(record['Plans'])) collectPlanNodes(record['Plans'], nodes)
  if (record['Plan'] !== undefined) collectPlanNodes(record['Plan'], nodes)
  return nodes
}

describe('WorkflowStore/WorkflowRuntime（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await migrateDatabase(DATABASE_URL)
    db = new PostgresDb({ connectionString: DATABASE_URL })
    store = new PostgresWorkflowStore(db)
    timerStore = new PostgresTimerStore(db)
  })

  beforeEach(async () => {
    await reset()
  })

  afterAll(async () => {
    await db.close()
  })

  it('给定同一 idempotencyKey 当两次 startRun 则只建一个 run 并返回同一 id', async () => {
    const runtime = runtimeOf()
    runtime.register(definition([{ name: 'a', run: async () => ({ state: { n: 1 } }) }]))
    const first = await runtime.startRun('probe', undefined, { idempotencyKey: 'same-key' })
    const second = await runtime.startRun('probe', undefined, { idempotencyKey: 'same-key' })
    expect(first.inserted).toBe(true)
    expect(second).toEqual({ runId: first.runId, inserted: false })
    expect(await runs()).toHaveLength(1)
    expect((await runRow(first.runId)).id).toBe(first.runId)
  })

  it('给定三步工作流当 drain 则按序 checkpoint、run completed，二次 drain 不重复执行', async () => {
    const runtime = runtimeOf()
    const calls: string[] = []
    runtime.register(definition([
      {
        name: 'a',
        run: async (state, ctx) => {
          calls.push('a')
          await effect(ctx.commandId)
          return { state: { n: (state as { n: number }).n + 1 } }
        },
      },
      {
        name: 'b',
        run: async (state, ctx) => {
          calls.push('b')
          await effect(ctx.commandId)
          return { state: { n: (state as { n: number }).n + 1 } }
        },
      },
      {
        name: 'c',
        run: async (state, ctx) => {
          calls.push('c')
          await effect(ctx.commandId)
          return { state: { n: (state as { n: number }).n + 1 } }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'three-steps' })

    const summary = await runtime.drain()
    expect(summary).toMatchObject({ claimed: 1, steps: 3, completed: 1, dead: 0 })
    expect(calls).toEqual(['a', 'b', 'c'])
    const row = await runRow(runId)
    expect(row).toMatchObject({ status: 'completed', step: null, state: { n: 3 }, attempts: 1 })

    const records = await store.steps(runId)
    expect(records.map(record => `${record.step}:${record.status}:${record.attempt}`)).toEqual([
      'a:completed:1',
      'b:completed:1',
      'c:completed:1',
    ])
    expect(records[2]?.output).toEqual({ state: { n: 3 }, next: null })
    for (const step of ['a', 'b', 'c']) expect(await effectCount(`${runId}:${step}`)).toBe(1)

    const second = await runtime.drain()
    expect(second.claimed).toBe(0)
    expect(calls).toEqual(['a', 'b', 'c'])
    const auditCount = await db.query<{ count: number }>('select count(*)::int as count from omb.audit_log')
    expect(auditCount.rows[0]?.count).toBe(3)
  })

  it('给定未来 runAt 当到期前不执行、到期后自行唤醒执行', async () => {
    const runtime = runtimeOf()
    let executions = 0
    runtime.register(definition([
      {
        name: 'a',
        run: async () => {
          executions += 1
          return { state: { fired: true } }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, {
      idempotencyKey: 'waiting-run',
      runAt: new Date(Date.now() + 200),
    })
    expect((await runRow(runId)).status).toBe('waiting')
    expect((await runtime.drain()).claimed).toBe(0)
    expect(executions).toBe(0)

    runtime.start()
    try {
      await waitFor(async () => (await runRow(runId)).status === 'completed', 10_000)
      expect(executions).toBe(1)
    } finally {
      await runtime.stop()
    }
  })

  it('给定 step 前两次失败当退避后重试则 completed 且保留失败 checkpoint 历史', async () => {
    const runtime = runtimeOf({ retry: { maxAttempts: 3, baseDelayMs: 500, factor: 2, maxDelayMs: 5_000 } })
    let calls = 0
    runtime.register(definition([
      {
        name: 'a',
        run: async (_state, ctx) => {
          calls += 1
          await effect(ctx.commandId)
          if (calls <= 2) throw new Error('flaky')
          return { state: { ok: true } }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'retry-run' })

    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1, steps: 0 })
    const afterFirst = await runRow(runId)
    expect(afterFirst).toMatchObject({ status: 'pending', attempts: 1 })
    expect(afterFirst.last_error).toContain('flaky')
    expect(afterFirst.next_run_at?.getTime()).toBeGreaterThan(Date.now())

    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1 })
    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect((await runRow(runId)).status).toBe('completed')
    expect(calls).toBe(3)

    const records = await store.steps(runId)
    expect(records.map(record => `${record.attempt}:${record.status}`)).toEqual(['1:failed', '2:failed', '3:completed'])
    expect(records[0]?.error).toContain('flaky')
    expect(records[1]?.error).toContain('flaky')
    expect(records[2]?.error).toBeUndefined()
    // 三次执行都用同一个 commandId，副作用只生效一次。
    expect(await effectCount(`${runId}:a`)).toBe(1)
  })

  it('给定 step 永远失败当重试耗尽则 dead 并按逆序补偿已完成步骤', async () => {
    const runtime = runtimeOf({ retry: { maxAttempts: 2, baseDelayMs: 200, factor: 2, maxDelayMs: 1_000 } })
    const undo: string[] = []
    runtime.register(definition([
      {
        name: 'a',
        run: async () => ({ state: { a: 1 } }),
        compensate: async () => {
          undo.push('a')
        },
      },
      {
        name: 'b',
        run: async () => ({ state: { b: 1 } }),
        compensate: async () => {
          undo.push('b')
        },
      },
      {
        name: 'c',
        run: async () => {
          throw new Error('boom')
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'dead-run' })
    let summary = await runtime.drain()
    for (let index = 0; index < 5 && (await runRow(runId)).status === 'pending'; index += 1) {
      await makeDue(runId)
      summary = await runtime.drain()
    }
    expect(summary).toMatchObject({ dead: 1, compensated: 2, compensationErrors: 0 })
    expect(undo).toEqual(['b', 'a'])
    const row = await runRow(runId)
    expect(row).toMatchObject({ status: 'dead', step: 'c' })
    expect(row.last_error).toContain('boom')
    const records = await store.steps(runId)
    const compensated = records.filter(record => record.status === 'compensated')
    expect(compensated.map(record => record.step)).toEqual(['a', 'b'])
    expect(compensated.every(record => record.compensatedAt !== undefined)).toBe(true)
    expect(records.find(record => record.step === 'c')?.status).toBe('failed')
  })

  it('给定补偿抛错当补偿则其它步骤仍被补偿、失败步骤保持 completed 可人工重试', async () => {
    const runtime = runtimeOf({ retry: { maxAttempts: 1, baseDelayMs: 100, factor: 2, maxDelayMs: 1_000 } })
    const undo: string[] = []
    runtime.register(definition([
      {
        name: 'a',
        run: async () => ({ state: { a: 1 } }),
        compensate: async () => {
          throw new Error('undo-a failed')
        },
      },
      {
        name: 'b',
        run: async () => ({ state: { b: 1 } }),
        compensate: async () => {
          undo.push('b')
        },
      },
      {
        name: 'c',
        run: async () => {
          throw new Error('boom')
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'undo-error' })
    const summary = await runtime.drain()
    expect(summary).toMatchObject({ dead: 1, compensated: 1, compensationErrors: 1 })
    expect(undo).toEqual(['b'])
    const records = await store.steps(runId)
    expect(records.find(record => record.step === 'a')?.status).toBe('completed')
    expect(records.find(record => record.step === 'a')?.compensatedAt).toBeUndefined()
    expect(records.find(record => record.step === 'b')?.status).toBe('compensated')
    expect((await runtime.stats()).lastError).toContain('undo-a failed')
  })

  it('给定正在执行的步骤当 cancel 则中断、run cancelled、只补偿已完成步骤且不再重试', async () => {
    const runtime = runtimeOf()
    const undo: string[] = []
    let entered!: () => void
    const enteredPromise = new Promise<void>(resolve => {
      entered = resolve
    })
    runtime.register(definition([
      {
        name: 'a',
        run: async () => ({ state: { a: 1 } }),
        compensate: async () => {
          undo.push('a')
        },
      },
      {
        name: 'b',
        run: async (_state, ctx) => {
          entered()
          await new Promise<void>((_, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return { state: { b: 1 } }
        },
        compensate: async () => {
          undo.push('b')
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'cancel-run' })
    runtime.start()
    try {
      await enteredPromise
      const result = await runtime.cancel(runId)
      expect(result).toMatchObject({ cancelled: true, compensated: 1, compensationErrors: 0 })
      expect(undo).toEqual(['a'])
      const row = await runRow(runId)
      expect(row).toMatchObject({ status: 'cancelled', step: 'b' })
      const records = await store.steps(runId)
      expect(records.find(record => record.step === 'a')?.status).toBe('compensated')
      expect(records.find(record => record.step === 'b')).toMatchObject({ status: 'failed', error: 'cancelled by caller' })

      expect(await runtime.drain()).toMatchObject({ claimed: 0 })
      expect((await runRow(runId)).status).toBe('cancelled')
    } finally {
      await runtime.stop()
    }
  })

  it('给定 running 且租约过期当 recover 则回 pending 并从当前 step 继续，不重跑已完成步骤', async () => {
    const runtime = runtimeOf()
    const calls: string[] = []
    runtime.register(definition([
      {
        name: 'a',
        run: async () => {
          calls.push('a')
          return { state: { a: 1 } }
        },
      },
      {
        name: 'b',
        run: async (state, ctx) => {
          calls.push('b')
          await effect(ctx.commandId)
          return { state: { ...(state as object), b: 1 } }
        },
      },
      {
        name: 'c',
        run: async state => {
          calls.push('c')
          return { state: { ...(state as object), c: 1 } }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'resume-run' })

    // 模拟一个 worker：claim 后只执行了 a 的 checkpoint 就被杀，run 留在 running。
    const claimed = await store.claimDue({ limit: 1, leaseMs: 30_000 })
    expect(claimed.map(run => run.id)).toEqual([runId])
    await store.beginStep({ runId, step: 'a', attempt: 1, input: { n: 0 } })
    expect(await store.completeStep({
      runId,
      step: 'a',
      attempt: 1,
      state: { a: 1 },
      nextStep: 'b',
      output: { state: { a: 1 }, next: 'b' },
    })).toBe(true)
    expect(await runRow(runId)).toMatchObject({ status: 'running', step: 'b' })
    await makeDue(runId)

    const report = await runtime.recover()
    expect(report).toMatchObject({ recovered: 1, due: 1 })
    expect((await runRow(runId)).status).toBe('pending')
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 2, completed: 1 })
    expect(calls).toEqual(['b', 'c'])
    expect(await runRow(runId)).toMatchObject({ status: 'completed', state: { a: 1, b: 1, c: 1 }, attempts: 2 })
    expect((await store.steps(runId)).map(record => `${record.step}:${record.attempt}:${record.status}`)).toEqual([
      'a:1:completed',
      'b:2:completed',
      'c:2:completed',
    ])
  })

  it('给定 checkpoint 已存在但 run 未推进当 claim 则落 dead 而不是重复执行', async () => {
    const runtime = runtimeOf()
    let calls = 0
    runtime.register(definition([
      {
        name: 'a',
        run: async () => {
          calls += 1
          return { state: {} }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'inconsistent' })
    // 下一次 claim 的 attempt 是 1；预置同一 (run, step, attempt) 的 completed 行模拟不一致。
    await db.query(
      `insert into omb.workflow_step (run_id, step, attempt, status, input, output, finished_at)
       values ($1, 'a', 1, 'completed', '{}'::jsonb, '{"state":{},"next":null}'::jsonb, now())`,
      [runId],
    )
    const summary = await runtime.drain()
    expect(summary).toMatchObject({ dead: 1, steps: 0 })
    expect(calls).toBe(0)
    const row = await runRow(runId)
    expect(row.status).toBe('dead')
    expect(row.last_error).toContain('checkpoint 不一致')
  })

  it('给定未知 step 的 run 当执行则 dead 且不执行任何 step', async () => {
    const runtime = runtimeOf()
    let calls = 0
    runtime.register(definition([
      {
        name: 'a',
        run: async () => {
          calls += 1
          return { state: {} }
        },
      },
    ]))
    const started = await store.start({
      id: 'run-ghost-step',
      name: 'probe',
      version: 1,
      state: {},
      step: 'ghost',
      idempotencyKey: 'ghost-step',
    })
    const summary = await runtime.drain()
    expect(summary).toMatchObject({ dead: 1, steps: 0 })
    expect(calls).toBe(0)
    expect(await runRow(started.runId)).toMatchObject({ status: 'dead' })
  })

  it('给定 dead run 当 retry 则回到 pending 并可执行完成', async () => {
    const runtime = runtimeOf({ retry: { maxAttempts: 1, baseDelayMs: 100, factor: 2, maxDelayMs: 1_000 } })
    let fail = true
    runtime.register(definition([
      {
        name: 'a',
        run: async () => {
          if (fail) throw new Error('boom')
          return { state: { ok: true } }
        },
      },
    ]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'replay-run' })
    expect((await runtime.drain()).dead).toBe(1)
    expect((await runRow(runId)).status).toBe('dead')

    fail = false
    expect(await runtime.retry(runId)).toBe(true)
    expect((await runRow(runId)).status).toBe('pending')
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect((await runRow(runId)).status).toBe('completed')
  })

  it('给定两个 runtime 并发 drain 6 个 run 当 SKIP LOCKED 则每个 run 只执行一次', async () => {
    const definitionOfProbe = definition([
      {
        name: 'a',
        run: async (_state, ctx) => {
          await effect(ctx.commandId)
          return { state: { done: true } }
        },
      },
    ])
    const secondDb = new PostgresDb({ connectionString: DATABASE_URL })
    const secondStore = new PostgresWorkflowStore(secondDb)
    const first = runtimeOf()
    const second = new WorkflowRuntime(
      { store: secondStore, clock },
      { batchSize: 10, leaseMs: 30_000, retry: { maxAttempts: 3, baseDelayMs: 1_000, factor: 2, maxDelayMs: 5_000 } },
    )
    try {
      first.register(definitionOfProbe)
      second.register(definitionOfProbe)
      const ids: string[] = []
      for (let index = 0; index < 6; index += 1) {
        const started = await first.startRun('probe', undefined, { idempotencyKey: `concurrent-${index}` })
        ids.push(started.runId)
      }
      const [left, right] = await Promise.all([first.drain(), second.drain()])
      expect(left.claimed + right.claimed).toBe(6)
      for (const id of ids) {
        expect((await runRow(id)).status).toBe('completed')
        expect(await effectCount(`${id}:a`)).toBe(1)
      }
    } finally {
      await secondDb.close()
    }
  })

  it('给定旧 worker 的 attempts 已被新 claim 覆盖当 completeStep 则 CAS 失败且 run 不推进', async () => {
    const runtime = runtimeOf()
    runtime.register(definition([{ name: 'a', run: async () => ({ state: {} }) }]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'cas-run' })
    expect(await store.claimDue({ limit: 1, leaseMs: 30_000 })).toHaveLength(1)
    await makeDue(runId)
    const second = await store.claimDue({ limit: 1, leaseMs: 30_000 })
    expect(second[0]).toMatchObject({ id: runId, attempts: 2 })

    await store.beginStep({ runId, step: 'a', attempt: 1, input: {} })
    await store.beginStep({ runId, step: 'a', attempt: 2, input: {} })
    expect(await store.completeStep({ runId, step: 'a', attempt: 1, state: { old: true }, nextStep: null, output: {} })).toBe(false)
    expect((await runRow(runId)).step).toBe('a')
    expect(await store.completeStep({ runId, step: 'a', attempt: 2, state: { new: true }, nextStep: null, output: {} })).toBe(true)
    expect(await runRow(runId)).toMatchObject({ status: 'completed', state: { new: true }, attempts: 2 })
  })

  it('给定同一 attempt 重复 failStep 当第二次已不是 running 则 CAS 失败', async () => {
    const runtime = runtimeOf()
    runtime.register(definition([{ name: 'a', run: async () => ({ state: {} }) }]))
    const { runId } = await runtime.startRun('probe', undefined, { idempotencyKey: 'fail-cas' })
    expect(await store.claimDue({ limit: 1, leaseMs: 30_000 })).toHaveLength(1)
    await store.beginStep({ runId, step: 'a', attempt: 1, input: {} })
    expect(await store.failStep({ runId, step: 'a', attempt: 1, error: 'boom' })).toEqual({ applied: true, failures: 1 })
    expect(await store.failStep({ runId, step: 'a', attempt: 1, error: 'boom' })).toEqual({ applied: false, failures: 0 })
    expect(await store.completeStep({ runId, step: 'a', attempt: 1, state: {}, nextStep: null, output: {} })).toBe(false)
  })

  it('给定大量历史 run 当 EXPLAIN claim SQL 则使用 workflow_run_due 部分索引而不是全表扫描', async () => {
    await db.query(`
      insert into omb.workflow_run
        (id, name, version, state, step, status, attempts, next_run_at, idempotency_key)
      select 'bulk-' || i, 'bulk', 1, '{}'::jsonb, null, 'completed', 0, null, 'bulk-key-' || i
        from generate_series(1, 3000) as i
    `)
    const runtime = runtimeOf()
    runtime.register(definition([{ name: 'a', run: async () => ({ state: {} }) }]))
    for (let index = 0; index < 5; index += 1) {
      await runtime.startRun('probe', undefined, { idempotencyKey: `explain-${index}` })
    }
    await db.query('analyze omb.workflow_run')

    const explained = await db.query<ExplainRow>(`explain (format json) ${WORKFLOW_CLAIM_SQL}`, [10, 30_000])
    const nodes = collectPlanNodes(explained.rows[0]?.['QUERY PLAN'])
    expect(nodes.some(node => node.index === 'workflow_run_due')).toBe(true)
    expect(nodes.some(node => node.node === 'Seq Scan' && node.relation === 'workflow_run')).toBe(false)
    expect(
      nodes
        .filter(node => node.relation === 'workflow_run' && node.node.includes('Scan'))
        .every(node => node.index !== undefined),
    ).toBe(true)

    expect(await store.claimDue({ limit: 10, leaseMs: 5_000 })).toHaveLength(5)
  })
})

describe('子进程在 step 中途被 SIGKILL 后重启恢复（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await migrateDatabase(DATABASE_URL)
    db = new PostgresDb({ connectionString: DATABASE_URL })
    store = new PostgresWorkflowStore(db)
    timerStore = new PostgresTimerStore(db)
  })

  beforeEach(async () => {
    await reset()
  })

  afterAll(async () => {
    await db.close()
  })

  interface ChildResult {
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
    readonly stderr: string
  }

  function runChild(scriptPath: string, env: NodeJS.ProcessEnv): Promise<ChildResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stderr = ''
      child.stderr?.on('data', chunk => {
        stderr += String(chunk)
      })
      // 子进程超时守卫：这是失败兜底，不是用睡眠当断言（test-sleep 已显式豁免）。
      // check:ignore-next-line test-sleep
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`子进程超时未退出：${stderr}`))
      }, CHILD_TIMEOUT_MS)
      timer.unref?.()
      child.once('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal, stderr })
      })
    })
  }

  function childSource(): string {
    const dbUrl = new URL('../../../packages/v7/src/adapters/postgres/db.ts', import.meta.url).href
    const storeUrl = new URL('../../../packages/v7/src/adapters/postgres/workflow.ts', import.meta.url).href
    const runtimeUrl = new URL('../../../packages/v7/src/app/workflow/runtime.ts', import.meta.url).href
    return `
const load = async url => await import(url)
const { PostgresDb } = await load(${JSON.stringify(dbUrl)})
const { PostgresWorkflowStore } = await load(${JSON.stringify(storeUrl)})
const { WorkflowRuntime } = await load(${JSON.stringify(runtimeUrl)})
const db = new PostgresDb({ connectionString: process.env.WF_DATABASE_URL })
const store = new PostgresWorkflowStore(db)
const clock = { now: () => new Date(), iso: () => new Date().toISOString() }
// 短租约：进程被 SIGKILL 后很快到期，模拟“重启时租约已过期”的真实恢复路径。
const runtime = new WorkflowRuntime({ store, clock }, { batchSize: 10, leaseMs: 150 })
const effect = async commandId => {
  await db.query(
    "insert into omb.audit_log (actor, action, command_id) values ('test', 'workflow-step', $1) on conflict (command_id) where command_id is not null do nothing",
    [commandId],
  )
}
runtime.register({
  name: 'kill-probe',
  version: 1,
  initial: { step: 0 },
  steps: [
    { name: 'a', run: async (state, ctx) => { await effect(ctx.commandId); return { state: { a: 1 } } } },
    {
      name: 'b',
      run: async (state, ctx) => {
        await effect(ctx.commandId)
        process.kill(process.pid, 'SIGKILL')
        return { state: { b: 1 } }
      },
    },
  ],
})
await runtime.startRun('kill-probe', undefined, { idempotencyKey: process.env.WF_CHILD_KEY })
await runtime.drain()
`
  }

  it('给定子进程在 b 的副作用之后被 SIGKILL 当新 runtime recover 则 b 重放、a 不重跑、副作用按 commandId 幂等', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omb-workflow-child-'))
    try {
      const scriptPath = join(dir, 'child.mjs')
      writeFileSync(scriptPath, childSource(), 'utf8')
      const child = await runChild(scriptPath, { WF_DATABASE_URL: DATABASE_URL, WF_CHILD_KEY: 'kill-9-run' })
      // Windows 上 SIGKILL 以退出码体现；真正的证据在 DB：run 停在 b 且没有完成 checkpoint。
      expect(child.code !== 0 || child.signal !== null).toBe(true)

      const killed = await db.query<RunRow>(
        `select id, status, step, state, attempts, next_run_at, last_error
           from omb.workflow_run where idempotency_key = 'kill-9-run'`,
      )
      const run = killed.rows[0]
      expect(run).toBeDefined()
      if (run === undefined) throw new Error('子进程没有留下 run')
      expect(run).toMatchObject({ status: 'running', step: 'b' })
      const killedSteps = await store.steps(run.id)
      expect(killedSteps.map(record => `${record.step}:${record.attempt}:${record.status}`)).toEqual([
        'a:1:completed',
        'b:1:running',
      ])
      expect(killedSteps[1]?.finishedAt).toBeUndefined()
      expect(await effectCount(`${run.id}:a`)).toBe(1)
      expect(await effectCount(`${run.id}:b`)).toBe(1)

      // 等 claim 租约到期（真实 kill 后重启时同样要等租约过期），再启动新 runtime。
      await waitFor(async () => {
        const current = await runRow(run.id)
        return current.next_run_at !== null && current.next_run_at.getTime() <= Date.now()
      }, 10_000)

      // 新进程（本测试进程）启动 runtime：recover → 从 b 继续；a 不再执行，b 的副作用不重复。
      const runtime = runtimeOf()
      runtime.register(definition([
        {
          name: 'a',
          run: async (_state, ctx) => {
            await effect(ctx.commandId)
            return { state: { a: 1 } }
          },
        },
        {
          name: 'b',
          run: async (_state, ctx) => {
            await effect(ctx.commandId)
            return { state: { a: 1, b: 1 } }
          },
        },
      ], { name: 'kill-probe' }))
      const report = await runtime.recover()
      expect(report).toMatchObject({ recovered: 1, due: 1 })
      expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })

      expect(await runRow(run.id)).toMatchObject({ status: 'completed', state: { a: 1, b: 1 }, attempts: 2 })
      const steps = await store.steps(run.id)
      expect(steps.map(record => `${record.step}:${record.attempt}:${record.status}`)).toEqual([
        'a:1:completed',
        'b:1:running',
        'b:2:completed',
      ])
      expect(steps.filter(record => record.step === 'a')).toHaveLength(1)
      expect(await effectCount(`${run.id}:a`)).toBe(1)
      expect(await effectCount(`${run.id}:b`)).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TimerStore/TimerWorker（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await migrateDatabase(DATABASE_URL)
    db = new PostgresDb({ connectionString: DATABASE_URL })
    store = new PostgresWorkflowStore(db)
    timerStore = new PostgresTimerStore(db)
  })

  beforeEach(async () => {
    await reset()
  })

  afterAll(async () => {
    await db.close()
  })

  async function timerRows(): Promise<Array<{ id: number; topic: string; status: string; attempts: number; due_at: Date; payload: JsonValue; dedupe_key: string | null }>> {
    const result = await db.query<{
      id: number
      topic: string
      status: string
      attempts: number
      due_at: Date
      payload: JsonValue
      dedupe_key: string | null
    }>('select id::int as id, topic, status, attempts, due_at, payload, dedupe_key from omb.timer order by id')
    return result.rows
  }

  it('给定同一 dedupeKey 两次 schedule 当查询则只有一行且是重排期', async () => {
    const first = await timerStore.schedule({
      topic: 'decay',
      payload: { n: 1 },
      dueAt: new Date(Date.now() + 60_000),
      dedupeKey: 'decay:e1',
    })
    const second = await timerStore.schedule({
      topic: 'decay',
      payload: { n: 2 },
      dueAt: new Date(Date.now() + 1_000),
      dedupeKey: 'decay:e1',
    })
    expect(first.inserted).toBe(true)
    expect(second).toMatchObject({ id: first.id, inserted: false })
    const rows = await timerRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: first.id, status: 'pending', attempts: 0, payload: { n: 2 }, dedupe_key: 'decay:e1' })
    expect(Math.abs((rows[0]?.due_at.getTime() ?? 0) - Date.parse(second.dueAt))).toBeLessThan(5_000)
  })

  it('给定 schedule 提交当 LISTEN 的 NOTIFY 送达则唤醒', async () => {
    const notifier = new PostgresTimerNotifier({ connectionString: DATABASE_URL })
    let received = 0
    const unsubscribe = notifier.subscribe(() => {
      received += 1
    })
    try {
      await notifier.ready()
      await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() + 60_000) })
      await waitFor(() => received > 0)
      expect(received).toBeGreaterThan(0)
    } finally {
      unsubscribe()
      await notifier.close()
    }
  })

  it('给定一个到期一个未到期当 claimDue 则只领取到期的', async () => {
    const due = await timerStore.schedule({ topic: 'probe', payload: { due: true }, dueAt: new Date(Date.now() - 1_000) })
    const future = await timerStore.schedule({ topic: 'probe', payload: { due: false }, dueAt: new Date(Date.now() + 60_000) })
    const claimed = await timerStore.claimDue({ limit: 10, leaseMs: 5_000 })
    expect(claimed.map(task => task.id)).toEqual([due.id])
    expect(claimed[0]).toMatchObject({ topic: 'probe', attempts: 0, payload: { due: true } })
    expect(await timerStore.complete(due.id, 0)).toBe(true)
    expect(await timerStore.claimDue({ limit: 10, leaseMs: 5_000 })).toHaveLength(0)
    expect((await timerRows()).find(row => row.id === future.id)?.status).toBe('pending')
  })

  it('给定 6 个到期 timer 当 8 个 worker 并发 claim 则每条只被领取一次', async () => {
    for (let index = 0; index < 6; index += 1) {
      await timerStore.schedule({ topic: 'probe', payload: { index }, dueAt: new Date(Date.now() - 1_000) })
    }
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => timerStore.claimDue({ limit: 2, leaseMs: 5_000 })),
    )
    const ids = claims.flat().map(task => task.id)
    expect(ids).toHaveLength(6)
    expect(new Set(ids).size).toBe(6)
    const claimed = await db.query<{ count: number }>("select count(*)::int as count from omb.timer where status = 'claimed'")
    expect(claimed.rows[0]?.count).toBe(6)
  })

  it('给定已 claim 当 release 则归还并可重新领取', async () => {
    const scheduled = await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() - 1_000) })
    expect(await timerStore.claimDue({ limit: 1, leaseMs: 5_000 })).toHaveLength(1)
    expect(await timerStore.release(scheduled.id, 0)).toBe(true)
    const reclaimed = await timerStore.claimDue({ limit: 1, leaseMs: 5_000 })
    expect(reclaimed.map(task => task.id)).toEqual([scheduled.id])
    expect(await timerStore.complete(scheduled.id, 0)).toBe(true)
    expect(await timerStore.complete(scheduled.id, 0)).toBe(false)
  })

  it('给定 handler 成功当 tick 则 done；重复 tick 不再领取', async () => {
    const fired: number[] = []
    const worker = timerWorkerOf([{ topic: 'probe', run: async task => { fired.push(task.id) } }])
    const first = await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() - 1_000) })
    const second = await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() - 1_000) })
    expect(await worker.tick()).toMatchObject({ claimed: 2, fired: 2 })
    expect(fired.sort((left, right) => left - right)).toEqual([first.id, second.id].sort((left, right) => left - right))
    expect((await timerRows()).every(row => row.status === 'done')).toBe(true)
    expect(await worker.tick()).toMatchObject({ claimed: 0 })
    expect(await timerStore.stats()).toMatchObject({ pending: 0, claimed: 0, done: 2 })
  })

  it('给定 handler 抛错当重试到上限则进死信', async () => {
    let calls = 0
    const worker = timerWorkerOf([{ topic: 'flaky', run: async () => { calls += 1; throw new Error('boom') } }])
    const scheduled = await timerStore.schedule({ topic: 'flaky', payload: {}, dueAt: new Date(Date.now() - 1_000) })
    expect(await worker.tick()).toMatchObject({ claimed: 1, retried: 1, dead: 0 })
    expect((await timerRows())[0]).toMatchObject({ status: 'pending', attempts: 1 })
    await db.query('update omb.timer set due_at = now() - interval \'1 second\' where id = $1', [scheduled.id])
    expect(await worker.tick()).toMatchObject({ claimed: 1, dead: 1, retried: 0 })
    const row = (await timerRows())[0]
    expect(row).toMatchObject({ status: 'dead', attempts: 2 })
    expect(row).toBeDefined()
    expect(calls).toBe(2)
    expect((await worker.stats()).lastError).toContain('boom')
  })

  it('给定未注册 topic 当 tick 则进死信且错误里带 topic', async () => {
    const worker = timerWorkerOf([{ topic: 'known', run: async () => {} }])
    await timerStore.schedule({ topic: 'missing', payload: {}, dueAt: new Date(Date.now() - 1_000) })
    expect(await worker.tick()).toMatchObject({ claimed: 1, dead: 1 })
    const row = await db.query<{ last_error: string | null }>('select last_error from omb.timer')
    expect(row.rows[0]?.last_error).toContain('missing')
  })

  it('给定 timer 被取消当 tick 则不派发', async () => {
    const fired: number[] = []
    const worker = timerWorkerOf([{ topic: 'probe', run: async task => { fired.push(task.id) } }])
    const scheduled = await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() - 1_000), dedupeKey: 'cancel-me' })
    expect(await timerStore.cancel({ dedupeKey: 'cancel-me' })).toBe(true)
    expect(await worker.tick()).toMatchObject({ claimed: 0 })
    expect(fired).toEqual([])
    expect((await timerRows()).find(row => row.id === scheduled.id)?.status).toBe('cancelled')
  })

  it('给定空闲 worker 且无 NOTIFY 当 timer 到期时 worker 自行唤醒执行', async () => {
    const fired: number[] = []
    const worker = timerWorkerOf([{ topic: 'raw', run: async task => { fired.push(task.id) } }])
    // 直接插表、不发 NOTIFY：只能靠 worker 自己 arm 到 due_at 的定时器唤醒。
    const inserted = await db.query<{ id: number }>(
      `insert into omb.timer (topic, payload, due_at)
       values ('raw', '{}'::jsonb, now() + interval '150 milliseconds')
       returning id::int as id`,
    )
    const id = inserted.rows[0]?.id
    worker.start()
    try {
      await waitFor(() => fired.length === 1, 10_000)
      expect(fired).toEqual([id])
      await waitFor(async () => (await timerRows()).find(row => row.id === id)?.status === 'done', 10_000)
      expect((await timerRows()).find(row => row.id === id)?.status).toBe('done')
      await worker.whenIdle()
    } finally {
      await worker.stop()
    }
  })

  it('给定空闲 worker 当 schedule 的 NOTIFY 送达则立即派发', async () => {
    const notifier = new PostgresTimerNotifier({ connectionString: DATABASE_URL })
    const fired: number[] = []
    const worker = timerWorkerOf([{ topic: 'probe', run: async task => { fired.push(task.id) } }], notifier)
    try {
      await notifier.ready()
      worker.start()
      await worker.whenIdle()
      const scheduled = await timerStore.schedule({ topic: 'probe', payload: {}, dueAt: new Date(Date.now() - 1_000) })
      await waitFor(() => fired.length === 1)
      expect(fired).toEqual([scheduled.id])
    } finally {
      await worker.stop()
      await notifier.close()
    }
  })

  it('给定大量历史 timer 当 EXPLAIN claim SQL 则使用 timer_due 部分索引而不是全表扫描', async () => {
    await db.query(`
      insert into omb.timer (topic, payload, due_at, status)
      select 'bulk', '{}'::jsonb, now(), 'done' from generate_series(1, 3000)
    `)
    for (let index = 0; index < 5; index += 1) {
      await timerStore.schedule({ topic: 'probe', payload: { index }, dueAt: new Date(Date.now() - 1_000) })
    }
    await db.query('analyze omb.timer')

    const explained = await db.query<ExplainRow>(`explain (format json) ${TIMER_CLAIM_SQL}`, [25, 30_000])
    const nodes = collectPlanNodes(explained.rows[0]?.['QUERY PLAN'])
    expect(nodes.some(node => node.index === 'timer_due')).toBe(true)
    expect(nodes.some(node => node.node === 'Seq Scan' && node.relation === 'timer')).toBe(false)
    expect(
      nodes
        .filter(node => node.relation === 'timer' && node.node.includes('Scan'))
        .every(node => node.index !== undefined),
    ).toBe(true)

    expect(await timerStore.claimDue({ limit: 25, leaseMs: 5_000 })).toHaveLength(5)
  })
})

/**
 * 真实业务 workflow 定义（`forget`）：与后台队列 handler 共用 `runForget`，
 * 所以这里既验证定义契约（ctx.commandId/now、initial/step），也验证真实再发现行为。
 *
 * 固定 Clock：断言 step 的 `at` 来自注入时钟而不是系统时间（重放确定性）。
 */
describe('forget 业务 workflow（真实 PostgreSQL）', () => {
  const FIXED = new Date('2026-01-02T03:04:05.000Z')
  const fixedClock: Clock = { now: () => FIXED, iso: () => FIXED.toISOString() }

  let entityStore: PostgresStore
  let maintenance: PostgresMaintenance

  beforeAll(async () => {
    await migrateDatabase(DATABASE_URL)
    db = new PostgresDb({ connectionString: DATABASE_URL })
    store = new PostgresWorkflowStore(db)
    timerStore = new PostgresTimerStore(db)
    entityStore = new PostgresStore(DATABASE_URL)
    maintenance = new PostgresMaintenance(db)
  })

  beforeEach(async () => {
    await reset()
    // 实体表只被本套件使用（独立库）；清空避免跨用例的低活跃条目互相污染。
    await db.query('truncate table omb.entity restart identity cascade')
  })

  afterAll(async () => {
    await entityStore.close()
    await db.close()
  })

  function fixedRuntime(options: WorkflowRuntimeOptions = {}): WorkflowRuntime {
    return new WorkflowRuntime(
      { store, clock: fixedClock },
      { batchSize: 10, leaseMs: 30_000, retry: { maxAttempts: 3, baseDelayMs: 1_000, factor: 2, maxDelayMs: 5_000 }, ...options },
    )
  }

  async function seed(input: WriteEntityInput): Promise<string> {
    const written = await entityStore.write(normalized(input), derived(input))
    const id = written.entity.id
    await db.query("update omb.entity set updated_at = now() - interval '365 days' where id = $1", [id])
    await db.query("update omb.entity_view set updated_at = now() - interval '365 days' where entity_id = $1", [id])
    return id
  }

  /** 低显著度、老时间、未 pin 的记忆：后台 handler 与本定义都应当扫描但保留它。 */
  function seedLowActivity(title: string): Promise<string> {
    return seed({
      kind: 'memory',
      category: 'event',
      scope: { kind: 'global' },
      attrs: { title, body: '无关紧要' },
    })
  }

  function seedState(title: string): Promise<string> {
    return seed({
      kind: 'state',
      scope: { kind: 'global' },
      title,
      status: 'in_progress',
      time: '2026-01-01T00:00:00.000Z',
      attrs: { body: '不能被后台自动归档' },
    })
  }

  interface ForgetHarness {
    readonly definition: WorkflowDefinition
    readonly calls: ForgetStepRequest[]
    rearmCalls(): number
    failNext(times: number): void
  }

  /** 真实 deps + 可注入失败的 wrapper：同一 handler，失败只发生在本用例的包装层。 */
  function forgetHarness(): ForgetHarness {
    const calls: ForgetStepRequest[] = []
    let failuresLeft = 0
    let rearm = 0
    const definition = createForgetWorkflow({
      async forget(request) {
        calls.push(request)
        if (failuresLeft > 0) {
          failuresLeft -= 1
          throw new Error('forget boom')
        }
        return await runForget({ store: entityStore, queries: maintenance, clock: fixedClock }, {
          commandId: request.commandId,
          now: request.now,
          signal: request.signal,
        })
      },
      async rearm() {
        rearm += 1
      },
    })
    return {
      definition,
      calls,
      rearmCalls: () => rearm,
      failNext: times => {
        failuresLeft = times
      },
    }
  }

  it('给定真实 forget 定义当 drain 则 step 用 ctx.commandId/now 调用同一 handler、再发现生效且 run completed', async () => {
    const lowActivity = await seedLowActivity('很久以前的日志')
    const kept = await seedState('进行中的状态')
    const harness = forgetHarness()
    const runtime = fixedRuntime()
    runtime.register(harness.definition)
    expect(harness.definition).toMatchObject({ name: FORGET_WORKFLOW, version: 1, initial: { target: FORGET_WORKFLOW } })
    expect(harness.definition.steps.map(step => step.name)).toEqual([FORGET_STEP])

    const { runId } = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'forget-period-1' })
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })

    const row = await runRow(runId)
    expect(row).toMatchObject({ status: 'completed', step: null })
    // 期望值写死：commandId = <runId>:<step>，at 来自注入的固定时钟。
    expect(row.state).toEqual({
      target: FORGET_WORKFLOW,
      archived: 0, scanned: 1, linked: 0, skipped: 0,
      commandId: `${runId}:${FORGET_STEP}`,
      at: FIXED.toISOString(),
    })
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.commandId).toBe(`${runId}:${FORGET_STEP}`)
    expect(harness.calls[0]?.now.toISOString()).toBe(FIXED.toISOString())
    expect(harness.rearmCalls()).toBe(1)
    expect(await entityStore.get(lowActivity)).toMatchObject({ revision: 1, lifecycle: 'active' })
    expect(await entityStore.get(kept)).toBeDefined()

    const steps = await store.steps(runId)
    expect(steps.map(record => `${record.step}:${record.status}`)).toEqual([`${FORGET_STEP}:completed`])
    expect(steps[0]?.output).toEqual({
      state: { target: FORGET_WORKFLOW, archived: 0, scanned: 1, linked: 0, skipped: 0, commandId: `${runId}:${FORGET_STEP}`, at: FIXED.toISOString() },
      next: null,
    })
  })

  it('给定同一期幂等键当重复派发则只建一个 run 且只执行一次再发现', async () => {
    const lowActivity = await seedLowActivity('重复派发的再发现')
    const harness = forgetHarness()
    const runtime = fixedRuntime()
    runtime.register(harness.definition)

    const first = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'consolidation:omb.forget:77' })
    const second = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'consolidation:omb.forget:77' })
    expect(first.inserted).toBe(true)
    expect(second).toEqual({ runId: first.runId, inserted: false })

    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect(await runtime.drain()).toMatchObject({ claimed: 0 })
    expect(harness.calls).toHaveLength(1)
    expect(harness.rearmCalls()).toBe(1)
    expect(await entityStore.get(lowActivity)).toMatchObject({ revision: 1, lifecycle: 'active' })
    const runs = await db.query<{ count: number }>("select count(*)::int as count from omb.workflow_run where name = 'forget'")
    expect(runs.rows[0]?.count).toBe(1)
  })

  it('给定前两次失败当第三次成功则 commandId 重放稳定、run completed、每次 attempt 都续期', async () => {
    const lowActivity = await seedLowActivity('第三次才成功')
    const harness = forgetHarness()
    harness.failNext(2)
    // 真实时钟 + 显式 makeDue：固定时钟会让退避时间落在过去，一次 drain 就重试完，
    // 反而测不到“每次 attempt 各续期一次”。
    const runtime = runtimeOf({ retry: { maxAttempts: 3, baseDelayMs: 500, factor: 2, maxDelayMs: 5_000 } })
    runtime.register(harness.definition)
    const { runId } = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'forget-retry' })

    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1, steps: 0 })
    expect(await runRow(runId)).toMatchObject({ status: 'pending' })
    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1 })
    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })

    // 三次 attempt 的幂等键相同：重放不会换命令。
    expect(harness.calls.map(call => call.commandId)).toEqual([
      `${runId}:${FORGET_STEP}`,
      `${runId}:${FORGET_STEP}`,
      `${runId}:${FORGET_STEP}`,
    ])
    // 续期跟着每次真实尝试走（step finally）：失败也把下一期排上，不静默断链。
    expect(harness.rearmCalls()).toBe(3)
    const state = (await runRow(runId)).state as { archived?: unknown; commandId?: unknown; at?: unknown }
    expect(state.archived).toBe(0)
    expect(state.commandId).toBe(`${runId}:${FORGET_STEP}`)
    expect(typeof state.at).toBe('string')
    expect(await entityStore.get(lowActivity)).toMatchObject({ revision: 1, lifecycle: 'active' })
    expect((await store.steps(runId)).map(record => `${record.attempt}:${record.status}`)).toEqual([
      '1:failed',
      '2:failed',
      '3:completed',
    ])
  })

  it('给定一直失败当重试耗尽则 run dead，人工 retry 后重放 completed', async () => {
    const lowActivity = await seedLowActivity('死信后人工重放')
    const harness = forgetHarness()
    harness.failNext(Number.MAX_SAFE_INTEGER)
    const runtime = fixedRuntime({ retry: { maxAttempts: 1, baseDelayMs: 100, factor: 2, maxDelayMs: 1_000 } })
    runtime.register(harness.definition)
    const { runId } = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'forget-dead' })

    expect((await runtime.drain()).dead).toBe(1)
    expect((await runRow(runId)).status).toBe('dead')

    harness.failNext(0)
    expect(await runtime.retry(runId)).toBe(true)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect((await runRow(runId)).status).toBe('completed')
    // 人工重放不重置 attempts：第 2 次 attempt 完成，幂等键仍是同一个。
    expect((await store.steps(runId)).map(record => `${record.attempt}:${record.status}`)).toEqual(['1:failed', '2:completed'])
    expect(harness.calls.map(call => call.commandId)).toEqual([`${runId}:${FORGET_STEP}`, `${runId}:${FORGET_STEP}`])
    expect(await entityStore.get(lowActivity)).toMatchObject({ revision: 1, lifecycle: 'active' })
  })

  it('给定 running 且租约过期当 recover 则从 archive checkpoint 继续并 completed', async () => {
    const lowActivity = await seedLowActivity('崩溃后恢复')
    const harness = forgetHarness()
    const runtime = fixedRuntime()
    runtime.register(harness.definition)
    const { runId } = await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'forget-recover' })

    // 模拟进程在 step 中途被杀：已 claim + beginStep，run 停在 running。
    const claimed = await store.claimDue({ limit: 1, leaseMs: 30_000 })
    expect(claimed.map(run => run.id)).toEqual([runId])
    await store.beginStep({ runId, step: FORGET_STEP, attempt: 1, input: { target: FORGET_WORKFLOW } })
    await makeDue(runId)

    expect(await runtime.recover()).toMatchObject({ recovered: 1, due: 1 })
    expect((await runRow(runId)).status).toBe('pending')
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect(harness.calls.map(call => call.commandId)).toEqual([`${runId}:${FORGET_STEP}`])
    expect(await entityStore.get(lowActivity)).toMatchObject({ revision: 1, lifecycle: 'active' })
    expect((await store.steps(runId)).map(record => `${record.step}:${record.attempt}:${record.status}`)).toEqual([
      `${FORGET_STEP}:1:running`,
      `${FORGET_STEP}:2:completed`,
    ])
  })

  it('给定等价数据当 workflow step 与后台 handleForget 各跑一次则均只读检查并保留', async () => {
    // 两个入口的选择范围相同（同一 rediscoveryCandidates 查询），所以分两段做“等价输入各跑一次”。
    const viaWorkflow = await seedLowActivity('经由 workflow')
    const harness = forgetHarness()
    const runtime = fixedRuntime()
    runtime.register(harness.definition)
    await runtime.startRun(FORGET_WORKFLOW, undefined, { idempotencyKey: 'forget-parity' })
    expect(await runtime.drain()).toMatchObject({ completed: 1 })
    expect(await entityStore.get(viaWorkflow)).toBeDefined()

    const viaHandler = await seedLowActivity('经由后台 handler')
    const handlerDeps: ConsolidationDeps = {
      store: entityStore,
      queries: maintenance,
      updateService: new UpdateService({ store: entityStore }),
      clock: fixedClock,
    }
    const result = await handleForget(handlerDeps)
    expect(result).toMatchObject({ scanned: 2, archived: 0 })
    expect(await entityStore.get(viaHandler)).toBeDefined()
  })
})

/**
 * 九个巩固任务的真实 workflow 定义（forget 之外的 9 个）：
 * 定义契约、step 真实执行、重试/崩溃恢复/人工 retry 都必须在真实 PostgreSQL 上成立。
 *
 * 期望值独立写死（定义名/step/结果字段是契约），不从被测实现推导。
 */
describe('九个巩固任务的 workflow 定义（真实 PostgreSQL）', () => {
  const JOB_FIXED = new Date('2026-02-03T04:05:06.000Z')
  const jobClock: Clock = { now: () => JOB_FIXED, iso: () => JOB_FIXED.toISOString() }

  interface JobContract {
    readonly workflow: string
    readonly step: string
    readonly keys: readonly string[]
  }

  const JOB_CONTRACTS: Readonly<Record<ConsolidationJobName, JobContract>> = {
    'omb.extract': { workflow: 'extract', step: 'extract', keys: ['written', 'skipped', 'grouped'] },
    'omb.reference-rot': { workflow: 'reference-rot', step: 'scan', keys: ['marked'] },
    'omb.clue-promote': { workflow: 'clue-promote', step: 'promote', keys: ['promoted'] },
    'omb.dedupe': { workflow: 'dedupe', step: 'dedupe', keys: ['merged', 'linked'] },
    'omb.conflict': { workflow: 'conflict', step: 'detect', keys: ['linked'] },
    'omb.link-suggest': { workflow: 'link-suggest', step: 'suggest', keys: ['linked', 'grouped'] },
    'omb.forget': { workflow: 'forget', step: 'archive', keys: ['archived', 'scanned', 'linked', 'skipped'] },
    'omb.attr-alias': { workflow: 'attr-alias', step: 'rename', keys: ['renamed'] },
    'omb.refresh': { workflow: 'refresh', step: 'refresh', keys: ['refreshed', 'statusUpdated', 'skipped'] },
    'omb.embed-sweep': { workflow: 'embed-sweep', step: 'embed', keys: ['embedded'] },
  }
  const JOB_NAMES_WITHOUT_FORGET = CONSOLIDATION_JOBS.filter(job => job !== 'omb.forget')

  let entityStore: PostgresStore
  let maintenance: PostgresMaintenance

  beforeAll(async () => {
    await migrateDatabase(DATABASE_URL)
    db = new PostgresDb({ connectionString: DATABASE_URL })
    store = new PostgresWorkflowStore(db)
    timerStore = new PostgresTimerStore(db)
    entityStore = new PostgresStore(DATABASE_URL)
    maintenance = new PostgresMaintenance(db)
  })

  beforeEach(async () => {
    await reset()
    await db.query('truncate table omb.entity restart identity cascade')
  })

  afterAll(async () => {
    await entityStore.close()
    await db.close()
  })

  function fixedJobRuntime(options: WorkflowRuntimeOptions = {}): WorkflowRuntime {
    return new WorkflowRuntime(
      { store, clock: jobClock },
      { batchSize: 10, leaseMs: 30_000, retry: { maxAttempts: 3, baseDelayMs: 1_000, factor: 2, maxDelayMs: 5_000 }, ...options },
    )
  }

  function jobDeps(): ConsolidationDeps {
    const embedder: Embedder = {
      model: 'test-embedder',
      dims: 512,
      available: async () => true,
      embed: async texts => texts.map(() => Array.from({ length: 512 }, () => 0)),
    }
    return {
      store: entityStore,
      queries: maintenance,
      updateService: new UpdateService({ store: entityStore, clock: jobClock }),
      clock: jobClock,
      dynamic: { refreshById: async () => undefined },
      embedder,
    }
  }

  interface JobHarness {
    readonly definitions: readonly WorkflowDefinition[]
    readonly calls: readonly { readonly job: ConsolidationJobName; readonly commandId?: string; readonly now: Date }[]
    readonly rearms: readonly ConsolidationJobName[]
    failNext(job: ConsolidationJobName, times: number): void
  }

  /** 在真实 runner 外面包一层“可注入失败/可记录 commandId”，不另写业务逻辑。 */
  function jobHarness(): JobHarness {
    const deps = jobDeps()
    const base = createConsolidationJobRunners(deps)
    const failures = new Map<ConsolidationJobName, number>()
    const calls: { job: ConsolidationJobName; commandId?: string; now: Date }[] = []
    const rearms: ConsolidationJobName[] = []
    const runners = Object.fromEntries(CONSOLIDATION_JOBS.map(job => [
      job,
      async (payload: unknown, context: ConsolidationJobContext): Promise<JsonValue> => {
        calls.push({
          job,
          ...(context.commandId === undefined ? {} : { commandId: context.commandId }),
          now: context.now,
        })
        const remaining = failures.get(job) ?? 0
        if (remaining > 0) {
          failures.set(job, remaining - 1)
          throw new Error(`${job} boom`)
        }
        return await base[job](payload, context)
      },
    ])) as Record<ConsolidationJobName, ConsolidationJobRunner>
    const definitions = createConsolidationWorkflows({
      runners,
      rearm: async job => {
        rearms.push(job)
      },
    })
    return {
      definitions,
      calls,
      rearms,
      failNext(job, times) {
        failures.set(job, times)
      },
    }
  }

  function definitionOf(harness: JobHarness, job: ConsolidationJobName): WorkflowDefinition {
    const workflow = JOB_CONTRACTS[job].workflow
    const definition = harness.definitions.find(item => item.name === workflow)
    if (definition === undefined) throw new Error(`缺少 workflow 定义：${workflow}`)
    return definition
  }

  function jobOfDefinitionName(name: string): ConsolidationJobName {
    const job = CONSOLIDATION_JOBS.find(item => JOB_CONTRACTS[item].workflow === name)
    if (job === undefined) throw new Error(`未知 workflow：${name}`)
    return job
  }

  it('给定 10 个任务当构造定义则 forget + 9 个都有唯一 name 与真实 step', async () => {
    const harness = jobHarness()
    const forgetDefinition = createForgetWorkflow({
      forget: async request => ({ archived: 0, scanned: 0, skipped: 0, linked: 0, commandId: request.commandId, at: request.now.toISOString() }),
      rearm: async () => {},
    })
    const definitions = [forgetDefinition, ...harness.definitions]
    expect(definitions.map(definition => definition.name)).toEqual([
      'forget',
      ...JOB_NAMES_WITHOUT_FORGET.map(job => JOB_CONTRACTS[job].workflow),
    ])
    expect(new Set(definitions.map(definition => definition.name)).size).toBe(10)
    for (const definition of definitions) {
      const contract = JOB_CONTRACTS[jobOfDefinitionName(definition.name)]
      expect(definition.version).toBe(1)
      expect(definition.steps.map(step => step.name)).toEqual([contract.step])
    }
  })

  it('给定 9 个定义各 start 一次当 drain 则每个 step 调用真实 runner、写 checkpoint 并续期', async () => {
    const harness = jobHarness()
    const runtime = fixedJobRuntime()
    for (const definition of harness.definitions) runtime.register(definition)

    const runIds = new Map<string, string>()
    for (const definition of harness.definitions) {
      const started = await runtime.startRun(definition.name, undefined, { idempotencyKey: `job-${definition.name}` })
      expect(started.inserted).toBe(true)
      runIds.set(definition.name, started.runId)
    }
    expect(await runtime.drain()).toMatchObject({ claimed: 9, steps: 9, completed: 9, dead: 0 })

    for (const definition of harness.definitions) {
      const job = jobOfDefinitionName(definition.name)
      const contract = JOB_CONTRACTS[job]
      const runId = runIds.get(definition.name)
      if (runId === undefined) throw new Error(`没有 runId：${definition.name}`)
      const row = await runRow(runId)
      expect(row).toMatchObject({ status: 'completed', step: null, attempts: 1 })
      const state = row.state as Record<string, JsonValue>
      expect(state).toMatchObject({
        target: contract.workflow,
        job,
        commandId: `${runId}:${contract.step}`,
        at: JOB_FIXED.toISOString(),
      })
      for (const key of contract.keys) expect(typeof state[key]).toBe('number')
      const steps = await store.steps(runId)
      expect(steps.map(record => `${record.step}:${record.status}`)).toEqual([`${contract.step}:completed`])
    }

    expect([...harness.calls].map(call => call.job).sort()).toEqual([...JOB_NAMES_WITHOUT_FORGET].sort())
    for (const call of harness.calls) {
      expect(call.commandId).toBe(`${runIds.get(JOB_CONTRACTS[call.job].workflow)}:${JOB_CONTRACTS[call.job].step}`)
      expect(call.now.toISOString()).toBe(JOB_FIXED.toISOString())
    }
    expect([...harness.rearms].sort()).toEqual([...JOB_NAMES_WITHOUT_FORGET].sort())
  })

  it('给定同一期幂等键重复 start 当 drain 则只建一个 run、只执行一次并只续期一次', async () => {
    const harness = jobHarness()
    const runtime = fixedJobRuntime()
    runtime.register(definitionOf(harness, 'omb.dedupe'))

    const first = await runtime.startRun('dedupe', undefined, { idempotencyKey: 'consolidation:omb.dedupe:41' })
    const second = await runtime.startRun('dedupe', undefined, { idempotencyKey: 'consolidation:omb.dedupe:41' })
    expect(first.inserted).toBe(true)
    expect(second).toEqual({ runId: first.runId, inserted: false })

    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect(await runtime.drain()).toMatchObject({ claimed: 0 })
    expect(harness.calls.filter(call => call.job === 'omb.dedupe')).toHaveLength(1)
    expect(harness.rearms).toEqual(['omb.dedupe'])
    const runs = await db.query<{ count: number }>("select count(*)::int as count from omb.workflow_run where name = 'dedupe'")
    expect(runs.rows[0]?.count).toBe(1)
  })

  it('给定 step 前两次失败当退避重试则 completed 且每次 attempt 复用同一个 commandId', async () => {
    const harness = jobHarness()
    harness.failNext('omb.dedupe', 2)
    // 真实时钟 + 显式 makeDue：固定时钟会让退避时间落在过去，一次 drain 就重试完。
    const runtime = runtimeOf({ retry: { maxAttempts: 3, baseDelayMs: 500, factor: 2, maxDelayMs: 5_000 } })
    runtime.register(definitionOf(harness, 'omb.dedupe'))
    const { runId } = await runtime.startRun('dedupe', undefined, { idempotencyKey: 'dedupe-retry' })

    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1, steps: 0 })
    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, retried: 1 })
    await makeDue(runId)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })

    const dedupeCalls = harness.calls.filter(call => call.job === 'omb.dedupe')
    expect(dedupeCalls).toHaveLength(3)
    expect(dedupeCalls.map(call => call.commandId)).toEqual([
      `${runId}:dedupe`,
      `${runId}:dedupe`,
      `${runId}:dedupe`,
    ])
    expect(harness.rearms).toEqual(['omb.dedupe', 'omb.dedupe', 'omb.dedupe'])
    expect((await store.steps(runId)).map(record => `${record.attempt}:${record.status}`)).toEqual([
      '1:failed',
      '2:failed',
      '3:completed',
    ])
  })

  it('给定 step 中途崩溃当 recover 则从 checkpoint 继续、commandId 不变', async () => {
    const harness = jobHarness()
    const runtime = fixedJobRuntime()
    runtime.register(definitionOf(harness, 'omb.refresh'))
    const { runId } = await runtime.startRun('refresh', undefined, { idempotencyKey: 'refresh-recover' })

    // 模拟进程在 step 中途被杀：已 claim + beginStep，run 停在 running。
    const claimed = await store.claimDue({ limit: 1, leaseMs: 30_000 })
    expect(claimed.map(run => run.id)).toEqual([runId])
    await store.beginStep({
      runId,
      step: 'refresh',
      attempt: 1,
      input: { target: 'refresh', job: 'omb.refresh' },
    })
    await makeDue(runId)

    expect(await runtime.recover()).toMatchObject({ recovered: 1, due: 1 })
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect(harness.calls.map(call => call.commandId)).toEqual([`${runId}:refresh`])
    expect((await store.steps(runId)).map(record => `${record.step}:${record.attempt}:${record.status}`)).toEqual([
      'refresh:1:running',
      'refresh:2:completed',
    ])
    expect((await runRow(runId)).status).toBe('completed')
  })

  it('给定 step 一直失败当重试耗尽则 dead，人工 retry 后完成且 commandId 不变', async () => {
    const harness = jobHarness()
    harness.failNext('omb.conflict', 1)
    const runtime = fixedJobRuntime({ retry: { maxAttempts: 1, baseDelayMs: 100, factor: 2, maxDelayMs: 1_000 } })
    runtime.register(definitionOf(harness, 'omb.conflict'))
    const { runId } = await runtime.startRun('conflict', undefined, { idempotencyKey: 'conflict-dead' })

    expect((await runtime.drain()).dead).toBe(1)
    expect((await runRow(runId)).status).toBe('dead')
    expect(harness.rearms).toEqual(['omb.conflict'])

    expect(await runtime.retry(runId)).toBe(true)
    expect(await runtime.drain()).toMatchObject({ claimed: 1, steps: 1, completed: 1 })
    expect((await runRow(runId)).status).toBe('completed')
    // 人工重放不重置 attempts：第 2 次 attempt 完成，幂等键仍是同一个。
    expect(harness.calls.filter(call => call.job === 'omb.conflict').map(call => call.commandId)).toEqual([
      `${runId}:detect`,
      `${runId}:detect`,
    ])
    expect((await store.steps(runId)).map(record => `${record.attempt}:${record.status}`)).toEqual([
      '1:failed',
      '2:completed',
    ])
  })
})

/** 适配器实现 app 端口的编译期自检（不建连接池、不产生运行时副作用）。 */
type StoreImplementsPort = PostgresWorkflowStore extends WorkflowStore ? true : never
type TimerImplementsPort = PostgresTimerStore extends TimerStore ? true : never
const _storePortCheck: StoreImplementsPort = true
const _timerPortCheck: TimerImplementsPort = true
void _storePortCheck
void _timerPortCheck