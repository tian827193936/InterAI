import type { ChatItem, Thread } from './protocol.ts'
import { isImage } from './image-input.ts'
import { MAX_IMAGES } from './images.ts'

export type Status = { type: string; activeFlags?: string[] }
export type ThreadInfo = {
  id: string; cwd: string; status: Status; updatedAt: number
  preview?: string; name?: string | null; model?: string | null
}
export type Change = { path: string; diff: string; kind?: { type: string } }
export type Item = {
  type: string; id: string; text?: string; status?: string
  content?: { type: string; text?: string; url?: string }[]
  command?: string; exitCode?: number | null; changes?: Change[]
  tool?: string; server?: string; query?: string
}
export type Turn = { id: string; status: string; items?: Item[] }

export function clipped(text: string, max = 65_536) {
  return text.length > max ? text.slice(0, max) + '\n…（内容较长，请在电脑查看全文）' : text
}

export function runtime(status: Status): Thread['status'] {
  if (status.type === 'systemError') return 'error'
  if (status.type !== 'active') return 'idle'
  return status.activeFlags?.includes('waitingOnApproval') ? 'approval' : 'active'
}

export function summary(info: ThreadInfo, projectId: string): Thread {
  const title = info.name?.trim() || info.preview?.trim() || '新会话'
  return {
    id: info.id, projectId, title: title.replace(/\s+/g, ' ').slice(0, 100),
    updatedAt: info.updatedAt, status: runtime(info.status)
  }
}

function activityStatus(status: string | undefined, running: boolean): ChatItem['status'] {
  if (status === 'failed' || status === 'declined') return 'error'
  if (status === 'interrupted') return 'stopped'
  return running || status === 'inProgress' ? 'running' : 'done'
}

// Map only explicitly supported display fields. In particular, do not forward
// reasoning, developer messages, tool arguments, command logs or file contents.
export function displayItem(turnId: string, item: Item, started = false): ChatItem | undefined {
  const id = turnId + '/' + item.id
  const status = activityStatus(item.status, started)
  switch (item.type) {
    case 'userMessage': {
      const images: string[] = []
      const parts: string[] = []
      for (const part of item.content ?? []) {
        if (part.type === 'text') parts.push(part.text ?? '')
        else if (part.type === 'image' && images.length < MAX_IMAGES && isImage(part.url)) images.push(part.url)
        else parts.push(part.type === 'image' || part.type === 'localImage' ? '[图片]' : '[附件]')
      }
      const text = clipped(parts.join('\n'))
      if (text || images.length) return { id, role: 'user', text, ...(images.length ? { images } : {}) }
      return
    }
    case 'agentMessage':
      if (item.text) return { id, role: 'assistant', text: clipped(item.text) }
      return
    case 'commandExecution': {
      const text = item.exitCode == null ? '执行命令' : '执行命令 · 退出码 ' + item.exitCode
      return { id, role: 'command', text, status, detail: clipped(item.command ?? '', 4096) }
    }
    case 'fileChange': {
      const files = item.changes?.map(c => c.path) ?? []
      const text = files.length ? '修改 ' + files.length + ' 个文件' : '编辑文件'
      return { id, role: 'file', text, status, detail: clipped(files.join('\n'), 4096) }
    }
    case 'webSearch':
      return { id, role: 'tool', text: '搜索网页', detail: clipped(item.query ?? '', 1024), status }
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'collabAgentToolCall':
      return { id, role: 'tool', text: clipped([item.server, item.tool].filter(Boolean).join(' · ') || '使用工具', 160), status }
    case 'plan':
      return { id, role: 'tool', text: '任务计划', detail: clipped(item.text ?? '', 4096), status }
  }
}

export function finishNotice(turn: Turn): ChatItem | undefined {
  const id = turn.id + '/notice'
  if (turn.status === 'interrupted') return { id, role: 'notice', text: '任务已停止', status: 'stopped' }
  if (turn.status === 'failed') return { id, role: 'notice', text: '本轮执行失败，请在电脑上查看详情。', status: 'error' }
}

export function turnItems(turn: Turn): ChatItem[] {
  const result: ChatItem[] = []
  for (const raw of turn.items ?? []) {
    const item = displayItem(turn.id, raw)
    if (item) result.push(item)
  }
  const notice = finishNotice(turn)
  if (notice) result.push(notice)
  return result
}
