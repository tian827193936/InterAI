import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:https'
import { test } from 'node:test'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { cookieName, Devices, parseRequest, sessionSeconds } from '../src/access.ts'
import { startGateway } from '../src/gateway.ts'

test('配对码到期与单次使用、设备到期和配对次数限制', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const devices = new Devices()
  const expired = devices.issue()
  assert.equal(expired.expires, now + 180_000)
  now = expired.expires
  assert.equal(devices.pair(expired.code, 'iPhone'), undefined)
  const invalidated = devices.issue()
  for (let n = 0; n < 5; n++) assert.equal(devices.pair('invalid', 'iPhone'), undefined)
  assert.equal(devices.inviting, false)
  assert.equal(devices.pair(invalidated.code, 'iPhone'), undefined)

  const { code } = devices.issue()
  const key = devices.pair(code, 'iPhone')
  assert.ok(key)
  assert.equal(devices.pair(code, 'Android'), undefined)
  const cookie = 'theme=light; ' + cookieName + '=' + key
  assert.equal(devices.lookup(cookie)?.label, 'iPhone')
  now += sessionSeconds * 1000
  assert.equal(devices.lookup(cookie), undefined)
  assert.deepEqual(devices.list(), [])
})

test('动作参数格式校验与白名单重建', () => {
  function parse(action: object, id = 3) {
    return parseRequest(JSON.stringify({ id, action }))
  }
  const create = { type: 'create', projectId: 'project' }
  assert.deepEqual(parse({ ...create, cwd: '/other', config: {} }), { id: 3, action: create })
  assert.equal(parse(create, -1), undefined)
  assert.equal(parseRequest('{'), undefined)
  const decision = { type: 'decide', threadId: 't', approvalId: 'a', allow: false }
  assert.deepEqual(parse(decision), { id: 3, action: decision })
  for (const bad of [
    { ...decision, allow: 'false' },
    { type: 'open', threadId: '' },
    { type: 'history', threadId: 't', cursor: 'a'.repeat(4097) },
    { type: 'send', threadId: 't', text: ' ' },
    { type: 'send', threadId: 't', text: 'x'.repeat(32_001) },
    { type: 'stop', threadId: 't' },
    { type: 'thread/archive', threadId: 't' }
  ]) assert.equal(parse(bad), undefined)
})

const ip = '127.0.0.1'
const settings = {
  root: fileURLToPath(new URL('../web', import.meta.url)),
  port: 0, lanPort: 0, networks: () => [{ ip, name: '测试' }]
}

test('电脑管理端提供静态站点，仅接受来自本机控制页的 JSON 配置', async t => {
  const gateway = await startGateway({ ...settings, onConnect() {} })
  t.after(() => gateway.close())
  const home = await fetch(gateway.url)
  assert.match(await home.text(), /<html/i)
  assert.equal(home.headers.get('cache-control'), 'no-store')
  const info = await fetch(gateway.url + '/api/info')
  assert.deepEqual(await info.json(), { local: true, paired: true })
  const url = gateway.url + '/api/disable'
  const headers = { origin: gateway.url, 'content-type': 'application/json' }
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'bad json' })).status, 400)
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 200)
})

// Read only the disposable test listener's certificate. Verify its fingerprint
// against the desktop response before sending any HTTP data to this listener.
async function trustedCertificate(url: string, fingerprint: string) {
  const host = new URL(url)
  assert.equal(host.hostname, ip)
  const socket = connect({ host: ip, port: Number(host.port), rejectUnauthorized: false })
  try {
    await once(socket, 'secureConnect')
    const cert = socket.getPeerX509Certificate()
    assert.ok(cert)
    assert.equal(cert.fingerprint256, fingerprint)
    return cert.toString()
  } finally {
    socket.destroy()
  }
}

test('回环 HTTPS 配对后区分设备与管理端，撤销只关闭目标设备，退出及关闭清理状态', {
  timeout: 15_000
}, async t => {
  const valid: (() => boolean)[] = []
  const gateway = await startGateway({
    ...settings, onConnect(_ws, check) { valid.push(check) }
  })
  t.after(() => gateway.close())
  async function desktop(path: string, data?: object) {
    const response = await fetch(gateway.url + '/api/' + path, data && {
      method: 'POST', headers: { origin: gateway.url, 'content-type': 'application/json' },
      body: JSON.stringify(data)
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  const invite = await desktop('invite', { ip })
  const origin: string = invite.url
  const ca = await trustedCertificate(origin, invite.fingerprint)
  assert.match(invite.code, /^\d{8}$/)
  assert.match(invite.qr, /^data:image\/png;base64,/)
  async function phone(path: string, cookie = '', data?: object) {
    const req = request(origin + '/api/' + path, {
      ca, agent: false, method: data ? 'POST' : 'GET',
      headers: { origin, cookie, 'user-agent': 'iPhone', 'content-type': 'application/json' }
    })
    const response = once(req, 'response')
    req.end(data && JSON.stringify(data))
    const [res] = await response
    let raw = ''
    for await (const chunk of res) raw += chunk
    return { status: res.statusCode, body: JSON.parse(raw), set: res.headers['set-cookie']?.[0] ?? '' }
  }
  assert.deepEqual((await phone('info')).body, { local: false, paired: false })
  const first = await phone('pair', '', { code: invite.code })
  assert.equal(first.status, 200)
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(first.set.includes(flag))
  assert.equal((await phone('pair', '', { code: invite.code })).status, 403)
  const cookie = first.set.split(';')[0]
  assert.deepEqual((await phone('info', cookie)).body, { local: false, paired: true })
  assert.equal((await phone('manage', cookie)).status, 404)
  assert.equal((await phone('diagnostics', cookie)).status, 404)
  assert.equal((await phone('projects', cookie)).status, 404)
  assert.equal((await phone('projects/add', cookie, { pick: true })).status, 403)
  assert.equal((await phone('disable', cookie, {})).status, 403)

  const id = (await desktop('manage')).devices[0].id
  const next = await desktop('invite', { ip })
  const other = (await phone('pair', '', { code: next.code })).set.split(';')[0]
  assert.notEqual(cookie, other)
  const ws = new WebSocket(origin.replace('https:', 'wss:') + '/ws', { ca, origin, headers: { cookie } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  assert.equal(valid[0](), true)
  const closed = once(ws, 'close')
  await desktop('revoke', { id })
  assert.equal((await closed)[0], 4001)
  assert.equal(valid[0](), false)
  assert.equal((await phone('info', cookie)).body.paired, false)
  assert.equal((await phone('info', other)).body.paired, true)
  assert.match((await phone('logout', other, {})).set, /Max-Age=0/)
  assert.equal((await phone('info', other)).body.paired, false)
  await desktop('disable', {})
  const state = await desktop('manage')
  assert.deepEqual(state.devices, [])
  assert.equal(state.url, undefined)
  assert.equal(state.inviting, false)
})
