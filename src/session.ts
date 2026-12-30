import { setTimeout as delay } from 'node:timers/promises'
import type { Rpc, ServerMessage } from './client.ts'

type Item = {
  type: string, id: string, text?: string,
  content?: { type: string, text?: string }[]
}
export type Turn = { id: string, status: string, items: Item[] }
type Notice = {
  turnId?: string, itemId?: string, delta?: string, item?: Item, turn?: Turn
}

export function denyTestRequest(message: ServerMessage, threadId: string) {
  if (message.id == null || message.params?.threadId !== threadId) return
  switch (message.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
  }
}

// Keep only the IDs and output needed for the short, isolated verification.
export class Session {
  private rpc: Rpc
  private threadId: string
  private finished = new Map<string, string>()
  private chunks = new Map<string, string>()
  private replies = new Map<string, Item>()
  private prompts = new Map<string, string>()
  private started = new Set<string>()
  readonly denied = new Map<string | number, string>()
  readonly resolved = new Set<string | number>()

  constructor(rpc: Rpc, threadId: string, options: { denyTestApprovals?: boolean } = {}) {
    this.rpc = rpc
    this.threadId = threadId
    rpc.onMessage = message => {
      if (message.params?.threadId !== threadId) return
      if (message.id != null) {
        if (!options.denyTestApprovals || this.denied.has(message.id)) return
        const result = denyTestRequest(message, threadId)
        if (result) {
          this.denied.set(message.id, message.method)
          rpc.reply(message.id, result)
        }
        return
      }
      const { turnId, itemId, delta, item, turn } = message.params as Notice
      switch (message.method) {
        case 'serverRequest/resolved': {
          const id = message.params.requestId
          if (typeof id === 'number' || typeof id === 'string') this.resolved.add(id)
          break
        }
        case 'turn/started':
          if (turn) this.started.add(turn.id)
          break
        case 'item/agentMessage/delta':
          if (turnId && itemId && delta && !this.finished.has(turnId)) {
            const key = turnId + '/' + itemId
            this.chunks.set(key, (this.chunks.get(key) ?? '') + delta)
          }
          break
        case 'item/completed':
          if (turnId && item?.type === 'agentMessage') this.replies.set(turnId, item)
          if (turnId && item?.type === 'userMessage') {
            this.prompts.set(turnId, item.content?.map(c => c.text).join('') ?? '')
          }
          break
        case 'turn/completed':
          if (turn) this.finished.set(turn.id, turn.status)
          break
      }
    }
  }

  async join() {
    const { thread } = await this.rpc.call<{ thread: { id: string, status: { type: string } } }>(
      'thread/resume', { threadId: this.threadId, excludeTurns: true }
    )
    if (thread.id !== this.threadId) throw new Error('返回了其他会话')
    return thread.status.type
  }

  async start(text: string) {
    const { turn } = await this.rpc.call<{ turn: Turn }>('turn/start', {
      threadId: this.threadId, input: [{ type: 'text', text }]
    })
    return turn.id
  }

  async interrupt(turnId: string) {
    if (!this.started.has(turnId) || this.finished.has(turnId)) {
      throw new Error('未观察到该轮正在运行，已取消中断请求')
    }
    await this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId })
  }

  async waitFor(turnId: string, event: 'started' | 'completed', timeout = 60_000) {
    const until = Date.now() + timeout
    const seen = event === 'started' ? this.started : this.finished
    while (!seen.has(turnId)) {
      if (Date.now() >= until) throw new Error('等待 turn/' + event + ' 超时')
      await delay(25)
    }
    const item = this.replies.get(turnId)
    return {
      status: this.finished.get(turnId),
      prompt: this.prompts.get(turnId),
      text: item?.text,
      stream: item && this.chunks.get(turnId + '/' + item.id)
    }
  }

  async history() {
    const turns: Turn[] = []
    let cursor: string | null = null
    do {
      const page: { data: Turn[], nextCursor?: string } = await this.rpc.call(
        'thread/turns/list',
        { threadId: this.threadId, itemsView: 'full', sortDirection: 'asc', cursor, limit: 1 }
      )
      turns.push(...page.data)
      cursor = page.nextCursor ?? null
    } while (cursor)
    return turns
  }
}
