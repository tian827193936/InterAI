import { X509Certificate } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createTLS, type Server as TLS } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { extname, join } from 'node:path'
import { generate } from 'selfsigned'
import QRCode from 'qrcode'
import { WebSocketServer, type WebSocket } from 'ws'
import type { projectAccess } from './projects.ts'
import { diagnostics } from './diagnostics.ts'
import { Devices, cookieName, sessionSeconds, trustedSeconds } from './access.ts'
import { tailStatus, type TailStatus } from './tailscale.ts'
import { MAX_MESSAGE_BYTES } from './images.ts'
import { windowsTrustStore, type TrustStore } from './trust.ts'

export function interfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, all]) =>
    (all ?? []).filter(a => a.family === 'IPv4' && !a.internal &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
      .map(({ address }) => ({ name, ip: address }))
  ).sort((a, b) => Number(/wlan|wi-?fi|无线/i.test(b.name)) - Number(/wlan|wi-?fi|无线/i.test(a.name)))
}

function assets(root: string) {
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
  }
  const files = new Map<string, { type: string; data: Buffer }>()
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const type = types[extname(file)]
    if (type) files.set(file === 'index.html' ? '/' : '/' + file.replaceAll('\\', '/'),
      { type, data: readFileSync(join(root, file)) })
  }
  if (!files.has('/')) throw new Error('请先执行 npm run build')
  return files
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > (req.url === '/api/projects' || req.url === '/api/projects/add' ? 128 * 1024 : 1024)) throw new Error()
  }
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object') throw new Error()
  return value
}

