// 保持静态成员访问，让打包器移除未用的校验器和语言包。
import * as z from 'zod'
import type { LinkInput } from '../../domain/link.js'
import { CATEGORIES, STATE_STATUSES, type WriteEntityInput } from '../../domain/entity.js'
import { MAX_CHAIN_MEMBERS } from '../../domain/chain.js'
import { entityFieldError } from '../../app/remember.js'
import type { UpdateInput } from '../../app/update.js'
import type { RawAttributeValue } from '../../domain/dynamic-spec.js'
import type { OmbError, Result } from '../../domain/errors.js'
import { isPlainObject } from '../../domain/json.js'
import type { RetractInput, SupersedeInput } from '../../domain/lifecycle.js'
import { MAX_TITLE } from '../../domain/validation.js'
import type { Logger } from '../../ports/jobs.js'
import { scanInjectionRisk } from '../../security/trust.js'
import type { HostContextLike, HostToolDefinition, HostToolsLike, ToolContext } from './host.js'
import { asRecord, readTools, sessionFromExec } from './host.js'
import { projectIdentityResolver, type ProjectIdentityResolver } from '../git/identity.js'

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
  required: ['ok', 'text'],
  additionalProperties: false,
})

const JSON_VALUE = z.unknown()

/**
 * 工具参数上限：这些数字同时出现在宿主 JSON Schema 与 zod 校验里，
 * 保证模型看得见约束、超限输入也不会让 zod 逐元素累积 issue。
 */
const MAX_ID_CHARS = 64
const MAX_GROUP_ITEMS = MAX_CHAIN_MEMBERS
const MAX_STATUS_ITEMS = 32
const MAX_QUERY_CHARS = 4_096
const MAX_TIME_CHARS = 128
const MAX_ORIGIN_CHARS = 512

/** 校验失败摘要上限：最多 3 条 issue、单条 240 字符、整段 1024 字符，禁止把 17MB issue 文本回灌模型。 */
const MAX_ERROR_ISSUES = 3
const MAX_ERROR_ISSUE_CHARS = 240
const MAX_ERROR_CHARS = 1024

const statusValue = z.enum(STATE_STATUSES)
const idText = z.string().min(1).max(MAX_ID_CHARS)
const members = z.array(idText).max(MAX_GROUP_ITEMS)
const properties = {
  title: z.string().max(MAX_TITLE).optional(),
  status: statusValue.optional().describe('completed/discarded 自动归档'),
  time: z.string().max(MAX_TIME_CHARS).optional(),
  category: z.enum(CATEGORIES).optional(),
  pinned: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
}

const rememberSchema = z.strictObject({
  kind: z.enum(['memory', 'state', 'chain']),
  ...properties,
  scope: z.enum(['global', 'project']).optional().describe('默认当前项目'),
  group: members.optional().describe('成员 id，可嵌套链'),
  profile: z.enum(['user', 'workspace']).optional().describe('仅 chain：跨项目用户画像或当前工作区稳定约定'),
  attrs: z.record(z.string(), JSON_VALUE).optional().describe('正文 body；偏好另加 tags:["偏好"]，跨项目读取'),
  origin: z.string().max(MAX_ORIGIN_CHARS).optional().describe('已废弃，来源由宿主确定'),
})

