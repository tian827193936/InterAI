import { execFile } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export type TailStatus =
  | { state: 'ready'; ip: string }
  | { state: 'missing' | 'login' | 'offline' | 'no-adapter' | 'unavailable'; ip?: never }

const execute = promisify(execFile)

function programs() {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']
    return [...new Set(roots)].flatMap(root =>
      root && isAbsolute(root) ? [join(root, 'Tailscale', 'tailscale.exe')] : [])
  }
  if (process.platform === 'darwin') {
    return ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
  }
  return ['/usr/bin/tailscale', '/usr/local/bin/tailscale']
}

async function readLocalStatus() {
  for (const file of programs()) {
    try {
      const { stdout } = await execute(file, ['status', '--json', '--peers=false'], {
        windowsHide: true, timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024
      })
      return stdout
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return null
}

type Adapters = Record<string, { family: string; address: string; internal: boolean }[] | undefined>

function inspect(raw: string, adapters: () => Adapters): TailStatus {
  const data = JSON.parse(raw)
  switch (data?.BackendState) {
    case 'NeedsLogin':
    case 'NeedsMachineAuth':
      return { state: 'login' }
    case 'Starting':
    case 'Stopped':
    case 'NoState':
    case 'InUseOtherUser':
      return { state: 'offline' }
    case 'Running':
      if (data.Self?.Online === false) return { state: 'offline' }
      break
    default: return { state: 'unavailable' }
  }

  // A carrier network or another VPN can also assign an address in 100.64.0.0/10.
  const ips = new Set([data.Self?.TailscaleIPs, data.TailscaleIPs].flatMap(v => Array.isArray(v) ? v : []))
  for (const [name, addresses] of Object.entries(adapters())) {
    if (!/^tailscale(?:\d+| #?\d+)?$/i.test(name)) continue
    for (const { family, address, internal } of addresses ?? []) {
      if (internal || family !== 'IPv4' || !ips.has(address) || !isIPv4(address)) continue
      const [first, second] = address.split('.').map(Number)
      if (first === 100 && second >= 64 && second < 128) return { state: 'ready', ip: address }
    }
  }
  return { state: 'no-adapter' }
}

export function createTailStatus(
  read: () => Promise<string | null>, adapters: () => Adapters, now = () => performance.now()
) {
  let cached: TailStatus | undefined
  let expires = 0
  let pending: Promise<TailStatus> | undefined

  async function check(): Promise<TailStatus> {
    try {
      const raw = await read()
      return raw === null ? { state: 'missing' } : inspect(raw, adapters)
    } catch {
      // CLI errors can contain the complete status, including private peer metadata.
      return { state: 'unavailable' }
    }
  }

  return async function tailStatus(force = false): Promise<TailStatus> {
    if (pending) return pending
    if (!force && cached && now() < expires) return cached
    pending = check()
    try {
      cached = await pending
      expires = now() + 3000
      return cached
    } finally {
      pending = undefined
    }
  }
}

export const tailStatus = createTailStatus(readLocalStatus, networkInterfaces)
