import type { Category, StateStatus } from '../domain/entity.js'
import { err, ok, type Result } from '../domain/errors.js'
import { LIFECYCLE_LABELS } from '../domain/lifecycle.js'
import type { RecallEngine } from '../retrieval/engine.js'
import type { RecallHit, RecallRequest, RecallResult, RecallScenario } from '../retrieval/types.js'
import type { RuntimeContext } from '../ports/context.js'
import type { DynamicService } from './dynamic.js'

export interface RecallToolInput {
  readonly query: string
  readonly scope?: 'global' | 'project'
  readonly category?: Category
  readonly status?: readonly StateStatus[]
  readonly includeArchived?: boolean
  readonly includeHistory?: boolean
  /** 历史检索：允许被取代/被证伪的旧事实进入结果（带生命周期标记）。 */
  readonly includeSuperseded?: boolean
  readonly expand?: 'none' | 'links' | 'chain' | 'both'
  readonly hops?: 1 | 2
  readonly limit?: number
  readonly timeFrom?: string
  readonly timeTo?: string
}

/**
 * 历史命中的标记：旧事实可以检索出来，但必须清楚说明「已于某时被谁取代」或「已被证伪」，
 * 不能让它看起来还是当前有效。
 */
function lifecycleNote(hit: RecallHit): string | undefined {
  if (hit.lifecycle === 'active') return undefined
  const parts = [LIFECYCLE_LABELS[hit.lifecycle]]
  if (hit.lifecycle === 'superseded') {
    if (hit.supersededAt !== undefined) {
      parts.push(`已于 ${hit.supersededAt} 被 ${hit.supersededBy ?? '未知条目'} 取代`)
    }
  } else if (hit.lifecycle === 'retracted' && hit.retractedAt !== undefined) {
    parts.push(`已于 ${hit.retractedAt} 证伪`)
  }
  if (hit.validFrom !== undefined || hit.validTo !== undefined) {
    parts.push(`有效期 ${hit.validFrom ?? '未知'} ~ ${hit.validTo ?? '现在'}`)
  }
  return parts.join('；')
}

function formatHit(index: number, hit: RecallResult['hits'][number]): string {
  const labels = [hit.kind === 'chain' ? 'chain' : undefined, hit.category, hit.status]
    .filter((value): value is string => value !== undefined)
  const label = labels.join('/')
  const head = hit.title !== undefined && hit.title.length > 0 ? hit.title : hit.snippet
  const lines = [`${index + 1}. ${label.length > 0 ? `[${label}] ` : ''}${head}（${hit.entityId}）`]
  if (hit.snippet.length > 0 && hit.snippet !== head) lines.push(`   ${hit.snippet}`)
  lines.push(`   通道：${hit.channels.join(', ')}；分数：${hit.score.toFixed(3)}`)
  if (hit.why.length > 0) lines.push(`   依据：${hit.why.slice(0, 4).join('；')}`)
  if (hit.chainMemberships !== undefined && hit.chainMemberships.length > 0) {
    lines.push(`   所属链：${hit.chainMemberships.map(chain => `${chain.title ?? chain.id}（${chain.id}）`).join('、')}`)
  }
  if (hit.sheets !== undefined && hit.sheets.length > 0) {
    lines.push(`   Sheet：${hit.sheets.slice(0, 3).map(sheet => `${sheet.name}=${sheet.preview}`).join('；')}`)
  }
  if (hit.chainSiblings.length > 0) lines.push(`   同组：${hit.chainSiblings.join('、')}`)
  if (hit.historyCount > 0) lines.push(`   历史：${hit.historyCount} 个版本`)
  const note = lifecycleNote(hit)
  if (note !== undefined) lines.push(`   生命周期：${note}（历史证据，不是当前有效）`)
  return lines.join('\n')
}

export function formatRecall(result: RecallResult, extraWarnings: readonly string[] = []): string {
  if (result.hits.length === 0) {
    const reason = result.emptyReason
    const channels = result.channels.map(channel => `${channel.channel}:${channel.status}`).join(', ')
    return [
      `无强相关记忆（trace ${result.traceId}）：${reason?.message ?? '没有通过门控的结果'}；通道=${channels}`,
      '可尝试：换具体名词/路径/错误码；用 scope 缩小；查历史加 includeSuperseded/timeFrom/timeTo。空结果不等于库里没有。',
    ].join('\n')
  }
  const header = `命中 ${result.hits.length} 条（trace ${result.traceId}，场景 ${result.scenario}，扩展种子 ${result.expansion.seeds}）`
  const body = result.hits.map((hit, index) => formatHit(index, hit)).join('\n')
  const warnings = [...result.warnings, ...extraWarnings]
  const warningText = warnings.length > 0 ? `\n注意：${warnings.join('；')}` : ''
  const historical = result.hits.some(hit => hit.lifecycle !== 'active')
    ? '\n含历史条目：标注「已被取代/已被证伪」的条目只作旧事实证据，不能当作当前有效。'
    : ''
  return `${header}\n${body}${historical}${warningText}`
}

