import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HostContextLike } from '../../../packages/v7/src/adapters/dsh/host.js'
import { readDshWorkspaceInventory, watchDshMigrationEvents } from '../../../plugin/v7/dsh-compat.js'
import { dshFixture } from '../dsh-fixture.js'

const installs = (process.env.OMB_DSH_TEST_INSTALL_DIRS ?? '').split(delimiter).filter(Boolean)

interface WorkspaceHost extends HostContextLike {
  plugin(plugin: unknown, config?: object): PromiseLike<unknown>
  provide(name: string, service: unknown): void
  readonly fiber: { dispose(): Promise<void> }
  readonly workspaceRegistry: {
    create(path: string, title: string): Promise<{ id: string; defaultEnvironmentId?: string }>
    delete(id: string): Promise<boolean>
    environments?: {
      setResources(id: string, resources: { kind: 'dir'; path: string }[]): Promise<unknown>
    }
  }
}

describe('DSH 真实工作区注册表', () => {
  if (installs.length === 0) it.skip('显式指定 DSH 安装后执行隔离工作区测试', () => {})
  for (const location of installs) {
    it(`读取工作区并跟随默认环境的主目录变更 (${basename(location)})`, async () => {
      const { load, core } = dshFixture(location)
      const { Context } = await load('@deepseek-ai/cordis') as { Context: new () => WorkspaceHost }
      const root = await realpath(await mkdtemp(join(tmpdir(), 'omb-workspace-')))
      const host = new Context()
      onTestFinished(async () => {
        try { await host.fiber.dispose() } finally { await rm(root, { recursive: true }) }
      })
      host.provide('sessionPersistence', { list: async () => [] })
      await host.plugin(await core('storage'))
      await host.plugin(await load('@deepseek-ai/dsh-storage-json'), { root: join(root, 'data') })
      await host.plugin(await load('@deepseek-ai/dsh-storage-domain'), { backend: 'json' })
      await host.plugin(await core('workspace'))

      const registry = host.workspaceRegistry
      const first = join(root, 'first')
      await mkdir(first)
      const { id, defaultEnvironmentId } = await registry.create(first, 'Fixture')
      expect(readDshWorkspaceInventory(host)).toEqual([{ id, path: first, title: 'Fixture' }])
      if (defaultEnvironmentId !== undefined) {
        const second = join(root, 'second')
        await mkdir(second)
        const workspaceChanged = vi.fn()
        const off = watchDshMigrationEvents(host, { workspaceChanged })
        await registry.environments?.setResources(defaultEnvironmentId, [
          { kind: 'dir', path: second }, { kind: 'dir', path: first },
        ])
        off()
        expect(workspaceChanged).toHaveBeenCalled()
        expect(readDshWorkspaceInventory(host)).toEqual([{ id, path: second, title: 'Fixture' }])
      }
      await registry.delete(id)
      expect(readDshWorkspaceInventory(host)).toEqual([])
    })
  }
})
