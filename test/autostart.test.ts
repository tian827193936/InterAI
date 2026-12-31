import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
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

// Exercise both actual stdin pipes in separate Node processes. Mock the gateway
// before importing server.ts so no desktop port, credentials or Codex RPC are used.
function tray(t: TestContext, mode: 'normal' | 'npm' | 'startup' | 'retry', port = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'interai-tray-'))
  const marker = join(dir, 'service')
  const gateway = `
    import { writeFileSync } from 'node:fs'
    export function interfaces() { return [] }
    export async function startGateway(config) {
      const timer = setInterval(() => {}, 60000)
      writeFileSync(${JSON.stringify(marker)}, String(process.pid))
      if (${mode === 'npm'}) setImmediate(config.onShutdown)
      return {
        url: 'mock',
        close() {
          clearInterval(timer)
          writeFileSync(${JSON.stringify(marker + '.closed')}, String(process.pid))
        }
      }
    }
  `
  const server = `
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/src/gateway.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(gateway)} }
      return next(url, context)
    } })
    process.argv = [process.execPath, 'server.ts', '--desktop']
    await import('${new URL('../src/server.ts', import.meta.url).href}')
  `
  const monitor = `
    import { runServer, supervise } from '${new URL('../scripts/supervisor.ts', import.meta.url).href}'
    import { setTimeout as sleep } from 'node:timers/promises'
    await supervise({
      desktop: true, port: ${port}, lock: ${JSON.stringify(fixture().options.lock)},
      log: e => console.log(e),
      startDaemon: async signal => {
        if (${mode === 'startup'}) {
          console.log('waiting')
          await sleep(60000, undefined, { signal })
        }
        return ${mode !== 'retry'}
      },
      run: signal => runServer('--input-type=module', ['-e', ${JSON.stringify(server)}], signal)
    })
  `
  const proc = spawn(process.execPath, ['--input-type=module', '-e', monitor], {
    windowsHide: true, env: { ...process.env, LOCALAPPDATA: dir }, stdio: ['pipe', 'pipe', 'ignore']
  })
  let events = ''
  proc.stdout.on('data', raw => { events += raw })
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  return { proc, marker, events: () => events }
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 6000
  while (!condition()) {
    assert.ok(Date.now() < deadline, '未按期完成状态切换')
    await sleep(25)
  }
}

for (const stop of ['close', 'broken-pipe', 'supervisor-crash', 'npm'] as const) {
  test('桌面服务正常清理且不遗留子进程 · ' + stop, async t => {
    const { proc, marker, events } = tray(t, stop === 'npm' ? 'npm' : 'normal')
    await until(() => existsSync(marker))
    const pid = readFileSync(marker, 'utf8')
    if (stop === 'close') proc.stdin.end()
    if (stop === 'broken-pipe') proc.stdin.destroy()
    if (stop === 'supervisor-crash') proc.kill('SIGKILL')
    await until(() => proc.exitCode !== null || proc.signalCode !== null)
    await until(() => {
      try { process.kill(Number(pid), 0); return false }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
    })
    // Windows may terminate the whole child job on a hard kill of the
    // supervisor. Closing the tray pipe must always honor graceful shutdown.
    if (stop !== 'supervisor-crash') {
      assert.equal(proc.exitCode, 0)
      assert.match(events(), /stopped/)
      assert.equal(readFileSync(marker + '.closed', 'utf8'), pid)
    }
  })
}

for (const mode of ['startup', 'retry'] as const) {
  test('桌面托盘关闭可取消启动与退避 · ' + mode, async t => {
    const { proc, events, marker } = tray(t, mode)
    await until(() => events().includes(mode === 'startup' ? 'waiting' : 'retry-ms'))
    proc.stdin.end()
    await until(() => proc.exitCode !== null)
    assert.equal(proc.exitCode, 0)
    assert.match(events(), /stopped/)
    assert.equal(existsSync(marker), false)
  })
}

test('桌面托盘仍然持有管道时，端口冲突也能退出且不影响原监听', async t => {
  const busy = createServer()
  busy.listen(0, '127.0.0.1')
  await once(busy, 'listening')
  t.after(() => busy.close())
  const address = busy.address()
  assert.ok(address && typeof address !== 'string')
  const { proc, events, marker } = tray(t, 'normal', address.port)
  await until(() => proc.exitCode !== null)
  assert.equal(proc.exitCode, 0)
  assert.match(events(), /port-in-use/)
  assert.equal(existsSync(marker), false)
  assert.ok(busy.listening)
})
