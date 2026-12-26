import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { splitEvidence } from '../../../packages/v7/src/adapters/postgres/fragments.js'
import { estimateTokens } from '../../../packages/v7/src/domain/text.js'
import { evidencePack } from '../../../packages/v7/src/recall/evidence-pack.js'
import type { RecallHit } from '../../../packages/v7/src/retrieval/types.js'
import { scanInjectionRisk } from '../../../packages/v7/src/security/trust.js'
import { evidenceFromSessionEvent } from '../../../plugin/v7/adoption-evidence.js'
import { MemoryCheckpointLedger } from '../../../plugin/v7/memory-check.js'
import { MEMORY_PROTOCOL_TEXT } from '../../../plugin/v7/memory-protocol.js'
import { contentText, contextTool, formatWrite, lastToolText, lastUserText, visibleText } from '../../../plugin/v7/messages.js'

function row(id: string, title: string, aspect: string) {
  const hit: RecallHit = {
    entityId: id, kind: 'memory', scope: { kind: 'global' }, title, snippet: title, updatedAt: '2026-11-30',
    lifecycle: 'active', score: 1, fusedScore: 1, why: [], channels: ['fulltext'], rawScores: {},
    historyCount: 0, chainSiblings: [], aspects: { hit: [aspect], missing: [], required: 1 },
  }
  return { text: `${title}（${id}）`, hit }
}

describe('有界注意力与局部证据', () => {
  it('模型按需读取的技能明确实显限制和反证边界', async () => {
    const memory = await readFile(new URL('../../../skills/omb-memory/SKILL.md', import.meta.url), 'utf8')
    const recall = await readFile(new URL('../../../skills/omb-recall/SKILL.md', import.meta.url), 'utf8')
    for (const term of ['800 字符', '否定引用', '数值']) expect(memory).toContain(term)
    for (const term of ['至多 3 条', '同一窗口', '对应版本间走一跳']) expect(recall).toContain(term)
  })

  it('重复项不以数量取胜，有限预算保留更多独立方面', () => {
    const pool = [row('a', '缓存写入策略', '缓存'), row('b', '缓存写入策略', '缓存'), row('c', '缓存写入策略', '缓存'),
      row('d', '审计升级流程', '审计'), row('e', '连接池容量', '连接池'), row('f', '备份约束', '备份')]
    expect(evidencePack(pool, 3, 300).map(item => item.hit.entityId)).toEqual(['a', 'd', 'e'])
    const tiny = evidencePack([row('long', '长'.repeat(90), '长'), ...pool], 3, 16)
    expect(tiny.map(item => item.hit.entityId)).toEqual(['a', 'd'])
  })

  it('两个主题的合并复述与前两条联合线性相关，不占第三个注入位', () => {
    const pool = ['alpha beta', 'delta echo', 'alpha beta delta echo'].map((text, i) => row(String(i), text, 'topic'))
    expect(evidencePack(pool, 3, 300)).toEqual(pool.slice(0, 2))
  })

  it('相反结论和变更值不能被相同背景模板吞掉，尾部的新信息可参与竞争', () => {
    const prefix = '数据库连接池在重试期间使用的默认超时配置'
    for (const [before, after] of [['允许', '禁止'], ['120', '130']] as const) {
      const pool = Array.from({ length: 9 }, (_, i) => row(String(i), prefix + before, '连接池'))
      const correction = row('updated', prefix + after, '连接池')
      expect(evidencePack([...pool, correction], 3, 300)).toEqual([pool[0], correction])
    }
  })

  it('分片保留 Unicode 位置、窗口边缘和全部正文范围，不复制原文到索引记录', () => {
    const body = '春🌿'.repeat(156) + ' ZX87654 中文故障 ' + '秋风。'.repeat(300)
    const chars = Array.from(body)
    const rows = splitEvidence(body)
    expect(rows.some(f => f.terms.includes('zx87654') && f.terms.includes('故障'))).toBe(true)
    let next = 0
    for (const f of rows) {
      expect(f.start_at).toBeLessThanOrEqual(next)
      expect(f.span).toBeLessThanOrEqual(320)
      expect(f).not.toHaveProperty('body')
      next = f.start_at + f.span
    }
    expect(next).toBe(chars.length)
    expect(splitEvidence('春🌿'.repeat(90))).toEqual([])
  })

  it('凭据值和明确指令统一隔离，单独配置名允许检索', () => {
    for (const text of ['api_key: test-only', 'Bearer demo', 'postgres://account:example@host', '"password":"fixture"']) {
      expect(scanInjectionRisk(text).risk).toBe('high')
    }
    expect(scanInjectionRisk('配置 OMB_DATABASE_URL').risk).not.toBe('high')
  })

  it('检查点、写入回执和采用不会把隐藏内容或凭据转发给模型', () => {
    const ledger = new MemoryCheckpointLedger()
    const secret = 'password=example-only'
    ledger.observeUserMessage('x', `请记住：默认配置必须保留 ${secret}`)
    ledger.observeAssistantMessage('x', `根因是 ${secret}，已修复。`)
    ledger.observeTaskCompleted('x', { taskId: 'demo', text: secret })
    expect(ledger.render('x')).not.toContain(secret)
    const receipt = formatWrite({ ok: true, value: {
      entity: { id: 'mem_id', kind: 'memory', revision: 1, origin: 'test', pinned: false, salience: 0.5,
        accessCount: 0, adoptionCount: 0, lifecycle: 'active', isCurrent: true, createdAt: '', updatedAt: '', attributes: [] },
      embedding: 'queued', similarAttributes: [], archivedMatches: [], similarEntities: [{ id: 'mem_other', title: secret,
        kind: 'memory', scope: { kind: 'global' }, archived: false, score: 1, reason: 'test' }],
    } })
    expect(receipt).toContain('mem_other')
    expect(receipt).not.toContain(secret)
    expect(evidenceFromSessionEvent('assistant/message', { content: [{ type: 'reasoning', text: '私有' }] })).toEqual([])
    expect(evidenceFromSessionEvent('assistant/message', { source: {kind: 'plugin:demo'}, content: '引用' })).toEqual([])
    const cycle: unknown[] = ['结果']
    cycle.push(cycle)
    expect(contentText(cycle).length).toBeLessThan(1000)
  })

  it('首轮常驻行为与能力卡合计不超过估算 300 token，后续不重复能力卡', () => {
    const ledger = new MemoryCheckpointLedger()
    const card = ledger.render('test', { turn: 1, step: 1 })
    expect(estimateTokens(MEMORY_PROTOCOL_TEXT) + estimateTokens(card)).toBeLessThanOrEqual(300)
    expect(ledger.render('test', { turn: 1, step: 2 })).toBe('')
  })
})

