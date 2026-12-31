import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { cookieName, Devices, sessionSeconds, trustedSeconds } from '../src/access.ts'
import { startGateway } from '../src/gateway.ts'
import type { TailStatus } from '../src/tailscale.ts'
import { windowsTrustStore, type TrustedEndpoint, type TrustStore } from '../src/trust.ts'

const ip = '127.0.0.1'
const tail = '127.0.0.2'
const root = fileURLToPath(new URL('../web', import.meta.url))
const mode = { mode: 'tailscale' }

async function freePort(host: string) {
  const server = createServer()
  server.listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  assert.ok(address && typeof address === 'object')
  return address.port
}

async function fixture(t: TestContext, taskStatus?: (threadId: string, turnId: string) => Promise<string>) {
  const disk = new Map<string, TrustedEndpoint>()
  const trustStore: TrustStore = {
    read: key => structuredClone(disk.get(key)),
    write(key, value) {
      if (value) disk.set(key, structuredClone(value))
      else disk.delete(key)
    }
  }
  let state: TailStatus = { state: 'ready', ip: tail }
  let lanUp = true
  const settings = {
    root, port: 0, lanPort: await freePort(ip), remotePort: await freePort(tail),
    trustScope: 'project-A', trustStore, taskStatus,
    networks: () => lanUp ? [{ ip, name: 'loopback' }] : [], tailStatus: async () => state,
    onConnect() {}
  }
  let app = await startGateway(settings)
  t.after(() => app.close())
  async function restart(trustScope = settings.trustScope) {
    app.close()
    app = await startGateway({ ...settings, trustScope })
  }
  async function desktop(path: string, input?: object, expected = 200) {
    const response = await fetch(app.url + '/api/' + path, input && {
      method: 'POST', body: JSON.stringify(input),
      headers: { origin: app.url, 'content-type': 'application/json' }
    })
    assert.equal(response.status, expected)
    return response.json()
  }
  async function pair(remote = false, trusted = true) {
    const address = remote ? tail : ip
    const code = await desktop('invite', { ...(remote ? mode : {}), ip: address, trusted })
    assert.equal(code.trusted, trusted)
    const paired = await phone(code.url, 'pair', '', { code: code.code, trusted: !trusted })
    assert.equal(paired.status, 200)
    assert.equal(paired.body.trusted, trusted)
    assert.equal(paired.body.taskNotifications, !!taskStatus)
    assert.ok(paired.set.includes('Max-Age=' + (trusted ? trustedSeconds : sessionSeconds)))
    return { cookie: paired.set.split(';')[0], url: code.url, fingerprint: code.fingerprint }
  }
  async function phone(url: string, path: string, cookie: string, input?: object) {
    // Only use a disposable loopback certificate matching the local management page.
    const address = new URL(url)
    assert.ok([ip, tail].includes(address.hostname))
    const sock = connect({ host: address.hostname, port: Number(address.port), rejectUnauthorized: false })
    let ca: string
    try {
      await once(sock, 'secureConnect')
      const cert = sock.getPeerX509Certificate()
      const current = await desktop('manage')
      assert.ok(cert)
      assert.equal(cert.fingerprint256, (address.hostname === ip ? current : current.remote).fingerprint)
      ca = cert.toString()
    } finally { sock.destroy() }
    const req = request(url + '/api/' + path, {
      ca, agent: false, method: input ? 'POST' : 'GET',
      headers: { cookie, origin: url, 'content-type': 'application/json', 'user-agent': 'InterAI/Android' }
    })
    const response = once(req, 'response')
    req.end(input && JSON.stringify(input))
    const [result] = await response
    let data = ''
    for await (const chunk of result) data += chunk
    return { status: result.statusCode, body: JSON.parse(data), set: String(result.headers['set-cookie']?.[0]) }
  }
  return { disk, restart, desktop, phone, pair,
    setLan(value: boolean) { lanUp = value }, network(value: TailStatus) { state = value } }
}

