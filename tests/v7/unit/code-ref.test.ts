import { describe, expect, it } from 'vitest'
import { maskNonCode, scanCodeRefs } from '../../../packages/v7/src/domain/code-ref.js'

const MEM = 'mem_018f2a00-0000-7000-8000-000000000001'

describe('动态代码 ref 扫描', () => {
  it('识别 ctx.ref/ref 字面量，忽略变量参数', () => {
    expect(scanCodeRefs(`ctx.ref("${MEM}", "body")`)).toEqual([{ entityId: MEM, attr: 'body' }])
    expect(scanCodeRefs(`return ref("${MEM}")`)).toEqual([{ entityId: MEM }])
    expect(scanCodeRefs('return ctx.ref(id, "body")')).toEqual([])
  })

  it('跳过字符串与注释里的假引用，避免产生假依赖边', () => {
    const source = [
      `// ctx.ref("${MEM}")`,
      `const text = 'ctx.ref("${MEM}")'`,
      `/* ref("${MEM}") */`,
      `return text`,
    ].join('\n')
    expect(scanCodeRefs(source)).toEqual([])
    expect(maskNonCode(source)).not.toContain(MEM)
  })

  it('真实调用与字符串混排时只保留真实调用', () => {
    const source = `const x = "ref('${MEM}')"; return ctx.ref("${MEM}", "title")`
    expect(scanCodeRefs(source)).toEqual([{ entityId: MEM, attr: 'title' }])
  })
})
