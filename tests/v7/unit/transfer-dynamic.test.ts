import { describe, expect, it, vi } from 'vitest'
import { DefaultDynamicResolver, resolveRawValue } from '../../../packages/v7/src/adapters/dynamic/index.js'
import { preparePatchWrite } from '../../../packages/v7/src/app/commands/patch.js'
import { DynamicService } from '../../../packages/v7/src/app/dynamic.js'
import type { DynamicSpec } from '../../../packages/v7/src/domain/dynamic-spec.js'
import type { Attribute, Entity, WriteEntityInput } from '../../../packages/v7/src/domain/entity.js'
import type { JsonValue } from '../../../packages/v7/src/domain/json.js'
import { deriveReferences, deriveSearchText, deriveTriggers, normalizeWrite } from '../../../packages/v7/src/domain/validation.js'
import type { DynamicContext } from '../../../packages/v7/src/ports/dynamic.js'
import type { Store } from '../../../packages/v7/src/ports/store.js'
import { normalizePortableDynamic, portableDynamicRefIds } from '../../../packages/v7/src/transfer/dynamic-format.js'
import type { PortableAttribute } from '../../../packages/v7/src/transfer/types.js'
import { FakeContext } from './dynamic/helpers.js'

const SOURCE = 'mem_00000000-0000-4000-8000-000000000001'
const OTHER = 'st_00000000-0000-4000-8000-000000000002'
const TARGET = 'mem_00000000-0000-4000-8000-000000000003'
const NOW = '2026-12-24T00:00:00.000Z'
const NO_TARGETS = new Map<string, string>()
const TARGETS = new Map([[SOURCE, TARGET], [OTHER, OTHER]])
const BASE = { name: 'imported', ordinal: 0, isRequired: false, source: 'model' }
const resolver = new DefaultDynamicResolver()

function dynamic(expr: JsonValue | undefined, attrs: Partial<PortableAttribute> = {}): PortableAttribute {
  return { ...BASE, valueKind: 'dynamic', ...(expr === undefined ? {} : { expr }), ...attrs }
}

function specOf(attribute: PortableAttribute): DynamicSpec {
  if (attribute.expr === undefined) throw new Error('expected dynamic expression')
  return attribute.expr as unknown as DynamicSpec
}

function normalize(input: WriteEntityInput): readonly Attribute[] {
  const result = normalizeWrite(input)
  if (!result.ok) throw new Error(JSON.stringify(result.errors))
  return result.value.attributes
}

function memory(attrs: WriteEntityInput['attrs']): WriteEntityInput {
  return { id: SOURCE, kind: 'memory', category: 'fact', scope: { kind: 'global' }, attrs }
}

function entityOf(attributes: readonly Attribute[]): Entity {
  return {
    id: SOURCE, kind: 'memory', revision: 3, origin: 'model', pinned: false, salience: 0.5,
    accessCount: 0, adoptionCount: 0, isCurrent: true, lifecycle: 'active', createdAt: NOW, updatedAt: NOW, attributes,
  }
}

const CACHE = {
  cachedValue: { body: SOURCE, path: '/old/source/cache.txt' },
  cachedAt: NOW,
  staleAfterMs: 4000,
  lastError: 'source observation',
}

const program = `\t// ${SOURCE}\r\nreturn ["${SOURCE}", '${SOURCE}', ctx.ref('${SOURCE}', 'body'), 'e\u0301'];\r\n`
const hostCases: [string, JsonValue][] = [
  ['code', { kind: 'code', source: program, timeoutMs: 100, entityId: SOURCE }],
  ['file', { kind: 'file', path: `notes/${SOURCE}.txt`, extract: { kind: 'regex', source: SOURCE } }],
  ['task', { kind: 'task', source: 'team', id: SOURCE, field: 'subject' }],
  ['url', { kind: 'url', url: `https://example.net/${SOURCE}`, jsonPath: '/result' }],
]

