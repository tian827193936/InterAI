import { computed, onUnmounted, reactive, ref } from 'vue'
import type { Action, Project, Push, Snapshot, Task, TaskPage, Thread, WorkspaceAction } from '../src/protocol.ts'
import type { WorkspaceQuery, WorkspaceResult } from '../src/workspace-types.ts'
import { limitPreviews } from '../src/images.ts'
import { android, androidApi, AndroidSocket, computer } from './android.ts'

export async function api<T>(path: string, data?: object): Promise<T> {
  if (android) return androidApi<T>(path, data)
  const response = await fetch('/api/' + path, data ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  } : {})
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '操作失败，请稍后再试。')
  return result
}

function empty(projectId = ''): Snapshot {
  return {
    thread: { id: '', projectId, status: 'idle', title: '新会话', updatedAt: 0 },
    items: [], turnId: null, approvals: []
  }
}

export function useConsole(expired: () => void) {
  const online = ref(false)
  const serverVersion = ref('')
  const latency = ref<number>()
  const latest = ref<string | null>()
  const taskCenter = ref(false)
  const workspace = ref(false)
  const taskPage = ref<TaskPage>()
  const taskError = ref('')
  const loadingTasks = ref(false)
  let heartbeat: number | undefined
  let probing = false
  const busy = ref(false)
  const loadingHistory = ref(false)
  const projects = ref<Project[]>([])
  const host = ref('')
  const state = ref<Snapshot>(empty())
  const drafts = reactive(new Map<string, string>())
  const imageEnabled = ref(false)
  const imageDrafts = reactive(new Map<string, string[]>())
  const draftKey = computed(() => state.value.thread.id || 'new-' + state.value.thread.projectId)
  const draft = computed({
    get: () => drafts.get(draftKey.value) ?? '',
    set: text => drafts.set(draftKey.value, text)
  })
  const images = computed<string[]>({
    get: () => imageDrafts.get(draftKey.value) ?? [],
    set: values => {
      if (values.length) imageDrafts.set(draftKey.value, values)
      else imageDrafts.delete(draftKey.value)
    }
  })
  const threads = reactive(new Map<string, Thread[]>())
  const paging = reactive(new Map<string, string | null>())
  const loading = reactive(new Set<string>())
  const fetching = new Map<string, Promise<void>>()
  const searching = ref(false)
  let searchActive = false
  let batch = 0
  const error = ref('')
  let socket: WebSocket | AndroidSocket | undefined
  let retry: number | undefined
  let timeout: number | undefined
  let attempt = 0
  let generation = 0
  let sequence = 0
  const interrupted = Symbol('interrupted')
  const pending = new Map<number, (error?: string | typeof interrupted, data?: WorkspaceResult) => void>()

  function request(action: WorkspaceAction, deadline?: number): Promise<WorkspaceResult>
  function request(action: Exclude<Action, WorkspaceAction>, deadline?: number): Promise<void>
  function request(action: Action, deadline?: number) {
    return new Promise<void | WorkspaceResult>((resolve, reject) => {
      const ws = socket
      if (!ws || ws.readyState !== WebSocket.OPEN || !online.value) return reject(new Error('连接中断，请稍后重试。'))
      const id = ++sequence
      const probe = action.type === 'ping' || action.type === 'release' || action.type === 'tasks'
      const readOnly = probe || action.type === 'list' || action.type === 'history' || action.type === 'open'
      const timer = window.setTimeout(() => {
        if (action.type === 'workspace') {
          pending.get(id)?.('项目读取超时，请刷新重试。')
          return
        }
        if (probe) {
          pending.get(id)?.('连接检测超时')
          return
        }
        pending.get(id)?.(readOnly ? interrupted : '等待电脑响应超时，请核对记录后再试。')
        ws.close()
      }, deadline ?? (action.type === 'send' && action.images?.length ? 120_000 : 45_000))
      pending.set(id, (reason, data) => {
        clearTimeout(timer)
        pending.delete(id)
        if (action.type === 'workspace') {
          if (typeof reason === 'string') return reject(new Error(reason))
          if (reason === interrupted || data?.kind !== action.query.kind) return reject(new Error('项目连接已断开。'))
          return resolve(data)
        }
        // The connection banner covers interrupted reads. Only writes have an uncertain outcome.
        if (reason === interrupted) {
          if (readOnly) resolve()
          else reject(new Error('连接中断，请先核对执行结果，系统不会自动重发。'))
        } else if (reason) reject(new Error(reason))
        else resolve()
      })
      ws.send(JSON.stringify({ id, action }))
    })
  }

  function loadWorkspace(projectId: string, query: WorkspaceQuery) {
    return request({ type: 'workspace', projectId, query }, 20_000)
  }

  async function probeConnection(deadline = 8000) {
    if (!serverVersion.value || !online.value || probing || document.visibilityState !== 'visible') return
    const current = generation
    const started = performance.now()
    probing = true
    try {
      await request({ type: 'ping' }, deadline)
      if (generation === current) latency.value = Math.max(1, Math.round(performance.now() - started))
    } catch {
      if (generation === current) {
        latency.value = undefined
        // A large photo upload can block an otherwise healthy socket. Its own
        // write deadline handles that case without interrupting or replaying it.
        if (!busy.value && document.visibilityState === 'visible') connect()
      }
    } finally {
      if (generation === current) probing = false
    }
  }
  async function checkRelease() {
    if (!android?.appVersion || !serverVersion.value || !online.value) return
    const current = generation
    latest.value = undefined
    try { await request({ type: 'release' }, 10_000) }
    catch { if (current === generation) latest.value = null }
  }

  function report(reason: unknown) {
    error.value = reason instanceof Error ? reason.message : '连接失败，请检查网络。'
  }
  function list(projectId: string, cursor?: string) {
    const inflight = fetching.get(projectId)
    if (inflight) return inflight
    if (!online.value) return Promise.resolve()
    loading.add(projectId)
    const job = request({ type: 'list', projectId, cursor }).catch(report).finally(() => {
      if (fetching.get(projectId) === job) {
        fetching.delete(projectId)
        loading.delete(projectId)
      }
    })
    fetching.set(projectId, job)
    return job
  }
  // Limit concurrent requests even when the computer shares more projects than
  // the websocket queue can hold. Search also visits unloaded pages.
  async function loadProjects(refreshFirst: boolean) {
    const current = ++batch
    const queue = [...projects.value]
    searching.value = searchActive
    async function worker() {
      while (online.value && current === batch) {
        const next = queue.shift()
        if (!next) return
        const id = next.id
        if (refreshFirst || !paging.has(id)) await list(id)
        const seen = new Set<string>()
        while (searchActive && online.value && current === batch) {
          const cursor = paging.get(id)
          if (!cursor || seen.has(cursor)) break
          seen.add(cursor)
          await list(id, cursor)
        }
      }
    }
    try { await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker)) }
    finally { if (current === batch) searching.value = false }
  }
  async function searchAll(active = true) {
    searchActive = active
    if (active) await loadProjects(false)
    else searching.value = false
  }
  function refresh() { void loadProjects(true) }
  async function act(run: () => Promise<void>, restoring = false) {
    if (busy.value || !online.value) return
    busy.value = true
    if (!restoring) error.value = ''
    try { await run() } catch (err) { report(err) } finally { busy.value = false }
  }
  function open(threadId: string) {
    return act(() => request({ type: 'open', threadId }))
  }
  async function refreshTasks() {
    if (!taskCenter.value || !online.value || loadingTasks.value || document.visibilityState !== 'visible') return
    const current = generation
    loadingTasks.value = true
    try {
      await request({ type: 'tasks' }, 20_000)
    } catch (err) {
      if (generation === current) taskError.value = err instanceof Error ? err.message : '任务同步失败。'
    } finally {
      if (generation === current) loadingTasks.value = false
    }
  }
  function interruptTask(task: Task) {
    return act(async () => {
      if (task.status !== 'running' || !task.turnId) return
      const current = generation
      await request({ type: 'open', threadId: task.threadId })
      const { thread, turnId } = state.value
      if (generation !== current || !online.value || thread.id !== task.threadId ||
          thread.projectId !== task.projectId || turnId !== task.turnId || thread.status !== 'active') {
        throw new Error('任务已结束或轮次已改变，未执行中断。')
      }
      await request({ type: 'stop', threadId: thread.id, turnId })
    })
  }
  function fresh(projectId: string) {
    if (!busy.value) {
      error.value = ''
      state.value = empty(projectId)
      sessionStorage.removeItem('thread')
      sessionStorage.removeItem('threadProject')
    }
  }
  async function history() {
    const { cursor, thread } = state.value
    if (!cursor || loadingHistory.value) return
    loadingHistory.value = true
    try { await request({ type: 'history', threadId: thread.id, cursor }) }
    catch (err) { report(err) }
    finally { loadingHistory.value = false }
  }
  function send(text: string) {
    return act(async () => {
      const attachments = [...images.value]
      if (attachments.length && !imageEnabled.value) throw new Error('发送图片前请先升级电脑端 InterAI。')
      if (!text.trim() && !attachments.length) throw new Error('请输入文字或添加图片。')
      if (text.length > 32_000) throw new Error('单条消息不能超过 32,000 字符。')
      const { id, projectId } = state.value.thread
      if (!id) {
        const key = draftKey.value
        await request({ type: 'create', projectId })
        if (!state.value.thread.id) throw new Error('没有收到新会话。')
        drafts.delete(key)
        imageDrafts.delete(key)
        draft.value = text
        images.value = attachments
      }
      const target = state.value.thread
      await request({ type: 'send', threadId: target.id, text, ...(attachments.length ? { images: attachments } : {}) })
      drafts.delete(target.id)
      imageDrafts.delete(target.id)
      if (!id) {
        target.title = text.trim().replace(/\s+/g, ' ').slice(0, 100) || '图片消息'
        target.updatedAt = Math.floor(Date.now() / 1000)
        updateRow(target)
      }
    })
  }
  function stop() {
    const { thread, turnId } = state.value
    if (turnId) return act(() => request({ type: 'stop', threadId: thread.id, turnId }))
  }
  function decide(approvalId: string, allow: boolean) {
    return act(() => request({ type: 'decide', threadId: state.value.thread.id, approvalId, allow }))
  }
  function updateRow(t: Thread) {
    const rows = threads.get(t.projectId) ?? []
    const old = rows.find(r => r.id === t.id)
    if (old) Object.assign(old, t)
    else threads.set(t.projectId, [{ ...t }, ...rows])
  }
  function receive(e: Push) {
    const view = state.value
    switch (e.type) {
      case 'ack': return pending.get(e.id)?.(e.error, e.workspace)
      case 'release': latest.value = e.version; return
      case 'tasks':
        taskPage.value = e.data
        taskError.value = ''
        return
      case 'error': error.value = e.message; return
      case 'ready': {
        online.value = true
        taskCenter.value = e.taskCenter === true
        workspace.value = e.workspace === true
        serverVersion.value = e.serverVersion || ''
        if (serverVersion.value) {
          void probeConnection()
          void checkRelease()
          heartbeat = window.setInterval(() => void probeConnection(), 15_000)
        }
        imageEnabled.value = e.imageInput === true
        attempt = 0
        clearTimeout(timeout)
        host.value = e.host
        const shared = new Set(e.projects.map(p => p.id))
        const previous = view.thread.projectId || sessionStorage.getItem('threadProject')
        const removed = !!previous && !shared.has(previous)
        if (projects.value.some(p => !shared.has(p.id))) {
          // Purge cached conversations and drafts associated with revoked directories.
          for (const id of threads.keys()) {
            if (!shared.has(id)) {
              threads.delete(id)
              paging.delete(id)
            }
          }
          const keep = new Set(e.projects.flatMap(p =>
            ['new-' + p.id, ...(threads.get(p.id) ?? []).map(row => row.id)]))
          if (!removed && view.thread.id) keep.add(view.thread.id)
          for (const key of drafts.keys()) if (!keep.has(key)) drafts.delete(key)
          for (const key of imageDrafts.keys()) if (!keep.has(key)) imageDrafts.delete(key)
        }
        projects.value = e.projects
        if (removed || !shared.size) {
          sessionStorage.removeItem('thread')
          sessionStorage.removeItem('threadProject')
          error.value = ''
        }
        if (removed || !view.thread.projectId || !shared.size) state.value = empty(e.projects[0]?.id)
        const old = !removed && shared.size && (view.thread.id || sessionStorage.getItem('thread'))
        if (old) void act(() => request({ type: 'open', threadId: old }), true)
        refresh()
        return
      }
      case 'list': {
        const current = e.append ? threads.get(e.projectId) ?? [] : []
        const rows = new Map([...current, ...e.threads].map(t => [t.id, t]))
        threads.set(e.projectId, [...rows.values()])
        paging.set(e.projectId, e.cursor ?? null)
        return
      }
      case 'snapshot':
        state.value = e.data
        sessionStorage.setItem('thread', e.data.thread.id)
        sessionStorage.setItem('threadProject', e.data.thread.projectId)
        updateRow(e.data.thread)
        return
    }
    if (e.threadId !== view.thread.id) return
    if (e.type === 'item') {
      const index = view.items.findIndex(i => i.id === e.item.id)
      if (index < 0) view.items.push(e.item)
      else view.items[index] = e.item
      if (e.item.images) limitPreviews(view.items)
    } else if (e.type === 'state') {
      view.turnId = e.turnId
      view.thread.status = e.status
      updateRow(view.thread)
    } else if (e.type === 'approvals') {
      view.approvals = e.approvals
    } else if (e.type === 'history') {
      const known = new Set(view.items.map(i => i.id))
      view.items.unshift(...e.items.filter(i => !known.has(i.id)))
      limitPreviews(view.items)
      view.cursor = e.cursor
    }
  }

  function disconnect() {
    generation++
    workspace.value = false
    taskPage.value = undefined
    loadingTasks.value = false
    taskError.value = ''
    clearInterval(heartbeat)
    probing = false
    latency.value = undefined
    batch++
    searching.value = false
    loading.clear()
    fetching.clear()
    clearTimeout(retry)
    clearTimeout(timeout)
    online.value = false
    socket?.close()
    socket = undefined
    for (const finish of pending.values()) finish(interrupted)
  }
  function connect() {
    disconnect()
    const ws = socket = android && computer.value
      ? new AndroidSocket(computer.value)
      : new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws')
    timeout = window.setTimeout(() => ws.close(), 20_000)
    ws.onmessage = (event: MessageEvent) => { if (ws === socket) receive(JSON.parse(event.data)) }
    ws.onclose = async (event: CloseEvent) => {
      if (ws !== socket) return
      disconnect()
      if (event.code === 4001) return reset()
      const current = generation
      retry = window.setTimeout(async () => {
        if (socket || generation !== current) return
        try {
          const info = await api<{ paired: boolean }>('info')
          if (generation !== current) return
          if (!info.paired) return reset()
        } catch { /* The next attempt backs off while the network is down. */ }
        if (!socket && generation === current) connect()
      }, Math.min(android ? 5000 : 12_000, 800 * 2 ** attempt++))
    }
  }
  function reset() {
    disconnect()
    sessionStorage.removeItem('thread')
    sessionStorage.removeItem('threadProject')
    drafts.clear()
    imageDrafts.clear()
    imageEnabled.value = false
    threads.clear()
    paging.clear()
    host.value = ''
    serverVersion.value = ''
    latest.value = undefined
    taskCenter.value = false
    projects.value = []
    state.value = empty()
    error.value = ''
    expired()
  }
  onUnmounted(disconnect)
  return { host, online, serverVersion, latency, latest, checkRelease, probeConnection,
    workspace, loadWorkspace,
    taskCenter, taskPage, taskError, loadingTasks, refreshTasks, interruptTask,
    projects, threads, paging, loading, searching, searchAll, busy, loadingHistory, error,
    state, draft, images, imageEnabled, connect, reset, report, history, list, refresh, open, fresh, send, stop, decide }
}