export interface RecallInjection {
  readonly sessionId: string
  readonly traceId: string
  readonly hits: readonly { readonly id: string; readonly title?: string; readonly updatedAt?: string }[]
}

const LAST_TIME_QUERY = /(?:上次|上回|之前|以前|原来|早先|先前|去年|last\s+time|previously|earlier|used\s+to)/i

/** T2/T1 的确定性场景选择：用户提到“上次/之前”时切到 last-time 放宽时间窗。 */
export function recallScenarioForQuery(query: string): RecallScenario {
  return LAST_TIME_QUERY.test(query) ? 'last-time' : 'manual'
}

function clampUnit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback
}

export class RecallService {
  private readonly manualScoreFloor: number
  private readonly manualVectorStrongFloor: number
  private readonly manualVectorConsensusFloor: number

  constructor(
    private readonly engine: RecallEngine,
    private readonly dynamic?: DynamicService,
    private readonly onRecall?: (injection: RecallInjection) => void,
    options: {
      readonly manualScoreFloor?: number
      readonly manualVectorStrongFloor?: number
      readonly manualVectorConsensusFloor?: number
    } = {},
  ) {
    this.manualScoreFloor = clampUnit(options.manualScoreFloor, 0.55)
    this.manualVectorStrongFloor = clampUnit(options.manualVectorStrongFloor, 0.6)
    this.manualVectorConsensusFloor = clampUnit(options.manualVectorConsensusFloor, 0.52)
  }

  /**
   * 手动检索的**绝对**证据门：T2 比 T1 宽松，但不等于“任何低分候选都算命中”。
   *
   * 只有下列之一才算强相关：
   * - 全文/触发/连续单字等词法证据（与绝对相关性门控同一量纲）；
   * - 向量 cosine 达到手动强下限（单独向量 0.60，避开无关查询的 0.52–0.57 带）；
   * - 向量达到共识下限且同时有词法通道命中；
   * - 显式 status/time 结构查询命中对应结构通道。
   *
   * 图扩展命中本身不提供语义证据：只有同批存在直接强命中时才保留，避免从一个弱种子
   * 扩出一串无关邻居。
   */
  private hasDirectManualEvidence(hit: RecallResult['hits'][number], input: RecallToolInput): boolean {
    const raw = hit.rawScores
    const fulltext = raw.fulltext ?? 0
    const vector = raw.vector ?? 0
    const trigger = raw.trigger ?? 0
    const singleChar = raw.single_char ?? 0
    const lexicalStrong = fulltext >= 0.025 || trigger >= 0.9 || singleChar >= 0.99
    if (lexicalStrong) return true
    if (vector >= this.manualVectorStrongFloor) return true
    const lexicalAny = fulltext > 0 || trigger > 0 || singleChar > 0
    if (lexicalAny && vector >= this.manualVectorConsensusFloor) return true
    const statusIntent = (input.status !== undefined && input.status.length > 0)
      || /(?:当前|进行中|阻塞|等待|状态|进度|做到哪)/u.test(input.query)
    const timeIntent = input.timeFrom !== undefined || input.timeTo !== undefined
      || /(?:上次|之前|以前|原来|昨天|今天|前天|最近|last|previous|before)/iu.test(input.query)
    if (statusIntent && (raw.state_board ?? 0) >= 0.45) return true
    if (timeIntent && (raw.time ?? 0) >= 0.2) return true
    return false
  }

