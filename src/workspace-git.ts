import { execFile } from 'node:child_process'
import { access, constants, lstat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { allowedPath, checkedPath, readProjectFile } from './workspace-files.ts'
import { WorkspaceError, type GitChange, type GitDiff, type GitStatus } from './workspace-types.ts'

const execute = promisify(execFile)
const windows = process.platform === 'win32'
const nullFile = windows ? 'NUL' : '/dev/null'
const maxDiff = 128 * 1024
const maxChanges = 300

// Resolve via absolute PATH entries before changing directories. In particular,
// Windows must not implicitly look for git.exe in the project being viewed.
async function executable() {
  const dirs = (process.env.PATH ?? '').split(delimiter).map(s => s.trim().replace(/^"(.*)"$/, '$1'))
  if (windows) {
    for (const base of [process.env.ProgramFiles, process.env.ProgramW6432]) {
      if (base) dirs.push(join(base, 'Git', 'cmd'))
    }
  }
  for (const dir of new Set(dirs.filter(isAbsolute))) {
    const file = join(dir, windows ? 'git.exe' : 'git')
    try { await access(file, constants.X_OK); return file } catch { /* Try the next PATH directory. */ }
  }
  throw new WorkspaceError('未找到 Git，请在电脑安装 Git 并重启 InterAI。')
}

async function repository(cwd: string) {
  const root = await checkedPath(cwd, '')
  // Pin both paths. In a shared subfolder Git must never discover a parent
  // repository, or follow a linked worktree's gitdir into another directory.
  const metadata = join(root, '.git')
  const info = await lstat(metadata).catch(() => null)
  if (!info) throw new WorkspaceError('当前项目不是 Git 仓库根目录。')
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new WorkspaceError('仅支持项目内有独立 .git 目录的仓库。')
  }
  for (const name of ['config', 'HEAD', 'index', 'commondir', 'refs', 'objects', 'objects/info', 'objects/info/alternates']) {
    const item = await lstat(join(metadata, name)).catch(error => {
      if (error.code !== 'ENOENT') throw new WorkspaceError('无法读取 Git 仓库信息。')
      return null
    })
    if (item && (item.isSymbolicLink() || name === 'commondir' || name === 'objects/info/alternates')) {
      throw new WorkspaceError('该仓库使用外部 Git 数据目录，无法预览。')
    }
  }
  const file = await executable()
  // Pass only OS runtime settings. Never inherit a parent Git command's index,
  // repository, filters, credentials, external diff program or tracing options.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    TMP: process.env.TMP, LANG: 'C', HOME: nullFile, XDG_CONFIG_HOME: nullFile,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile, GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'
  }
  async function run(args: string[], maxBuffer: number) {
    try {
      const { stdout } = await execute(file, [
        '--no-pager', '--no-optional-locks', '--literal-pathspecs', '--no-replace-objects',
        '--git-dir=.git', '--work-tree=.', '-c', 'core.fsmonitor=', '-c', 'core.hooksPath=' + nullFile,
        '-c', 'core.quotePath=false', '-c', 'core.attributesFile=' + nullFile,
        '-c', 'core.excludesFile=' + nullFile, '-c', 'diff.autoRefreshIndex=false', ...args
      ], { cwd: root, env, encoding: 'buffer', windowsHide: true, timeout: 6000, maxBuffer, killSignal: 'SIGKILL' })
      return { bytes: stdout, truncated: false }
    } catch (error) {
      const e = error as { code?: string; stdout?: Buffer; killed?: boolean }
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && e.stdout?.length === maxBuffer) {
        return { bytes: e.stdout, truncated: true }
      }
      if (e.killed) throw new WorkspaceError('读取 Git 超时，请稍后刷新。')
      throw new WorkspaceError('无法读取 Git，请在电脑检查仓库状态和访问权限。')
    }
  }
  // Even status can invoke a custom clean filter. Check key names only, before
  // any worktree scan, and never expand arbitrary repository config includes.
  const config = await run(['config', '--local', '--no-includes', '--name-only', '--list', '-z'], 64 * 1024)
  if (config.truncated || config.bytes.toString().split('\0').some(key =>
    /^(?:include(?:if)?\.|filter\.|extensions\.(?:worktreeconfig|partialclone)|remote\..*\.promisor|diff\.orderfile)/i.test(key))) {
    throw new WorkspaceError('仓库包含外部配置、过滤器或部分克隆设置，请在电脑上查看 Git。')
  }
  return run
}

type Run = Awaited<ReturnType<typeof repository>>

