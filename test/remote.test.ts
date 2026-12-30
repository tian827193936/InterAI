import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:https'
import { test, type TestContext } from 'node:test'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { startGateway } from '../src/gateway.ts'
import type { TailStatus } from '../src/tailscale.ts'

const wifi = '127.0.0.1'
const vpn = '127.0.0.2'
const remote = { mode: 'tailscale' }
const ready: TailStatus = { state: 'ready', ip: vpn }
const timeout = 15_000
type Invite = { url: string; code: string; fingerprint: string }

async function fixture(t: TestContext) {
  let tail: TailStatus = ready
  const settings = {
    root: fileURLToPath(new URL('../web', import.meta.url)),
    port: 0, lanPort: 0, remotePort: 0, monitorMs: 30,
    networks: () => [{ name: 'Wi-Fi', ip: wifi }],
    tailStatus: async () => tail,
    onConnect(ws: WebSocket, valid: () => boolean) {
      ws.on('message', () => ws.send(valid() ? 'connected' : 'expired'))
    }
  }
  const app = await startGateway(settings)
  t.after(() => app.close())
  async function desktop(path: string, data?: object, expected = true) {
    const res = await fetch(app.url + '/api/' + path, data && {
      method: 'POST', headers: { origin: app.url, 'content-type': 'application/json' },
      body: JSON.stringify(data)
    })
    if (expected) assert.equal(res.status, 200)
    else assert.ok(res.status >= 400 && res.status < 500)
    return res.json()
  }
  const invite = (ip = vpn): Promise<Invite> =>
    desktop('invite', ip === wifi ? { ip } : { ...remote, ip })
  return { desktop, invite, setTail(value: TailStatus) { tail = value } }
}

async function phone(t: TestContext, invite: Invite, ip = vpn) {
  const origin = invite.url
  const url = new URL(origin)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.hostname, ip)
  // Pin this disposable loopback listener's certificate before sending requests.
  const tls = connect({ host: ip, port: Number(url.port), rejectUnauthorized: false })
  let ca: string
  try {
    await once(tls, 'secureConnect')
    const cert = tls.getPeerX509Certificate()
    assert.ok(cert)
    assert.equal(cert.fingerprint256, invite.fingerprint)
    ca = cert.toString()
  } finally { tls.destroy() }
  async function call(path: string, cookie: string, data?: object) {
    const req = request(origin + '/api/' + path, {
      ca, agent: false, method: data ? 'POST' : 'GET',
      headers: { origin, cookie, 'content-type': 'application/json' }
    })
    const response = once(req, 'response')
    req.end(data && JSON.stringify(data))
    const [res] = await response
    let raw = ''
    for await (const chunk of res) raw += chunk
    return { status: res.statusCode, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }
  }
  async function pair(code = invite.code): Promise<string> {
    const result = await call('pair', '', { code })
    assert.equal(result.status, 200)
    assert.ok(result.cookie)
    return result.cookie
  }
  async function open(cookie: string) {
    const socket = new WebSocket(origin.replace('https:', 'wss:') + '/ws', { ca, origin, headers: { cookie } })
    t.after(() => socket.terminate())
    await once(socket, 'open')
    await checkConnected(socket)
    return socket
  }
  return { call, pair, open }
}

async function checkConnected(socket: WebSocket) {
  const ack = once(socket, 'message')
  socket.send('ping')
  assert.equal((await ack)[0].toString(), 'connected')
}

test('Tailscale 未就绪时不能开启远程入口，已有 Wi-Fi 配对不受影响', { timeout }, async t => {
  const { desktop, invite, setTail } = await fixture(t)
  const local = await phone(t, await invite(wifi), wifi)
  const cookie = await local.pair()
  const socket = await local.open(cookie)
  await desktop('invite', { ...remote, ip: wifi }, false)
  await desktop('invite', { ip: vpn }, false)
  for (const state of ['missing', 'login', 'offline', 'unavailable', 'no-adapter'] as const) {
    setTail({ state })
    await desktop('invite', { ...remote, ip: vpn }, false)
    const status = await desktop('manage')
    assert.equal(status.remote.state, state)
    assert.equal(status.remote.url, undefined)
    assert.equal(status.remote.inviting, false)
    assert.equal(status.devices.length, 1)
  }
  await checkConnected(socket)
})

