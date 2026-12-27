import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createDatabaseCheck } from '../../../plugin/v7/client/database-status.js'
import { watchPanelEvents } from '../../../plugin/v7/client/events.js'

// 只测试事件控制器的输入、输出与时钟，不渲染页面。
function events() {
  vi.useFakeTimers()
  const page = new EventTarget()
  const display = new EventTarget()
  let visible = true, online = true
  const connect = vi.fn((_url: string) => Object.assign(new EventTarget(), { close: vi.fn() }))
  const read = vi.fn<NonNullable<Parameters<typeof createDatabaseCheck>[0]>>()
    .mockResolvedValue({ kind: 'verified', state: 'ready', pending: [] })
  const database = createDatabaseCheck(read)
  const changes = vi.fn()
  database.subscribe(changes)
  const session = {
    setActivity: vi.fn(), targetsChanged: vi.fn(), invalidateWaiting: vi.fn(), reconcile: vi.fn(), markWaitingStale: vi.fn(),
  }
  const disconnected = vi.fn()
  const dispose = watchPanelEvents(database, session, disconnected, {
    page, display, visible: () => visible, online: () => online, connect,
  })
  onTestFinished(() => { dispose(); database.dispose() })
  return {
    connect, read, changes, session, disconnected, dispose,
    source: () => connect.mock.results.at(-1)!.value as ReturnType<typeof connect>,
    focus: () => display.dispatchEvent(new Event('focus')),
    show(value: boolean) { visible = value; page.dispatchEvent(new Event('visibilitychange')) },
    network(value: boolean) { online = value; display.dispatchEvent(new Event(value ? 'online' : 'offline')) },
  }
}

afterEach(() => vi.useRealTimers())

describe('管理页事件订阅', () => {
  it('握手后补齐订阅前的变化；连续结构通知只查一次，相同结果不触发渲染', async () => {
    const { connect, source, session, read, changes, focus } = events()
    await Promise.resolve()
    expect(connect).toHaveBeenCalledExactlyOnceWith('/omb/transfer/events')
    expect(read).not.toHaveBeenCalled()
    source().dispatchEvent(new Event('open'))
    expect(session.reconcile).toHaveBeenCalledOnce()
    const message = (data: string) => source().dispatchEvent(new MessageEvent('message', { data }))
    for (let i = 0; i < 100; i++) message('database')
    message('activity:busy'); message('activity:idle'); message('activity:other'); message('unknown')
    expect(session.setActivity.mock.calls).toEqual([['busy'], ['idle']])
    expect(session.invalidateWaiting).not.toHaveBeenCalled()
    message('waiting'); message('targets')
    expect(session.invalidateWaiting).toHaveBeenCalledOnce()
    expect(session.targetsChanged).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(read).toHaveBeenCalledOnce()
    focus(); focus()
    await vi.advanceTimersByTimeAsync(100)
    expect(read).toHaveBeenCalledTimes(2)
    expect(changes).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('运行权限恢复时才要求重新加载完整清单，不把状态读取变成轮询', async () => {
    const { source, read, session } = events()
    read.mockResolvedValueOnce({ kind: 'verified', state: 'ready', pending: [], missingPermissions: true })
    await Promise.resolve()
    source().dispatchEvent(new Event('open'))
    await vi.advanceTimersByTimeAsync(100)
    expect(session.invalidateWaiting).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++) {
      source().dispatchEvent(new MessageEvent('message', { data: 'database' }))
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(session.invalidateWaiting).toHaveBeenCalledExactlyOnceWith(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('隐藏、断网或卸载时丢弃旧流和计时器；重连补读，迟到事件无效', async () => {
    const { connect, source, session, read, show, network, dispose, focus } = events()
    await Promise.resolve()
    const old = source()
    old.dispatchEvent(new Event('open'))
    show(false)
    expect(old.close).toHaveBeenCalledOnce()
    old.dispatchEvent(new MessageEvent('message', { data: 'waiting' }))
    old.dispatchEvent(new Event('error'))
    focus()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(session.invalidateWaiting).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    show(true); focus()
    source().dispatchEvent(new Event('open'))
    await vi.advanceTimersByTimeAsync(100)
    network(false)
    expect(session.markWaitingStale).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(connect).toHaveBeenCalledTimes(2)
    network(true)
    source().dispatchEvent(new Event('open'))
    expect(session.reconcile).toHaveBeenCalledTimes(3)
    dispose(); focus(); show(true)
    expect(source().close).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledTimes(3)
    expect(read).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('代理不发响应头时仍能开始检查；仅有限次退避，新的前台事件才重启连接', async () => {
    const { connect, source, disconnected, read, focus } = events()
    await vi.advanceTimersByTimeAsync(2_600)
    expect(read).toHaveBeenCalledOnce()
    expect(disconnected).toHaveBeenLastCalledWith(true)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(connect).toHaveBeenCalledTimes(4)
    expect(read).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    focus()
    source().dispatchEvent(new Event('open'))
    await vi.advanceTimersByTimeAsync(100)
    expect(disconnected).toHaveBeenLastCalledWith(false)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('刚挂载即卸载不创建连接；连接中断时清掉待写基准并在新连接核验', async () => {
    const first = events()
    first.dispose()
    const { source, session, dispose } = events()
    await Promise.resolve()
    expect(first.connect).not.toHaveBeenCalled()
    source().dispatchEvent(new Event('open'))
    source().dispatchEvent(new Event('error'))
    expect(session.markWaitingStale).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_000)
    source().dispatchEvent(new Event('open'))
    expect(session.reconcile).toHaveBeenCalledTimes(2)
    dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
})
