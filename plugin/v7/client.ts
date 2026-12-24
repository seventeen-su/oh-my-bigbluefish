import { DICT, type Translate } from './client/copy.js'
import { createPanel, type ReactLike } from './client/panel.js'

const NS = 'oh-my-bigbluefish'
const SLOT = 'plugins.bundle.config'

interface ClientContextLike {
  readonly slots: {
    inject(key: string, callback: () => unknown): () => void
    register(options: Record<string, unknown>, component: unknown): unknown
  }
  readonly locale?: {
    register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(ns: string): Translate
  }
  effect(callback: () => void | (() => void), label?: string): void
}

export function applyClient(ctx: ClientContextLike, React: ReactLike): void {
  const locale = ctx.locale
  if (locale !== undefined) {
    ctx.effect(() => locale.register(NS, DICT), `${NS}: transfer dictionaries`)
  }
  const Panel = createPanel(React, locale?.bind(NS))
  ctx.effect(
    () => ctx.slots.inject(SLOT, () => ctx.slots.register({
      name: SLOT,
      key: NS,
      ...(locale === undefined ? {} : { locale: NS }),
    }, Panel)),
    `${NS}: transfer settings page`,
  )
}

declare const __OMB_CLIENT_ID__: string

interface ModuleLoader {
  load(input: {
    readonly id: string
    readonly factory: (require: (id: string) => unknown) => {
      readonly inject: readonly string[]
      readonly apply: (ctx: ClientContextLike) => void
    }
  }): void
}

const loader = (globalThis as typeof globalThis & { __ModuleLoader__?: ModuleLoader }).__ModuleLoader__
if (loader === undefined) throw new Error('oh-my-bigbluefish: window.__ModuleLoader__ is missing')
loader.load({
  id: __OMB_CLIENT_ID__,
  factory: (require: (id: string) => unknown) => ({
    inject: ['slots', 'locale'],
    apply: (ctx: ClientContextLike) => applyClient(ctx, require('react') as ReactLike),
  }),
})
