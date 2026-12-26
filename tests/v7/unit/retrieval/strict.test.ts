import { describe, expect, it } from 'vitest'
import type { StrictRecallConfig } from '../../../../packages/v7/src/retrieval/config.js'
import { DEFAULT_RETRIEVAL_CONFIG } from '../../../../packages/v7/src/retrieval/config.js'
import {
  assessAspects,
  extractRecallFacets,
  facetLabel,
  projectNameAliases,
  requiredFacetHits,
} from '../../../../packages/v7/src/retrieval/strict.js'

const CONFIG: StrictRecallConfig = DEFAULT_RETRIEVAL_CONFIG.strictRecall
const PROJECT = 'D:/Program/xxx'

function extract(intent: string, projectKey: string | undefined = PROJECT) {
  return extractRecallFacets({
    focus: { intent },
    query: intent,
    ...(projectKey === undefined ? {} : { projectKey }),
    config: CONFIG,
  })
}

describe('严格召回切面提取', () => {
  it('给定只有项目名当提取切面则没有切面且项目名被识别并剔除', () => {
    const result = extract('xxx 项目')

    expect(result.facets).toEqual([])
    expect(result.projectTokens).toContain('xxx')
    // 「项目」是泛词，不能因为出现在查询里就成为切面。
    expect(result.dropped).toContain('项目')
  })

  it('项目根、稳定项目身份和引号包裹的项目名均不能成为锚点', () => {
    const input = { config: CONFIG, projectKey: 'git-remote:example.com/acme/fish', projectRoot: '/work/acme/fish' }
    for (const query of ['`fish`', '“Fish”', '/work/acme/fish', input.projectKey]) {
      expect(extractRecallFacets({ ...input, query }).facets).toEqual([])
    }
    const file = extractRecallFacets({ ...input, query: '/work/acme/fish/src/reader.ts' })
    expect(file.facets.some(item => item.kind === 'path' && item.text.endsWith('src/reader.ts'))).toBe(true)
  })

  it('给定项目名加"其它工作"这类泛词当提取切面则没有切面', () => {
    expect(extract('xxx 项目其它工作怎么样了').facets).toEqual([])
    expect(extract('xxx 项目 别的部分').facets).toEqual([])
  })

  it('给定项目名加具体任务短语当提取切面则项目名不出现在切面里', () => {
    const result = extract('xxx 项目 连接池 排障 ECONNRESET 连接泄漏 部署回滚')

    const labels = result.facets.map(facetLabel)
    expect(labels).toEqual([
      'anchor:error-code:ECONNRESET',
      'content:content:连接池',
      'content:content:排障',
      'content:content:连接泄漏',
      'content:content:部署回滚',
    ])
    expect(result.facets.every(facet => !facet.text.toLowerCase().includes('xxx'))).toBe(true)
  })

  it('给定版本/commit/OMB ID/引号短语当提取切面则都算具体锚点', () => {
    const result = extract('v7.4.0 53ddf00a1b2c `sessionCooldown` mem_0123abcd')
    const anchors = result.facets.filter(facet => facet.anchor).map(facet => `${facet.kind}:${facet.text}`)

    expect(anchors).toContain('version:v7.4.0')
    expect(anchors).toContain('commit:53ddf00a1b2c')
    expect(anchors).toContain('quoted:sessionCooldown')
    expect(anchors.some(anchor => anchor.startsWith('id:mem_0123abcd'))).toBe(true)
  })

  it('给定相对路径当提取切面则只留一个路径锚点，路径片段不再占内容切面', () => {
    const result = extract('packages/v7/src/retrieval/engine.ts')

    expect(result.facets.map(facetLabel)).toEqual(['anchor:path:packages/v7/src/retrieval/engine.ts'])
  })

  it('给定错误码与长短语当提取切面则切面数不超过 maxFacets，锚点优先', () => {
    const result = extract(
      'ENOENT /src/a.ts /src/b.ts /src/c.ts /src/d.ts /src/e.ts 连接池 排障 限流 熔断 灰度 回滚 重试 超时 泄漏',
    )

    expect(result.facets.length).toBeLessThanOrEqual(CONFIG.maxFacets)
    expect(result.facets.some(facet => facet.anchor)).toBe(true)
  })

  it('给定工具成功只有 tool+query 聚焦文本当提取切面则结果里的锚点仍进入切面', () => {
    const result = extractRecallFacets({
      focus: { tool: 'git log --oneline -5' },
      query: 'git log 53ddf00a1b2c ENOENT',
      projectKey: PROJECT,
      config: CONFIG,
    })
    const labels = result.facets.map(facetLabel)

    expect(labels).toContain('anchor:commit:53ddf00a1b2c')
    expect(labels).toContain('anchor:error-code:ENOENT')
  })

  it('给定项目名不在 projectKey 里当项目名单独命中则只有内容切面、仍无法通过锚点规则', () => {
    const result = extract('zzz', 'D:/Program/xxx')
    const assessment = assessAspects(result.facets, { snippet: 'zzz 项目生产部署记录' }, CONFIG, 1)

    expect(result.facets.map(facet => facet.text)).toEqual(['zzz'])
    // 只有 1 个内容切面命中：没有锚点、内容切面不足 2 个，不能放行。
    expect(assessment.matched).toHaveLength(1)
    expect(assessment.passed).toBe(false)
    expect(assessment.reason).toBe('no-anchor')
  })
})