async function status(cwd: string, run: Run, only?: string): Promise<GitStatus> {
  const output = await run(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--untracked-files=all', '--ignore-submodules=all', '--renames'], 512 * 1024)
  const list = output.bytes.toString('utf8').split('\0')
  list.pop() // trailing empty string or last incomplete record
  const result: GitStatus = { kind: 'status', branch: '', changes: [], partial: output.truncated }
  const candidates: GitChange[] = []
  for (let i = 0; i < list.length; i++) {
    const record = list[i]
    if (record.startsWith('# branch.head ')) {
      const name = record.slice(14)
      result.branch = name === '(detached)' ? '分离 HEAD' : name
      continue
    }
    if (record.startsWith('# ')) continue
    if (candidates.length === maxChanges) { result.partial = true; break }
    // Porcelain v2 records have a fixed number of metadata fields followed by
    // the unquoted path. Renames include a second NUL-terminated source path.
    const tag = record[0]
    const fields = tag === '?' ? 1 : tag === '1' ? 8 : tag === '2' ? 9 : tag === 'u' ? 10 : 0
    if (!fields) { result.partial = true; continue }
    const from = tag === '2' ? list[++i] : undefined
    const parts = record.split(' ')
    const path = parts.slice(fields).join(' ')
    if (only && path !== only) continue
    const xy = tag === '?' ? '??' : record.slice(2, 4).replaceAll('.', ' ')
    // Also skip deleted or replaced symbolic links and gitlinks. Filesystem
    // checks alone cannot identify a link present only in the old Git tree.
    const special = tag !== '?' && parts.slice(3, tag === 'u' ? 7 : 6)
      .some(mode => mode === '120000' || mode === '160000')
    if (special || !allowedPath(path) || (tag === '2' && (!from || !allowedPath(from)))) {
      result.partial = true
      continue
    }
    candidates.push({ path, index: xy[0], worktree: xy[1], ...(from ? { from } : {}) })
  }
  async function validate(change: GitChange) {
    try {
      for (const name of change.from ? [change.path, change.from] : [change.path]) {
        const absolute = await checkedPath(cwd, name, true)
        // A file replaced by a directory would make Git expand the pathspec
        // recursively, even in literal mode. Only view single-file patches.
        const item = await lstat(absolute).catch(e => {
          if (e.code !== 'ENOENT') throw e
        })
        if (item && !item.isFile()) return
      }
      return change
    } catch { /* The file changed or is not eligible for preview. */ }
  }
  for (let i = 0; i < candidates.length; i += 12) {
    const checked = await Promise.all(candidates.slice(i, i + 12).map(validate))
    for (const item of checked) {
      if (item) result.changes.push(item)
      else result.partial = true
    }
  }
  return result
}

export async function gitStatus(cwd: string) {
  return status(cwd, await repository(cwd))
}

function patch(path: string, staged: boolean, bytes: Buffer, truncated: boolean): GitDiff {
  const binary = () => new WorkspaceError('此文件不是 UTF-8 文本，无法显示差异。')
  if (bytes.includes(0)) throw binary()
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, maxDiff), { stream: truncated }) }
  catch { throw binary() }
  if (/^Binary files .* differ$/m.test(text)) throw new WorkspaceError('二进制文件无法显示文本差异。')
  return { kind: 'diff', path, staged, text, truncated }
}

export async function gitDiff(cwd: string, path: string, staged: boolean): Promise<GitDiff> {
  if (!allowedPath(path)) throw new WorkspaceError('无法查看该文件的差异。')
  const run = await repository(cwd)
  const { changes } = await status(cwd, run, path)
  const change = changes.find(row => row.path === path &&
    (staged ? row.index !== ' ' && row.index !== '?' : row.worktree !== ' '))
  if (!change) throw new WorkspaceError('未找到这项改动，请刷新 Git 状态。')
  if (change.worktree === '?') {
    const file = await readProjectFile(cwd, path)
    const lines = file.text ? file.text.replace(/\n$/, '').split('\n') : []
    const hunk = lines.length ? '@@ -0,0 +1,' + lines.length + ' @@\n+' + lines.join('\n+') + '\n' : ''
    const bytes = Buffer.from('--- /dev/null\n+++ b/' + path + '\n' + hunk)
    return patch(path, false, bytes, file.truncated || bytes.length > maxDiff)
  }
  const source = staged && change.from ? [change.from] : []
  const diff = await run(['diff', ...(staged ? ['--cached'] : []), '--no-ext-diff', '--no-textconv',
    '--no-color', '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/',
    '--find-renames', '--', path, ...source], maxDiff)
  if (!diff.bytes.length) throw new WorkspaceError('改动已更新，请刷新 Git 状态。')
  return patch(path, staged, diff.bytes, diff.truncated)
}
