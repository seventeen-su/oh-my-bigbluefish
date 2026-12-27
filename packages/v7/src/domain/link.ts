export interface Link {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly relation: string
  readonly directed: boolean
  readonly strength: number
  readonly source: string
  readonly origin: string
  readonly createdAt: string
  readonly archivedAt?: string
}

export interface LinkInput {
  readonly fromId: string
  readonly toId: string
  readonly relation: string
  readonly directed?: boolean
  readonly strength?: number
  readonly source?: string
  readonly origin?: string
  readonly allowArchived?: boolean
}

export interface Expansion {
  readonly entityId: string
  readonly hop: number
  readonly score: number
  readonly viaLinkId: string
  readonly fromId: string
  readonly relation: string
  /** 实际选中的扩展路径；chainId 也可仅描述链接目标所属的目录。 */
  readonly pathKind?: 'link' | 'chain'
  /** 由存储层核对版本的自动弱边。人工同名关系不适用。 */
  readonly associationStrength?: number
  readonly chainId?: string
  /** 思维链成员在链内的位置。 */
  readonly chainPosition?: number
}