describe('严格召回切面门槛', () => {
  it.each([
    [0, 0],
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 3],
    [5, 3],
    [6, 4],
    [7, 5],
    [8, 5],
  ])('给定 %i 个切面当计算门槛则需要 %i 个命中', (facetCount, expected) => {
    expect(requiredFacetHits(facetCount, CONFIG)).toBe(expected)
  })
})

describe('严格召回候选匹配', () => {
  it('给定 5 个切面且候选命中 3 个当判定则通过', () => {
    const facets = extract('xxx 项目 连接池 排障 ECONNRESET 连接泄漏 部署回滚').facets
    const assessment = assessAspects(
      facets,
      { title: '连接池排障记录', snippet: '日志出现 ECONNRESET，但没写泄漏与回滚' },
      CONFIG,
      3,
    )

    expect(assessment.passed).toBe(true)
    expect(assessment.matched.map(item => facetLabel(item.facet))).toEqual([
      'anchor:error-code:ECONNRESET',
      'content:content:连接池',
      'content:content:排障',
    ])
    expect(assessment.missing.map(facetLabel)).toEqual(['content:content:连接泄漏', 'content:content:部署回滚'])
  })

  it('给定 5 个切面且候选只命中 2 个当判定则因覆盖不足淘汰并带回命中/缺失证据', () => {
    const facets = extract('xxx 项目 连接池 排障 限流 熔断 灰度').facets
    const assessment = assessAspects(
      facets,
      { snippet: '连接池最大连接数；排障步骤见附录' },
      CONFIG,
      requiredFacetHits(facets.length, CONFIG),
    )

    expect(assessment.passed).toBe(false)
    expect(assessment.reason).toBe('below-coverage')
    expect(assessment.matched).toHaveLength(2)
    expect(assessment.missing).toHaveLength(3)
  })

  it('给定只有项目名的候选当查询含具体切面则一个切面也不命中', () => {
    const facets = extract('xxx 项目 连接池 排障 ECONNRESET 连接泄漏 部署回滚').facets
    const assessment = assessAspects(
      facets,
      { title: 'xxx 项目记录', snippet: 'xxx 项目里的一些其它工作' },
      CONFIG,
      3,
    )

    expect(assessment.passed).toBe(false)
    expect(assessment.matched).toHaveLength(0)
  })

  it('给定单个错误码锚点命中当判定则通过（路径/错误码强命中不受 3 切面门槛限制）', () => {
    const facets = extract('ECONNRESET').facets
    const assessment = assessAspects(facets, { snippet: '日志出现 ECONNRESET 后重启连接池' }, CONFIG, 1)

    expect(assessment.passed).toBe(true)
    expect(assessment.anchors).toBe(1)
    expect(assessment.contents).toBe(0)
  })

  it('给定单个内容切面命中当判定则不通过（没有锚点且内容切面不足 3 个）', () => {
    const facets = extract('连接池').facets
    const assessment = assessAspects(facets, { snippet: '连接池参数笔记' }, CONFIG, 1)

    expect(assessment.passed).toBe(false)
    expect(assessment.reason).toBe('no-anchor')
  })

  it('给定两个内容切面命中当判定仍不通过（无锚点至少 3 个内容切面）', () => {
    const facets = [
      { text: '连接池', kind: 'content' as const, source: 'intent' as const, anchor: false },
      { text: '泄漏', kind: 'content' as const, source: 'intent' as const, anchor: false },
    ]
    const assessment = assessAspects(facets, { snippet: '连接池泄漏排查记录' }, CONFIG, 2)

    expect(assessment.passed).toBe(false)
    expect(assessment.reason).toBe('no-anchor')
    expect(assessment.contents).toBe(2)
  })

  it('给定长中文短语只有部分字连续当判定则按连续公共子串命中', () => {
    const facets = extract('连接池被占满').facets
    const assessment = assessAspects(facets, { snippet: '连接池被打满后重启' }, CONFIG, 1)

    // 命中来自 bigram 覆盖或连续子串；两者都是「短语实质命中」，不是碰巧共享一个泛词。
    expect(assessment.matched.length).toBe(1)
  })

  it('给定只在 searchText 后部出现的路径当判定则用词袋命中（不只看 240 字 snippet）', () => {
    const facets = extract('packages/v7/src/retrieval/engine.ts').facets
    const assessment = assessAspects(
      facets,
      {
        title: '召回引擎接线',
        snippet: '严格召回接在引擎里，细节见正文。',
        // entity_view.search_text：写入时 tokenize 后的完整正文词袋。
        searchText: '严格 召回 接入 packages v7 src retrieval engine ts 的具体位置',
      },
      CONFIG,
      1,
    )

    expect(assessment.passed).toBe(true)
    expect(assessment.matched[0]?.via).toBe('tokens')
  })

  it('给定项目名/停用词当匹配则永远不会成为相关性证据', () => {
    const extraction = extract('xxx 项目 连接池')
    const assessment = assessAspects(
      extraction.facets,
      { title: 'xxx 项目', snippet: 'xxx 项目 连接池' },
      CONFIG,
      requiredFacetHits(extraction.facets.length, CONFIG),
    )

    // 唯一的内容切面「连接池」命中，但单内容切面不够；项目名不参与计数。
    expect(assessment.passed).toBe(false)
    expect(assessment.contents).toBe(1)
    expect(assessment.matched.every(item => !item.facet.text.includes('xxx'))).toBe(true)
  })
})

describe('项目名投影', () => {
  it('给定 Windows 路径当取项目名则只取最后一段，不把祖先目录当项目名', () => {
    expect(projectNameAliases('D:/Program/xxx')).toMatchObject({ aliases: ['xxx'], tokens: ['xxx'] })
    expect(projectNameAliases('D:\\Program\\Oh-My-BigBlueFish').tokens).toEqual(
      expect.arrayContaining(['oh', 'bigbluefish', 'ohmybigbluefish']),
    )
    // 祖先目录 Program 不是项目名。
    expect(projectNameAliases('D:/Program/xxx').tokens).not.toContain('program')
  })

  it('给定远端 locator 当取项目名则包含仓库名与组织名', () => {
    const { aliases } = projectNameAliases('git-remote:github.com/Org/Repo')
    expect(aliases).toEqual(expect.arrayContaining(['repo', 'org']))
  })

  it('给定纯指纹 projectId 当取项目名则不臆造名字', () => {
    expect(projectNameAliases('git-common:0123456789abcdef').aliases).toEqual([])
  })
})