test('两个入口的配对码、设备和撤销操作相互独立，停用 Wi-Fi 后保留远程连接', { timeout }, async t => {
  const { desktop, invite } = await fixture(t)
  const lanCode = await invite(wifi)
  let vpnCode = await invite()
  if (vpnCode.code === lanCode.code) vpnCode = await invite()
  const lan = await phone(t, lanCode, wifi)
  const mobile = await phone(t, vpnCode)
  assert.equal((await mobile.call('pair', '', { code: lanCode.code })).status, 403)
  assert.equal((await lan.call('pair', '', { code: vpnCode.code })).status, 403)
  const lanCookie = await lan.pair()
  const vpnCookie = await mobile.pair()
  assert.equal((await mobile.call('info', lanCookie)).body.paired, false)
  assert.equal((await lan.call('info', vpnCookie)).body.paired, false)
  const local = await lan.open(lanCookie)
  const remoteSocket = await mobile.open(vpnCookie)
  const active = await desktop('manage')
  assert.equal(active.url, lanCode.url)
  assert.equal(active.remote.url, vpnCode.url)
  assert.equal(active.remote.fingerprint, vpnCode.fingerprint)
  assert.equal(active.remote.devices.length, 1)
  assert.equal(active.devices.length, 1)
  await desktop('revoke', { ...remote, id: active.devices[0].id })
  await checkConnected(local)
  const closed = once(remoteSocket, 'close')
  await desktop('revoke', { ...remote, id: active.remote.devices[0].id })
  assert.equal((await closed)[0], 4001)
  assert.equal((await mobile.call('info', vpnCookie)).body.paired, false)
  await checkConnected(local)
  const fresh = await mobile.open(await mobile.pair((await invite()).code))
  const localClosed = once(local, 'close')
  await desktop('disable', {})
  await localClosed
  await checkConnected(fresh)
  assert.equal((await desktop('manage')).url, undefined)
  const remoteClosed = once(fresh, 'close')
  await desktop('disable', remote)
  await remoteClosed
  const stopped = (await desktop('manage')).remote
  assert.equal(stopped.url, undefined)
  assert.equal(stopped.inviting, false)
  assert.deepEqual(stopped.devices, [])
})

test('手机重连保留配对，电脑 Tailscale 地址更换后旧授权失效', { timeout }, async t => {
  const { desktop, invite, setTail } = await fixture(t)
  const lan = await phone(t, await invite(wifi), wifi)
  const local = await lan.open(await lan.pair())
  const mobile = await phone(t, await invite())
  const cookie = await mobile.pair()
  const first = await mobile.open(cookie)
  const disconnected = once(first, 'close')
  first.close()
  await disconnected
  const resumed = await mobile.open(cookie)
  await invite()
  const changed = once(resumed, 'close')
  const nextIP = '127.0.0.3'
  setTail({ state: 'ready', ip: nextIP })
  await changed
  const state = (await desktop('manage')).remote
  assert.equal(state.url, undefined)
  assert.equal(state.inviting, false)
  assert.deepEqual(state.devices, [])
  await checkConnected(local)
  const next = await phone(t, await invite(nextIP), nextIP)
  assert.equal((await next.call('info', cookie)).body.paired, false)
  const loggedIn = await next.open(await next.pair())
  const expired = once(loggedIn, 'close')
  setTail({ state: 'login' })
  assert.equal((await expired)[0], 4001)
  assert.deepEqual((await desktop('manage')).remote.devices, [])
  await checkConnected(local)
})

test('Tailscale 短暂离线暂停监听，同地址恢复后可重连，超过两分钟清空配对', { timeout }, async t => {
  const { desktop, invite, setTail } = await fixture(t)
  const invitation = await invite()
  const mobile = await phone(t, invitation)
  const cookie = await mobile.pair()
  const first = await mobile.open(cookie)
  const paused = once(first, 'close')
  setTail({ state: 'offline' })
  assert.equal((await paused)[0], 1012)
  await assert.rejects(mobile.call('info', cookie), { code: 'ECONNREFUSED' })
  await desktop('invite', { ...remote, ip: vpn }, false)
  setTail(ready)
  const resumed = (await desktop('manage')).remote
  assert.equal(resumed.url, invitation.url)
  assert.equal(resumed.fingerprint, invitation.fingerprint)
  const live = await mobile.open(cookie)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const lost = once(live, 'close')
  setTail({ state: 'offline' })
  await lost
  now += 120001
  const after = (await desktop('manage')).remote
  assert.equal(after.state, 'offline')
  assert.equal(after.url, undefined)
  assert.deepEqual(after.devices, [])
  setTail(ready)
  assert.equal((await desktop('manage')).remote.url, undefined)
  const renewed = await phone(t, await invite())
  assert.equal((await renewed.call('info', cookie)).body.paired, false)
})
