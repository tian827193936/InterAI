import { execFile, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

type Report = (event: string) => void
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Never log arguments, environment variables, project names or command output.
function report(event: string) {
  try {
    const folder = join(process.env.LOCALAPPDATA || homedir(), 'InterAI')
    mkdirSync(folder, { recursive: true })
    const log = join(folder, 'startup.log')
    if (existsSync(log) && statSync(log).size >= 64 * 1024) writeFileSync(log, '')
    appendFileSync(log, new Date().toISOString() + ' ' + event + '\n')
  } catch { /* Diagnostics must not prevent recovery. */ }
}

function freePort(port: number) {
  return new Promise<boolean>(done => {
    const probe = createServer()
    probe.once('error', () => done(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
  })
}

export function runServer(file: string, args: string[], signal?: AbortSignal) {
  return new Promise<boolean>(done => {
    if (signal?.aborted) return done(true)
    const child = spawn(process.execPath, [file, ...args], {
      cwd: root, windowsHide: true, stdio: signal ? ['pipe', 'ignore', 'ignore'] : 'ignore'
    })
    let deadline: NodeJS.Timeout | undefined
    function stop() {
      child.stdin?.end()
      deadline = setTimeout(() => {
        // Only the child created above belongs to this supervisor.
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 5000).unref()
    }
    function finish(clean: boolean) {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      done(clean)
    }
    child.stdin?.on('error', () => {}) // The service may already have honored npm stop.
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', () => finish(false))
    child.once('exit', code => finish(code === 0))
  })
}

type Supervisor = {
  lock: string
  port: number
  desktop?: boolean
  startDaemon: (signal?: AbortSignal) => boolean | Promise<boolean>
  run: (signal?: AbortSignal) => Promise<boolean>
  log: Report
  wait?: (ms: number) => Promise<void>
  now?: () => number
}

// The OS releases a named pipe when its owner exits, including abnormal exits.
// It is only a mutex. There is no command or network listener on this channel.
export async function supervise({ lock, port, desktop, startDaemon, run, log, wait, now = Date.now }: Supervisor) {
  // A tray process holds this pipe open for the lifetime of the service. EOF
  // is delivered even when the tray exits without running its cleanup handler.
  const owner = desktop ? new AbortController() : undefined
  const signal = owner?.signal
  const stop = () => owner?.abort()
  if (desktop) {
    process.stdin.once('end', stop).once('close', stop).once('error', stop).resume()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  }
  const gate = createServer(socket => socket.destroy())
  try {
    const acquired = await new Promise<boolean>(done => {
      gate.once('error', () => done(false))
      gate.listen(lock, () => done(true))
    })
    if (!acquired) return log('supervisor-already-running-or-unavailable')
    let delay = 2000
    let daemonReady = false
    while (true) {
      if (!await freePort(port)) return log('port-in-use')
      signal?.throwIfAborted()
      // Official CLI start is idempotent when another Codex client is already running.
      if (!daemonReady) daemonReady = await startDaemon(signal)
      signal?.throwIfAborted()
      if (daemonReady) {
        const started = now()
        log('starting')
        if (await run(signal) || signal?.aborted) return log('stopped')
        if (now() - started >= 60_000) delay = 2000
      }
      log((daemonReady ? 'server-exit' : 'daemon-unavailable') + ' retry-ms=' + delay)
      if (wait) await wait(delay)
      else await sleep(delay, undefined, { signal })
      delay = Math.min(60_000, delay * 2)
    }
  } catch (error) {
    if (!signal?.aborted) throw error
    log('stopped')
  } finally {
    if (gate.listening) gate.close()
    if (desktop) {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      process.stdin.destroy()
    }
  }
}

// Async CLI calls let a closing tray interrupt startup, including the initial
// daemon health check. These fixed arguments never include project paths.
const exec = promisify(execFile)
async function ensureDaemon(signal?: AbortSignal) {
  const windows = process.platform === 'win32'
  const command = windows ? 'cmd.exe' : 'codex'
  const args = [...(windows ? ['/d', '/c', 'codex.cmd'] : []), 'app-server', 'daemon']
  const options = { cwd: root, windowsHide: true, signal }
  try {
    const { stdout } = await exec(command, [...args, 'version'], { ...options, timeout: 10_000 })
    if (JSON.parse(stdout).status === 'running') return true
  } catch { /* Start the official daemon only when it is unavailable. */ }
  signal?.throwIfAborted()
  try {
    await exec(command, [...args, 'start'], { ...options, timeout: 20_000 })
    return true
  } catch { return false }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const desktop = args[0] === '--desktop'
  const port = args[desktop ? 1 : 0] === '--parallel' ? 4327 : 4317
  await supervise({
    lock: '\\\\.\\pipe\\InterAI-supervisor-' + port,
    port, desktop,
    startDaemon: ensureDaemon,
    run: signal => runServer(join(root, 'src', 'server.ts'), args, signal),
    log: report
  }).catch(() => {
    report('supervisor-error')
    process.exitCode = 1
  })
}
