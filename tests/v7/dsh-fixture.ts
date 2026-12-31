import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 仅从显式指定的安装装配独立宿主，不加载用户配置或会话持久化后端。 */
export function dshFixture(location: string) {
  const install = createRequire(resolve(location, 'package.json'))
  const base = '@deepseek-ai/dsh-base'
  let cli = install
  try { install.resolve(base) } catch {
    cli = createRequire(install.resolve('@deepseek-ai/dsh/package.json'))
  }
  const bundle = createRequire(cli.resolve(base))
  const entry = (name: string): string => {
    // 工作区由 Web 应用提供，非扁平安装时 CLI 和基础包都不能直接解析它。
    if (name === '@deepseek-ai/dsh-workspace') {
      return createRequire(cli.resolve('@deepseek-ai/dsh-web-app')).resolve(name)
    }
    try { return bundle.resolve(name) } catch { return cli.resolve(name) }
  }
  const load = (name: string): Promise<unknown> => import(pathToFileURL(entry(name)).href)
  const core = async (name: string): Promise<unknown> => (await load(`@deepseek-ai/dsh-${name}`) as { default?: unknown }).default
  const mountTools = async (host: { plugin(plugin: unknown): PromiseLike<unknown> }): Promise<void> => {
    // 会话协议独立后，SessionStore 和 SessionData 是两个服务。未挂存储后端时事件只在内存中。
    const session = await core('session')
    if (session !== undefined) await host.plugin(session)
    else {
      await host.plugin(await core('session-store'))
      await host.plugin(await core('session-data-persisted'))
    }
    await host.plugin(await core('session-projection'))
    await host.plugin(await core('system-prompt'))
    await host.plugin(await core('tools'))
    let native: string
    try { native = entry('@deepseek-ai/dsh-tool-registry-native') } catch {
      native = entry('@deepseek-ai/dsh-tool-executor-native')
    }
    await host.plugin(await import(pathToFileURL(native).href))
  }
  return { load, core, mountTools }
}
