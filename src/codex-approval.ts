import { randomUUID } from 'node:crypto'
import type { ServerMessage } from './client.ts'
import type { Approval } from './protocol.ts'
import type { Change } from './codex-view.ts'
import { clipped } from './codex-view.ts'

export type Pending = {
  card: Approval
  turnId: string
  reply: (allow: boolean) => object
}

// The browser decides only yes/no on an opaque request. The scope, targets
// and original RPC id are owned by this connection, never by the browser.
export function approvalFor(message: ServerMessage, changes?: Change[]): Pending | undefined {
  const p = message.params
  if (typeof p.turnId !== 'string' || typeof p.itemId !== 'string') return
  const lines: string[] = []
  if (typeof p.reason === 'string') lines.push(p.reason)
  if (typeof p.cwd === 'string') lines.push('工作目录 ' + p.cwd)
  let title: string
  let canAccept = false
  let reply = (allow: boolean): object => ({ decision: allow ? 'accept' : 'decline' })
  switch (message.method) {
    case 'item/commandExecution/requestApproval':
      title = p.kind === 'writeStdin' ? '向终端输入内容' : '执行命令'
      if (typeof p.command === 'string' && p.command.trim()) {
        lines.push(p.command)
        canAccept = !p.kind || p.kind === 'command' || p.kind === 'humanCommand'
      }
      if (p.networkApprovalContext) lines.push(JSON.stringify(p.networkApprovalContext, null, 2))
      if (p.additionalPermissions) lines.push(JSON.stringify(p.additionalPermissions, null, 2))
      break
    case 'item/fileChange/requestApproval':
      title = '修改文件'
      if (p.grantRoot) lines.push('目录授权 ' + String(p.grantRoot))
      if (changes?.length) {
        for (const c of changes) lines.push([c.kind?.type, c.path].join(' ') + '\n' + c.diff)
        canAccept = !p.grantRoot
      }
      break
    case 'item/permissions/requestApproval':
      title = '申请权限 · 仅本轮'
      if (p.permissions && typeof p.permissions === 'object') {
        lines.push(JSON.stringify(p.permissions, null, 2))
        canAccept = true
      }
      reply = allow => ({ permissions: allow ? p.permissions : {}, scope: 'turn' })
      break
    default:
      return
  }
  const detail = lines.join('\n\n')
  // A server may offer only session-wide or policy-changing decisions. Never
  // translate those to a one-time accept on behalf of the paired device.
  if (p.availableDecisions != null &&
      (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept'))) canAccept = false
  if (detail.length > 16_384) canAccept = false
  if (!canAccept) lines.unshift('此请求需要在电脑上确认，手机端仅可拒绝。')
  return {
    turnId: p.turnId, reply,
    card: { id: randomUUID(), title, detail: clipped(lines.join('\n\n'), 16_384), canAccept }
  }
}
