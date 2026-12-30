import { computed, onUnmounted, reactive, ref } from 'vue'
import type { Action, Project, Push, Snapshot, Thread } from '../src/protocol.ts'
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
  const busy = ref(false)
  const loadingHistory = ref(false)
  const projects = ref<Project[]>([])
  const host = ref('')
  const state = ref<Snapshot>(empty())
  const drafts = reactive(new Map<string, string>())
  const draftKey = computed(() => state.value.thread.id || 'new-' + state.value.thread.projectId)
  const draft = computed({
    get: () => drafts.get(draftKey.value) ?? '',
    set: text => drafts.set(draftKey.value, text)
  })
  const threads = reactive(new Map<string, Thread[]>())
  const paging = reactive(new Map<string, string | null>())
  const loading = reactive(new Set<string>())
  const error = ref('')
  let socket: WebSocket | AndroidSocket | undefined
  let retry: number | undefined
  let timeout: number | undefined
  let attempt = 0
  let generation = 0
  let sequence = 0
  const interrupted = Symbol('interrupted')
  const pending = new Map<number, (error?: string | typeof interrupted) => void>()

  function request(action: Action) {
    return new Promise<void>((resolve, reject) => {
      const ws = socket
      if (!ws || ws.readyState !== WebSocket.OPEN || !online.value) return reject(new Error('连接中断，请稍后重试。'))
      const id = ++sequence
      const readOnly = action.type === 'list' || action.type === 'history' || action.type === 'open'
      const timer = window.setTimeout(() => {
        pending.get(id)?.(readOnly ? interrupted : '等待电脑响应超时，请核对记录后再试。')
        ws.close()
      }, 45_000)
      pending.set(id, reason => {
        clearTimeout(timer)
        pending.delete(id)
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

  function report(reason: unknown) {
    error.value = reason instanceof Error ? reason.message : '连接失败，请检查网络。'
  }
  async function list(projectId: string, cursor?: string) {
    if (loading.has(projectId) || !online.value) return
    loading.add(projectId)
    try { await request({ type: 'list', projectId, cursor }) }
    catch (err) { report(err) }
    finally { loading.delete(projectId) }
  }
  function refresh() { for (const p of projects.value) void list(p.id) }
  async function act(run: () => Promise<void>, restoring = false) {
    if (busy.value || !online.value) return
    busy.value = true
    if (!restoring) error.value = ''
    try { await run() } catch (err) { report(err) } finally { busy.value = false }
  }
  function open(threadId: string) {
    return act(() => request({ type: 'open', threadId }))
  }
  function fresh(projectId: string) {
    if (!busy.value) {
      error.value = ''
      state.value = empty(projectId)
      sessionStorage.removeItem('thread')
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
      if (!text.trim() || text.length > 32_000) throw new Error('单条消息需在 1 到 32,000 字符之间。')
      const { id, projectId } = state.value.thread
      if (!id) {
        const key = draftKey.value
        await request({ type: 'create', projectId })
        if (!state.value.thread.id) throw new Error('没有收到新会话。')
        drafts.delete(key)
        draft.value = text
      }
      const target = state.value.thread
      await request({ type: 'send', threadId: target.id, text })
      drafts.delete(target.id)
      if (!id) {
        target.title = text.trim().replace(/\s+/g, ' ').slice(0, 100)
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
      case 'ack': return pending.get(e.id)?.(e.error)
      case 'error': error.value = e.message; return
      case 'ready': {
        online.value = true
        attempt = 0
        clearTimeout(timeout)
        host.value = e.host
        projects.value = e.projects
        if (!view.thread.projectId) state.value = empty(e.projects[0].id)
        const old = view.thread.id || sessionStorage.getItem('thread')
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
        updateRow(e.data.thread)
        return
    }
    if (e.threadId !== view.thread.id) return
    if (e.type === 'item') {
      const index = view.items.findIndex(i => i.id === e.item.id)
      if (index < 0) view.items.push(e.item)
      else view.items[index] = e.item
    } else if (e.type === 'state') {
      view.turnId = e.turnId
      view.thread.status = e.status
      updateRow(view.thread)
    } else if (e.type === 'approvals') {
      view.approvals = e.approvals
    } else if (e.type === 'history') {
      const known = new Set(view.items.map(i => i.id))
      view.items.unshift(...e.items.filter(i => !known.has(i.id)))
      view.cursor = e.cursor
    }
  }

  function disconnect() {
    generation++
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
    drafts.clear()
    threads.clear()
    paging.clear()
    host.value = ''
    projects.value = []
    state.value = empty()
    error.value = ''
    expired()
  }
  onUnmounted(disconnect)
  return { host, online, projects, threads, paging, loading, busy, loadingHistory, error,
    state, draft, connect, reset, report, history, list, refresh, open, fresh, send, stop, decide }
}
