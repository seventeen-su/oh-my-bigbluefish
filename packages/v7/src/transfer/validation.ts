import { TransferError } from './errors.js'
import { PORTABLE_FORMAT, PORTABLE_FORMAT_VERSION, type PortableSnapshot } from './types.js'

function snapshotError(message: string): never {
  throw new TransferError('invalid-snapshot', message)
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) snapshotError(`${label} 必须是对象`)
  return value as Record<string, unknown>
}

function textOf(value: unknown, label: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) snapshotError(`${label} 必须是不超过 ${max} 字符的非空字符串`)
  return value
}

function optionalText(value: unknown, label: string, max = 512): void {
  if (value !== undefined && (typeof value !== 'string' || value.length > max)) snapshotError(`${label} 必须是不超过 ${max} 字符的字符串`)
}

function listOf(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) snapshotError(`${label} 必须是数组`)
  return value
}

function assertProjects(value: unknown): void {
  const refs = new Set<string>()
  const kinds = new Set(['git-remote', 'git-common', 'workspace', 'legacy-path', 'orphan'])
  const projects = listOf(value, 'projects')
  if (projects.length > 5_000) throw new TransferError('snapshot-too-large', '快照项目超过 5000 条')
  for (const [index, item] of projects.entries()) {
    const project = recordOf(item, `projects[${index}]`)
    const ref = textOf(project['ref'], `projects[${index}].ref`, 64)
    if (refs.has(ref)) snapshotError(`projects.ref 重复：${ref}`)
    refs.add(ref)
    textOf(project['projectId'], `projects[${index}].projectId`)
    textOf(project['workspaceId'], `projects[${index}].workspaceId`)
    textOf(project['rootHint'], `projects[${index}].rootHint`, 80)
    const identityKind = textOf(project['identityKind'], `projects[${index}].identityKind`, 32)
    if (!kinds.has(identityKind)) snapshotError(`projects[${index}].identityKind 非法：${identityKind}`)
    optionalText(project['repositoryId'], `projects[${index}].repositoryId`)
    optionalText(project['branchId'], `projects[${index}].branchId`)
    optionalText(project['pathSuffixHash'], `projects[${index}].pathSuffixHash`)
    if (project['legacyKeys'] !== undefined) {
      for (const key of listOf(project['legacyKeys'], `projects[${index}].legacyKeys`)) {
        textOf(key, `projects[${index}].legacyKeys[]`, 512)
      }
    }
  }
}

// 旧快照的可选字段允许重复序号以外的多值，但实体绑定和必填字段只能有一个真值。
const BINDING_FIELDS = new Set(['id', 'scope', 'chainRole', 'profileOwner', 'profileKey'])

function assertAttributes(value: unknown, label: string, kind: string): void {
  const attributes = listOf(value, label)
  if (attributes.length > 1_000) snapshotError(`${label} 属性超过 1000 条`)
  const keys = new Set<string>()
  const singleton = new Set([...BINDING_FIELDS, ...(kind === 'memory' ? ['category']
    : kind === 'chain' ? ['title', 'group'] : ['title', 'status', 'time'])])
  for (const [index, item] of attributes.entries()) {
    const attribute = recordOf(item, `${label}[${index}]`)
    const name = textOf(attribute['name'], `${label}[${index}].name`, 128)
    if (name.trim() !== name || name === '__proto__' || [...name].length > 120) snapshotError(`${label}[${index}].name 非法`)
    if (singleton.has(name)) {
      if (keys.has(name)) snapshotError(`${label} 重复的绑定或必填属性：${name}`)
      keys.add(name)
    }
    const ordinal = attribute['ordinal']
    if (typeof ordinal !== 'number' || !Number.isInteger(ordinal) || ordinal < 0 || ordinal > 2147483647) snapshotError(`${label}[${index}].ordinal 非法`)
    if (keys.has(`${name}\u0000${ordinal}`)) snapshotError(`${label} 存在重复的属性名/序号：${name}`)
    keys.add(`${name}\u0000${ordinal}`)
    if (attribute['valueKind'] !== 'static' && attribute['valueKind'] !== 'dynamic') snapshotError(`${label}[${index}].valueKind 非法`)
    textOf(attribute['source'], `${label}[${index}].source`, 512)
    if (attribute['confidence'] !== undefined && (typeof attribute['confidence'] !== 'number' || attribute['confidence'] < 0 || attribute['confidence'] > 1)) {
      snapshotError(`${label}[${index}].confidence 必须在 0..1`)
    }
  }
}

