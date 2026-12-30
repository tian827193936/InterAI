import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTailStatus } from '../src/tailscale.ts'

const ip = '100.76.5.4'
const addr = (address: string) => ({ address, family: 'IPv4', internal: false })
const self = (address: string) => ({ BackendState: 'Running', Self: { Online: true, TailscaleIPs: [address] } })
const local = { Tailscale: [addr(ip)] }

function probe(data: object, adapters: Record<string, ReturnType<typeof addr>[]> = local) {
  return createTailStatus(async () => JSON.stringify(data), () => adapters)()
}

test('CLI 返回在线且本机 Tailscale 网卡匹配时，仅公开本机状态和地址', async () => {
  const data = { ...self(ip), User: { example: {} }, Peer: { example: {} }, AuthURL: 'private' }
  assert.deepEqual(await probe(data), { state: 'ready', ip })
  assert.deepEqual(await probe({ BackendState: 'Running', TailscaleIPs: ['fd7a::1', ip] },
    { tailscale0: [addr(ip)] }), { state: 'ready', ip })
  assert.deepEqual(await probe({ BackendState: 'Running', Self: { TailscaleIPs: [] }, TailscaleIPs: [ip] },
    { 'Tailscale 2': [addr(ip)] }), { state: 'ready', ip })
})

test('忽略其他网卡、未分配到本机的节点地址和不合格的网络地址', async () => {
  const other = '100.75.4.3'
  const data = { ...self(ip), Peer: { example: { TailscaleIPs: [other] } } }
  for (const adapter of ['WLAN', 'Radmin VPN', 'vEthernet (Tailscale)', 'TailscaleBackup']) {
    assert.deepEqual(await probe(data, { [adapter]: [addr(ip)], Tailscale: [addr(other)] }), { state: 'no-adapter' })
  }
  for (const value of [{ ...addr(ip), internal: true }, { ...addr(ip), family: 'IPv6' }]) {
    assert.deepEqual(await probe(data, { Tailscale: [value] }), { state: 'no-adapter' })
  }
  for (const address of ['100.63.255.255', '100.128.0.0', '100.65.999.3', '10.1.1.1', '192.168.1.2', 'fd7a::1']) {
    assert.deepEqual(await probe(self(address), { Tailscale: [addr(address)] }), { state: 'no-adapter' })
  }
  for (const address of ['100.64.0.0', '100.127.255.255']) {
    assert.deepEqual(await probe(self(address), { Tailscale: [addr(address)] }), { state: 'ready', ip: address })
  }
})

test('待登录、待批准及离线客户端不会因仍有地址而被识别为在线', async () => {
  for (const BackendState of ['NeedsLogin', 'NeedsMachineAuth']) {
    assert.deepEqual(await probe({ ...self(ip), BackendState }), { state: 'login' })
  }
  for (const BackendState of ['NoState', 'InUseOtherUser', 'Stopped', 'Starting']) {
    assert.deepEqual(await probe({ ...self(ip), BackendState }), { state: 'offline' })
  }
  assert.deepEqual(await probe({ BackendState: 'Running', Self: { Online: false }, TailscaleIPs: [ip] }),
    { state: 'offline' })
})

test('CLI 缺失、超时、格式错误及网卡不可用时只返回状态，不泄露报错内容', async () => {
  assert.deepEqual(await createTailStatus(async () => null, () => local)(), { state: 'missing' })
  const broken = (): never => { throw new Error('private') }
  assert.deepEqual(await createTailStatus(async () => broken(), () => local)(), { state: 'unavailable' })
  assert.deepEqual(await createTailStatus(async () => JSON.stringify(self(ip)), broken)(), { state: 'unavailable' })
  for (const raw of ['invalid', 'null', '{}', '{"BackendState":"unknown"}']) {
    assert.deepEqual(await createTailStatus(async () => raw, () => local)(), { state: 'unavailable' })
  }
})

test('共享进行中的查询，短缓存到期或用户强制刷新后读取最新状态', async () => {
  let calls = 0
  let time = 0
  let raw = JSON.stringify(self(ip))
  const status = createTailStatus(async () => { calls++; return raw }, () => local, () => time)
  const results = await Promise.all([status(), status(), status(true)])
  assert.equal(calls, 1)
  for (const result of results) assert.deepEqual(result, { state: 'ready', ip })
  time += 2000
  raw = '{"BackendState":"Stopped"}'
  assert.deepEqual(await status(), { state: 'ready', ip })
  assert.equal(calls, 1)
  assert.deepEqual(await status(true), { state: 'offline' })
  assert.equal(calls, 2)
  time += 3001
  raw = '{"BackendState":"NeedsLogin"}'
  assert.deepEqual(await status(), { state: 'login' })
  assert.equal(calls, 3)
})
