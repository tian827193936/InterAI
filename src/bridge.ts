import { includesAllProviders, indexedRoot, projectKey, sameRoot, visitThreads, type Root } from './projects.ts'
import type { Rpc, ServerMessage } from './client.ts'
import type { Action, ChatItem, Snapshot, Thread, Update } from './protocol.ts'
import { approvalFor, type Pending } from './codex-approval.ts'
import { validImages } from './image-input.ts'
import { limitPreviews } from './images.ts'
import {
  clipped, displayItem, runtime, summary, turnItems,
  type Change, type Item, type Status, type ThreadInfo, type Turn
} from './codex-view.ts'

type Page<T> = { data: T[]; nextCursor?: string | null }
type Joined = { thread: ThreadInfo; cwd: string; model: string; sandbox: { type: string } }
type RpcId = string | number
type View = {
  thread: Thread
  untitled: boolean
  model?: string
  turnId: string | null
  lastFinished?: string
  cursor?: string | null
  items: Map<string, ChatItem>
  pending: Map<RpcId, Pending>
  changes: Map<string, Change[]>
  dirty: Set<string>
}

class UserError extends Error {}

type BridgeAction = Exclude<Action, {type: 'ping' | 'release' | 'tasks' | 'workspace'}>
const errors: Record<BridgeAction['type'], string> = {
  list: '无法获取会话列表，请刷新重试。',
  open: '无法打开会话，请检查电脑上的 Codex 是否在线。',
  create: '无法新建会话，请检查项目目录及 Codex 设置。',
  history: '暂时无法加载更早的消息。',
  send: '未确认发送成功，请先核对会话记录，避免重复发送。',
  stop: '未确认任务已停止，请检查当前执行状态。',
  decide: '审批未提交，请检查该请求是否已处理。'
}

// One instance per paired WebSocket, with its own Codex connection and at most
// one selected thread. The HTTP server serializes incoming actions.
export class Bridge {
  private rpc: Rpc
  private projects: Root[]
  private emit: (update: Update) => void
  private view?: View
  private index?: { rows: Map<string, Thread[]>; served: Set<string>; time: number }
  private joining?: { id: string; events: ServerMessage[] }
  private timer?: NodeJS.Timeout
  private disposed = false

  constructor(rpc: Rpc, projects: Root[], emit: (update: Update) => void) {
    this.rpc = rpc
    this.projects = projects
    this.emit = emit
    rpc.onMessage = message => {
      if (this.disposed || !message.params?.threadId) return
      if (message.params.threadId === this.joining?.id) this.joining.events.push(message)
      else if (this.view && message.params.threadId === this.view.thread.id) this.event(this.view, message)
    }
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.rpc.onMessage = undefined
    this.view = undefined
    this.joining = undefined
    this.emit = () => {}
  }

  async handle(action: BridgeAction) {
    if (this.disposed) throw new UserError('连接已关闭')
    try {
      switch (action.type) {
        case 'list': return await this.list(this.root(action.projectId), action.cursor)
        case 'create': return await this.create(this.root(action.projectId))
        case 'open': return await this.open(action.threadId)
        case 'history': {
          const view = this.selected(action.threadId)
          if (!action.cursor || action.cursor !== view.cursor) throw new UserError('历史记录已更新，请重新打开会话。')
          const page = await this.history(action.threadId, action.cursor)
          view.cursor = page.nextCursor
          const items = limitPreviews(page.data.flatMap(turnItems))
          const merged = new Map([...items.map(i => [i.id, i] as const), ...view.items])
          view.items = new Map(limitPreviews([...merged.values()]).map(i => [i.id, i]))
          this.emit({ type: 'history', threadId: action.threadId, items, cursor: view.cursor })
          return
        }
        case 'send': return await this.send(this.selected(action.threadId), action.text, action.images)
        case 'stop': {
          const view = this.selected(action.threadId)
          if (!view.turnId || action.turnId !== view.turnId) throw new UserError('该轮任务已结束或已更换。')
          await this.rpc.call('turn/interrupt', { threadId: view.thread.id, turnId: view.turnId })
          return // Only turn/completed confirms interruption.
        }
        case 'decide': {
          const view = this.selected(action.threadId)
          const request = [...view.pending].find(([, p]) => p.card.id === action.approvalId)
          if (!request || request[1].turnId !== view.turnId || typeof action.allow !== 'boolean') {
            throw new UserError('审批请求已失效。')
          }
          const [id, pending] = request
          if (action.allow && !pending.card.canAccept) throw new UserError('请在电脑上确认此请求。')
          this.rpc.reply(id, pending.reply(action.allow))
          view.pending.delete(id)
          this.approvals(view)
          return
        }
        default: throw new UserError('不支持的操作')
      }
    } catch (error) {
      if (error instanceof UserError) throw error
      throw new UserError(errors[action.type])
    }
  }

  private root(id: string) {
    const root = this.projects.find(p => p.id === id)
    if (!root) throw new UserError('项目不在共享范围内。')
    return root
  }

