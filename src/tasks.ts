import type { Rpc } from './client.ts'
import { summary } from './codex-view.ts'
import { includesAllProviders, projectKey, visitThreads, type Root } from './projects.ts'
import type { Task, TaskPage, TaskStatus, Thread } from './protocol.ts'

const limit = 40
const concurrency = 4
const cacheMs = 30_000
const readBudgetMs = 4_000
type Latest = { id: string; status: string; startedAt?: number | null; completedAt?: number | null }
type Details = Pick<Task, 'turnId' | 'status' | 'startedAt' | 'completedAt'>
type Cached = { projectId: string; updatedAt: number; expires: number; details: Details }
// Each paired connection owns its own RPC. Cache only terminal turn metadata,
// never conversation text, and always recheck the shared index first.
const terminal = new WeakMap<Rpc, Map<string, Cached>>()

function current(thread: Thread): TaskStatus | undefined {
  if (thread.status === 'approval') return 'approval'
  if (thread.status === 'active') return 'running'
}

function details(turn: Latest, live?: TaskStatus): Details | undefined {
  if (!turn.id) return
  const status = turn.status === 'inProgress' ? live ?? 'running' : turn.status
  if (status !== 'completed' && status !== 'failed' && status !== 'interrupted' &&
      status !== 'running' && status !== 'approval') return
  return {
    turnId: turn.id, status,
    ...(turn.startedAt != null ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt != null ? { completedAt: turn.completedAt } : {})
  }
}

function priority(status?: TaskStatus) {
  return status === 'approval' ? 0 : status === 'running' ? 1 : 2
}

export async function listTasks(rpc: Rpc, projects: Root[]): Promise<TaskPage> {
  const result: TaskPage = {
    tasks: [], partial: false,
    counts: { approval: 0, running: 0, completed: 0, failed: 0, interrupted: 0 }
  }
  if (!projects.length) return result

  // Scan the same index as the sidebar. A long-running task may have started
  // well before the newest idle conversations. Never resume any conversation.
  const shared = new Map(projects.map(p => [projectKey(p.cwd), p.id]))
  const rows: Thread[] = []
  await visitThreads(rpc, item => {
    const projectId = shared.get(projectKey(item.cwd))
    if (projectId) rows.push(summary(item, projectId))
  }, true, includesAllProviders(projects))
  rows.sort((a, b) => priority(current(a)) - priority(current(b)) || b.updatedAt - a.updatedAt)
  if (rows.length > limit) {
    rows.length = limit
    result.partial = true
  }

  const previous = terminal.get(rpc)
  const next = new Map<string, Cached>()
  const deadline = Date.now() + readBudgetMs
  async function latest(thread: Thread): Promise<Details | undefined> {
    const live = current(thread)
    const hit = previous?.get(thread.id)
    if (thread.status === 'idle' && hit && hit.projectId === thread.projectId &&
        hit.updatedAt === thread.updatedAt && hit.expires > Date.now()) {
      next.set(thread.id, hit)
      return hit.details
    }
    const timeout = deadline - Date.now()
    if (timeout > 0) {
      try {
        const page = await rpc.call<{ data: Latest[] }>('thread/turns/list', {
          threadId: thread.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
        }, timeout)
        if (!page.data.length && !live) return // A freshly created, empty conversation.
        const turn = page.data[0] && details(page.data[0], live)
        // The index may already show a new turn while the history still ends
        // at the previous turn. Keep the live state without a stale stop target.
        if (live && turn && priority(turn.status) === 2) {
          result.partial = true
          return { status: live, turnId: null }
        }
        if (turn) {
          if (thread.status === 'idle' && priority(turn.status) === 2) {
            next.set(thread.id, {
              projectId: thread.projectId, updatedAt: thread.updatedAt,
              expires: Date.now() + cacheMs, details: turn
            })
          }
          return turn
        }
      } catch { /* Keep other tasks available if an individual turn cannot be read. */ }
    }
    result.partial = true
    if (live) return { status: live, turnId: null }
  }

  let index = 0
  async function worker() {
    while (index < rows.length) {
      const thread = rows[index++]
      const turn = await latest(thread)
      if (!turn) continue
      const { id: threadId, projectId, title, updatedAt } = thread
      result.tasks.push({ threadId, projectId, title, updatedAt, ...turn })
      result.counts[turn.status]++
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))
  terminal.set(rpc, next)
  result.tasks.sort((a, b) => priority(a.status) - priority(b.status) ||
    b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId))
  return result
}