  /**
   * 手动检索结果过滤：先绝对证据，再相对最高分地板。
   *
   * 绝对证据挡住“nonsense query 靠 0.52 向量分 + 时间/状态/链接通道混进来”；
   * 相对地板继续挡“同项目/同词但明显弱于第一名”的候选。全部被过滤时返回
   * `weak-relevance` 空原因，由 formatRecall 给出“无强相关记忆”的空反馈。
   */
  private applyManualFloor(result: RecallResult, input: RecallToolInput): RecallResult {
    if (result.hits.length === 0) return result
    const direct = result.hits.map(hit => this.hasDirectManualEvidence(hit, input))
    const hasDirect = direct.some(Boolean)
    const evidenced = result.hits.filter((hit, index) => (
      direct[index] === true || (hasDirect && (hit.rawScores.links ?? 0) > 0)
    ))
    const top = evidenced[0]?.score ?? 0
    const relative = this.manualScoreFloor <= 0 || !Number.isFinite(top) || top <= 0
      ? evidenced
      : evidenced.filter((hit, index) => index === 0 || hit.score >= top * this.manualScoreFloor)
    const filteredLowEvidence = result.hits.length - evidenced.length
    const filteredRelative = evidenced.length - relative.length
    if (relative.length === 0) {
      const filtered = result.hits.length
      return {
        ...result,
        hits: [],
        emptyReason: {
          code: 'weak-relevance',
          message: `没有强相关证据；已过滤 ${filtered} 条低相关候选（需要全文/锚点/强向量证据）`,
          details: { filtered, strong: 0 },
        },
      }
    }
    if (filteredLowEvidence === 0 && filteredRelative === 0) return result
    const reasons: string[] = []
    if (filteredLowEvidence > 0) reasons.push(`${filteredLowEvidence} 条缺少绝对证据`)
    if (filteredRelative > 0) reasons.push(`${filteredRelative} 条低于 ${this.manualScoreFloor.toFixed(2)}×最高分`)
    return {
      ...result,
      hits: relative,
      warnings: [
        ...result.warnings,
        `手动检索过滤掉 ${filteredLowEvidence + filteredRelative} 条低相关命中（${reasons.join('，')}）`,
      ],
    }
  }

  async recall(input: RecallToolInput, context: RuntimeContext): Promise<Result<string>> {
    if (input.query.trim().length === 0) return err({ code: 'invalid-input', message: 'query 不能为空' })
    const projectKey = context.projectKey ?? context.cwd
    // path-guard 根是工作区路径，不是 projectId；没有 identity（旧调用/旧测试）时
    // 退回旧语义——那时 projectKey 就是 git root 路径。
    const projectRoot = context.projectIdentity?.projectRoot
      ?? (context.projectIdentity === undefined ? projectKey : undefined)
    if (input.scope !== 'global' && projectKey === undefined) {
      return err({ code: 'invalid-input', message: '缺少项目作用域（session cwd）' })
    }
    const timeWindow = input.timeFrom !== undefined || input.timeTo !== undefined
      ? {
          from: input.timeFrom ?? '1970-01-01T00:00:00.000Z',
          to: input.timeTo ?? new Date().toISOString(),
        }
      : undefined
    const request: RecallRequest = {
      query: input.query,
      scenario: recallScenarioForQuery(input.query),
      // T2 是模型主动检索：宽松语义（相对/绝对门控照旧），不套 T1 的多切面严格门；
      // 显式 false 让计划审计能区分「手动检索」与「自动注入」。
      strict: false,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
      ...(input.includeHistory !== undefined ? { includeHistory: input.includeHistory } : {}),
      // 显式时间窗就是历史问题（“去年/上次迁移之前”）：默认放开旧事实，但仍带生命周期标记。
      // 显式 includeSuperseded 优先，不受时间窗隐含默认影响。
      ...(input.includeSuperseded !== undefined
        ? { includeSuperseded: input.includeSuperseded }
        : timeWindow !== undefined
          ? { includeSuperseded: true }
          : {}),
      ...(input.hops !== undefined ? { hops: input.hops } : {}),
      ...(input.expand !== undefined ? { expand: input.expand } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(timeWindow !== undefined ? { timeWindow } : {}),
      ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
      // T2 的格式化结果会作为工具结果回到模型上下文，属于“真正投递”；
      // 与 T1 的延迟投递不同，这里没有额外 gate，检索成功即算 Retrieved。
      injected: true,
    }
    try {
      const result = this.applyManualFloor(await this.engine.recall(request), input)
      const dependencyWarnings = new Set<string>()
      if (this.dynamic !== undefined && result.hits.length > 0) {
        await Promise.all(result.hits.slice(0, 5).map(async hit => {
          const refreshed = await this.dynamic!.refreshById(hit.entityId, {
            ...(projectRoot !== undefined ? { projectRoot } : {}),
            caller: context.sessionId,
            max: 2,
          }).catch(() => undefined)
          if (refreshed === undefined) return
          for (const attribute of refreshed.attributes) {
            if (attribute.value.kind !== 'dynamic' || attribute.value.staleReason === undefined) continue
            // 依赖失效且本轮没刷新成功：结果里显式标 stale，不把旧缓存当成当前值。
            dependencyWarnings.add(`依赖失效待刷新 ${hit.entityId}.${attribute.name}（${attribute.value.staleReason}）`)
          }
        }))
      }
      this.onRecall?.({
        sessionId: context.sessionId,
        traceId: result.traceId,
        hits: result.hits.map(hit => ({
          id: hit.entityId,
          ...(hit.title !== undefined ? { title: hit.title } : {}),
          updatedAt: hit.updatedAt,
        })),
      })
      return ok(formatRecall(result, [...dependencyWarnings].sort()))
    } catch (error) {
      return err({ code: 'internal', message: error instanceof Error ? error.message : String(error) })
    }
  }
}
