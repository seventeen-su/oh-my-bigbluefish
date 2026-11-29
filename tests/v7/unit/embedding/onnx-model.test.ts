import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OmbFailure } from '../../../../packages/v7/src/domain/errors.js'
import { OnnxEmbedder, resolveModelDir } from '../../../../packages/v7/src/adapters/embedding/onnx.js'

function norm(vector: readonly number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index++) {
    dot += (a[index] ?? 0) * (b[index] ?? 0)
    normA += (a[index] ?? 0) ** 2
    normB += (b[index] ?? 0) ** 2
  }
  return dot / Math.sqrt(normA * normB)
}

/**
 * BGE 权重随包分发（models/ 被 package.json files 包含，不依赖下载脚本）。
 * 缺权重分支不能靠“仓库里恰好没有权重”才执行：用显式 modelDir 指向不存在的目录，
 * 每次运行都真测 unavailable 路径；有真实权重时再补一条真实前向。
 */
const missingDir = join(tmpdir(), `omb-no-model-${process.pid}-${Date.now()}`)
const missingResolution = resolveModelDir({ modelDir: missingDir })
const realResolution = resolveModelDir({ moduleUrl: import.meta.url })

describe('OnnxEmbedder（模型缺失）', () => {
  it('给定模型目录不存在当探测则 available=false 且 embed 抛 unsupported，原因可复现', async () => {
    const embedder = new OnnxEmbedder({ modelDir: missingDir })
    await expect(embedder.available()).resolves.toBe(false)
    const reason = embedder.unavailableReason()
    expect(reason).toMatch(/未找到模型|权重目录不存在|缺少/)
    const failure = await embedder.embed(['x']).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(OmbFailure)
    if (failure instanceof OmbFailure) {
      expect(failure.error.code).toBe('unsupported')
      expect(String((failure.error.details as { reason?: string }).reason)).toMatch(/模型|权重目录不存在/)
    }
    // 同一显式 modelDir 下解析器与嵌入器的原因必须一致；不能拿测试文件位置与
    // 嵌入器自身位置各算一次候选列表再比较，否则缺权重时必然路径不同。
    if (missingResolution.ok) throw new Error('显式缺失目录不应解析成功')
    expect(missingResolution.reason).toBe(reason)
  })
})

if (realResolution.ok) {
  describe('OnnxEmbedder（本机 BGE-small-zh-v1.5 权重）', () => {
    it('给定真实模型当嵌入则产出 512 维单位向量，且同文本与批组合无关', async () => {
      const embedder = new OnnxEmbedder()
      const available = await embedder.available()
      expect(available, `模型不可用原因：${embedder.unavailableReason() ?? '未知'}`).toBe(true)

      const weather = '今天天气很好'
      const weather2 = '今天的天气真不错'
      const database = 'PostgreSQL 单库事务与 pgvector 向量检索'
      const vectors = await embedder.embed([weather, weather2, database])
      expect(vectors).toHaveLength(3)
      for (const vector of vectors) {
        expect(vector).toHaveLength(512)
        expect(vector.every(value => Number.isFinite(value))).toBe(true)
        expect(vector.some(value => value !== 0)).toBe(true)
        expect(norm(vector)).toBeCloseTo(1, 5)
      }

      // 同一文本单独嵌入 vs 与其它文本同批嵌入必须逐位相同（量化模型对批内邻居敏感，已改为逐条前向）。
      const single = (await embedder.embed([weather]))[0] ?? []
      expect(single).toEqual(vectors[0])

      // 语义门控：同义句明显比跨领域句更近（实测 0.89 vs 0.16），证明不是伪向量。
      const related = cosine(vectors[0] ?? [], vectors[1] ?? [])
      const unrelated = cosine(vectors[0] ?? [], vectors[2] ?? [])
      expect(related).toBeGreaterThan(0.6)
      expect(unrelated).toBeLessThan(0.5)
      expect(related).toBeGreaterThan(unrelated)

      await expect(embedder.embed([])).resolves.toEqual([])
      await embedder.close()
      await expect(embedder.available()).resolves.toBe(false)
      expect(embedder.unavailableReason()).toMatch(/已关闭/)
    })
  })
}

/** 权重与 files 清单一致性：24MB 权重确实随包分发，不是只存在于本机。 */
describe('BGE 权重分发声明', () => {
  it('package.json files 包含 models/，且忽略规则没有误删它', () => {
    const root = new URL('../../../../', import.meta.url)
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { files?: string[] }
    expect(pkg.files).toContain('models')
    const ignored = readFileSync(new URL('.gitignore', root), 'utf8')
    expect(ignored).not.toMatch(/^models\/?$/m)
  })
})
