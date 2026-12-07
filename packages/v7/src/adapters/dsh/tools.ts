import { z } from 'zod'
import type { LinkInput } from '../../domain/link.js'
import type { PatchEntityInput, WriteEntityInput } from '../../domain/entity.js'
import type { RawAttributeValue } from '../../domain/dynamic-spec.js'
import type { OmbError, Result } from '../../domain/errors.js'
import { isPlainObject } from '../../domain/json.js'
import type { RetractInput, SupersedeInput } from '../../domain/lifecycle.js'
import { MAX_TITLE } from '../../domain/validation.js'
import type { Logger } from '../../ports/jobs.js'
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
const MAX_GROUP_ITEMS = 64
const MAX_STATUS_ITEMS = 32
const MAX_QUERY_CHARS = 4_096
const MAX_TIME_CHARS = 128
const MAX_ORIGIN_CHARS = 512

/** 校验失败摘要上限：最多 3 条 issue、单条 240 字符、整段 1024 字符，禁止把 17MB issue 文本回灌模型。 */
const MAX_ERROR_ISSUES = 3
const MAX_ERROR_ISSUE_CHARS = 240
const MAX_ERROR_CHARS = 1024

const STATUS_VALUES = ['completed', 'in_progress', 'waiting', 'blocked', 'not_started', 'discarded'] as const
const statusValue = z.enum(STATUS_VALUES)
const idText = z.string().min(1).max(MAX_ID_CHARS)

const rememberSchema = z.object({
  kind: z.enum(['memory', 'state', 'chain']).describe('memory=常规事实/线索/事件（任务明细）；state=状态机；chain=思维链/组/画像'),
  category: z.enum(['fact', 'clue', 'event']).optional(),
  scope: z.enum(['global', 'project']).optional().describe('缺省 project；global 用于用户画像/跨项目偏好；项目事实与工作区画像用 project'),
  title: z.string().max(MAX_TITLE).optional().describe('memory 可选；state/chain 必填，必须放顶层，不要放 attrs'),
  status: statusValue.optional().describe('state 必填，放顶层；更新状态用 omb_update'),
  time: z.string().max(MAX_TIME_CHARS).optional().describe('state 必填，放顶层'),
  group: z.array(z.string().max(MAX_ID_CHARS)).max(MAX_GROUP_ITEMS).optional()
    .describe('chain 成员实体 ID 数组（可为空；可嵌套链）；放顶层，不要放 attrs。创建时是初始成员；后续用 omb_update 更新时同样是整体替换，不是追加'),
  profile: z.enum(['user', 'workspace']).optional()
    .describe('chain 专用：user=跨项目用户画像；workspace=当前项目的工作区画像。工作区画像只放稳定约定（架构/目录/命令/测试发布流程/协作方式），随阶段增量更新；任务流水账用 memory'),
  attrs: z.record(z.string(), JSON_VALUE).optional()
    .describe('普通静态属性；{"$dynamic":{...}} 是动态属性。title/status/time/group 等必填字段用顶层，不要在这里重复。偏好用 tags:["偏好"]；推断偏好正文写证据/推断依据/置信度'),
  confidence: z.number().min(0).max(1).optional().describe('0..1；推断的偏好/画像保留证据并可用较低置信度'),
  pinned: z.boolean().optional(),
  origin: z.string().max(MAX_ORIGIN_CHARS).optional()
    .describe('已废弃：来源/actor 由宿主会话派生，传入会被覆盖并记录越权审计'),
})