  private selected(id: string) {
    if (!this.view || this.view.thread.id !== id) throw new UserError('请先打开目标会话。')
    return this.view
  }

  private async list(root: Root, cursor?: string) {
    // One directory-independent pass per refresh avoids missing WSL threads in
    // Codex's cwd filter. Cache only summaries from explicitly shared roots.
    if (!this.index || (!cursor && (this.index.served.has(root.id) || Date.now() - this.index.time > 5000))) {
      const rows = new Map<string, Thread[]>()
      const shared = new Map(this.projects.map(p => [projectKey(p.cwd), p.id]))
      await visitThreads(this.rpc, item => {
        const id = shared.get(projectKey(item.cwd))
        if (!id) return
        const group = rows.get(id) ?? []
        group.push(summary(item, id))
        rows.set(id, group)
      }, true, includesAllProviders(this.projects))
      this.index = { rows, served: new Set(), time: Date.now() }
    }
    this.index.served.add(root.id)
    const all = this.index.rows.get(root.id) ?? []
    const offset = Number(cursor ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > all.length) throw new UserError('请刷新会话列表。')
    const end = offset + 40
    this.emit({ type: 'list', projectId: root.id, threads: all.slice(offset, end),
      cursor: end < all.length ? String(end) : null, append: !!cursor })
  }

  private async history(threadId: string, cursor?: string) {
    const page = await this.rpc.call<Page<Turn>>('thread/turns/list', {
      threadId, cursor, limit: 10, itemsView: 'full', sortDirection: 'desc'
    })
    page.data.reverse()
    return page
  }

  private async open(id: string) {
    if (this.view?.thread.id === id) return this.snapshot(this.view)
    // Reconnect may issue open without list. Resolve the id against the same
    // scoped index before any resume, which could otherwise load another project.
    const root = await indexedRoot(this.rpc, this.projects, id)
    if (!root || this.disposed) throw new UserError('会话不存在或未共享。')

    // Replay may start immediately after resume, before the history page arrives.
    const joining = this.joining = { id, events: [] as ServerMessage[] }
    try {
      const joined = await this.rpc.call<Joined>('thread/resume', { threadId: id, excludeTurns: true })
      if (joined.thread.id !== id) throw new UserError('会话已更换，请刷新。')
      const view = this.attach(root, joined)
      const turns = await this.history(id)
      view.cursor = turns.nextCursor
      for (const turn of turns.data) {
        for (const item of turnItems(turn)) view.items.set(item.id, item)
        if (turn.status === 'inProgress') {
          view.turnId = turn.id
          for (const item of turn.items ?? []) if (item.changes) view.changes.set(item.id, item.changes)
        } else view.lastFinished = turn.id
      }
      this.select(view)
      for (const event of joining.events) if (this.view === view) this.event(view, event)
    } catch (error) {
      this.unsubscribe(id)
      throw error
    } finally {
      this.joining = undefined
    }
  }

  private async create(root: Root) {
    const joined = await this.rpc.call<Joined>('thread/start', {
      cwd: root.cwd, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user'
    })
    if (!['workspaceWrite', 'readOnly'].includes(joined.sandbox.type)) {
      this.unsubscribe(joined.thread.id)
      throw new UserError('未能启用工作区沙箱，请在电脑上检查 Codex 设置。')
    }
    this.select(this.attach(root, joined))
  }

  private attach(root: Root, joined: Joined): View {
    if (!sameRoot(root, joined.thread.cwd) || !sameRoot(root, joined.cwd)) {
      throw new UserError('会话工作目录已变更。')
    }
    return {
      thread: summary(joined.thread, root.id), model: joined.model,
      untitled: !joined.thread.name?.trim() && !joined.thread.preview?.trim(),
      turnId: null, items: new Map(), pending: new Map(), changes: new Map(), dirty: new Set()
    }
  }

  private unsubscribe(threadId: string) {
    if (!this.disposed) void this.rpc.call('thread/unsubscribe', { threadId }).catch(() => {})
  }

  private select(view: View) {
    if (this.disposed) return
    const previous = this.view
    clearTimeout(this.timer)
    this.timer = undefined
    this.view = view
    if (previous) this.unsubscribe(previous.thread.id)
    this.snapshot(view)
  }

  private snapshot(view: View) {
    const items = limitPreviews([...view.items.values()])
    view.items = new Map(items.map(item => [item.id, item]))
    // A new thread has no preview at creation. Reopening the same subscription
    // uses this cached view without asking Codex for an updated title.
    if (view.untitled && !view.cursor) {
      const first = items.find(item => item.role === 'user')
      if (first) {
        view.thread.title = first.text.trim().replace(/\s+/g, ' ').slice(0, 100) || '图片消息'
        view.untitled = false
      }
    }
    const data: Snapshot = {
      thread: { ...view.thread }, turnId: view.turnId, cursor: view.cursor, model: view.model,
      items, approvals: [...view.pending.values()].map(p => p.card)
    }
    this.emit({ type: 'snapshot', data })
  }

