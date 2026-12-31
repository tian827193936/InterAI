import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { connect, runningDaemon, type Rpc } from './client.ts'
import type { Project } from './protocol.ts'
import type { ThreadInfo } from './codex-view.ts'

export type Root = Project & { cwd: string }
type Candidate = Root & { count: number; home: boolean; available: boolean; shared: boolean }
type Entry = { id: string; cwd: string }
type Page = { data: Entry[]; nextCursor?: string | null }
export const sources = ['cli', 'vscode', 'exec', 'appServer']

export function projectKey(cwd: string) {
  const path = normalize(cwd)
  // Linux directories accessed through WSL may differ only in case.
  return process.platform === 'win32' && !path.startsWith('\\\\') ? path.toLowerCase() : path
}

export function sameRoot(root: { cwd: string }, cwd: string) {
  return !!cwd && isAbsolute(cwd) && projectKey(root.cwd) === projectKey(cwd)
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

function roots(paths: string[]): Root[] {
  const used = new Set<string>()
  return paths.map(cwd => {
    const home = projectKey(cwd) === projectKey(homedir())
    const title = home ? '用户主目录' : basename(cwd) || cwd
    let name = title
    for (let n = 2; used.has(name); n++) name = title + ' (' + n + ')'
    used.add(name)
    return { id: 'p-' + hash(projectKey(cwd)), name, cwd }
  })
}

// The indexed metadata agrees with thread/read. A rollout scan can report an
// original cwd even when an existing conversation now runs in another project.
export async function visitThreads(rpc: Rpc, visit: (item: ThreadInfo) => void, useStateDbOnly = true) {
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page: { data: ThreadInfo[]; nextCursor?: string | null } = await rpc.call('thread/list', {
      sourceKinds: sources, archived: false, sortKey: 'updated_at', useStateDbOnly, limit: 100, cursor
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
export async function indexedDirectories(rpc: Rpc) {
  const paths = new Map<string, { cwd: string; count: number }>()
  const add = (item: Entry, count: number) => {
    const k = projectKey(item.cwd)
    const row = paths.get(k) ?? { cwd: normalize(item.cwd), count: 0 }
    row.count += count
    paths.set(k, row)
  }
  await visitThreads(rpc, t => add(t, 0), false)
  await visitThreads(rpc, t => add(t, 1))
  return paths
}

async function discover() {
  const client = await connect(runningDaemon(), 'interai_projects')
  try { return await indexedDirectories(client.rpc) }
  finally { client.close() }
}

async function available(cwd: string) {
  // Avoid automatically contacting arbitrary network shares listed in old conversations.
  if (process.platform === 'win32' && cwd.startsWith('\\\\') &&
      !/^\\\\wsl(?:\.localhost|\$)\\/i.test(cwd)) return false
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
export function projectAccess(initial: string[], file: string, scan = discover) {
  let selected = initial
  try {
    const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(saved) || !saved.every(p => typeof p === 'string' && isAbsolute(p))) throw new Error()
    selected = saved
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('无法读取共享目录设置，已暂停项目共享。请在本机重新选择项目。')
      selected = []
    }
  }
  let active = roots(selected)
  let revision = randomUUID()
  let catalog: Candidate[] = []
  function state() { return { revision, projects: catalog } }
  return {
    current: () => active,
    async list() {
      const before = revision
      const index = await scan()
      const all = new Map<string, string>()
      for (const path of [...selected, ...initial, ...Array.from(index.values(), r => r.cwd)]) {
        if (!all.has(projectKey(path))) all.set(projectKey(path), path)
      }
      const sharedIds = new Set(active.map(p => p.id))
      const projects = await Promise.all(roots([...all.values()]).map(async p => ({
        ...p, count: index.get(projectKey(p.cwd))?.count ?? 0, home: projectKey(p.cwd) === projectKey(homedir()),
        shared: sharedIds.has(p.id), available: await available(p.cwd)
      })))
      if (before === revision) catalog = projects
      return state()
    },
    save(expected: unknown, ids: unknown) {
      if (expected !== revision || !catalog.length) throw new Error('项目列表已更新，请刷新后再试。')
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('项目选择无效。')
      const allowed = new Set(ids)
      const chosen = catalog.filter(p => allowed.has(p.id) && (p.shared || p.available))
      if (chosen.length !== ids.length) throw new Error('请选择列表中的可用项目。')
      if (catalog.every(p => p.shared === allowed.has(p.id))) return state()
      const paths = chosen.map(p => p.cwd)
      const temp = file + '.' + randomUUID() + '.tmp'
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(temp, JSON.stringify(paths), { flag: 'wx', mode: 0o600 })
        renameSync(temp, file)
      } catch {
        throw new Error('无法保存共享范围，请检查电脑上的目录权限。')
      } finally { rmSync(temp, { force: true }) }
      selected = paths
      active = roots(paths)
      catalog = catalog.map(p => ({ ...p, shared: allowed.has(p.id) }))
      revision = randomUUID()
      return state()
    }
  }
}

// Some WSL threads are present in the exact directory index but missing when Codex
// combines includedThreadIds and cwd. Always confirm the actual cwd before resuming.
export async function indexedRoot(rpc: Rpc, projects: Root[], id: string, timeout?: number) {
  if (!projects.length) return
  const filter = { includedThreadIds: [id], sourceKinds: sources, archived: false, limit: 1 }
  const paths = projects.map(p => p.cwd)
  let page = await rpc.call<Page>('thread/list', { ...filter, cwd: paths }, timeout)
  if (!page.data.length) page = await rpc.call<Page>('thread/list', filter, timeout)
  const found = page.data.find(t => t.id === id)
  if (found) return projects.find(p => sameRoot(p, found.cwd))
}
