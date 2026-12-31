import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { connect, type Daemon, type Rpc } from './client.ts'
import { daemonCommand } from './codex-cli.ts'
import { projectKey, visitThreads } from './projects.ts'
import type { TailStatus } from './tailscale.ts'

type Counts = { directories: number; threads: number }
export type DiagnosticReport = {
  cli: { available: boolean; version?: string }
  daemon: { state: 'running' | 'offline' | 'unavailable' | 'unreachable'; version?: string }
  index: { current: Counts | null; all: Counts | null }
  lan: number | null
  tailscale: TailStatus['state']
}

type Checks = {
  networks: () => { name: string }[]
  tail: (force: boolean) => Promise<TailStatus>
  readDaemon?: () => Promise<Daemon>
  readCli?: () => Promise<string>
  open?: typeof connect
}

const execute = promisify(execFile)

// Reuse the tray-selected CLI, including cmd.exe's fixed shim prefix on Windows.
// Neither command starts the daemon. A missing daemon can leave --version usable.
async function queryVersion(cliOnly = false) {
  const { file, args, cwd } = daemonCommand('version')
  const command = cliOnly ? [...args.slice(0, -3), '--version'] : args
  const { stdout } = await execute(file, command, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024
  })
  return stdout.trim()
}

function version(value: unknown) {
  if (typeof value !== 'string') return
  return /^(?:codex-cli )?v?(\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)\.?\d{1,5})?)$/.exec(value)?.[1]
}

async function count(rpc: Rpc, allProviders: boolean): Promise<Counts | null> {
  const directories = new Set<string>()
  let threads = 0
  try {
    await visitThreads(rpc, item => {
      directories.add(projectKey(item.cwd))
      threads++
    }, true, allProviders)
    return { directories: directories.size, threads }
  } catch {
    // A failed page must never appear as a complete count or a zero.
    return null
  }
}

async function inspectCodex({
  readDaemon = async () => JSON.parse(await queryVersion()),
  readCli = () => queryVersion(true), open = connect
}: Checks) {
  const report: Pick<DiagnosticReport, 'cli' | 'daemon' | 'index'> = {
    cli: { available: false }, daemon: { state: 'unavailable' }, index: { current: null, all: null }
  }
  let daemon: Daemon
  try {
    daemon = await readDaemon()
    if (typeof daemon?.status !== 'string') throw new Error()
    report.cli = { available: true, version: version(daemon.cliVersion) }
  } catch {
    try {
      const found = version(await readCli())
      if (found) report.cli = { available: true, version: found }
    } catch { /* Never forward CLI output or errors to the browser. */ }
    return report
  }
  if (daemon.status !== 'running') {
    report.daemon.state = 'offline'
    return report
  }
  report.daemon = { state: 'unreachable', version: version(daemon.appServerVersion) }
  if (!daemon.managedCodexPath || !isAbsolute(daemon.managedCodexPath)) return report
  const client = await open(daemon, 'interai_diagnostics').catch(() => null)
  if (!client) return report
  report.daemon.state = 'running'
  // Bound the entire scan including pagination. Disconnect only this probe.
  const deadline = setTimeout(client.close, 10_000)
  try {
    const [current, all] = await Promise.all([count(client.rpc, false), count(client.rpc, true)])
    report.index = { current, all }
    return report
  } finally {
    clearTimeout(deadline)
    client.close()
  }
}

export async function diagnostics(checks: Checks): Promise<DiagnosticReport> {
  let lan: number | null = null
  try { lan = new Set(checks.networks().map(n => n.name)).size }
  catch { /* A network failure must not suppress a useful Codex result. */ }
  const [codex, tailscale] = await Promise.all([
    inspectCodex(checks),
    Promise.resolve().then(() => checks.tail(true)).then(t => t.state).catch(() => 'unavailable' as const)
  ])
  return { ...codex, lan, tailscale }
}
