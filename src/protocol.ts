import type { WorkspaceQuery, WorkspaceResult } from './workspace-types.ts'

export type Project = { id: string; name: string; files?: boolean }
export type TaskStatus = 'running' | 'approval' | 'completed' | 'failed' | 'interrupted'
export type Task = {
  threadId: string; projectId: string; title: string; status: TaskStatus
  turnId: string | null; updatedAt: number; startedAt?: number; completedAt?: number
}
export type TaskPage = { tasks: Task[]; counts: Record<TaskStatus, number>; partial: boolean }
export type Thread = {
  id: string; projectId: string; title: string; updatedAt: number // Unix seconds
  status: 'idle' | 'active' | 'approval' | 'error'
}
export type ChatItem = {
  id: string; role: 'user' | 'assistant' | 'command' | 'file' | 'tool' | 'notice'
  text: string; images?: string[]; detail?: string; status?: 'running' | 'done' | 'error' | 'stopped'
}
export type Approval = {
  id: string; title: string; detail: string; canAccept: boolean
}
export type Snapshot = {
  thread: Thread; items: ChatItem[]; turnId: string | null; approvals: Approval[]
  cursor?: string | null; model?: string
}
export type WorkspaceAction = { type: 'workspace'; projectId: string; query: WorkspaceQuery }
export type Action =
  | WorkspaceAction
  | { type: 'tasks' }
  | { type: 'ping' }
  | { type: 'release' }
  | { type: 'list'; projectId: string; cursor?: string }
  | { type: 'open'; threadId: string }
  | { type: 'create'; projectId: string }
  | { type: 'history'; threadId: string; cursor: string }
  | { type: 'send'; threadId: string; text: string; images?: string[] }
  | { type: 'stop'; threadId: string; turnId: string }
  | { type: 'decide'; threadId: string; approvalId: string; allow: boolean }
export type Update =
  | { type: 'list'; projectId: string; threads: Thread[]; cursor?: string | null; append?: boolean }
  | { type: 'snapshot'; data: Snapshot }
  | { type: 'history'; threadId: string; items: ChatItem[]; cursor?: string | null }
  | { type: 'item'; threadId: string; item: ChatItem }
  | { type: 'state'; threadId: string; status: Thread['status']; turnId: string | null }
  | { type: 'approvals'; threadId: string; approvals: Approval[] }
  | { type: 'error'; message: string }
export type Request = { id: number; action: Action }
export type Push = Update | { type: 'ready'; projects: Project[]; host: string; imageInput?: boolean; serverVersion?: string; taskCenter?: boolean; workspace?: boolean }
  | { type: 'tasks'; data: TaskPage }
  | { type: 'release'; version: string | null }
  | { type: 'ack'; id: number; error?: string; workspace?: WorkspaceResult }