function assertEntities(value: unknown): void {
  const ids = new Set<string>()
  const kinds = new Set(['memory', 'state', 'chain', 'state_version'])
  for (const [index, item] of listOf(value, 'entities').entries()) {
    const entity = recordOf(item, `entities[${index}]`)
    const id = textOf(entity['id'], `entities[${index}].id`, 256)
    if (ids.has(id)) snapshotError(`实体 ID 重复：${id}`)
    ids.add(id)
    const kind = textOf(entity['kind'], `entities[${index}].kind`, 32)
    if (!kinds.has(kind)) snapshotError(`entities[${index}].kind 非法：${kind}`)
    if (entity['scope'] !== 'global' && entity['scope'] !== 'project') snapshotError(`entities[${index}].scope 非法`)
    if (entity['scope'] === 'project') optionalText(entity['projectRef'], `entities[${index}].projectRef`, 64)
    optionalText(entity['profileRef'], `entities[${index}].profileRef`, 64)
    optionalText(entity['contentKey'], `entities[${index}].contentKey`, 256)
    if (typeof entity['revision'] !== 'number' || !Number.isSafeInteger(entity['revision']) || entity['revision'] < 1) snapshotError(`entities[${index}].revision 非法`)
    if (typeof entity['pinned'] !== 'boolean' || typeof entity['isCurrent'] !== 'boolean') snapshotError(`entities[${index}] 缺少布尔字段`)
    textOf(entity['origin'], `entities[${index}].origin`, 512)
    textOf(entity['createdAt'], `entities[${index}].createdAt`, 64)
    textOf(entity['updatedAt'], `entities[${index}].updatedAt`, 64)
    const lifecycle = textOf(entity['lifecycle'], `entities[${index}].lifecycle`, 16)
    if (!['active', 'superseded', 'retracted', 'archived'].includes(lifecycle)) snapshotError(`entities[${index}].lifecycle 非法`)
    if (typeof entity['salience'] !== 'number' || entity['salience'] < 0 || entity['salience'] > 1) snapshotError(`entities[${index}].salience 非法`)
    optionalText(entity['archivedAt'], `entities[${index}].archivedAt`, 64)
    optionalText(entity['supersededBy'], `entities[${index}].supersededBy`, 256)
    optionalText(entity['versionOf'], `entities[${index}].versionOf`, 256)
    if (lifecycle === 'superseded' && entity['supersededBy'] === undefined) snapshotError(`entities[${index}] superseded 但缺少 supersededBy`)
    if (lifecycle === 'retracted' && entity['retractedAt'] === undefined) snapshotError(`entities[${index}] retracted 但缺少 retractedAt`)
    const attributes = listOf(entity['attributes'], `entities[${index}].attributes`)
    assertAttributes(attributes, `entities[${index}].attributes`, kind)
    const byName = new Map<string, Record<string, unknown>>()
    for (const raw of attributes) {
      const attribute = recordOf(raw, `entities[${index}].attributes[]`)
      byName.set(textOf(attribute['name'], `entities[${index}].attributes[].name`, 128), attribute)
    }
    const staticText = (name: string): string | undefined => {
      const attribute = byName.get(name)
      return attribute?.valueKind === 'static' && typeof attribute['value'] === 'string' ? attribute['value'] : undefined
    }
    if (kind === 'memory' && !['fact', 'clue', 'event'].includes(staticText('category') ?? '')) snapshotError(`entities[${index}] memory 缺少合法 category`)
    if (kind === 'chain' && (staticText('title') ?? '').trim().length === 0) snapshotError(`entities[${index}] chain 缺少 title`)
    if (kind === 'state') {
      const status = staticText('status')
      if (!['completed', 'in_progress', 'waiting', 'blocked', 'not_started', 'discarded'].includes(status ?? '')) snapshotError(`entities[${index}] state 缺少合法 status`)
      if ((staticText('title') ?? '').trim().length === 0) snapshotError(`entities[${index}] state 缺少 title`)
      const time = staticText('time')
      if (time === undefined || !Number.isFinite(Date.parse(time))) snapshotError(`entities[${index}] state 缺少合法 time`)
    }
    if (kind === 'state_version' && typeof entity['versionOf'] !== 'string') snapshotError(`entities[${index}] state_version 缺少 versionOf`)
  }
}

