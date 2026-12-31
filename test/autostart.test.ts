import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runServer, supervise } from '../scripts/supervisor.ts'

function fixture() {
  const events: string[] = []
  const delays: number[] = []
  const name = 'interai-test-' + randomUUID()
  const options = {
    lock: process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name),
    port: 0,
    log: (e: string) => { events.push(e) },
    wait: async (ms: number) => { delays.push(ms) },
    startDaemon: () => true,
    run: async () => true
  }
  return { events, delays, options }
}

test('正常退出尊重 npm stop，进程异常退出后再次启动，不记录子进程输出', async () => {
  const { options, events, delays } = fixture()
  let attempts = 0
  await supervise({ ...options, run: () => {
    const code = ++attempts === 1 ? 1 : 0
    return runServer('-e', ["console.log('PRIVATE');process.exit(" + code + ')'])
  } })
  assert.equal(attempts, 2)
  assert.deepEqual(delays, [2000])
  assert.deepEqual(events, ['starting', 'server-exit retry-ms=2000', 'starting', 'stopped'])
})

test('Codex 未就绪时退避，间隔最长一分钟，稳定后故障从短间隔重试', async () => {
  const { options, delays } = fixture()
  let checks = 0, now = 0, starts = 0
  await supervise({ ...options, now: () => now, startDaemon: () => ++checks === 8,
    run: async () => { now += 65_000; return ++starts === 2 } })
  assert.equal(checks, 8)
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000, 60000, 60000, 2000])
})

test('多个启动请求只运行一份，释放互斥锁后可重新启动', async () => {
  const { options, events } = fixture()
  const { promise, resolve } = Promise.withResolvers<void>()
  const done = Promise.withResolvers<boolean>()
  const active = supervise({ ...options, run: () => { resolve(); return done.promise } })
  try {
    await promise
    await supervise(options)
    assert.deepEqual(events, ['starting', 'supervisor-already-running-or-unavailable'])
  } finally { done.resolve(true); await active }
  await supervise(options)
  assert.deepEqual(events.slice(2), ['stopped', 'starting', 'stopped'])
})

test('工作台端口被占用时不会接管或干扰已有进程', async t => {
  const { options, events } = fixture()
  const busy = createServer()
  busy.listen(0, '127.0.0.1')
  await once(busy, 'listening')
  t.after(() => busy.close())
  const address = busy.address()
  assert.ok(address && typeof address !== 'string')
  await supervise({ ...options, port: address.port, startDaemon: () => assert.fail() })
  assert.deepEqual(events, ['port-in-use'])
  assert.ok(busy.listening)
})
