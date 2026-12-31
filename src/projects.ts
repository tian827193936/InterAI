import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, parse, sep } from 'node:path'
import { connect, runningDaemon, type Rpc } from './client.ts'
import type { Project } from './protocol.ts'
import type { ThreadInfo } from './codex-view.ts'
import { workspaceRootAllowed } from './workspace-files.ts'
import { projectKey, sameRoot } from './project-path.ts'

export type Root = Project & { cwd: string; allProviders?: boolean }
type Candidate = Root & {
  count: number; allCount: number; home: boolean; available: boolean; shared: boolean; install: boolean
  canShareFiles: boolean
}
type Counts = { cwd: string; count: number; allCount?: number }
type DirectoryIndex = Map<string, Counts> & { allUnavailable?: boolean }
type Entry = { id: string; cwd: string }
type Page = { data: Entry[]; nextCursor?: string | null }
export const sources = ['cli', 'vscode', 'exec', 'appServer']

export { projectKey, sameRoot } from './project-path.ts'

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

function roots(paths: string[], allProviders = false): Root[] {
  const used = new Set<string>()
  return paths.map(cwd => {
    const home = projectKey(cwd) === projectKey(homedir())
    const title = home ? '用户主目录' : basename(cwd) || cwd
    let name = title
    for (let n = 2; used.has(name); n++) name = title + ' (' + n + ')'
    used.add(name)
    // Changing provider visibility replaces the IDs sent to existing clients, so
    // even older APKs will discard revoked summaries, selections and drafts.
    const key = projectKey(cwd)
    const id = 'p-' + hash(allProviders ? JSON.stringify(['all', key]) : key)
    return { id, name, cwd, ...(allProviders ? { allProviders } : {}) }
  })
}

export function includesAllProviders(projects: Root[]) {
  return projects.length > 0 && projects.every(p => p.allProviders === true)
}

function providerFilter(all: boolean) {
  return all ? { modelProviders: [] } : {}
}

// The indexed metadata agrees with thread/read. A rollout scan can report an
// original cwd even when an existing conversation now runs in another project.
export async function visitThreads(rpc: Rpc, visit: (item: ThreadInfo) => void,
  useStateDbOnly = true, allProviders = false) {
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page: { data: ThreadInfo[]; nextCursor?: string | null } = await rpc.call('thread/list', {
      sourceKinds: sources, archived: false, sortKey: 'updated_at', useStateDbOnly, limit: 100, cursor,
      ...providerFilter(allProviders)
    })
    for (const item of page.data) {
      if (!item.cwd || !isAbsolute(item.cwd) || seen.has(item.id)) continue
      seen.add(item.id)
      visit(item)
    }
    if (!page.nextCursor) break
    if (cursors.has(page.nextCursor)) throw new Error('会话索引分页重复')
    cursor = page.nextCursor
    cursors.add(cursor)
  } while (cursor)
}

// Discover all directories locally, including those with no remaining active
// sessions. Only the current directory of each thread contributes to its count.
export async function indexedDirectories(rpc: Rpc): Promise<DirectoryIndex> {
  const paths = new Map<string, { cwd: string; count: number; allCount: number }>()
  const row = (item: { cwd: string }) => {
    const k = projectKey(item.cwd)
    const value = paths.get(k) ?? { cwd: normalize(item.cwd), count: 0, allCount: 0 }
    paths.set(k, value)
    return value
  }
  await visitThreads(rpc, row, false)
  await visitThreads(rpc, t => row(t).count++)
  // Only the local picker previews both counts. Each device gets a single
  // filtered scan of the provider scope explicitly saved by the computer.
  const extra = new Map<string, { cwd: string; count: number }>()
  try {
    await visitThreads(rpc, t => {
      const key = projectKey(t.cwd)
      const item = extra.get(key) ?? { cwd: t.cwd, count: 0 }
      item.count++
      extra.set(key, item)
    }, true, true)
  } catch {
    // Do not publish a partial page as a complete preview, or let an older
    // daemon's failure prevent editing the default scope.
    return Object.assign(paths, { allUnavailable: true })
  }
  for (const item of extra.values()) row(item).allCount = item.count
  return paths
}

async function discover() {
  const client = await connect(runningDaemon(), 'interai_projects')
  try { return await indexedDirectories(client.rpc) }
  finally { client.close() }
}