const recallSchema = z.object({
  query: z.string().min(1).max(MAX_QUERY_CHARS),
  scope: z.enum(['global', 'project']).optional(),
  category: z.enum(['fact', 'clue', 'event']).optional(),
  status: z.array(statusValue).max(MAX_STATUS_ITEMS).optional(),
  includeArchived: z.boolean().optional(),
  includeHistory: z.boolean().optional(),
  includeSuperseded: z.boolean().optional().describe('历史检索：允许已被取代/已被证伪的旧事实进入结果（带生命周期标记）'),
  expand: z.enum(['none', 'links', 'chain', 'both']).optional(),
  hops: z.union([z.literal(1), z.literal(2)]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  timeFrom: z.string().max(MAX_TIME_CHARS).optional(),
  timeTo: z.string().max(MAX_TIME_CHARS).optional(),
})

const updateSchema = z.object({
  id: idText,
  expectedRevision: z.number().int().positive().describe('必须带；从 recall/history 读取，避免覆盖并发修改'),
  attrs: z.record(z.string(), z.union([JSON_VALUE, z.null()])).optional(),
  title: z.string().max(MAX_TITLE).optional(),
  status: statusValue.optional(),
  time: z.string().max(MAX_TIME_CHARS).optional(),
  category: z.enum(['fact', 'clue', 'event']).optional(),
  group: z.array(z.string().max(MAX_ID_CHARS)).max(MAX_GROUP_ITEMS).optional()
    .describe('chain 成员整体替换：必须包含全部现有成员；只传新增成员会删除其余成员，group=[] 清空。先用 recall/expand 取当前成员'),
  pinned: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
})

const linkSchema = z.object({
  from: idText.optional().describe('关系起点；relation=supersedes 时是取代者（新结论）'),
  to: idText.optional().describe('关系终点；relation=supersedes 时是被取代者（旧结论）'),
  relation: z.string().min(1).max(64).optional(),
  directed: z.boolean().optional(),
  strength: z.number().min(0).max(1).optional(),
  allowArchived: z.boolean().optional(),
  reason: z.string().min(1).max(200).optional().describe('relation=supersedes 时的取代原因'),
  effectiveAt: z.string().max(MAX_TIME_CHARS).optional().describe('relation=supersedes 时的生效时间（ISO 8601，可回溯）'),
  unlinkId: idText.optional(),
}).refine(value => value.unlinkId !== undefined || (value.from !== undefined && value.to !== undefined && value.relation !== undefined), {
  message: '要么给 unlinkId，要么给 from/to/relation',
})

const historySchema = z.object({
  id: idText,
  limit: z.number().int().min(1).max(100).optional(),
})

const adminSchema = z.object({
  action: z.enum(['audit', 'rollback', 'archive', 'unarchive', 'supersede', 'retract', 'replay']),
  auditId: z.number().int().positive().optional(),
  targetId: idText.optional().describe('archive/unarchive/supersede/retract 的目标实体；supersede 时是被取代的旧实体'),
  newId: idText.optional().describe('supersede 用：取代者（新实体）id'),
  effectiveAt: z.string().max(MAX_TIME_CHARS).optional().describe('supersede/retract 的生效时间（ISO 8601）'),
  topic: z.string().min(1).max(MAX_ID_CHARS).optional().describe('replay 用：按 outbox topic 重放 dead 行'),
  outboxId: z.number().int().positive().optional().describe('replay 用：按 omb.outbox.id 重放单条 dead 行'),
  reason: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

export type RecallToolArgs = z.infer<typeof recallSchema>
export type AdminToolArgs = z.infer<typeof adminSchema>

export interface ToolRuntime {
  context(exec: unknown): Promise<ToolContext | undefined>
  remember(input: WriteEntityInput, context: ToolContext): Promise<Result<string>>
  recall(input: RecallToolArgs, context: ToolContext): Promise<Result<string>>
  update(input: PatchEntityInput, context: ToolContext): Promise<Result<string>>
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
      return `${String(item['field'])}: incoming=${clip(item['incoming'])} current=${clip(item['current'])}`
    }).filter(part => part.length > 0)
    if (rendered.length > 0) lines.push(`conflictingFields=${rendered.join('; ')}`)
  }
  const text = lines.join('\n')
  return text.length <= MAX_ERROR_CHARS * 2 ? text : `${text.slice(0, MAX_ERROR_CHARS * 2)}…`
}

function resultOf(result: Result<string>): { ok: boolean; text: string } {
  return result.ok ? { ok: true, text: result.value } : { ok: false, text: formatError(result.error) }
}

interface ArrayLimit {
  readonly field: string
  readonly max: number
}

const REMEMBER_ARRAY_LIMITS: readonly ArrayLimit[] = [{ field: 'group', max: MAX_GROUP_ITEMS }]
const RECALL_ARRAY_LIMITS: readonly ArrayLimit[] = [{ field: 'status', max: MAX_STATUS_ITEMS }]
const UPDATE_ARRAY_LIMITS: readonly ArrayLimit[] = [{ field: 'group', max: MAX_GROUP_ITEMS }]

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

