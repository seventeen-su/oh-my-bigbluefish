import { describe, expect, it } from 'vitest'
import { createDeadline, runWithinDeadline } from '../../../../packages/v7/src/retrieval/deadline.js'

describe('召回 deadline 原语', () => {
  it('给定预算已用尽当执行则步骤不启动', async () => {
    const deadline = createDeadline(0)
    let started = false

    const outcome = await runWithinDeadline(deadline, '摘要读取', async () => {
      started = true
      return 1
    })

    expect(outcome.status).toBe('deadline')
    expect(outcome.status === 'deadline' ? outcome.message : '').toContain('未启动')
    expect(started).toBe(false)
  })

  it('给定步骤永不返回当预算过期则返回 deadline 而不是挂起', async () => {
    const deadline = createDeadline(30)

    const outcome = await runWithinDeadline(deadline, '写入', async () => new Promise<never>(() => {}))

    expect(outcome.status).toBe('deadline')
    expect(outcome.status === 'deadline' ? outcome.message : '').toContain('写入')
    expect(outcome.status === 'deadline' ? outcome.message : '').toContain('超出剩余预算')
  })

  it('给定步骤在预算内完成当执行则返回原值并把可用预算传给适配器', async () => {
    const deadline = createDeadline(150)
    let received: number | undefined

    const outcome = await runWithinDeadline(deadline, '摘要读取', async timeoutMs => {
      received = timeoutMs
      return 'ok'
    })

    expect(outcome).toMatchObject({ status: 'ok', value: 'ok' })
    expect(received ?? 0).toBeGreaterThan(0)
    expect(received ?? 0).toBeLessThanOrEqual(150)
  })

  it('给定步骤抛错当执行则错误原样上抛，不伪装成 deadline', async () => {
    const deadline = createDeadline(150)

    await expect(runWithinDeadline(deadline, '摘要读取', async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
  })
})
