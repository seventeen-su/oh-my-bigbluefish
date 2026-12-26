import { describe, expect, it } from 'vitest'
import { DefaultDynamicResolver } from '../../../../packages/v7/src/adapters/dynamic/index.js'
import { FakeContext, expectOmbError } from './helpers.js'

const resolver = new DefaultDynamicResolver()

describe('regex 动态值', () => {
  it('给定 literal 输入则返回首个匹配（默认 group 0）', async () => {
    const context = new FakeContext()
    const value = await resolver.resolve(
      { kind: 'regex', source: '\\d+', input: { kind: 'literal', value: 'abc123def' } },
      context,
    )
    expect(value).toBe('123')
  })

  it('给定 group 则返回指定捕获组', async () => {
    const context = new FakeContext()
    const value = await resolver.resolve(
      {
        kind: 'regex',
        source: '^(\\w+)-(\\d+)$',
        input: { kind: 'literal', value: 'build-42' },
        group: 2,
      },
      context,
    )
    expect(value).toBe('42')
  })

  it('给定 ref 输入则先解析引用再做匹配', async () => {
    const context = new FakeContext({ attributes: { mem_a: { version: 'v7' } } })
    const value = await resolver.resolve(
      {
        kind: 'regex',
        source: '^v(\\d+)$',
        input: { kind: 'ref', entityId: 'mem_a', attr: 'version' },
        group: 1,
      },
      context,
    )
    expect(value).toBe('7')
  })

  it('给定 ref 输入是数字则按 JSON 文本匹配', async () => {
    const context = new FakeContext({ attributes: { mem_a: { n: 2026 } } })
    const value = await resolver.resolve(
      { kind: 'regex', source: '20\\d\\d', input: { kind: 'ref', entityId: 'mem_a', attr: 'n' } },
      context,
    )
    expect(value).toBe('2026')
  })

  it('给定输入不匹配则返回 undefined', async () => {
    const context = new FakeContext()
    const value = await resolver.resolve(
      { kind: 'regex', source: '^\\d+$', input: { kind: 'literal', value: 'abc' } },
      context,
    )
    expect(value).toBeUndefined()
  })

  it('给定 ref 缺失则返回 undefined 且不匹配', async () => {
    const context = new FakeContext()
    const value = await resolver.resolve(
      { kind: 'regex', source: '.+', input: { kind: 'ref', entityId: 'mem_a', attr: 'missing' } },
      context,
    )
    expect(value).toBeUndefined()
  })

  it('给定捕获组越界则返回 undefined', async () => {
    const context = new FakeContext()
    const value = await resolver.resolve(
      { kind: 'regex', source: 'a(b)', input: { kind: 'literal', value: 'ab' }, group: 5 },
      context,
    )
    expect(value).toBeUndefined()
  })

  it('给定非法正则则报 invalid-input', async () => {
    const context = new FakeContext()
    await expectOmbError(
      resolver.resolve({ kind: 'regex', source: '(', input: { kind: 'literal', value: 'x' } }, context),
      'invalid-input',
      /正则非法/,
    )
  })
})

it('本地正则和文件提取都通过限时沙箱，不在宿主执行匹配', async () => {
  const calls: number[] = []
  const limited = new DefaultDynamicResolver({
    sandbox: { run: async (_program, _input, options) => {
      calls.push(options?.timeoutMs ?? 0)
      return { value: '由沙箱提取', durationMs: 1 }
    } },
    realpath: async path => path,
    statFile: async () => ({ size: 1, isFile: () => true, isSymbolicLink: () => false }),
  })
  const ctx = new FakeContext({ projectRoot: process.cwd() })
  ctx.readFile = async () => 'x'
  const pattern = { kind: 'regex', source: 'x' } as const
  expect(await limited.resolve({ ...pattern, input: { kind: 'literal', value: 'x' } }, ctx)).toBe('由沙箱提取')
  expect(await limited.resolve({ kind: 'file', path: 'note', extract: pattern }, ctx)).toBe('由沙箱提取')
  expect(calls).toEqual([50, 50])
})

it('同一求值复用引用，超出 UTF-8 预算的重复模板在拼接前拒绝', async () => {
  const ctx = new FakeContext({ attributes: { mem_a: { note: '字'.repeat(50000) } } })
  const refs = ['a', 'b'].map(as => ({ entityId: 'mem_a', attr: 'note', as }))
  await expectOmbError(resolver.resolve({ kind: 'template', template: '{{a}}{{b}}', refs }, ctx), 'invalid-input', /模板结果/)
  expect(ctx.attributeCalls).toHaveLength(1)
})