test('局域网地址离线时暂停入口，恢复时保留原证书和配对，不影响外网', async t => {
  const { desktop, pair, phone, setLan } = await fixture(t)
  const lan = await pair()
  const remote = await pair(true)
  setLan(false)
  const paused = await desktop('manage')
  assert.equal(paused.paused, true)
  assert.equal(paused.devices.length, 1)
  await assert.rejects(phone(lan.url, 'info', lan.cookie), { code: 'ECONNREFUSED' })
  assert.equal((await phone(remote.url, 'info', remote.cookie)).body.paired, true)
  setLan(true)
  const resumed = await desktop('manage')
  assert.equal(resumed.paused, false)
  assert.equal(resumed.fingerprint, lan.fingerprint)
  assert.equal((await phone(lan.url, 'info', lan.cookie)).body.trusted, true)
})

test('只有桌面授权的 30 天设备可恢复，凭据只保存摘要且到期不会续期', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const devices = new Devices()
  const key = devices.pair(devices.issue(true).code, 'InterAI/Android')!
  const cookie = cookieName + '=' + key
  const expires = devices.lookup(cookie)?.expires
  assert.equal(expires, now + trustedSeconds * 1000)
  devices.pair(devices.issue().code, 'Other')
  const saved = devices.trusted()
  assert.equal(saved.length, 1)
  assert.ok(!JSON.stringify(saved).includes(key))
  now += sessionSeconds * 1000
  const restored = new Devices()
  restored.restore(saved)
  assert.equal(restored.lookup(cookie)?.expires, expires)
  now = expires!
  assert.equal(restored.lookup(cookie), undefined)
  restored.restore(saved)
  assert.equal(restored.list().length, 0)
})

test('重启保留原证书与长期设备，隔离项目与短期设备，撤销和退出可持久生效', async t => {
  const { restart, desktop, phone, pair, disk } = await fixture(t)
  const first = await pair()
  const second = await pair()
  const temp = await pair(false, false)
  const management = await desktop('manage')
  assert.equal(management.trustAvailable, true)
  assert.equal(management.devices[2].trusted, false)
  assert.equal(management.devices[0].digest, undefined)
  assert.equal(disk.size, 1)
  assert.equal([...disk.values()][0].devices.length, 2)
  await restart('project-B')
  assert.equal((await desktop('manage')).url, undefined)
  await restart()
  assert.equal((await desktop('manage')).fingerprint, first.fingerprint)
  const info = (await phone(first.url, 'info', first.cookie)).body
  assert.ok(info.paired && info.trusted)
  assert.equal(info.expires, management.devices[0].expires)
  assert.equal((await phone(temp.url, 'info', temp.cookie)).body.paired, false)
  assert.equal((await phone(first.url, 'task', first.cookie, { threadId: 'a', turnId: 'b' })).status, 404)
  await desktop('revoke', { id: management.devices[0].id })
  await restart()
  assert.equal((await phone(first.url, 'info', first.cookie)).body.paired, false)
  assert.equal((await phone(second.url, 'info', second.cookie)).body.paired, true)
  assert.equal((await phone(second.url, 'logout', second.cookie, {})).status, 200)
  await restart()
  assert.equal((await desktop('manage')).url, undefined)
  assert.equal(disk.size, 0)
  await restart('')
  await desktop('invite', { ip, trusted: true }, 409)
})

test('Tailscale 延迟上线只恢复原地址，关闭及离线撤销后不会重开监听', async t => {
  const { restart, desktop, phone, pair, disk, network } = await fixture(t)
  const mobile = await pair(true)
  network({ state: 'offline' })
  await restart()
  assert.equal((await desktop('manage')).remote.paused, true)
  await assert.rejects(phone(mobile.url, 'info', mobile.cookie), { code: 'ECONNREFUSED' })
  network({ state: 'ready', ip: tail })
  assert.equal((await desktop('manage')).remote.fingerprint, mobile.fingerprint)
  assert.equal((await phone(mobile.url, 'info', mobile.cookie)).body.trusted, true)
  await desktop('disable', mode)
  await restart()
  assert.equal((await desktop('manage')).remote.url, undefined)
  await pair(true)
  network({ state: 'offline' })
  await restart()
  const id = (await desktop('manage')).remote.devices[0].id
  await desktop('revoke', { ...mode, id })
  network({ state: 'ready', ip: tail })
  assert.equal((await desktop('manage')).remote.url, undefined)
  await pair(true)
  network({ state: 'ready', ip: '127.0.0.3' })
  await restart()
  assert.equal((await desktop('manage')).remote.url, undefined)
  assert.equal(disk.size, 0)
})

