import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Rpc } from '../src/client.ts'
import { diagnostics } from '../src/diagnostics.ts'

const daemon = {
  status: 'running', managedCodexPath: resolve('PRIVATE/codex.exe'),
  cliVersion: '0.179.0', appServerVersion: '0.180.0'
}
const first = { id: 'PRIVATE-a', cwd: resolve('PRIVATE/project'), preview: 'PRIVATE' }
const second = { id: 'PRIVATE-b', cwd: resolve('PRIVATE/other'), name: 'PRIVATE' }
const failure = async () => { throw new Error('PRIVATE') }
const checks = {
  readDaemon: async () => daemon,
  readCli: failure,
  networks: () => [{ name: 'PRIVATE' }, { name: 'PRIVATE' }],
  tail: async () => ({ state: 'ready' as const, ip: '100.80.90.31' }),
  open: failure
}

function client(page: (params: Record<string, unknown>) => object) {
  const requests: { method: string; params: Record<string, unknown> }[] = []
  const rpc = new Rpc(raw => {
    const request = JSON.parse(raw)
    requests.push(request)
    rpc.receive(JSON.stringify({ id: request.id, result: page(request.params) }))
  })
  return { rpc, requests, open: async () => ({ rpc, close: () => rpc.disconnect() }) }
}

test('环境诊断只读索引，区分服务商、合并分页并仅返回统计结果', async () => {
  const { open, requests, rpc } = client(({ cursor, modelProviders }) => {
    if (!cursor) return { data: [first, { id: 'PRIVATE', cwd: 'relative' }], nextCursor: 'page2' }
    return { data: modelProviders ? [first, second, { ...second, id: 'PRIVATE-c' }] : [first] }
  })
  const result = await diagnostics({ ...checks, open })
  assert.deepEqual(result, {
    cli: { available: true, version: '0.179.0' },
    daemon: { state: 'running', version: '0.180.0' },
    index: { current: { directories: 1, threads: 1 }, all: { directories: 2, threads: 3 } },
    lan: 1, tailscale: 'ready'
  })
  assert.equal(requests.length, 4)
  assert.equal(requests.filter(r => 'modelProviders' in r.params).length, 2)
  for (const { method, params } of requests) {
    assert.equal(method, 'thread/list')
    assert.equal(params.useStateDbOnly, true)
    assert.equal(params.archived, false)
    assert.deepEqual(params.sourceKinds, ['cli', 'vscode', 'exec', 'appServer'])
    if ('modelProviders' in params) assert.deepEqual(params.modelProviders, [])
  }
  await assert.rejects(rpc.call('thread/list'), /已关闭/)
})

test('索引为空与部分分页失败分开显示，网络异常不影响会话检测', async () => {
  for (const repeat of [true, false]) {
    const { open, rpc } = client(({ cursor, modelProviders }) => {
      if (!modelProviders) return { data: [] }
      if (cursor && !repeat) throw new Error('PRIVATE')
      return { data: [first], nextCursor: 'repeated' }
    })
    const result = await diagnostics({ ...checks, open, networks() { throw new Error('PRIVATE') }, tail: failure })
    assert.deepEqual(result.index, { current: { directories: 0, threads: 0 }, all: null })
    assert.equal(result.lan, null)
    assert.equal(result.tailscale, 'unavailable')
    assert.ok(!JSON.stringify(result).includes('PRIVATE'))
    await assert.rejects(rpc.call('thread/list'), /已关闭/)
  }
})

test('检测不到后台服务时另查 CLI，拒绝将命令输出作为版本号返回', async () => {
  for (const [readCli, cli] of [
    [failure, { available: false }],
    [async () => 'codex-cli 0.180.0 PRIVATE', { available: false }],
    [async () => 'codex-cli 0.180.0', { available: true, version: '0.180.0' }]
  ] as const) {
    const found = await diagnostics({ ...checks, readDaemon: failure, readCli, networks: () => [] })
    assert.deepEqual(found.cli, cli)
    assert.equal(found.daemon.state, 'unavailable')
    assert.deepEqual(found.index, { current: null, all: null })
    assert.equal(found.lan, 0)
    assert.equal(found.tailscale, 'ready')
  }
})

test('后台服务未启动、路径无效或连接失败时不读取会话，不暴露原始错误', async () => {
  let attempts = 0
  const open = async () => { attempts++; return failure() }
  const stopped = await diagnostics({ ...checks, open, readDaemon: async () => ({ ...daemon, status: 'stopped' }) })
  assert.equal(stopped.daemon.state, 'offline')
  const invalid = await diagnostics({
    ...checks, open, readDaemon: async () => ({
      ...daemon, managedCodexPath: 'relative', cliVersion: 'PRIVATE', appServerVersion: 'PRIVATE'
    })
  })
  assert.equal(invalid.daemon.state, 'unreachable')
  assert.equal(attempts, 0)
  const missing = await diagnostics({ ...checks, open })
  assert.equal(attempts, 1)
  assert.equal(missing.daemon.state, 'unreachable')
  for (const report of [stopped, invalid, missing]) {
    assert.deepEqual(report.index, { current: null, all: null })
    assert.ok(!JSON.stringify(report).includes('PRIVATE'))
  }
})