  private async send(view: View, text: string, images: string[] = []) {
    if (!validImages(images)) throw new UserError('图片无效，请重新选择。')
    if ((!text.trim() && !images.length) || text.length > 32_000) throw new UserError('请输入文字或添加图片，文字最多 32000 个字符。')
    const input = [
      ...(text.trim() ? [{ type: 'text', text }] : []),
      ...images.map(url => ({ type: 'image', url }))
    ]
    const params = { threadId: view.thread.id, input }
    if (view.turnId) {
      await this.rpc.call('turn/steer', { ...params, expectedTurnId: view.turnId })
      return
    }
    if (view.thread.status === 'active' || view.thread.status === 'approval') {
      throw new UserError('正在同步执行状态，请稍后再试。')
    }
    const { turn } = await this.rpc.call<{ turn: Turn }>('turn/start', params)
    if (this.view === view && !view.turnId && turn.status === 'inProgress' && turn.id !== view.lastFinished) {
      view.turnId = turn.id
      this.state(view, 'active')
    }
  }

  private state(view: View, status: Thread['status']) {
    view.thread.status = view.pending.size ? 'approval' : status
    this.emit({ type: 'state', threadId: view.thread.id, turnId: view.turnId, status: view.thread.status })
  }

  private approvals(view: View) {
    this.emit({ type: 'approvals', threadId: view.thread.id, approvals: [...view.pending.values()].map(p => p.card) })
    this.state(view, view.turnId ? 'active' : 'idle')
  }

  private item(view: View, item: ChatItem, stream = false) {
    const previous = view.items.get(item.id)
    // Codex can echo the same image in item/started, item/completed and turn/completed.
    if (item.images && previous?.images && item.text === previous.text &&
        item.images.length === previous.images.length &&
        item.images.every((url, index) => previous.images![index] === url)) return
    view.items.set(item.id, item)
    if (item.images) view.items = new Map(limitPreviews([...view.items.values()]).map(i => [i.id, i]))
    if (!stream) {
      view.dirty.delete(item.id)
      this.emit({ type: 'item', threadId: view.thread.id, item })
      return
    }
    // The UI receives complete replacements, but at most one per frame batch.
    view.dirty.add(item.id)
    this.timer ??= setTimeout(() => this.flush(view), 50)
  }

  private flush(view: View) {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const id of view.dirty) {
      const item = view.items.get(id)
      if (item) this.emit({ type: 'item', threadId: view.thread.id, item })
    }
    view.dirty.clear()
  }

  private event(view: View, message: ServerMessage) {
    const params = message.params
    const { turnId, itemId, item, turn, status } = params as {
      turnId?: string; itemId?: string; item?: Item; turn?: Turn; status?: Status
    }
    if (message.id != null) {
      if (view.pending.has(message.id) || view.lastFinished === turnId || (view.turnId && view.turnId !== turnId)) return
      const pending = approvalFor(message, itemId ? view.changes.get(itemId) : undefined)
      if (!pending) return
      view.turnId = pending.turnId
      view.pending.set(message.id, pending)
      this.approvals(view)
      return
    }
    switch (message.method) {
      case 'serverRequest/resolved':
        if (view.pending.delete(params.requestId as RpcId)) this.approvals(view)
        break
      case 'thread/status/changed':
        if (status) this.state(view, runtime(status))
        break
      case 'turn/started':
        if (turn && turn.id !== view.lastFinished) {
          const stale = view.turnId && view.turnId !== turn.id
          view.turnId = turn.id
          if (stale) {
            view.changes.clear()
            view.pending.clear()
            this.approvals(view)
          }
          this.state(view, 'active')
        }
        break
      case 'turn/completed':
        if (!turn || (view.turnId && turn.id !== view.turnId)) break
        this.flush(view)
        for (const entry of turnItems(turn)) this.item(view, entry)
        view.turnId = null
        view.lastFinished = turn.id
        view.changes.clear()
        if (view.pending.size) {
          view.pending.clear()
          this.approvals(view)
        }
        this.state(view, turn.status === 'failed' ? 'error' : 'idle')
        break
      case 'item/started':
      case 'item/completed':
        if (turnId && item) {
          if (item.changes) view.changes.set(item.id, item.changes)
          const entry = displayItem(turnId, item, message.method === 'item/started')
          if (entry) this.item(view, entry)
        }
        break
      case 'item/fileChange/patchUpdated':
        if (itemId && Array.isArray(params.changes)) view.changes.set(itemId, params.changes)
        break
      case 'item/agentMessage/delta':
        if (turnId && itemId && turnId !== view.lastFinished && typeof params.delta === 'string') {
          const id = turnId + '/' + itemId
          const text = clipped((view.items.get(id)?.text ?? '') + params.delta)
          this.item(view, { id, role: 'assistant', text }, true)
        }
        break
      case 'thread/closed':
      case 'thread/archived':
      case 'thread/deleted':
        this.flush(view)
        view.turnId = null
        view.pending.clear()
        this.approvals(view)
        this.view = undefined
        this.emit({ type: 'error', message: '会话已关闭，请刷新会话列表。' })
        break
    }
  }
}
