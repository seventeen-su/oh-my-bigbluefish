import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

interface LoaderRegistration {
  readonly id: string
  readonly factory: (require: (id: string) => unknown) => {
    readonly inject: readonly string[]
    readonly apply: (ctx: Record<string, unknown>) => void
  }
}

function clientArtifact(): { path: string; code: string } {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
    exports?: Record<string, string>
  }
  const pointer = manifest.exports?.['./client']
  if (typeof pointer !== 'string') throw new Error('package.json 缺少 exports["./client"]')
  const path = join(process.cwd(), pointer.replace(/^\.\//u, ''))
  return { path, code: readFileSync(path, 'utf8') }
}

describe('插件页浏览器半侧', () => {
  it('注册裸包名与 plugins.bundle.config slot，且按钮样式含 sm / reduced-motion', () => {
    const artifact = clientArtifact()
    expect(artifact.code).toContain('id: "oh-my-bigbluefish"')
    expect(artifact.code).toContain('plugins.bundle.config')
    expect(artifact.code).toContain('.omb-btn--sm')
    expect(artifact.code).toContain('prefers-reduced-motion')
    expect(artifact.code).toContain('forced-colors: active')
    expect(artifact.code).toContain('pointer: coarse')
    expect(artifact.code).toContain('/omb/transfer/events')
    expect(artifact.code).not.toMatch(/刷新|Refresh|refreshButton|setInterval\(/u)
    expect(artifact.code).not.toContain('@deepseek-ai/dsh-client-')
    expect(artifact.code).not.toContain('require("node:')
  })

  it('在 fake ModuleLoader/ctx 下完成 slot 注册', () => {
    const artifact = clientArtifact()
    let registration: LoaderRegistration | undefined
    let slotOptions: Record<string, unknown> | undefined
    const sandbox: Record<string, unknown> = {
      console,
      __ModuleLoader__: {
        load: (value: LoaderRegistration) => {
          registration = value
        },
      },
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(artifact.code, sandbox, { filename: artifact.path })
    expect(registration?.id).toBe('oh-my-bigbluefish')
    // 注册不需要加载组件或模拟渲染树。
    const plugin = registration?.factory(() => ({}))
    expect(plugin?.inject).toContain('slots')
    plugin?.apply({
      effect: (callback: () => unknown) => {
        callback()
        return () => {}
      },
      slots: {
        inject: (key: string, callback: () => unknown) => {
          expect(key).toBe('plugins.bundle.config')
          callback()
          return () => {}
        },
        register: (options: Record<string, unknown>) => {
          slotOptions = options
          return () => {}
        },
      },
      locale: {
        register: () => () => {},
        bind: () => (key: string) => key,
      },
    })
    expect(slotOptions?.name).toBe('plugins.bundle.config')
    expect(slotOptions?.key).toBe('oh-my-bigbluefish')
  })
})
