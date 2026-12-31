import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { projectKey } from './project-path.ts'
import { WorkspaceError, type FileEntry, type FileTree, type FileView } from './workspace-types.ts'

const pageSize = 100
const scanLimit = 10_000
const previewBytes = 128 * 1024
const denied = '此路径不支持浏览。'
const changed = '文件或目录已变更，请刷新后重试。'

const privateNames = new Set([
  '.git', '.hg', '.svn', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.azure', '.codex',
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.gitconfig',
  '.htpasswd', '.password-store', '.config', '.local', '.secrets', '.terraform', '.vault-token',
  '.gcloud', '.gradle', '.nuget', '.npm', '.sops.yaml', '.sops.yml',
  'authorized_keys', 'known_hosts', 'local.properties', 'key.properties', 'gradle.properties',
  'nuget.config', 'kubeconfig', 'applicationhost.config'
])
const keyName = /^(?:id_(?:dsa|rsa|ecdsa|ed25519)|\.?(?:credentials?|secrets?|passwords?|tokens?)|auth\.json|service[-_]?account|client[-_]?secret|(?:api|private)[-_]?key)(?:$|[._-])/i
const keyFile = /\.(?:key|p8|pem|p12|pfx|ppk|jks|keystore|kdbx?|dpapi|ovpn|tfstate|der|gpg|asc|age)(?:$|\.)/i
const device = /^(?:aux|con|prn|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function privateName(name: string) {
  return privateNames.has(name.toLowerCase()) || /^\.env/i.test(name) || keyName.test(name) || keyFile.test(name)
}

function component(name: string) {
  return name.length > 0 && name.length <= 255 && name.isWellFormed() && !/[. ]$/.test(name) &&
    !/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069\ufffd]/.test(name) &&
    !device.test(name) && !privateName(name) && name.toLowerCase() !== '.scratch'
}

// One wire format for local Windows paths, WSL paths and Git's repository paths.
// No decoding or normalization of untrusted components after this check.
export function allowedPath(path: string): boolean {
  if (typeof path !== 'string' || !path.length || path.length > 4096) return false
  const parts = path.split('/')
  return parts.length <= 96 && parts.every(component)
}

export function workspaceRootAllowed(cwd: string): boolean {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false
  if (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\wsl(?:\.localhost|\$)\\[^\\]+\\)/i.test(cwd)) return false
  const root = resolve(cwd)
  const key = projectKey(root)
  const home = projectKey(homedir())
  if (home === key || home.startsWith(key + sep)) return false
  let parts = root.slice(parse(root).root.length).split(sep)
  const localWindows = process.platform === 'win32' && !root.startsWith('\\\\')
  // WSL also exposes Windows drive roots and user profiles under /mnt/<drive>.
  const mountedDrive = !localWindows && parts[0] === 'mnt' && /^[a-z]$/i.test(parts[1])
  if (!localWindows && parts[0] === 'mnt' && parts.length === 1) return false
  if (mountedDrive) parts = parts.slice(2)
  if (!parts[0] || parts.some(privateName) || !component(parts.at(-1)!)) return false
  if (parts.length <= 2 && /^(?:users|home|documents and settings)$/i.test(parts[0])) return false
  if (!localWindows && !mountedDrive) {
    return !/^(?:etc|proc|sys|dev)$/.test(parts[0]) && !(parts.length === 1 && parts[0] === 'root')
  }
  return !/^windows$/i.test(parts[0]) && !/^appdata$/i.test(parts.at(-1)!) &&
    !(parts.length === 1 && /^(?:programdata|program files(?: \(x86\))?)$/i.test(parts[0]))
}

function safeError(error: unknown, fallback: string) {
  return error instanceof WorkspaceError ? error : new WorkspaceError(fallback)
}

