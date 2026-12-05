import { describe, expect, it } from 'vitest'
import { acquireOmbRuntime } from '../../../plugin/v7/instance.js'
import { parseConfig } from '../../../plugin/v7/config.js'

function config() {
  return parseConfig({
    databaseUrl: 'postgres://omb_runtime:secret@127.0.0.1:5432/omb_v7_test',
    jobs: false,
    autoMigrate: false,
  }).config
}

describe('OMB runtime leases', () => {
  it('同一 ctx 与配置的重复 apply 复用 runtime，最后一个 lease 才收尾', async () => {
    const ctx = {}
    let created = 0
    let disposed = 0
    const create = (): (() => Promise<void>) => {
      created += 1
      return async () => { disposed += 1 }
    }
    const first = acquireOmbRuntime(ctx, config(), create)
    const second = acquireOmbRuntime(ctx, config(), create)
    expect(created).toBe(1)

    await first.dispose()
    expect(disposed).toBe(0)
    await second.dispose()
    expect(disposed).toBe(1)
  })

  it('配置变化创建新 runtime；旧 lease 收尾不影响新实例', async () => {
    const ctx = {}
    let created = 0
    let disposed = 0
    const create = (): (() => Promise<void>) => {
      created += 1
      return async () => { disposed += 1 }
    }
    const first = acquireOmbRuntime(ctx, config(), create)
    const changed = { ...config(), databaseUrl: 'postgres://omb_runtime:other@127.0.0.1:5432/omb_v7_test' }
    const second = acquireOmbRuntime(ctx, changed, create)
    expect(created).toBe(2)

    await first.dispose()
    expect(disposed).toBe(1)
    await second.dispose()
    expect(disposed).toBe(2)
  })

  it('不同 ctx 不共享 runtime', async () => {
    let created = 0
    const create = (): (() => Promise<void>) => {
      created += 1
      return async () => {}
    }
    acquireOmbRuntime({}, config(), create)
    acquireOmbRuntime({}, config(), create)
    expect(created).toBe(2)
  })
})
