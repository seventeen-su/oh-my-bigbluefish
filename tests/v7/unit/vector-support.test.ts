import { describe, expect, it } from 'vitest'
import {
  PGVECTOR_MIN_VERSION,
  describePgvector,
  parsePgvectorVersion,
  probePgvector,
  supportsIterativeScan,
} from '../../../packages/v7/src/adapters/postgres/vector-support.js'

describe('pgvector 版本能力', () => {
  it('解析 0.8 / 0.8.0 / 0.10.2，非法版本返回 undefined', () => {
    expect(parsePgvectorVersion('0.8.0')).toEqual([0, 8, 0])
    expect(parsePgvectorVersion('0.8')).toEqual([0, 8, 0])
    expect(parsePgvectorVersion('0.10.2')).toEqual([0, 10, 2])
    expect(parsePgvectorVersion('0.10.2-beta')).toEqual([0, 10, 2])
    expect(parsePgvectorVersion('not-a-version')).toBeUndefined()
    expect(parsePgvectorVersion(undefined)).toBeUndefined()
  })

  it('0.8 是迭代扫描下限；0.7/缺失降级，1.x 支持', () => {
    expect(PGVECTOR_MIN_VERSION).toBe('0.8.0')
    expect(supportsIterativeScan('0.7.4')).toBe(false)
    expect(supportsIterativeScan('0.8.0')).toBe(true)
    expect(supportsIterativeScan('1.0.0')).toBe(true)
    expect(supportsIterativeScan(undefined)).toBe(false)
  })

  it('低版本/缺失给出可读降级原因，不静默', () => {
    expect(describePgvector('0.6.0')).toMatchObject({
      version: '0.6.0',
      iterativeScan: false,
    })
    expect(describePgvector('0.6.0').reason).toContain('exact scan')
    expect(describePgvector(undefined).reason).toContain('未安装')
    expect(describePgvector('0.8.0')).toEqual({ version: '0.8.0', iterativeScan: true })
  })

  it('探测扩展版本；未安装时明确返回缺失', async () => {
    await expect(probePgvector({
      query: async () => ({ rows: [{ extversion: '0.8.0' }] }),
    })).resolves.toEqual({ version: '0.8.0', iterativeScan: true })
    await expect(probePgvector({
      query: async () => ({ rows: [] }),
    })).resolves.toMatchObject({ iterativeScan: false })
  })
})
