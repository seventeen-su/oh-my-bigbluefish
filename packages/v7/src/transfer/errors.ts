/** 可移植快照导入/导出的可预期失败；路由按 code 映射 HTTP 状态。 */
export class TransferError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'TransferError'
    this.code = code
  }
}