test('任务查询仅授权给已配对设备，校验标识，服务异常时不泄露内部错误', async t => {
  const ids = { threadId: 't_1', turnId: 'turn-1' }
  let requests = 0
  const { desktop, phone, pair } = await fixture(t, async (threadId, turnId) => {
    requests++
    if (threadId !== ids.threadId) throw new Error('private error')
    assert.equal(turnId, ids.turnId)
    return 'completed'
  })
  const { url, cookie } = await pair()
  assert.equal((await phone(url, 'info', cookie)).body.taskNotifications, true)
  await desktop('task', ids, 403)
  assert.equal((await phone(url, 'task', '', ids)).status, 403)
  for (const invalid of [null, '', 'a/b', 'x'.repeat(129)]) {
    assert.equal((await phone(url, 'task', cookie, { ...ids, turnId: invalid })).status, 400)
  }
  assert.equal(requests, 0)
  const failed = await phone(url, 'task', cookie, { ...ids, threadId: 'missing' })
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.body, {})
  const ok = await phone(url, 'task', cookie, ids)
  assert.deepEqual(ok.body, { state: 'completed' })
  await phone(url, 'logout', cookie, {})
  assert.equal((await phone(url, 'task', cookie, ids)).status, 403)
  assert.equal(requests, 2)
})

test('授权在查询中途被撤销时不返回已取到的任务状态', { timeout: 5_000 }, async t => {
  const running = Promise.withResolvers<void>()
  const done = Promise.withResolvers<string>()
  const { desktop, phone, pair } = await fixture(t, async () => {
    running.resolve()
    return done.promise
  })
  const { url, cookie } = await pair()
  const { id } = (await desktop('manage')).devices[0]
  const result = phone(url, 'task', cookie, { threadId: 'thread', turnId: 'turn' })
  await running.promise
  await desktop('revoke', { id })
  done.resolve('completed')
  assert.equal((await result).status, 403)
})

test('电脑 Tailscale 暂停超时只保留长期配对，临时授权和旧配对码失效', async t => {
  const { desktop, phone, pair, network } = await fixture(t)
  const mobile = await pair(true)
  const temporary = await pair(true, false)
  const { code } = await desktop('invite', { ip: tail, ...mode, trusted: true })
  network({ state: 'offline' })
  await desktop('manage')
  const later = Date.now() + 121_000
  t.mock.method(Date, 'now', () => later)
  network({ state: 'ready', ip: tail })
  const restored = (await desktop('manage')).remote
  assert.equal(restored.paused, false)
  assert.equal(restored.devices.length, 1)
  assert.equal((await phone(mobile.url, 'info', mobile.cookie)).body.paired, true)
  assert.equal((await phone(mobile.url, 'info', temporary.cookie)).body.paired, false)
  assert.equal((await phone(mobile.url, 'pair', '', { code })).status, 403)
})

test('Windows DPAPI 用当前用户加密持久化文件，移除后不可读取', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'interai-trust-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = windowsTrustStore(dir)!
  const value = { ip, cert: 'temporary certificate', private: 'test placeholder', devices: [] }
  store.write('test', value)
  const folder = join(dir, 'InterAI', 'trusted')
  const stored = readFileSync(join(folder, readdirSync(folder)[0]))
  assert.equal(stored.includes(value.private), false)
  assert.deepEqual(store.read('test'), value)
  store.write('test', undefined)
  assert.equal(store.read('test'), undefined)
})
