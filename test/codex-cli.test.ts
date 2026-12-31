import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { daemonCommand, windowsCodex } from '../src/codex-cli.ts'

const local = 'C:\\Users\\Example User\\AppData\\Local'
const roaming = 'C:\\Users\\Example User\\AppData\\Roaming'
const native = win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
const npm = win32.join(roaming, 'npm', 'codex.cmd')
const both = (file: string) => file === native || file === npm

test('原生 CLI 可从本地安装目录或有空格的 PATH 定位，兼容 npm', () => {
  assert.equal(windowsCodex({ LOCALAPPDATA: local }, both), native)
  assert.equal(windowsCodex({ APPDATA: roaming }, both), npm)
  assert.equal(windowsCodex({ PATH: '"' + win32.dirname(native) + '"' }, both), native)
  assert.equal(windowsCodex({ Path: win32.dirname(npm), LOCALAPPDATA: local }, both), npm)
  assert.equal(windowsCodex({ PATH: 'C:\\Codex' }, () => true), 'C:\\Codex\\codex.exe')
})

test('托盘探测的入口优先，入口失效时要求重新检测', () => {
  const env = { INTERAI_CODEX_CLI: native, PATH: win32.dirname(npm) }
  assert.equal(windowsCodex(env, both), native)
  assert.equal(windowsCodex(env, file => file === npm), undefined)
  assert.equal(windowsCodex({ INTERAI_CODEX_CLI: 'other.exe' }, () => true), undefined)
  assert.equal(windowsCodex({ PATH: '.;\\\\server\\files;relative' }, () => true), undefined)
})

test('查询与启动复用绝对路径，原生 EXE 不经 shell，CMD 只传固定参数', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'InterAI CLI & test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const exe = join(dir, 'codex.exe')
  const cmd = join(dir, 'codex.cmd')
  writeFileSync(exe, '')
  writeFileSync(cmd, '')
  for (const action of ['version', 'start'] as const) {
    const args = ['app-server', 'daemon', action]
    assert.deepEqual(daemonCommand(action, 'win32', { PATH: dir }), { file: exe, args, cwd: undefined })
    const shim = daemonCommand(action, 'win32', { INTERAI_CODEX_CLI: cmd })
    assert.equal(shim.cwd, dir)
    assert.deepEqual(shim.args, ['/d', '/c', '.\\codex.cmd', ...args])
    assert.equal(win32.basename(shim.file), 'cmd.exe')
  }
})

test('非 Windows 平台沿用 codex 命令', () => {
  assert.deepEqual(daemonCommand('version', 'linux', {}), {
    file: 'codex', args: ['app-server', 'daemon', 'version'], cwd: undefined
  })
})