function assertRelations(root: Record<string, unknown>): void {
  const linkIds = new Set<string>()
  for (const [index, item] of listOf(root['links'], 'links').entries()) {
    const link = recordOf(item, `links[${index}]`)
    const id = textOf(link['id'], `links[${index}].id`, 256)
    if (linkIds.has(id)) snapshotError(`links ID 重复：${id}`)
    linkIds.add(id)
    textOf(link['fromId'], `links[${index}].fromId`, 256)
    textOf(link['toId'], `links[${index}].toId`, 256)
    textOf(link['relation'], `links[${index}].relation`, 64)
    if (typeof link['directed'] !== 'boolean') snapshotError(`links[${index}].directed 非法`)
    if (typeof link['strength'] !== 'number' || link['strength'] < 0 || link['strength'] > 1) snapshotError(`links[${index}].strength 非法`)
  }
  const memberKeys = new Set<string>()
  for (const [index, item] of listOf(root['chainMembers'], 'chainMembers').entries()) {
    const member = recordOf(item, `chainMembers[${index}]`)
    const chainId = textOf(member['chainId'], `chainMembers[${index}].chainId`, 256)
    const memberId = textOf(member['memberId'], `chainMembers[${index}].memberId`, 256)
    const key = `${chainId}\u0000${memberId}`
    if (memberKeys.has(key)) snapshotError(`chainMembers 重复：${chainId}/${memberId}`)
    memberKeys.add(key)
    if (typeof member['position'] !== 'number' || !Number.isInteger(member['position'])) snapshotError(`chainMembers[${index}].position 非法`)
  }
  for (const [index, item] of listOf(root['evidence'], 'evidence').entries()) {
    const evidence = recordOf(item, `evidence[${index}]`)
    textOf(evidence['id'], `evidence[${index}].id`, 256)
    textOf(evidence['entityId'], `evidence[${index}].entityId`, 256)
    textOf(evidence['sourceType'], `evidence[${index}].sourceType`, 64)
    if (!['user', 'tool', 'file', 'session', 'verification'].includes(evidence['sourceType'] as string)) snapshotError(`evidence[${index}].sourceType 非法`)
    textOf(evidence['sourceKeyHash'], `evidence[${index}].sourceKeyHash`, 128)
    textOf(evidence['contentHash'], `evidence[${index}].contentHash`, 128)
    textOf(evidence['observedAt'], `evidence[${index}].observedAt`, 64)
    if (!Number.isFinite(Date.parse(evidence['observedAt'] as string))) snapshotError(`evidence[${index}].observedAt 非法`)
    if (!['unverified', 'verified', 'refuted'].includes(evidence['verificationStatus'] as string)) snapshotError(`evidence[${index}].verificationStatus 非法`)
    if (typeof evidence['confidence'] !== 'number' || evidence['confidence'] < 0 || evidence['confidence'] > 1) snapshotError(`evidence[${index}].confidence 非法`)
  }
  const embeddingIds = new Set<string>()
  for (const [index, item] of listOf(root['embeddings'], 'embeddings').entries()) {
    const embedding = recordOf(item, `embeddings[${index}]`)
    const entityId = textOf(embedding['entityId'], `embeddings[${index}].entityId`, 256)
    if (embeddingIds.has(entityId)) snapshotError(`embeddings 实体重复：${entityId}`)
    embeddingIds.add(entityId)
    if (typeof embedding['dims'] !== 'number' || !Number.isInteger(embedding['dims']) || embedding['dims'] <= 0) snapshotError(`embeddings[${index}].dims 非法`)
    if (embedding['dims'] !== 512) snapshotError(`embeddings[${index}].dims 与本地 vector(512) 不一致`)
    textOf(embedding['model'], `embeddings[${index}].model`)
    const vector = listOf(embedding['vector'], `embeddings[${index}].vector`)
    if (vector.length !== embedding['dims']) snapshotError(`embeddings[${index}].vector 长度与 dims 不一致`)
    if (!vector.every(value => typeof value === 'number' && Number.isFinite(value))) snapshotError(`embeddings[${index}].vector 含非数值`)
  }
  for (const [index, item] of listOf(root['dependencies'], 'dependencies').entries()) {
    const dependency = recordOf(item, `dependencies[${index}]`)
    for (const field of ['sourceEntityId', 'targetEntityId'] as const) {
      textOf(dependency[field], `dependencies[${index}].${field}`, 256)
    }
  }
}