function json(res: ServerResponse, value: object, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

type Settings = {
  root: string; port: number; lanPort: number
  remotePort?: number; monitorMs?: number
  trustScope?: string; trustStore?: TrustStore
  projects?: ReturnType<typeof projectAccess>
  onProjectChange?: () => void
  taskStatus?: (threadId: string, turnId: string) => Promise<string>
  tailStatus?: (force?: boolean) => Promise<TailStatus>
  networks: typeof interfaces
  onConnect: (ws: WebSocket, valid: () => boolean) => void
  onShutdown?: () => void
}

type Endpoint = {
  devices: Devices
  port: number
  scope: string
  listener?: {
    server: TLS; host: string; ip: string; fingerprint: string; paused?: number
    keys: { cert: string; private: string }
  }
}

function listen(server: ReturnType<typeof createServer> | TLS, ip: string, port: number) {
  return new Promise<string>((resolve, reject) => {
    function failed(error: Error) {
      server.off('listening', ready)
      reject(error)
    }
    function ready() {
      server.off('error', failed)
      const addr = server.address()
      if (addr && typeof addr === 'object') resolve(ip + ':' + addr.port)
    }
    server.once('error', failed)
    server.listen(port, ip, ready)
  })
}

export async function startGateway(config: Settings) {
  const store = config.trustScope ? config.trustStore ?? windowsTrustStore() : undefined
  function endpoint(mode: string, port: number): Endpoint {
    const scope = JSON.stringify(['InterAI-v1', config.trustScope, config.port, mode, port])
    return { devices: new Devices(), port, scope }
  }
  const lan = endpoint('lan', config.lanPort)
  const remote = endpoint('tailscale', config.remotePort ?? 4319)
  const status = config.tailStatus ?? tailStatus
  const files = assets(config.root)
  const sockets = new Map<WebSocket, { endpoint?: Endpoint; id?: string }>()
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false })
  let starting = false
  let closed = false
  let monitoring = false
  let projectEpoch = 0

  function persist(endpoint: Endpoint) {
    const { listener, scope } = endpoint
    const devices = endpoint.devices.trusted()
    if (!listener || !store) throw new Error('无法保存设备授权')
    store.write(scope, devices.length
      ? { ip: listener.ip, cert: listener.keys.cert, private: listener.keys.private, devices }
      : undefined)
  }

  function revoke(endpoint: Endpoint, id: string) {
    const trusted = endpoint.devices.trusted().some(d => d.id === id)
    endpoint.devices.revoke(id)
    for (const [socket, owner] of sockets) {
      if (owner.endpoint === endpoint && owner.id === id) socket.close(4001)
    }
    if (trusted) {
      if (endpoint.listener?.paused && !endpoint.devices.list().length) {
        disable(endpoint)
        return true
      }
      try { persist(endpoint) }
      catch (error) {
        // Do not let a stale snapshot restore a revoked device after restart.
        store?.write(endpoint.scope, undefined)
        throw error
      }
    }
    return trusted
  }
  function disable(endpoint: Endpoint, temporarily = false) {
    const listener = endpoint.listener
    if (!listener) return
    if (temporarily) listener.paused ??= Date.now()
    else {
      endpoint.devices.clear()
      endpoint.listener = undefined
    }
    for (const [socket, owner] of sockets) {
      if (owner.endpoint === endpoint) socket.close(temporarily || closed ? 1012 : 4001)
    }
    if (listener.server.listening) listener.server.close()
    listener.server.closeAllConnections()
    if (!temporarily && !closed) store?.write(endpoint.scope, undefined)
  }

  async function resume(target: Endpoint) {
    const current = target.listener
    if (!current?.paused) return
    try {
      await listen(current.server, current.ip, Number(current.host.split(':')[1]))
      if (target.listener === current && !closed) current.paused = undefined
      else current.server.close()
    } catch { /* Retry on the next network check. */ }
  }

  // Only the IP verified against the signed-in Tailscale interface may serve
  // remote traffic. Never fall back to a wildcard or a LAN interface.
  async function reconcile(info: TailStatus) {
    const current = remote.listener
    if (closed || monitoring) return
    monitoring = true
    try {
      if (lan.listener) {
        const available = config.networks().some(n => n.ip === lan.listener?.ip)
        if (!lan.listener.paused && !available) disable(lan, true)
        else if (lan.listener.paused) {
          if (!lan.devices.list().length) disable(lan)
          else if (available) await resume(lan)
        }
      }
      if (!current || current !== remote.listener || closed) return
      if (info.state === 'login' || info.state === 'missing' ||
          (info.state === 'ready' && current.ip !== info.ip)) return disable(remote)
      if (current.paused && Date.now() - current.paused >= 120_000) {
        const records = remote.devices.trusted()
        if (!records.length) return disable(remote)
        remote.devices.restore(records)
      }
      if (info.state !== 'ready') {
        if (!current.paused) disable(remote, true)
      } else await resume(remote)
    } finally { monitoring = false }
  }
  const monitor = setInterval(() => {
    if ((remote.listener || lan.listener) && !monitoring) {
      const check = remote.listener ? status(true) : Promise.resolve<TailStatus>({ state: 'offline' })
      void check.then(reconcile).catch(() => console.warn('暂时无法同步手机入口状态。'))
    }
  }, config.monitorMs ?? 5000)
  monitor.unref()

  function describe(endpoint: Endpoint) {
    const { devices, listener } = endpoint
    return {
      ip: listener?.ip, url: listener && 'https://' + listener.host,
      fingerprint: listener?.fingerprint, devices: devices.list(), inviting: devices.inviting,
      inviteExpires: devices.inviteExpires, paused: !!listener?.paused
    }
  }

  function listenerFor(endpoint: Endpoint, ip: string, keys: { cert: string; private: string }) {
    const cert = new X509Certificate(keys.cert)
    if (!isIPv4(ip) || !cert.checkIP(ip) || Date.now() < cert.validFromDate.getTime() ||
        Date.now() >= cert.validToDate.getTime()) throw new Error('无效的手机入口证书')
    const server = createTLS({ key: keys.private, cert: keys.cert, minVersion: 'TLSv1.2' })
    register(server, endpoint)
    return { server, ip, host: ip + ':' + endpoint.port, fingerprint: cert.fingerprint256, keys }
  }

  function restore(target: Endpoint) {
    if (!store || !target.port) return
    try {
      const old = store.read(target.scope)
      if (!old) return
      target.devices.restore(old.devices)
      if (!target.devices.list().length) return store.write(target.scope, undefined)
      // Only start listening once the local network and exact address are verified.
      target.listener = { ...listenerFor(target, old.ip, { cert: old.cert, private: old.private }),
        paused: Date.now() }
    } catch {
      target.devices.clear()
      console.warn('未能恢复长期配对。请检查当前 Windows 用户并重新配对。')
    }
  }

  async function enable(endpoint: Endpoint, ip: string) {
    if (endpoint === remote) {
      const info = await status(true)
      await reconcile(info)
      if (info.state !== 'ready' || info.ip !== ip) throw new Error('Tailscale 未连接或地址已变化')
    } else if (!config.networks().some(n => n.ip === ip)) throw new Error('网卡地址已变更')
    if (endpoint.listener) {
      if (endpoint.listener.ip !== ip || endpoint.listener.paused) throw new Error('入口不可用')
      return endpoint.listener
    }
    const keys = await generate([{ name: 'commonName', value: 'InterAI' }], {
      algorithm: 'sha256', keySize: 2048,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 7, ip }] }
      ]
    })
    const listener = listenerFor(endpoint, ip, keys)
    listener.host = await listen(listener.server, ip, endpoint.port)
    if (closed) {
      listener.server.close()
      throw new Error('已关闭')
    }
    endpoint.listener = listener
    return endpoint.listener
  }

  async function route(req: IncomingMessage, res: ServerResponse, endpoint: Endpoint | undefined, origin: string) {
    const path = req.url ?? ''
    const device = endpoint?.devices.lookup(req.headers.cookie)
    if (req.method === 'GET') {
      const file = files.get(path)
      if (file) {
        res.writeHead(200, { 'Content-Type': file.type })
        return res.end(file.data)
      }
      if (path === '/api/info') return json(res, {
        local: !endpoint, paired: !endpoint || !!device,
        ...(!endpoint && config.projects?.needsSetup() ? { projectSetup: true } : {}),
        ...(config.trustScope || config.taskStatus ? {
          taskNotifications: !!config.taskStatus, trusted: !!device?.trusted, expires: device?.expires
        } : {})
      })
      if (!endpoint && path === '/api/projects' && config.projects) {
        try { return json(res, await config.projects.list()) }
        catch { return json(res, { error: '无法读取 Codex 项目，请检查电脑端服务。' }, 503) }
      }
      if (!endpoint && path === '/api/diagnostics') {
        return json(res, await diagnostics({ networks: config.networks, tail: status }))
      }
      if (!endpoint && path === '/api/manage') {
        const info = await status()
        await reconcile(info)
        return json(res, { networks: config.networks(), trustAvailable: !!store, ...describe(lan),
          remote: { ...describe(remote), ...info } })
      }
      return json(res, {}, 404)
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
      return json(res, {}, 403)
    }
    const input = await body(req)
    if (path === '/api/task') {
      const epoch = projectEpoch
      const authenticated = () => epoch === projectEpoch && !closed && !!device && !!endpoint?.listener && !endpoint.listener.paused &&
        endpoint.devices.lookup(req.headers.cookie)?.id === device.id
      if (!authenticated()) return json(res, {}, 403)
      if (!config.taskStatus) return json(res, {}, 404)
      const { threadId, turnId } = input
      const valid = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
      if (!valid(threadId) || !valid(turnId)) return json(res, {}, 400)
      let timeout: NodeJS.Timeout | undefined
      try {
        const state = await Promise.race([
          config.taskStatus(threadId, turnId),
          new Promise<never>((_, reject) => { timeout = setTimeout(reject, 10_000) })
        ])
        if (!authenticated()) return json(res, {}, 403)
        return json(res, { state })
      } catch { return json(res, {}, 503) }
      finally { clearTimeout(timeout) }
    }
    if (endpoint) {
      if (!endpoint.listener || endpoint.listener.paused) return json(res, {}, 403)
      const cookie = (key: string, seconds: number) => res.setHeader('Set-Cookie',
        cookieName + '=' + key + '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + seconds)
      if (path === '/api/pair' && typeof input.code === 'string') {
        const key = endpoint.devices.pair(input.code, req.headers['user-agent'] ?? '')
        if (!key) return json(res, { error: '配对码不正确或已失效，请在电脑上重新生成。' }, 403)
        const paired = endpoint.devices.lookup(cookieName + '=' + key)!
        try {
          const persisted = device && revoke(endpoint, device.id)
          if (paired.trusted && !persisted) persist(endpoint)
        } catch {
          endpoint.devices.revoke(paired.id)
          return json(res, { error: '无法保存设备授权，请在电脑上重新生成配对码。' }, 503)
        }
        cookie(key, paired.trusted ? trustedSeconds : sessionSeconds)
        return json(res, { ok: true, trusted: paired.trusted, expires: paired.expires,
          taskNotifications: !!config.taskStatus })
      }
      if (path === '/api/logout') {
        if (device) revoke(endpoint, device.id)
        cookie('', 0)
        return json(res, { ok: true })
      }
      return json(res, {}, 403)
    }
    if (path === '/api/projects/add' && config.projects) {
      try {
        const project = await config.projects.add(input.revision, input.path, input.pick)
        return json(res, { project })
      } catch (error) {
        return json(res, { error: error instanceof Error ? error.message : '无法添加目录。' }, 409)
      }
    }
    if (path === '/api/projects' && config.projects) {
      const previous = config.projects.current()
      let result
      try { result = await config.projects.save(input.revision, input.ids, input.allProviders, input.fileIds) }
      catch (error) {
        return json(res, { error: error instanceof Error ? error.message : '无法保存共享范围。' }, 409)
      }
      if (previous !== config.projects.current()) {
        // Invalidate old bridges and in-flight task reads before any queued work can resume.
        projectEpoch++
        config.onProjectChange?.()
        for (const ws of sockets.keys()) ws.close(1012)
      }
      return json(res, result)
    }
    if (input.mode !== undefined && input.mode !== 'lan' && input.mode !== 'tailscale') return json(res, {}, 400)
    const target = input.mode === 'tailscale' ? remote : lan
    if (path === '/api/revoke' && typeof input.id === 'string') {
      revoke(target, input.id)
      return json(res, { ok: true })
    }
    if (starting) return json(res, { error: '正在开启访问，请稍后再试' }, 409)
    if (path === '/api/shutdown' && config.onShutdown && input.service === 'interai') {
      res.once('finish', config.onShutdown)
      return json(res, { stopped: true })
    }
    if (path === '/api/disable') {
      disable(target)
      return json(res, { ok: true })
    }
    if (path === '/api/invite' && typeof input.ip === 'string') {
      if (config.projects?.needsSetup() && !config.projects.current().length) {
        return json(res, { error: '请先在「管理项目」中选择并保存共享目录。' }, 409)
      }
      if (input.trusted !== undefined && typeof input.trusted !== 'boolean') return json(res, {}, 400)
      if (input.trusted && (!store || !target.port)) {
        return json(res, { error: '此工作台不支持长期配对。' }, 409)
      }
      if (target.devices.list().length >= 8) return json(res, { error: '已配对 8 台设备，请先移除闲置设备。' }, 409)
      starting = true
      try {
        const { host, fingerprint, keys } = await enable(target, input.ip)
        if (input.trusted && new X509Certificate(keys.cert).validToDate.getTime() <
            Date.now() + (trustedSeconds + 180) * 1000) {
          return json(res, { error: '入口证书即将到期，请关闭并重新开启此入口后再长期配对。' }, 409)
        }
        const invite = target.devices.issue(input.trusted === true)
        const url = 'https://' + host
        const qr = await QRCode.toDataURL(url + '/#pair=' + invite.code, { margin: 2, width: 320 })
        return json(res, { ...invite, qr, url, fingerprint })
      } catch {
        return json(res, { error: target === remote ? '无法开启外网访问，请检查 Tailscale 连接和地址。' :
          '无法开启局域网访问，请检查网卡地址和端口是否可用。' }, 409)
      } finally { starting = false }
    }
    return json(res, {}, 404)
  }

  function register(server: ReturnType<typeof createServer> | TLS, endpoint?: Endpoint) {
    const host = () => !endpoint ? localHost : endpoint.listener?.server === server &&
      !endpoint.listener.paused ? endpoint.listener.host : undefined
    const origin = () => (endpoint ? 'https://' : 'http://') + host()
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (!host() || req.headers.host !== host()) return json(res, {}, 403)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' " +
        origin().replace(/^http/, 'ws') + "; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'")
      route(req, res, endpoint, origin()).catch(() => {
        if (!res.headersSent) json(res, { error: '请求无效' }, 400)
      })
    })
    server.on('upgrade', (req: IncomingMessage, socket, head: Buffer) => {
      const id = endpoint?.devices.lookup(req.headers.cookie)?.id
      const epoch = projectEpoch
      const valid = () => epoch === projectEpoch && !closed && !!host() && (!endpoint ||
        (!!id && endpoint.devices.lookup(req.headers.cookie)?.id === id))
      if (!host() || req.headers.host !== host() || req.headers.origin !== origin() ||
          req.url !== '/ws' || !valid() || sockets.size >= 24) return socket.destroy()
      wsServer.handleUpgrade(req, socket, head, ws => {
        sockets.set(ws, { endpoint, id })
        ws.once('close', () => sockets.delete(ws))
        ws.on('error', () => ws.terminate())
        config.onConnect(ws, valid)
      })
    })
  }
  const local = createServer()
  register(local)
  const localHost = await listen(local, '127.0.0.1', config.port)
  restore(lan)
  restore(remote)
  if (lan.listener || remote.listener) {
    if (config.projects?.needsSetup()) {
      config.projects.restoreLegacyDefault()
      config.onProjectChange?.()
    }
    starting = true
    try { await reconcile(await status(true)) }
    catch { console.warn('等待本机网络恢复后重试手机连接。') }
    finally { starting = false }
  }
  return {
    url: 'http://' + localHost,
    close() {
      closed = true
      clearInterval(monitor)
      disable(lan)
      disable(remote)
      for (const ws of sockets.keys()) ws.terminate()
      wsServer.close()
      local.close()
      local.closeAllConnections()
    }
  }
}
