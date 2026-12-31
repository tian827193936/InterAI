import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runningDaemon } from '../src/client.ts'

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

export function runServer(file: string, args: string[]) {
  return new Promise<boolean>(done => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: root, windowsHide: true, stdio: 'ignore'
    })
    child.once('error', () => done(false))
    child.once('exit', code => done(code === 0))
  })
}

type Supervisor = {
  lock: string
  port: number
  startDaemon: () => boolean
  run: () => Promise<boolean>
  log: Report
  wait?: (ms: number) => Promise<void>
  now?: () => number
}

// The OS releases a named pipe when its owner exits, including abnormal exits.
// It is only a mutex. There is no command or network listener on this channel.
export async function supervise({ lock, port, startDaemon, run, log, wait = sleep, now = Date.now }: Supervisor) {
  const gate = createServer(socket => socket.destroy())
  const acquired = await new Promise<boolean>(done => {
    gate.once('error', () => done(false))
    gate.listen(lock, () => done(true))
  })
  if (!acquired) return log('supervisor-already-running-or-unavailable')
  try {
    let delay = 2000
    let daemonReady = false
    while (true) {
      if (!await freePort(port)) return log('port-in-use')
      // Official CLI start is idempotent when another Codex client is already running.
      if (!daemonReady) daemonReady = startDaemon()
      if (daemonReady) {
        const started = now()
        log('starting')
        if (await run()) return log('stopped')
        if (now() - started >= 60_000) delay = 2000
      }
      log((daemonReady ? 'server-exit' : 'daemon-unavailable') + ' retry-ms=' + delay)
      await wait(delay)
      delay = Math.min(60_000, delay * 2)
    }
  } finally {
    gate.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const port = args[0] === '--parallel' ? 4327 : 4317
  await supervise({
    lock: '\\\\.\\pipe\\InterAI-supervisor-' + port,
    port,
    startDaemon() {
      try {
        runningDaemon()
        return true
      } catch { /* Start the official daemon only when it is unavailable. */ }
      const result = spawnSync('cmd.exe', ['/d', '/c', 'codex.cmd', 'app-server', 'daemon', 'start'], {
        cwd: root, windowsHide: true, stdio: 'ignore', timeout: 20_000
      })
      return result.status === 0
    },
    run: () => runServer(join(root, 'src', 'server.ts'), args),
    log: report
  }).catch(() => {
    report('supervisor-error')
    process.exitCode = 1
  })
}
