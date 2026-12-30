import { isAbsolute, relative } from 'node:path'
import { connect, runningDaemon, type Rpc } from './client.ts'
import type { Project } from './protocol.ts'

type Root = Project & { cwd: string }
type State = 'running' | 'completed' | 'failed' | 'interrupted' | 'unavailable'
type Client = Awaited<ReturnType<typeof connect>>
type TurnPage = { data: { id: string; status: string }[]; nextCursor?: string | null }

async function readStatus(rpc: Rpc, roots: Root[], threadId: string, turnId: string): Promise<State> {
  // Match Bridge.open's indexed scope check without resuming or subscribing to the thread.
  const threads = await rpc.call<{ data: { id: string; cwd: string }[] }>('thread/list', {
    cwd: roots.map(p => p.cwd), includedThreadIds: [threadId],
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], archived: false, limit: 1
  }, 5000)
  const thread = threads.data.find(t => t.id === threadId)
  if (!thread?.cwd || !isAbsolute(thread.cwd) ||
      !roots.some(p => relative(p.cwd, thread.cwd) === '')) return 'unavailable'

  // A new turn may already have started while the device was offline.
  // Bound the search and never infer a result from another turn or the thread status.
  let cursor: string | undefined
  const cursors = new Set<string>()
  for (let page = 0; page < 4; page++) {
    const result: TurnPage = await rpc.call('thread/turns/list', {
      threadId, cursor, limit: 32, sortDirection: 'desc', itemsView: 'notLoaded'
    }, 5000)
    const turn = result.data.find(t => t.id === turnId)
    if (turn) {
      switch (turn.status) {
        case 'inProgress': return 'running'
        case 'completed': case 'failed': case 'interrupted': return turn.status
        default: return 'unavailable'
      }
    }
    if (!result.nextCursor || cursors.has(result.nextCursor)) break
    cursor = result.nextCursor
    cursors.add(cursor)
  }
  return 'unavailable'
}

export function createTaskStatus(projects: Root[], open = () => connect(runningDaemon(), 'interai_tasks')) {
  let closed = false
  let client: Promise<Client> | undefined
  let idle: NodeJS.Timeout | undefined
  const pending = new Map<string, Promise<State>>()

  function release() {
    clearTimeout(idle)
    const previous = client
    client = undefined
    void previous?.then(peer => peer.close(), () => {})
  }
  function acquire() {
    if (!client) {
      const next = Promise.resolve().then(open)
      client = next
      const forget = () => { if (client === next) client = undefined }
      void next.then(peer => { peer.rpc.onDisconnect = forget }, forget)
    }
    return client
  }

  async function check(threadId: string, turnId: string): Promise<State> {
    if (closed) throw new Error('任务状态查询已关闭')
    if (!projects.length || !threadId || !turnId) return 'unavailable'
    const key = JSON.stringify([threadId, turnId])
    const active = pending.get(key)
    if (active) return active
    if (pending.size >= 8) throw new Error('任务状态查询繁忙')
    clearTimeout(idle)
    const query = acquire().then(peer => {
      if (closed) throw new Error()
      return readStatus(peer.rpc, projects, threadId, turnId)
    }).catch(() => {
      // The gateway can return a retryable error without exposing daemon details.
      throw new Error('暂时无法查询任务状态')
    })
    pending.set(key, query)
    try {
      return await query
    } finally {
      pending.delete(key)
      if (!closed && !pending.size && client) idle = setTimeout(release, 20_000).unref()
    }
  }

  return Object.assign(check, { close() { closed = true; release() } })
}
