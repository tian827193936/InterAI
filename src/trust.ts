import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { TrustedDevice } from './access.ts'

export type TrustedEndpoint = {
  ip: string; cert: string; private: string; devices: TrustedDevice[]
}
export type TrustStore = {
  read: (scope: string) => TrustedEndpoint | undefined
  write: (scope: string, endpoint: TrustedEndpoint | undefined) => void
}

// Keep the key and the plaintext off the command line. DPAPI binds the encrypted
// bytes to this Windows user and the extra entropy binds them to one gateway.
function dpapi(operation: 'Protect' | 'Unprotect', input: Buffer, entropy: string) {
  const executable = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $scope = [Text.Encoding]::ASCII.GetBytes('${entropy}')
    $result = [Security.Cryptography.ProtectedData]::${operation}(
      $bytes, $scope, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `
  const run = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 8_000, input: input.toString('base64'),
    maxBuffer: 128 * 1024, stdio: ['pipe', 'pipe', 'ignore']
  })
  if (run.status !== 0 || !run.stdout?.length) throw new Error('Windows 设备授权存储不可用')
  return Buffer.from(run.stdout.toString('ascii'), 'base64')
}

export function windowsTrustStore(root = process.env.LOCALAPPDATA): TrustStore | undefined {
  if (process.platform !== 'win32' || !root || !isAbsolute(root) || !process.env.SystemRoot) return
  const folder = join(root, 'InterAI', 'trusted')
  function location(scope: string) {
    const hash = createHash('sha256').update(scope).digest('hex')
    return { hash, file: join(folder, hash + '.dpapi') }
  }
  return {
    read(scope) {
      const { hash, file } = location(scope)
      let encrypted: Buffer
      try { encrypted = readFileSync(file) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      if (encrypted.length > 64 * 1024) throw new Error('无效的设备授权文件')
      return JSON.parse(dpapi('Unprotect', encrypted, hash).toString('utf8'))
    },
    write(scope, value) {
      const { hash, file } = location(scope)
      if (!value) return rmSync(file, { force: true })
      const data = dpapi('Protect', Buffer.from(JSON.stringify(value), 'utf8'), hash)
      mkdirSync(folder, { recursive: true })
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } finally { rmSync(temp, { force: true }) }
    }
  }
}
