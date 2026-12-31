import { statSync } from 'node:fs'
import { win32 } from 'node:path'

function isFile(file: string) {
  try { return statSync(file).isFile() }
  catch { return false }
}

// A tray launch pins the exact CLI that passed detection. A terminal launch
// follows PATH order and also supports standard per-user installs before PATH refresh.
export function windowsCodex(env: NodeJS.ProcessEnv, available = isFile): string | undefined {
  const local = (path: string) => /^[a-z]:[\\/]/i.test(path)
  const pinned = env.INTERAI_CODEX_CLI
  if (pinned) {
    if (local(pinned) && /^codex\.(exe|cmd)$/i.test(win32.basename(pinned)) && available(pinned)) return pinned
    return
  }
  const folders = (env.PATH ?? env.Path ?? '').split(';').map(p => p.trim().replace(/^"(.*)"$/, '$1'))
  if (env.LOCALAPPDATA) folders.push(win32.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'))
  for (const root of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (root) folders.push(win32.join(root, 'OpenAI', 'Codex', 'bin'))
  }
  if (env.APPDATA) folders.push(win32.join(env.APPDATA, 'npm'))
  for (const dir of new Set(folders.filter(local))) {
    for (const file of ['codex.exe', 'codex.cmd']) {
      const path = win32.join(dir, file)
      if (available(path)) return path
    }
  }
}

export function daemonCommand(action: 'version' | 'start', platform = process.platform, env = process.env) {
  const args = ['app-server', 'daemon', action]
  if (platform !== 'win32') return { file: 'codex', args, cwd: undefined }
  const cli = windowsCodex(env)
  if (!cli) throw new Error('找不到 Codex CLI，请检查 codex.exe 或 codex.cmd 并重新检测。')
  if (/\.exe$/i.test(cli)) return { file: cli, args, cwd: undefined }
  // Keep the path out of the command string, even for folders with spaces or "&".
  return {
    file: win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/c', '.\\codex.cmd', ...args],
    cwd: win32.dirname(cli)
  }
}
