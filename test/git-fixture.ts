import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

// Build each history in an independent local fixture, without user Git settings.
export function repository(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'interai git 仓库-'))
  const cwd = join(parent, '示例工程')
  mkdirSync(cwd)
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const path = (name: string) => join(cwd, name)
  const write = (name: string, text: string | Buffer) => writeFileSync(path(name), text)
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=' + nullFile,
    ...args
  ], {
    cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMP: process.env.TMP, TEMP: process.env.TEMP,
      HOME: nullFile, XDG_CONFIG_HOME: nullFile, GIT_CONFIG_GLOBAL: nullFile, GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0'
    }
  })
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'fixture')
  }
  return { cwd, path, write, git, commit }
}