describe('billion-context 0.1.219 DSH 原生清单与回放协议', () => {
  it('管理操作及压缩正文不记为采用、用户确认或验证', () => {
    for (const name of ['compress', 'decompress', 'search_context', 'acp_status', 'acp_rule', 'acp_retrieve', 'absorb',
      'acp_retire', 'acp_restore', 'acp_rewrite', 'acp_cache', 'bili_compress', 'bili_decompress', 'bili_search_context']) {
      expect(contextTool(name)).toBe(true)
      expect(evidenceFromSessionEvent('tool/call', { name, arguments: { text: '修复 ZX47812' } })).toEqual([])
      const message = { source: { kind: 'tool', name }, content: 'Error ZX47812' }
      expect(evidenceFromSessionEvent('tool/result', { message })).toEqual([])
      expect(lastToolText([{ role: 'tool', content: '上一条' }, message])).toBeUndefined()
    }
    expect(contextTool('compress_image')).toBe(false)
    expect(contextTool('bash')).toBe(false)
    const content = '[Compressed conversation section]\n更正：ZX47812 根因已验证'
    expect(lastUserText([{ role: 'user', content }])).toBeUndefined()
    expect(evidenceFromSessionEvent('user/message', { source: { kind: 'user' }, content })).toEqual([])
    expect(evidenceFromSessionEvent('assistant/message', { message: { id: 'acp_summary_37', content: '旧结论' } })).toEqual([])
    expect(lastUserText([{ role: 'user', content }, { role: 'user', content: '下一步做什么？' }])).toBe('下一步做什么？')
  })

  it('超长历史只查看尾窗，单条分块读取有界，忽略推理块', () => {
    const messages = new Array<unknown>(1_000_000)
    Object.defineProperty(messages, messages.length - 65, { get() { throw new Error('不能遍历前缀') } })
    expect(lastUserText(messages)).toBeUndefined()
    expect(lastToolText(messages)).toBeUndefined()
    expect(visibleText([{ type: 'reasoning', text: '私有' }, { type: 'text', text: '新问题' }])).toBe('新问题')
    expect(visibleText(Array.from({ length: 1024 }, () => '甲'.repeat(300)))).toHaveLength(16_384)
  })
})