const malformedCases: [string, JsonValue | undefined][] = [
  ['缺失', undefined],
  ['JSON null', null],
  ['序列化字符串', '{"kind":"code","source":"1"}'],
  ['错误数组', [{ kind: 'ref', entityId: SOURCE }]],
  ['不认识的 kind', { kind: 'future', entityId: SOURCE, fallback: { text: SOURCE } }],
  ['歧义信封', { $dynamic: { kind: 'code', source: program }, extra: true }],
  ['重复信封', { $dynamic: { $dynamic: { kind: 'ref', entityId: SOURCE } } }],
  ['错误的模板槽位', { kind: 'template', template: SOURCE, refs: [null] }],
  ['错误的输入 kind', { kind: 'regex', source: 'a', input: { kind: 'future', entityId: SOURCE } }],
  ['错误的正则语法', { kind: 'regex', source: '(', input: { kind: 'literal', value: 'a' } }],
  ['超长的正则索引键', { kind: 'regex', source: '字'.repeat(700), input: { kind: 'literal', value: '' } }],
]

function originalOf(attribute: PortableAttribute): unknown {
  const spec = specOf(attribute)
  expect(spec.kind).toBe('migrated')
  return spec.kind === 'migrated' ? spec.original : undefined
}

describe('可移植动态值格式', () => {
  it('静态 JSON 原样返回，不将嵌套字面量误当成声明式引用', () => {
    const value = { kind: 'ref', entityId: SOURCE, child: { $dynamic: { kind: 'code', source: program } } }
    const attribute: PortableAttribute = { ...BASE, valueKind: 'static', value }
    expect(portableDynamicRefIds(attribute)).toEqual([])
    expect(normalizePortableDynamic(attribute, TARGETS)).toBe(attribute)
  })

  it('支持 expr 和 value 中的旧信封，只重绑定 ref 的 entityId', () => {
    const fallback = { entityId: SOURCE, literal: ` ${SOURCE}\r\ne\u0301 ` }
    const spec = { kind: 'ref', entityId: SOURCE, attr: 'body', fallback, extra: { entityId: OTHER } }
    const envelope = { $dynamic: spec }
    const fromStaticValue: PortableAttribute = { ...BASE, valueKind: 'static', value: envelope }
    for (const from of [dynamic(envelope), dynamic(undefined, { value: envelope }), fromStaticValue]) {
      const before = JSON.stringify(from)
      expect(portableDynamicRefIds(from)).toEqual([SOURCE])
      expect(normalizePortableDynamic(from, TARGETS)).toEqual(dynamic({ ...spec, entityId: TARGET, portable: {} }))
      expect(JSON.stringify(from)).toBe(before)
    }
  })

  it('保留模板字节与既有别名，以原 ID 明确保留被重绑定的缺省别名', async () => {
    const template = `字面 ${SOURCE}\r\n{{ ${SOURCE} }} : {{alias}}\r\ne\u0301`
    const refs: JsonValue[] = [{ entityId: SOURCE, attr: 'body', note: SOURCE }, { entityId: OTHER, attr: 'x', as: 'alias' }]
    const expr = { kind: 'template', template, entityId: SOURCE, refs, extra: { refs: [{ entityId: SOURCE }] } }
    const attribute = dynamic(expr)
    expect(portableDynamicRefIds(attribute)).toEqual([SOURCE, OTHER])
    const normalized = normalizePortableDynamic(attribute, TARGETS)
    expect(normalized.expr).toEqual({
      ...expr, portable: {}, refs: [{ entityId: TARGET, attr: 'body', note: SOURCE, as: SOURCE }, expr.refs[1]],
    })
    const context = new FakeContext({ attributes: { [TARGET]: { body: '目标' }, [OTHER]: { x: '别名' } } })
    expect(await resolver.resolve(specOf(normalized), context)).toBe(`字面 ${SOURCE}\r\n目标 : 别名\r\ne\u0301`)
  })

  it('只重绑定 regex 的 ref 输入，不改写源码、字面量或 ref 回退', async () => {
    const source = `^(${SOURCE})$`
    const literal = { kind: 'literal', value: SOURCE, entityId: SOURCE }
    const reference = { kind: 'ref', entityId: SOURCE, attr: 'body', fallback: { entityId: SOURCE } }
    const context = new FakeContext({ attributes: { [TARGET]: { body: SOURCE } } })
    const regex = { kind: 'regex', source, group: 1, flags: 'i' }
    const literalRow = dynamic({ ...regex, input: literal })
    const referenceRow = dynamic({ ...regex, input: reference })
    expect(portableDynamicRefIds(literalRow)).toEqual([])
    expect(portableDynamicRefIds(referenceRow)).toEqual([SOURCE])
    const normalizedLiteral = normalizePortableDynamic(literalRow, TARGETS)
    const normalizedReference = normalizePortableDynamic(referenceRow, TARGETS)
    expect(normalizedLiteral.expr).toEqual({ ...regex, input: literal, portable: {} })
    expect(normalizedReference.expr).toEqual({ ...regex, input: { ...reference, entityId: TARGET }, portable: {} })
    expect(await resolver.resolve(specOf(normalizedLiteral), context)).toBe(SOURCE)
    expect(await resolver.resolve(specOf(normalizedReference), context)).toBe(SOURCE)
    expect(context.attributeCalls).toEqual([{ entityId: TARGET, attr: 'body' }])
  })

  it.each(hostCases)('暂停 %s，完整保留原式、旧值与旧缓存而不求值', async (_kind, expr) => {
    const envelope = { $dynamic: expr }
    const attribute = dynamic(envelope, { ...CACHE, value: false })
    expect(portableDynamicRefIds(attribute)).toEqual([])
    const normalized = normalizePortableDynamic(attribute, TARGETS)
    expect(normalized).toEqual(dynamic({ kind: 'migrated', reason: 'host-bound', original: {
      valueKind: 'dynamic', expr: envelope, value: false, ...CACHE,
    } }))
    const context = new FakeContext()
    expect(await resolver.resolve(specOf(normalized), context)).toBeUndefined()
    const hostResolver = { resolve: vi.fn(async () => 'should not resolve') }
    expect(await resolveRawValue({ $dynamic: specOf(normalized) }, context, hostResolver)).toBeUndefined()
    expect(hostResolver.resolve).not.toHaveBeenCalled()
    expect(context.attributeCalls).toEqual([])
    expect(context.readFileCalls).toEqual([])
    expect(context.taskCalls).toEqual([])
  })

  it.each(malformedCases)('保留损坏或未知的表达式（%s）而不做猜测', (_kind, expr) => {
    const malformed = dynamic(expr, { cachedValue: null })
    expect(portableDynamicRefIds(malformed)).toEqual([])
    const normalized = normalizePortableDynamic(malformed, TARGETS)
    expect(specOf(normalized)).toMatchObject({ kind: 'migrated', reason: 'malformed' })
    expect(originalOf(normalized)).toEqual({
      valueKind: 'dynamic', ...(expr === undefined ? {} : { expr }), cachedValue: null,
    })
  })

  it('缺少快照映射时不回退到目标同 ID，保存回退并在重复导入中保持暂停', async () => {
    const fallback = { entityId: SOURCE, note: `缺失 ${SOURCE}` }
    const expr = { kind: 'ref', entityId: SOURCE, attr: 'body', fallback }
    const missing = normalizePortableDynamic(dynamic(expr, CACHE), NO_TARGETS)
    expect(specOf(missing)).toMatchObject({ kind: 'migrated', reason: 'missing-reference', missingReferenceIds: [SOURCE] })
    expect(originalOf(missing)).toEqual({ valueKind: 'dynamic', expr, ...CACHE })
    expect(portableDynamicRefIds(missing)).toEqual([])
    expect(normalizePortableDynamic(missing, TARGETS)).toBe(missing)
    const context = new FakeContext({ attributes: { [SOURCE]: { body: '不可读取的同 ID 目标' } } })
    expect(await resolver.resolve(specOf(missing), context)).toBeUndefined()
    expect(context.attributeCalls).toEqual([])
  })

  it('旧结果只作溯源，纯表达式在新环境取本地值', async () => {
    const expr = { kind: 'ref', entityId: SOURCE, attr: 'body' }
    const normalized = normalizePortableDynamic(dynamic(expr, CACHE), TARGETS)
    expect(normalized).toEqual(dynamic({ ...expr, entityId: TARGET, portable: { detached: [CACHE] } }))
    const context = new FakeContext({ attributes: { [TARGET]: { body: '现值' } } })
    expect(await resolver.resolve(specOf(normalized), context)).toBe('现值')
    const identities = new Map([[TARGET, TARGET]])
    expect(normalizePortableDynamic(normalized, identities)).toBe(normalized)
    const reexported = { ...normalized, cachedValue: '新主机缓存', cachedAt: NOW }
    expect(normalizePortableDynamic(reexported, identities)).toEqual(dynamic({
      ...expr, entityId: TARGET, portable: { detached: [CACHE, { cachedValue: '新主机缓存', cachedAt: NOW }] },
    }))
  })

  it('导入的纯表达式不沿原有引用链触发宿主能力', async () => {
    const expr = { kind: 'ref', entityId: SOURCE, attr: 'body', fallback: '回退' }
    const attribute = normalizePortableDynamic(dynamic(expr), TARGETS)
    const run = vi.fn(async () => ({ value: 'host-bound', durationMs: 0 }))
    const bounded = new DefaultDynamicResolver({ sandbox: { run } })
    const context = new FakeContext({ attributes: {
      [TARGET]: { body: { $dynamic: { kind: 'ref', entityId: OTHER, attr: 'result' } } },
      [OTHER]: { result: { $dynamic: { kind: 'code', source: 'return 1' } } },
    } })
    expect(await bounded.resolve(specOf(attribute), context)).toBe('回退')
    expect(context.attributeCalls).toEqual([{ entityId: TARGET, attr: 'body' }, { entityId: OTHER, attr: 'result' }])
    expect(run).not.toHaveBeenCalled()
  })

  it('暂停 spec 不派生引用、触发键或检索文字，正常补丁可显式重绑', () => {
    const suspended = normalizePortableDynamic(dynamic({ kind: 'code', source: program }, CACHE), TARGETS)
    const spec = specOf(suspended)
    const persisted = entityOf(normalize(memory({ imported: { $dynamic: spec } })))
    const plainPatch = preparePatchWrite(persisted, { id: SOURCE, expectedRevision: 3, attrs: { body: '新正文' } })
    const attributes = normalize(plainPatch)
    expect(attributes.find(item => item.name === 'imported')?.value).toEqual({ kind: 'dynamic', spec })
    expect(deriveReferences(attributes)).toEqual([])
    expect(deriveTriggers(attributes)).toEqual([])
    expect(deriveSearchText(attributes)).not.toContain(SOURCE)
    expect(deriveSearchText(attributes)).not.toContain(CACHE.cachedValue.path)
    const ref = { kind: 'ref', entityId: TARGET, attr: 'body' } as const
    const rebind = preparePatchWrite(persisted, { id: SOURCE, expectedRevision: 3, attrs: { imported: { $dynamic: ref } } })
    const rebound = normalize(rebind)
    expect(rebound.find(item => item.name === 'imported')?.value).toEqual({ kind: 'dynamic', spec: ref })
    expect(deriveReferences(rebound)).toMatchObject([{ sourceAttrName: 'imported', targetEntityId: TARGET, targetAttrName: 'body' }])
  })

  it('刷新不消耗暂停属性的预算，并从解析上下文移除来源缓存', async () => {
    const inert = specOf(normalizePortableDynamic(dynamic({ kind: 'file', path: 'notes.txt' }, CACHE), TARGETS))
    const active = specOf(normalizePortableDynamic(dynamic({ kind: 'template', template: '当前值' }, CACHE), TARGETS))
    const entity = entityOf(normalize(memory({ aSuspended: { $dynamic: inert }, bActive: { $dynamic: active } })))
    const store = {
      get: vi.fn(async () => entity),
      dependencyMarks: vi.fn(async () => []),
      setAttributeCache: vi.fn(async () => {}),
      clearDependencyMarks: vi.fn(async () => {}),
    }
    const resolve = vi.fn(async (_spec: DynamicSpec, context: DynamicContext) => {
      expect(context.attrs?.['aSuspended']).toBeUndefined()
      expect(context.attrs?.['bActive']).toEqual({ $dynamic: { kind: 'template', template: '当前值', portable: {} } })
      const target = await context.getAttribute(SOURCE)
      expect(target).not.toHaveProperty('aSuspended')
      expect(target).toHaveProperty('bActive.$dynamic.portable', {})
      return '当前值'
    })
    const service = new DynamicService({ store: store as unknown as Store, resolver: { resolve }, clock: { now: () => new Date(NOW), iso: () => NOW } })
    await service.refreshEntity(entity, { force: true, max: 1 })
    expect(resolve).toHaveBeenCalledExactlyOnceWith(active, expect.any(Object))
    expect(store.setAttributeCache).toHaveBeenCalledExactlyOnceWith(SOURCE, 'bActive', expect.any(Number), '当前值', NOW, undefined, { revision: entity.revision })
  })
})