function assertDepth(root: Record<string, unknown>): void {
  // 不让异常深度击穿后续规范 JSON / 指纹计算的调用栈。
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }]
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!
    if (typeof value !== 'object' || value === null) continue
    if (depth > 64) snapshotError('快照 JSON 嵌套超过 64 层')
    if (!Array.isArray(value) && Object.keys(value).some(key => key.includes('\0'))) snapshotError('快照 JSON 键含 NUL')
    for (const item of Object.values(value)) {
      if (typeof item === 'string' && item.includes('\0')) snapshotError('快照 JSON 字符串含 NUL')
      if (typeof item === 'number' && !Number.isFinite(item)) snapshotError('快照 JSON 含非有限数值')
      if (typeof item === 'object' && item !== null) stack.push({ value: item, depth: depth + 1 })
    }
  }
}

export function assertSnapshot(value: PortableSnapshot): void {
  const root = recordOf(value, 'snapshot') as unknown as Record<string, unknown>
  if (root['format'] !== PORTABLE_FORMAT || root['formatVersion'] !== PORTABLE_FORMAT_VERSION) {
    throw new TransferError('unsupported-format', `不支持快照格式：${String(root['format'])} v${String(root['formatVersion'])}`)
  }
  assertDepth(root)
  textOf(root['createdAt'], 'createdAt', 64)
  const migrations = listOf(root['schemaMigrations'], 'schemaMigrations')
  if (!migrations.every(name => typeof name === 'string')) snapshotError('schemaMigrations 必须是字符串数组')
  const checksums = listOf(root['schemaChecksums'], 'schemaChecksums')
  for (const [index, item] of checksums.entries()) {
    const checksum = recordOf(item, `schemaChecksums[${index}]`)
    textOf(checksum['name'], `schemaChecksums[${index}].name`, 256)
    textOf(checksum['checksum'], `schemaChecksums[${index}].checksum`, 128)
  }
  assertProjects(root['projects'])
  const entities = listOf(root['entities'], 'entities')
  if (entities.length > 50_000) throw new TransferError('snapshot-too-large', '快照实体超过 50000 条')
  assertEntities(root['entities'])
  listOf(root['chainMembers'], 'chainMembers')
  assertRelations(root)
}

