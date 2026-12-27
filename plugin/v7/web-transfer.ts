import { asRecord, methodOf, readService, type HostContextLike } from '../../packages/v7/src/adapters/dsh/host.js'

type HeadersLike = Readonly<Record<string, string | readonly string[] | undefined>>

interface RequestLike {
  readonly headers: HeadersLike
}

type Denial = {
  readonly status: 401 | 403 | 503
  readonly code: 'authentication-required' | 'authentication-unavailable' | 'owner-required' | 'origin-mismatch'
  readonly message: string
}

function singleHeader(headers: HeadersLike, name: string): string | undefined {
  const value = headers[name]
  return typeof value === 'string' ? value : value?.[0]
}

function sameOrigin(request: RequestLike, webServer: unknown): boolean {
  const site = singleHeader(request.headers, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false
  if (Array.isArray(request.headers.origin) || Array.isArray(request.headers.host)) return false
  const origin = singleHeader(request.headers, 'origin')
  if (origin === undefined) return true
  const host = singleHeader(request.headers, 'host')
  try {
    const url = new URL(origin)
    if (origin !== url.origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false
    // 与宿主一致，用 Origin 的协议归一化 Host 默认端口，兼容受信任的 HTTPS 反向代理。
    if (host !== undefined) return !/[\s/\\?#@]/u.test(host) && origin === new URL(`${url.protocol}//${host}`).origin
    const boundOrigin = methodOf(webServer, 'getOrigin')?.()
    return typeof boundOrigin === 'string' && origin === new URL(boundOrigin).origin
  } catch {
    return false
  }
}

const AUTH_REQUIRED: Denial = { status: 401, code: 'authentication-required', message: '导出/导入需要宿主认证' }
const AUTH_UNAVAILABLE: Denial = { status: 503, code: 'authentication-unavailable', message: '宿主认证暂不可用' }
const OWNER_REQUIRED: Denial = { status: 403, code: 'owner-required', message: '导出/导入只允许已认证的 owner' }
const ORIGIN_MISMATCH: Denial = { status: 403, code: 'origin-mismatch', message: '请求来源与当前实例不一致' }

/** 长连接必须跟随同一次准入的 Peer，不能为订阅再申请一个身份。 */
export function admitTransfer(
  ctx: HostContextLike | undefined,
  webServer: unknown,
  request: RequestLike,
  admittedPeer?: unknown,
): Denial | { readonly signal?: AbortSignal } {
  try {
    let peer = admittedPeer
    if (peer === undefined) {
      // 旧 WebServer 不向 handler 传 Peer。只有还声明 requestRejection 的 Connection
      // 才支持旧形状的 admit(req)；不能在新宿主没准入时退回另一条认证路径。
      const connection = readService(ctx, 'connection')
      if (methodOf(connection, 'requestRejection') === undefined) return OWNER_REQUIRED
      const admit = methodOf(connection, 'admit') as ((req: RequestLike) => unknown) | undefined
      if (admit === undefined) return AUTH_UNAVAILABLE
      const admission = asRecord(admit(request))
      if (admission?.['rejection'] === 401) return AUTH_REQUIRED
      if (admission?.['rejection'] === 403) return ORIGIN_MISMATCH
      if (admission === undefined || 'rejection' in admission || admission['peer'] === undefined) return AUTH_UNAVAILABLE
      peer = admission['peer']
    }
    const resolved = asRecord(peer)
    if (asRecord(resolved?.['principal'])?.['kind'] !== 'owner') return OWNER_REQUIRED
    const signal = resolved?.['signal']
    if (asRecord(signal)?.['aborted'] === true) return AUTH_REQUIRED
    if (!sameOrigin(request, webServer)) return ORIGIN_MISMATCH
    return { signal: signal instanceof AbortSignal ? signal : undefined }
  } catch {
    return AUTH_UNAVAILABLE
  }
}

/** 只接受 WebServer 或旧版 Connection 根据当前请求准入的 Peer。 */
export function transferRouteDenial(
  ctx: HostContextLike | undefined,
  webServer: unknown,
  request: RequestLike,
  admittedPeer?: unknown,
): Denial | undefined {
  const result = admitTransfer(ctx, webServer, request, admittedPeer)
  return 'status' in result ? result : undefined
}