function buildRemember(input: z.infer<typeof rememberSchema>, context: ToolContext): BuiltRemember {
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
    '记录记忆/状态/思维链。先判形状：memory（category 必填；问题/过程/结论都可写，正文 attrs.body，标题顶层 title 或 attrs.title）；'
      + 'state（title/status/time 放顶层；推进用 omb_update+expectedRevision；只有状态机有历史）；'
      + 'chain（title/group 放顶层；group 可为空，可嵌套链；施工中边做边追加，不要最后才建；更新已有链时 group 是整体替换，必须传全部现有成员）。'
      + '画像用 chain(profile=user|workspace) 绑定，链可初始为空；项目事实/决定不要塞画像。偏好用 memory(tags=["偏好"])，跨项目读取。'
      + '顺序：问题→memory(clue)/state；施工中→建链并追加过程；结论→memory(fact)+update(completed)+link。'
      + '返回相似属性/记忆/归档冲突；先复用/去重/建链再写。细节用 skill 加载 omb-memory/omb-state。',
    toolParameters(rememberSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(rememberSchema, rawArgs, REMEMBER_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
      const built = buildRemember(parsed.data, context)
      if (built.input === undefined) {
        return { ok: false, text: built.error ?? 'invalid-input: 缺少该 kind 的必填字段或项目作用域' }
      }
      return resultOf(await runtime.remember(built.input, context))
    },
  )

  add(
    'omb_recall',
    '用户提到“上次/之前/原来的决定”，或当前任务需要项目状态、旧结论、错误签名、相关链接时调用。默认只返回当前有效（active）条目；问“去年/迁移之前是什么”时给 timeFrom/timeTo 或 includeSuperseded=true 查历史，结果会标注“已被取代/已被证伪”，不能当当前事实。沿链接/思维链展开用 expand；旧事实改用 includeSuperseded。空结果=无强相关记忆，不是库里没有；不要用低相关结果凑答案。',
    toolParameters(recallSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(recallSchema, rawArgs, RECALL_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
      return resultOf(await runtime.recall(parsed.data, context))
    },
  )

  add(
    'omb_update',
    '实体有明确 id、需要改属性/状态/标题时调用。status/title/time 用顶层；状态机更新必须带 expectedRevision（从 recall/history 读取），会自动存档历史快照。chain 的 group 是整体替换而不是追加：必须包含全部现有成员（先 recall/expand 取当前 group），只传新增成员会删除其余成员；group=[] 清空。嵌套链也允许。归档/取消归档用 omb_admin。',
    toolParameters(updateSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(updateSchema, rawArgs, UPDATE_ARRAY_LIMITS)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
      const rawAttrs = parsed.data.attrs as Record<string, RawAttributeValue | null> | undefined
      const patch: PatchEntityInput = {
        id: parsed.data.id,
        ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
        ...(rawAttrs !== undefined ? { attrs: rawAttrs } : {}),
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.time !== undefined ? { time: parsed.data.time } : {}),
        ...(parsed.data.category !== undefined ? { category: parsed.data.category } : {}),
        ...(parsed.data.group !== undefined ? { group: parsed.data.group } : {}),
        ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
        ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
      }
      return resultOf(await runtime.update(patch, context))
    },
  )

  add(
    'omb_link',
    '两个实体之间存在依赖/来源/冲突/合并自等关系时调用；relation 用短英文。relation=supersedes 是生命周期操作：from 是取代者（新结论）、to 是被取代者（旧结论），旧条目会在同一事务里变成 superseded 并退出普通召回（不需要再 archive）；reason/effectiveAt 可选。需要建组用 omb_remember(kind=chain)。',
    toolParameters(linkSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(linkSchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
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
    '需要查看状态机历史版本，或确认一条记忆是否已被取代/被谁取代、有效期从何时到何时时调用；历史不可回滚，只返回快照与生命周期事实。',
    toolParameters(historySchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(historySchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
      return resultOf(await runtime.history(parsed.data.id, parsed.data.limit ?? 20, context))
    },
  )

  add(
    'omb_status',
    '需要确认数据库/队列/嵌入/索引是否可用时调用。只报实测读数；未测量会明确写“未测量”。',
    toolParameters(z.object({})),
    async () => resultOf(await runtime.status()),
  )

  add(
    'omb_admin',
    '需要查看审计、回滚某次后台操作、手工归档/取消归档、取代/证伪一条记忆，或重放 dead outbox 事件时调用；supersede 需要 targetId（旧）+ newId（新），retract 需要 targetId（被证伪）；rollback 只支持有 inverse 的审计记录；replay 用 outboxId 或 topic 二选一（都缺省会被拒绝），把 dead 行重置为 pending 并写一条 outbox-replay 审计。',
    toolParameters(adminSchema),
    async (rawArgs, exec) => {
      const parsed = parseToolArgs(adminSchema, rawArgs)
      if (!parsed.ok) return { ok: false, text: parsed.text }
      const context = await runtime.context(exec)
      if (context === undefined) return { ok: false, text: 'missing-session: 无法确定会话/项目' }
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