async function available(cwd: string) {
  // Avoid automatically contacting arbitrary network shares listed in old conversations.
  if (process.platform === 'win32' && normalize(cwd).startsWith('\\\\') &&
      !/^\\\\wsl(?:\.localhost|\$)\\/i.test(normalize(cwd))) return false
  try {
    return (await stat(cwd)).isDirectory() && sameRoot({ cwd }, await realpath(cwd))
  } catch { return false }
}

export function projectFile(scope: string, port: number) {
  return join(process.env.LOCALAPPDATA || join(homedir(), '.config'), 'InterAI', 'projects',
    hash(JSON.stringify([scope, port])) + '.json')
}

// The original launch directories identify the gateway and its existing trusted devices.
// Its explicit list of shared projects is independent, and new directories are opt-in.
type Options = { desktop?: boolean; pick?: () => Promise<string | null> }

function manualPath(value: unknown) {
  if (typeof value !== 'string' || value.length > 32767 || /[\0\r\n]/.test(value)) return
  const path = value.trim().replace(/^"([^"]+)"$/, '$1')
  if (!isAbsolute(path)) return
  const cwd = normalize(path)
  if (process.platform === 'win32' && !/^(?:[a-z]:\\|\\\\wsl(?:\.localhost|\$)\\[^\\]+\\)/i.test(cwd)) return
  if (!basename(cwd) || cwd === parse(cwd).root) return
  return cwd.endsWith(sep) ? cwd.slice(0, -1) : cwd
}

