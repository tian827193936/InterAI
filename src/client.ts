import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { isAbsolute } from 'node:path'
import { Duplex } from 'node:stream'
import WebSocket from 'ws'
import { version } from './version.ts'

export type Daemon = {
  status: string
  managedCodexPath: string
  cliVersion: string
  appServerVersion: string
}

export function runningDaemon(): Daemon {
  const windows = process.platform === 'win32'
  const args = ['app-server', 'daemon', 'version']
  const info: Daemon = JSON.parse(execFileSync(
    windows ? 'cmd.exe' : 'codex',
    windows ? ['/d', '/c', 'codex.cmd', ...args] : args,
    { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }
  ))
  if (info.status !== 'running' || !info.managedCodexPath || !isAbsolute(info.managedCodexPath)) {
    throw new Error('没有找到运行中的 Codex App Server。请先检查 codex app-server daemon version。')
  }
  return info
}

export type ServerMessage = {
  id?: number | string
  method: string
  params: Record<string, unknown>
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

export class Rpc {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private send: (data: string) => void
  private closed = false
  onMessage?: (message: ServerMessage) => void
  onDisconnect?: () => void

  constructor(send: (data: string) => void) {
    this.send = send
  }

  receive(data: string) {
    if (this.closed) return
    const msg = JSON.parse(data)
    // Server requests and client requests have independent ID spaces.
    if (typeof msg.method === 'string') {
      this.onMessage?.(msg)
      return
    }
    const call = this.pending.get(msg.id)
    if (!call) return
    if (msg.error) call.reject(new Error('Codex RPC 错误 ' + msg.error.code))
    else call.resolve(msg.result)
  }

  reply(id: number | string, result: unknown) {
    if (!this.closed) this.send(JSON.stringify({ id, result }))
  }

  async call<T>(method: string, params: object = {}, timeout = 15_000): Promise<T> {
    if (this.closed) throw new Error('连接已关闭')
    const id = this.nextId++
    let timer: NodeJS.Timeout | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('请求超时')), timeout)
        this.pending.set(id, { resolve: value => resolve(value as T), reject })
        this.send(JSON.stringify({ id, method, params }))
      })
    } catch (error) {
      throw new Error(method + ' ' + (error as Error).message)
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  disconnect() {
    if (this.closed) return
    this.closed = true
    for (const call of this.pending.values()) call.reject(new Error('连接已关闭'))
    this.pending.clear()
    this.onMessage = undefined
    this.onDisconnect?.()
    this.onDisconnect = undefined
  }
}

export async function connect(daemon: Daemon, name = 'interai_probe') {
  // The WebSocket handshake runs over the proxy pipes, never a TCP port.
  const proxy = spawn(daemon.managedCodexPath, ['app-server', 'proxy'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  const pipes = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin })
  const ws = new WebSocket('ws://localhost/rpc', {
    createConnection: () => pipes as Socket,
    perMessageDeflate: false, handshakeTimeout: 5_000
  })
  const rpc = new Rpc(data => ws.send(data))
  function close() {
    rpc.disconnect()
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
    if (!pipes.destroyed) pipes.destroy()
    if (proxy.exitCode === null && !proxy.killed) proxy.kill()
  }
  pipes.on('error', close)
  proxy.once('error', close)
  proxy.once('exit', close)
  ws.on('error', close)
  ws.once('close', close)
  ws.on('message', raw => {
    try { rpc.receive(raw.toString()) } catch { close() }
  })
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(7_000) })
    await rpc.call('initialize', { clientInfo: { name, version } })
    ws.send(JSON.stringify({ method: 'initialized' }))
    return { rpc, close }
  } catch (error) {
    close()
    throw error
  }
}

export async function isLoaded(rpc: Rpc, threadId: string) {
  let cursor: string | null = null
  do {
    const page: { data: string[], nextCursor?: string } =
      await rpc.call('thread/loaded/list', { cursor })
    if (page.data.includes(threadId)) return true
    cursor = page.nextCursor ?? null
  } while (cursor)
  return false
}