const recallSchema = z.object({
  query: z.string().min(1).max(MAX_QUERY_CHARS),
  scope: z.enum(['global', 'project']).optional(),
  category: z.enum(CATEGORIES).optional(),
  status: z.array(statusValue).max(MAX_STATUS_ITEMS).optional(),
  includeArchived: z.boolean().optional(),
  includeHistory: z.boolean().optional().describe('含状态快照'),
  includeSuperseded: z.boolean().optional().describe('含已取代/证伪的旧事实；指定时间窗时默认开启'),
  expand: z.enum(['none', 'links', 'chain', 'both']).optional(),
  hops: z.union([z.literal(1), z.literal(2)]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  timeFrom: z.string().max(MAX_TIME_CHARS).optional(),
  timeTo: z.string().max(MAX_TIME_CHARS).optional(),
  explain: z.boolean().optional().describe('显示通道、分数和依据'),
  passage: z.string().min(1).max(80).optional().describe('沿用原查询和筛选，传 explain 返回的定位串，仅读该原窗'),
})

const updateSchema = z.strictObject({
  id: idText,
  expectedRevision: z.number().int().positive().describe('取写入回执或 omb_history 的当前 revision；冲突先复核'),
  ...properties,
  attrs: z.record(z.string(), JSON_VALUE).optional().describe('按键修改，null 删除'),
  appendGroup: members.min(1).optional().describe('仅 chain：保留旧成员，按序去重追加；与 group 互斥'),
  group: members.optional().describe('整体替换，遗漏即删除；[] 清空'),
})

const linkSchema = z.object({
  from: idText.optional(),
  to: idText.optional(),
  relation: z.string().min(1).max(64).optional(),
  directed: z.boolean().optional(),
  strength: z.number().min(0).max(1).optional(),
  allowArchived: z.boolean().optional(),
  reason: z.string().min(1).max(200).optional(),
  effectiveAt: z.string().max(MAX_TIME_CHARS).optional().describe('取代生效时间，ISO 8601'),
  unlinkId: idText.optional(),
}).refine(value => value.unlinkId !== undefined || (value.from !== undefined && value.to !== undefined && value.relation !== undefined), {
  message: '要么给 unlinkId，要么给 from/to/relation',
})

const historySchema = z.object({
  id: idText,
  limit: z.number().int().min(0).max(100).optional().describe('最多返回的状态快照数，0 只查当前'),
})

const adminSchema = z.object({
  action: z.enum(['audit', 'rollback', 'archive', 'unarchive', 'supersede', 'retract', 'replay']),
  auditId: z.number().int().positive().optional(),
  targetId: idText.optional().describe('归档/恢复/取代/证伪的目标（旧）'),
  newId: idText.optional().describe('supersede 的新实体'),
  effectiveAt: z.string().max(MAX_TIME_CHARS).optional().describe('取代/证伪生效时间，ISO 8601'),
  topic: z.string().min(1).max(MAX_ID_CHARS).optional().describe('replay 按主题，与 outboxId 二选一'),
  outboxId: z.number().int().positive().optional().describe('replay 单条'),
  reason: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

export type RecallToolArgs = z.infer<typeof recallSchema>
export type AdminToolArgs = z.infer<typeof adminSchema>

export interface ToolRuntime {
  /** 先闯过就绪闸门，再解析会登记工作区身份的上下文。 */
  requireReady?(): Promise<Result<never> | undefined>
  context(exec: unknown): Promise<ToolContext | undefined>
  remember(input: WriteEntityInput, context: ToolContext): Promise<Result<string>>
  recall(input: RecallToolArgs, context: ToolContext): Promise<Result<string>>
  update(input: UpdateInput, context: ToolContext): Promise<Result<string>>
  link(input: LinkInput, context: ToolContext): Promise<Result<string>>
  unlink(id: string, context: ToolContext): Promise<Result<string>>
  /**
   * 生命周期操作不带 actor/source：身份由工具运行时从宿主上下文派生。
   * 工具定义层只提交业务字段，防止模型用 `actor` 参数伪造审计身份。
   * `operation` 只用于审计 source（`omb_link` 的 supersedes 关系 vs `omb_admin`）。
   */
  supersede(
    input: Omit<SupersedeInput, 'actor' | 'source'>,
    context: ToolContext,
    operation?: 'omb_link' | 'omb_admin',
  ): Promise<Result<string>>
  retract(input: Omit<RetractInput, 'actor' | 'source'>, context: ToolContext): Promise<Result<string>>
  history(id: string, limit: number, context: ToolContext): Promise<Result<string>>
  status(): Promise<Result<string>>
  admin(input: AdminToolArgs, context: ToolContext): Promise<Result<string>>
}

function toolParameters(schema: z.ZodType): object {
  const raw = z.toJSONSchema(schema as z.ZodType<unknown>) as Record<string, unknown>
  const copy = { ...raw }
  delete copy['$schema']
  return copy
}

/**
 * 工具错误体的可读文本。冲突必须带完整差异（两侧 revision、当前状态/标题、冲突字段、
 * actor/source），否则调用方只能看到“版本已变化”却不知道谁改了什么；细节有长度上限，
 * 不会把大对象回灌模型。其他错误保持 `code: message`。
 */
function formatError(error: OmbError): string {
  const head = `${error.code}: ${error.message}`
  if (error.code !== 'conflict' || !isPlainObject(error.details)) return head
  const details = error.details
  const scalar = (key: string): string | undefined => {
    const value = details[key]
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : undefined
  }
  const lines = [head]
  const expected = scalar('expectedRevision')
  const current = scalar('currentRevision')
  if (expected !== undefined || current !== undefined) {
    lines.push(`expectedRevision=${expected ?? '?'} currentRevision=${current ?? '?'}`)
  }
  for (const [key, label] of [
    ['currentStatus', 'currentStatus'],
    ['currentTitle', 'currentTitle'],
    ['currentTime', 'currentTime'],
    ['source', 'source'],
  ] as const) {
    const value = scalar(key)
    if (value !== undefined) lines.push(`${label}=${value}`)
  }
  const actor = isPlainObject(details['actor']) ? details['actor'] : undefined
  if (actor !== undefined) lines.push(`actor=${String(actor['id'] ?? '?')}(${String(actor['kind'] ?? '?')})`)
  const fields = details['conflictingFields']
  const total = scalar('conflictingFieldCount')
  if (total !== undefined) lines.push(`conflictingFieldCount=${total}`)
  if (Array.isArray(fields) && fields.length > 0) {
    const clip = (value: unknown): string => {
      const text = JSON.stringify(value) ?? 'null'
      return text.length <= 120 ? text : `${text.slice(0, 120)}…`
    }
    const rendered = fields.slice(0, 10).map(item => {
      if (!isPlainObject(item)) return ''
      // 冲突差异来自属性真源，可能含不可见成员，不能把它当成可回填的成员列表。
      if (item['field'] === 'group') return 'group: 用 omb_history 复核成员'
      return `${String(item['field'])}: incoming=${clip(item['incoming'])} current=${clip(item['current'])}`
    }).filter(part => part.length > 0)
    if (rendered.length > 0) lines.push(`conflictingFields=${rendered.join('; ')}`)
  }
  return lines.join('\n')
}

function resultOf(result: Result<string>): { ok: boolean; text: string } {
  if (result.ok) return { ok: true, text: result.value }
  const message = formatError(result.error)
  const text = message.length <= MAX_ERROR_CHARS * 2 ? message : `${message.slice(0, MAX_ERROR_CHARS * 2)}…`
  // 版本冲突也可能回显旧标题、正文或凭据，不能让错误路径绕过读出隔离。
  if (scanInjectionRisk(text).risk === 'high') {
    return { ok: false, text: `${result.error.code}: 高风险错误详情已隔离，请核对输入或用 omb_history 查询当前版本` }
  }
  return { ok: false, text }
}

interface ArrayLimit {
  readonly field: string
  readonly max: number
}

const REMEMBER_ARRAY_LIMITS: readonly ArrayLimit[] = [{ field: 'group', max: MAX_GROUP_ITEMS }]
const RECALL_ARRAY_LIMITS: readonly ArrayLimit[] = [{ field: 'status', max: MAX_STATUS_ITEMS }]
const UPDATE_ARRAY_LIMITS: readonly ArrayLimit[] = [...REMEMBER_ARRAY_LIMITS, { field: 'appendGroup', max: MAX_GROUP_ITEMS }]

type ParsedArgs<Schema extends z.ZodType> =
  | { readonly ok: true; readonly data: z.output<Schema> }
  | { readonly ok: false; readonly text: string }

/**
 * 解析前长度闸门：超限数组直接拒绝，不进入 zod 的元素循环。
 * 只读 `length`，不复制、不遍历元素，100k 非法元素也不会产生 issue。
 */
function arrayLimitViolation(rawArgs: unknown, limits: readonly ArrayLimit[]): string | undefined {
  const record = asRecord(rawArgs)
  if (record === undefined) return undefined
  for (const limit of limits) {
    const value = record[limit.field]
    if (!Array.isArray(value) || value.length <= limit.max) continue
    return `invalid-input: ${limit.field} 最多 ${limit.max} 项（收到 ${value.length} 项）`
  }
  return undefined
}

/** 摘要化失败：只用 issues 的前几条，绝不读取 `error.message`（它会把全部 issue 序列化回灌）。 */
function summarizeIssues(error: { readonly issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[] }): string {
  const prefix = 'invalid-input: '
  const details: string[] = []
  // 预留“另有 N 个问题”后缀的最长篇幅，保证整段不超过 MAX_ERROR_CHARS。
  let budget = MAX_ERROR_CHARS - prefix.length - 32
  for (const issue of error.issues.slice(0, MAX_ERROR_ISSUES)) {
    const path = issue.path.map(segment => String(segment)).join('.')
    const raw = path.length === 0 ? issue.message : `${path}: ${issue.message}`
    const detail = raw.length > MAX_ERROR_ISSUE_CHARS ? `${raw.slice(0, MAX_ERROR_ISSUE_CHARS)}…` : raw
    const cost = detail.length + (details.length === 0 ? 0 : 1)
    if (cost > budget) break
    details.push(detail)
    budget -= cost
  }
  const hidden = error.issues.length - details.length
  const suffix = hidden > 0 ? `（另有 ${hidden} 个问题）` : ''
  return details.length === 0 ? `${prefix}参数格式不正确${suffix}` : `${prefix}${details.join('；')}${suffix}`
}

function parseToolArgs<Schema extends z.ZodType>(
  schema: Schema,
  rawArgs: unknown,
  limits: readonly ArrayLimit[] = [],
): ParsedArgs<Schema> {
  const violation = arrayLimitViolation(rawArgs, limits)
  if (violation !== undefined) return { ok: false, text: violation }
  const parsed = schema.safeParse(rawArgs)
  if (!parsed.success) return { ok: false, text: summarizeIssues(parsed.error) }
  return { ok: true, data: parsed.data }
}

function projectScope(context: ToolContext, scope: 'global' | 'project' | undefined): { kind: 'global' } | { kind: 'project'; projectKey: string } | undefined {
  if (scope === 'global') return { kind: 'global' }
  const projectKey = context.projectKey ?? context.cwd
  return projectKey === undefined ? undefined : { kind: 'project', projectKey }
}

interface BuiltRemember {
  readonly input?: WriteEntityInput
  readonly error?: string
}

function reservedBinding(attrs: Record<string, unknown> | undefined): boolean {
  return Object.keys(attrs ?? {}).some(name => ['chainRole', 'profileOwner', 'profileKey'].includes(name.trim()))
}

function buildRemember(input: z.infer<typeof rememberSchema>, context: ToolContext): BuiltRemember {
  const shape = entityFieldError(input.kind, input)
  if (shape !== undefined) return { error: `invalid-input: ${shape.message}` }
  if (reservedBinding(input.attrs)) return { error: 'invalid-input: 画像绑定由宿主生成，创建时只传顶层 profile' }
  if (input.profile !== undefined && input.kind !== 'chain') {
    return { error: 'invalid-input: profile 只能用于 kind=chain' }
  }
  // 画像链的 binding 由工具按当前上下文补全，模型不需要知道 workspaceId：
  // user → global 单用户画像；workspace → 当前 project 下的具体工作区。
  const profileScope = input.profile === 'user' ? { kind: 'global' as const } : undefined
  const scope = profileScope ?? projectScope(context, input.scope)
  if (scope === undefined) return { error: 'invalid-input: 缺少项目作用域（需要 session cwd）' }
  let attrs = input.attrs as Record<string, RawAttributeValue> | undefined
  // memory 的 title 是可选属性：模型常把标题放在顶层（与 state/chain 一致），
  // 这里映射到 attrs.title，避免“调用成功但标题被静默丢弃”。
  if (input.kind === 'memory' && input.title !== undefined && attrs?.['title'] === undefined) {
    attrs = { ...(attrs ?? {}), title: input.title }
  }
  if (input.profile !== undefined) {
    const key = input.profile === 'user'
      ? 'default'
      : context.projectIdentity?.workspaceId ?? context.projectKey ?? context.cwd
    if (key === undefined || key.trim().length === 0) {
      return { error: 'invalid-input: 无法确定工作区画像绑定（缺少 workspaceId/projectKey/cwd）' }
    }
    attrs = {
      ...(attrs ?? {}),
      chainRole: 'profile',
      profileOwner: input.profile,
      profileKey: key,
    }
  }
  const base = {
    scope,
    ...(attrs !== undefined ? { attrs } : {}),
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  }
  if (input.kind === 'memory') {
    if (input.category === undefined) {
      return {
        error: 'invalid-input: kind=memory 必须给 category（fact/clue/event）；问题/过程/结论写 attrs.body，标题可选',
      }
    }
    return { input: { ...base, kind: 'memory', category: input.category } }
  }
  if (input.kind === 'state') {
    if (input.title === undefined || input.status === undefined || input.time === undefined) {
      return {
        error: 'invalid-input: kind=state 需要顶层 title、status、time；不要放进 attrs（例如 {"kind":"state","title":"...","status":"in_progress","time":"..."}）',
      }
    }
    return { input: { ...base, kind: 'state', title: input.title, status: input.status, time: input.time } }
  }
  if (input.title === undefined) {
    return { error: 'invalid-input: kind=chain 需要顶层 title；group 可为空，施工中再逐步追加成员' }
  }
  return {
    input: {
      ...base,
      kind: 'chain',
      title: input.title,
      ...(input.group !== undefined ? { group: input.group } : {}),
    },
  }
}

export function createToolDefinitions(runtime: ToolRuntime): HostToolDefinition[] {
  const definitions: HostToolDefinition[] = []
  async function executionContext(exec: unknown): Promise<{ context: ToolContext } | { failure: ReturnType<typeof resultOf> }> {
    const unavailable = await runtime.requireReady?.()
    if (unavailable !== undefined) return { failure: resultOf(unavailable) }
    const context = await runtime.context(exec)
    return context === undefined ? { failure: { ok: false, text: 'missing-session: 无法确定会话/项目' } } : { context }
  }

  const add = (
    name: string,
    description: string,
    parameters: object,
    execute: (args: unknown, exec: unknown) => Promise<{ ok: boolean; text: string }>,
  ): void => {
    definitions.push({
      name,
      description,
      parameters,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => {
          const record = value as { text?: unknown } | undefined
          return [{ type: 'text', text: typeof record?.text === 'string' ? record.text : '' }]
        },
      },
      execute,
    })
  }

  add(
    'omb_remember',
    '新建 memory（事实/线索/事件，必填 category）、state（title/status/time 放顶层，跟踪进度）或 chain（title/group 放顶层，链可初始为空，施工中边做边追加）。',
    toolParameters(rememberSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(rememberSchema, rawArgs, REMEMBER_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      const built = buildRemember(parsed.data, context)
      if (built.input === undefined) {
        return { ok: false, text: built.error ?? 'invalid-input: 缺少该 kind 的必填字段或项目作用域' }
      }
      return resultOf(await runtime.remember(built.input, context))
    },
  )

  add(
    'omb_recall',
    '按具体主题、路径或错误码查过去决定和任务进度。默认只查当前有效记录；无强相关记忆不代表不存在。',
    toolParameters(recallSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(recallSchema, rawArgs, RECALL_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      return resultOf(await runtime.recall(parsed.data, context))
    },
  )

  add(
    'omb_update',
    '按 id 修改记录。仅 state 可推进 status/time 并留快照；仅 memory 可改 category。链追加用 appendGroup，重排才用 group。',
    toolParameters(updateSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(updateSchema, rawArgs, UPDATE_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      if (parsed.data.appendGroup !== undefined && parsed.data.group !== undefined) {
        return { ok: false, text: 'invalid-input: 追加用 appendGroup，整体替换用 group，不能同时传' }
      }
      if (reservedBinding(parsed.data.attrs)) return { ok: false, text: 'invalid-input: 不能修改宿主画像绑定' }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      const rawAttrs = parsed.data.attrs as Record<string, RawAttributeValue | null> | undefined
      const patch: UpdateInput = {
        id: parsed.data.id,
        ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
        ...(rawAttrs !== undefined ? { attrs: rawAttrs } : {}),
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.time !== undefined ? { time: parsed.data.time } : {}),
        ...(parsed.data.category !== undefined ? { category: parsed.data.category } : {}),
        ...(parsed.data.group !== undefined ? { group: parsed.data.group } : {}),
        ...(parsed.data.appendGroup !== undefined ? { appendGroup: parsed.data.appendGroup } : {}),
        ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
        ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
      }
      return resultOf(await runtime.update(patch, context))
    },
  )

  add(
    'omb_link',
    '用 from/to/relation 建关系，或用 unlinkId 取消。supersedes 从新指向旧，旧结论退出普通召回，不再归档。',
    toolParameters(linkSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(linkSchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      if (parsed.data.unlinkId !== undefined) return resultOf(await runtime.unlink(parsed.data.unlinkId, context))
      if (parsed.data.relation === 'supersedes') {
        return resultOf(await runtime.supersede({
          oldId: parsed.data.to as string,
          newId: parsed.data.from as string,
          reason: parsed.data.reason ?? 'superseded',
          ...(parsed.data.effectiveAt !== undefined ? { effectiveAt: parsed.data.effectiveAt } : {}),
        }, context, 'omb_link'))
      }
      const input: LinkInput = {
        fromId: parsed.data.from as string,
        toId: parsed.data.to as string,
        relation: parsed.data.relation as string,
        ...(parsed.data.directed !== undefined ? { directed: parsed.data.directed } : {}),
        ...(parsed.data.strength !== undefined ? { strength: parsed.data.strength } : {}),
        ...(parsed.data.allowArchived !== undefined ? { allowArchived: parsed.data.allowArchived } : {}),
      }
      return resultOf(await runtime.link(input, context))
    },
  )

  add(
    'omb_history',
    '按 id 查当前 revision、生命周期、状态或链的直接成员。状态快照只读，不能回滚。',
    toolParameters(historySchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(historySchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      return resultOf(await runtime.history(parsed.data.id, parsed.data.limit ?? 20, context))
    },
  )

  add(
    'omb_status',
    '检查数据库、队列、嵌入和索引可用性。',
    toolParameters(z.object({})),
    async () => resultOf(await runtime.status()),
  )

  add(
    'omb_admin',
    '查审计、归档/恢复、取代/证伪、重放死信。rollback 仅可撤销有逆操作的 auditId。',
    toolParameters(adminSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(adminSchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const captured = await executionContext(exec)
      if ('failure' in captured) return captured.failure
      const { context } = captured
      return resultOf(await runtime.admin(parsed.data, context))
    },
  )

  return definitions
}

export interface ToolSurface {
  readonly registered: readonly string[]
  readonly unavailable: readonly { readonly name: string; readonly reason: string }[]
  dispose(): void
}

export function registerTools(ctx: HostContextLike | undefined, runtime: ToolRuntime, logger?: Logger): ToolSurface {
  const surface: HostToolsLike | undefined = readTools(ctx)
  const definitions = createToolDefinitions(runtime)
  const registered: string[] = []
  const unavailable: { name: string; reason: string }[] = []
  const disposers: (() => void)[] = []
  if (surface === undefined) {
    for (const definition of definitions) unavailable.push({ name: definition.name, reason: '宿主没有 tools.register' })
    return { registered, unavailable, dispose: () => {} }
  }
  for (const definition of definitions) {
    try {
      const returned = surface.register(definition)
      registered.push(definition.name)
      if (typeof returned === 'function') disposers.push(returned as () => void)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      unavailable.push({ name: definition.name, reason })
      logger?.warn(`工具注册失败：${definition.name}`, reason)
    }
  }
  return {
    registered,
    unavailable,
    dispose: () => {
      for (const disposer of disposers.splice(0)) {
        try {
          disposer()
        } catch {
          // 注销失败不阻断卸载。
        }
      }
    },
  }
}

export interface ToolContextResolution {
  /** 身份解析器由组合根注入（与事件捕获共用同一个缓存）；缺省用进程级共享实例。 */
  readonly identity?: ProjectIdentityResolver
}

/**
 * 由工具执行上下文（或 pre-step 载荷里同形状的 agent.session）解析运行时上下文。
 *
 * `projectKey` 仍是兼容别名，但现在等于稳定 `projectId`（不再把 git root 路径当身份）；
 * 需要路径锚点（动态文件属性）的调用方读 `projectIdentity.projectRoot`。
 */
export async function resolveToolContext(exec: unknown, options: ToolContextResolution = {}): Promise<ToolContext | undefined> {
  const base = sessionFromExec(exec)
  if (base === undefined) return undefined
  const projectIdentity = await (options.identity ?? projectIdentityResolver()).resolve(base.cwd, base.sessionId)
  return {
    ...base,
    ...(projectIdentity === undefined
      ? {}
      : { projectKey: projectIdentity.projectId, projectIdentity }),
  }
}