export function projectAccess(initial: string[], file: string,
  scan: () => Promise<DirectoryIndex> = discover, options: Options = {}) {
  let selected = initial
  const install = options.desktop ? projectKey(initial[0]) : undefined
  const canShareFiles = (path: string) => projectKey(path) !== install && workspaceRootAllowed(path)
  // File access must be explicitly granted. Never infer it from existing
  // session sharing, including previous installations and trusted devices.
  let fileKeys = new Set<string>()
  let setup = false
  let allProviders = false
  let allUnavailable = false
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    // 0.8 saved a plain array. The old format always uses Codex's default filter.
    const legacy = Array.isArray(saved)
    const paths: unknown = legacy ? saved : saved?.paths
    if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string' && isAbsolute(p)) ||
        (!legacy && typeof saved.allProviders !== 'boolean')) throw new Error()
    selected = paths
    allProviders = !legacy && saved.allProviders
    if (!legacy && Array.isArray(saved.filePaths)) {
      fileKeys = new Set(selected.filter(p => saved.filePaths.includes(p) && canShareFiles(p)).map(projectKey))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('无法读取共享目录设置，已暂停项目共享。请在本机重新选择项目。')
      selected = []
    } else if (options.desktop) {
      selected = []
      setup = true
    }
  }
  function activeProjects() {
    return roots(selected, allProviders).map(p => fileKeys.has(projectKey(p.cwd)) ? { ...p, files: true } : p)
  }
  let active = activeProjects()
  let revision = randomUUID()
  let catalog: Candidate[] = []
  const pending = new Map<string, Candidate>()
  function state() { return { revision, projects: catalog, setup, allProviders, allUnavailable, canPick: !!options.pick } }
  function check(expected: unknown) {
    if (expected !== revision || !catalog.length) throw new Error('项目列表已更新，请刷新后再试。')
  }
  function candidate(p: Root, ready: boolean, counts?: Counts): Candidate {
    const k = projectKey(p.cwd)
    return {
      ...p, count: counts?.count ?? 0, allCount: counts?.allCount ?? counts?.count ?? 0,
      home: k === projectKey(homedir()), install: k === install,
      files: fileKeys.has(k), canShareFiles: canShareFiles(p.cwd),
      shared: selected.some(path => k === projectKey(path)), available: ready
    }
  }
  return {
    current: () => active,
    needsSetup: () => setup,
    restoreLegacyDefault() {
      // Prior to 0.9 a paired desktop without a settings file shared its launch folder.
      if (setup) {
        selected = initial
        active = roots(selected)
      }
    },
    async list() {
      const before = revision
      const index = await scan()
      const all = new Map<string, string>()
      for (const path of [...selected, ...initial, ...Array.from(index.values(), r => r.cwd)]) {
        if (!all.has(projectKey(path))) all.set(projectKey(path), path)
      }
      const projects = await Promise.all(roots([...all.values()]).map(async p =>
        candidate(p, await available(p.cwd), index.get(projectKey(p.cwd)))))
      if (before === revision) {
        catalog = projects
        allUnavailable = !!index.allUnavailable
      }
      return state()
    },
    async add(expected: unknown, path: unknown, pick: unknown) {
      check(expected)
      if (pick !== undefined) {
        if (pick !== true || path !== undefined || !options.pick) throw new Error('请手动输入目录路径。')
        path = await options.pick()
        if (path === null) return null
      }
      const cwd = manualPath(path)
      if (!cwd) throw new Error('请输入本机文件夹的完整路径，不能选择驱动器根目录。')
      if (!await available(cwd)) throw new Error('目录不可用，请确认目录存在，并使用实际路径。')
      check(expected)
      const previous = catalog.find(p => sameRoot(p, cwd))
      if (previous) {
        previous.available = true
        return previous
      }
      // Drafts never change the list returned to devices. Other tabs may refresh
      // the scanned catalog while this user is still choosing directories.
      const items = [...catalog, ...pending.values()]
      const existing = items.find(p => sameRoot(p, cwd))
      if (existing) return existing
      const item = candidate(roots([...items.map(p => p.cwd), cwd]).at(-1)!, true)
      pending.set(item.id, item)
      return item
    },
    async save(expected: unknown, ids: unknown, providers: unknown = allProviders, fileIds?: unknown) {
      check(expected)
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string') || typeof providers !== 'boolean') {
        throw new Error('项目选择无效。')
      }
      if (providers && !allProviders && allUnavailable) throw new Error('全部服务商的会话数量暂不可用，请先刷新。')
      const allowed = new Set(ids)
      const choices = new Map(catalog.map(p => [p.id, p]))
      for (const p of pending.values()) if (!choices.has(p.id)) choices.set(p.id, p)
      const chosen = [...choices.values()].filter(p => allowed.has(p.id) && (p.shared || p.available))
      if (chosen.length !== ids.length) throw new Error('请选择列表中的可用项目。')
      const requested = fileIds === undefined ? chosen.filter(p => p.files).map(p => p.id) : fileIds
      if (!Array.isArray(requested) || requested.some(id => typeof id !== 'string')) throw new Error('文件授权无效。')
      const readable = new Set(requested)
      const filePaths = chosen.filter(p => readable.has(p.id) && p.canShareFiles && (p.available || p.files))
        .map(p => p.cwd)
      if (filePaths.length !== requested.length) throw new Error('只能对已共享且可用的工作目录开启文件浏览。')
      const nextKeys = new Set(filePaths.map(projectKey))
      const changed = providers !== allProviders || chosen.length !== selected.length ||
        chosen.some(p => !p.shared || !!p.files !== readable.has(p.id))
      if (!setup && !changed) return state()
      const ready = await Promise.all(chosen.filter(p => !p.shared || (!p.files && readable.has(p.id)))
        .map(p => available(p.cwd)))
      check(expected)
      if (ready.includes(false)) throw new Error('目录已变更，请刷新后重新选择。')
      const paths = chosen.map(p => p.cwd)
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        mkdirSync(dirname(file), { recursive: true })
        const settings = filePaths.length ? { paths, allProviders: providers, filePaths } :
          providers ? { paths, allProviders: true } : paths
        writeFileSync(temp, JSON.stringify(settings), { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } catch {
        throw new Error('无法保存共享范围，请检查电脑上的目录权限。')
      } finally { rmSync(temp, { force: true }) }
      selected = paths
      fileKeys = nextKeys
      allProviders = providers
      setup = false
      if (changed) active = activeProjects()
      catalog = [...choices.values()].filter(p => allowed.has(p.id) || !pending.has(p.id))
        .map(p => ({ ...p, shared: allowed.has(p.id), files: readable.has(p.id) }))
      pending.clear()
      revision = randomUUID()
      return state()
    }
  }
}

// Some WSL threads are present in the exact directory index but missing when Codex
// combines includedThreadIds and cwd. Always confirm the actual cwd before resuming.
export async function indexedRoot(rpc: Rpc, projects: Root[], id: string, timeout?: number) {
  if (!projects.length) return
  const filter = { includedThreadIds: [id], sourceKinds: sources, archived: false, limit: 1,
    ...providerFilter(includesAllProviders(projects)) }
  const paths = projects.map(p => p.cwd)
  let page = await rpc.call<Page>('thread/list', { ...filter, cwd: paths }, timeout)
  if (!page.data.length) page = await rpc.call<Page>('thread/list', filter, timeout)
  const found = page.data.find(t => t.id === id)
  if (found) return projects.find(p => sameRoot(p, found.cwd))
}