async function inspect(cwd: string, path: string, allowMissing: boolean) {
  if (!workspaceRootAllowed(cwd) || (path !== '' && !allowedPath(path))) throw new WorkspaceError(denied)
  const parts = path === '' ? [] : path.split('/')
  let absolute = resolve(cwd)
  for (let i = 0; ; i++) {
    if (i) absolute = join(absolute, parts[i - 1])
    let info: BigIntStats
    try { info = await lstat(absolute, { bigint: true }) }
    catch (error) {
      // A removed Git path can have absent parents, but its root must exist.
      if (i && allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { absolute: join(absolute, ...parts.slice(i)), info: undefined }
      }
      throw error
    }
    const directory = info.isDirectory()
    if (info.isSymbolicLink() || (!directory && (!info.isFile() || info.nlink !== 1n)) ||
        ((!i || i < parts.length) && !directory) || projectKey(await realpath(absolute)) !== projectKey(absolute)) {
      throw new WorkspaceError(denied)
    }
    if (i === parts.length) return { absolute, info }
  }
}

export async function checkedPath(cwd: string, path: string, allowMissing = false): Promise<string> {
  try { return (await inspect(cwd, path, allowMissing)).absolute }
  catch (error) { throw safeError(error, changed) }
}

const order = new Intl.Collator('zh-CN', { numeric: true })
function compare(a: FileEntry, b: FileEntry) {
  return Number(b.directory) - Number(a.directory) || order.compare(a.name, b.name) ||
    (a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
}

function same(a: BigIntStats, b: BigIntStats | undefined) {
  return b && a.dev === b.dev && a.ino === b.ino
}

export async function listProjectFiles(cwd: string, path: string, offset = 0): Promise<FileTree> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > scanLimit) throw new WorkspaceError('请刷新目录后重试。')
  try {
    const { absolute, info } = await inspect(cwd, path, false)
    if (!info?.isDirectory()) throw new WorkspaceError('请选择文件夹。')
    const candidates: FileEntry[] = []
    let scanned = 0
    for await (const entry of await opendir(absolute)) {
      if (++scanned > scanLimit) break
      if ((!entry.isDirectory() && !entry.isFile()) || !allowedPath(path ? path + '/' + entry.name : entry.name)) continue
      candidates.push({ name: entry.name, directory: entry.isDirectory() })
    }
    candidates.sort(compare)
    // Only stat the requested page, even for large build directories. An entry
    // disappearing between readdir and stat should not break the rest of the page.
    const next = offset + pageSize
    const page = await Promise.all(candidates.slice(offset, next).map(async entry => {
      try {
        const item = await lstat(join(absolute, entry.name))
        if (entry.directory && item.isDirectory()) return entry
        if (!entry.directory && item.isFile() && item.nlink === 1) return { ...entry, size: item.size }
      } catch { /* Ignore unavailable children. */ }
    }))
    if (!same(info, (await inspect(cwd, path, false)).info)) throw new WorkspaceError(changed)
    return {
      kind: 'tree', path, entries: page.filter((item): item is FileEntry => !!item),
      ...(next < candidates.length ? { next } : {}), ...(scanned > scanLimit ? { partial: true } : {})
    }
  } catch (error) { throw safeError(error, '目录不可用，请刷新或检查电脑上的访问权限。') }
}

function decode(bytes: Buffer, truncated: boolean) {
  try {
    // Streaming mode leaves a code point cut by the preview limit undecoded.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
    if (!/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) return text
  } catch { /* Unsupported encoding. */ }
  throw new WorkspaceError('仅支持预览 UTF-8 文本，无法显示二进制文件或其他编码。')
}

export async function readProjectFile(cwd: string, path: string): Promise<FileView> {
  try {
    const { absolute, info } = await inspect(cwd, path, false)
    if (!info?.isFile()) throw new WorkspaceError('请选择文件。')
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      // Validate the opened file itself before reading. Never stream from a
      // replaced path or a link, even when the initial directory check passed.
      const opened = await handle.stat({ bigint: true })
      if (!same(info, opened) || !opened.isFile() || opened.nlink !== 1n) throw new WorkspaceError(changed)
      const buffer = Buffer.allocUnsafe(previewBytes + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      const current = (await inspect(cwd, path, false)).info
      if (!same(opened, current) || opened.size !== current?.size || opened.mtimeNs !== current.mtimeNs) {
        throw new WorkspaceError(changed)
      }
      const truncated = length > previewBytes
      const text = decode(buffer.subarray(0, Math.min(length, previewBytes)), truncated)
      return { kind: 'file', path, text, size: Number(opened.size), truncated }
    } finally { await handle.close() }
  } catch (error) { throw safeError(error, '无法读取文件，请刷新或检查电脑上的访问权限。') }
}
