import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { Action, Request } from './protocol.ts'
import type { WorkspaceQuery } from './workspace-types.ts'
import { validImages } from './image-input.ts'

export const sessionSeconds = 12 * 3600
export const trustedSeconds = 30 * 24 * 3600
export const cookieName = '__Host-InterAI'
type Device = { id: string; label: string; expires: number; trusted: boolean }
export type TrustedDevice = Device & { digest: string }

function digest(key: string) {
  return createHash('sha256').update(key).digest('hex')
}

export class Devices {
  private invite?: { code: string; expires: number; remaining: number; trusted: boolean }
  private devices = new Map<string, Device>()

  issue(trusted = false) {
    const code = randomInt(100_000_000).toString().padStart(8, '0')
    const expires = Date.now() + 180_000
    this.invite = { code, expires, remaining: 5, trusted }
    return { code, expires, trusted }
  }
  get inviting() {
    return !!this.invite && this.invite.expires > Date.now() && this.invite.remaining > 0
  }
  get inviteExpires() {
    return this.inviting ? this.invite?.expires : undefined
  }
  pair(code: string, agent: string) {
    const invite = this.invite
    if (!invite || !this.inviting || this.list().length >= 8) return
    invite.remaining--
    if (code !== invite.code) return
    this.invite = undefined
    const key = randomBytes(32).toString('base64url')
    const label = /iPhone/i.test(agent) ? 'iPhone' : /Android/i.test(agent) ? 'Android' :
      /iPad/i.test(agent) ? 'iPad' : '浏览器'
    const { trusted } = invite
    const expires = Date.now() + (trusted ? trustedSeconds : sessionSeconds) * 1000
    this.devices.set(digest(key), { id: randomUUID(), label, expires, trusted })
    return key
  }
  lookup(cookie = '') {
    const key = cookie.split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1)
    const device = key && this.devices.get(digest(key))
    return device && device.expires > Date.now() ? device : undefined
  }
  list() {
    for (const [k, d] of this.devices) if (d.expires <= Date.now()) this.devices.delete(k)
    return [...this.devices.values()]
  }
  // Never serialize invitation codes, bearer cookies or short-lived sessions.
  trusted() {
    return [...this.devices].flatMap(([digest, device]) =>
      device.trusted && device.expires > Date.now() ? [{ digest, ...device }] : [])
  }
  restore(records: TrustedDevice[]) {
    const now = Date.now()
    if (!Array.isArray(records) || records.length > 8) throw new Error('无效的设备记录')
    const restored = new Map<string, Device>()
    for (const { digest, id, expires, label, trusted } of records) {
      if (trusted !== true || !Number.isSafeInteger(expires) || expires > now + trustedSeconds * 1000 ||
          !/^[a-f0-9]{64}$/.test(digest) || typeof id !== 'string' || typeof label !== 'string') {
        throw new Error('无效的长期授权')
      }
      if (expires > now) restored.set(digest, { id, expires, label, trusted })
    }
    this.invite = undefined
    this.devices = restored
  }
  revoke(id: string) {
    for (const [k, d] of this.devices) if (d.id === id) this.devices.delete(k)
  }
  clear() {
    this.devices.clear()
    this.invite = undefined
  }
}

const id = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= 200 && !/[\x00-\x1f]/.test(s)
const cursor = (s: unknown): s is string => typeof s === 'string' && !!s && s.length <= 4096

function workspaceQuery(value: unknown): WorkspaceQuery | undefined {
  if (!value || typeof value !== 'object') return
  const { kind, path, offset, staged } = value as Record<string, unknown>
  if (kind === 'status') return { kind }
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f]/.test(path)) return
  if (kind === 'tree') {
    if (offset === undefined) return { kind, path }
    if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset <= 10_000) {
      return { kind, path, offset }
    }
  }
  if (kind === 'file' && path) return { kind, path }
  if (kind === 'diff' && path && typeof staged === 'boolean') return { kind, path, staged }
}

// Reconstruct an allowlisted action. Extra fields never become Codex parameters.
export function parseRequest(raw: string): Request | undefined {
  let data
  try { data = JSON.parse(raw) } catch { return }
  if (!Number.isSafeInteger(data?.id) || data.id < 0 || !data.action) return
  const a = data.action
  const { type, threadId, projectId, text, turnId, approvalId, allow } = a
  let action: Action | undefined
  switch (type) {
    case 'workspace': {
      const query = workspaceQuery(a.query)
      if (id(projectId) && query) action = { type, projectId, query }
      break
    }
    case 'ping':
    case 'tasks':
    case 'release':
      action = { type }
      break
    case 'list':
      if (id(projectId) && (a.cursor === undefined || cursor(a.cursor))) {
        action = { type, projectId, cursor: a.cursor }
      }
      break
    case 'create':
      if (id(projectId)) action = { type, projectId }
      break
    case 'open':
      if (id(threadId)) action = { type, threadId }
      break
    case 'history':
      if (id(threadId) && cursor(a.cursor)) action = { type, threadId, cursor: a.cursor }
      break
    case 'send': {
      const images = a.images === undefined ? [] : a.images
      if (id(threadId) && typeof text === 'string' && text.length <= 32_000 &&
          validImages(images) && (text.trim() || images.length)) {
        action = { type, threadId, text, ...(images.length ? { images } : {}) }
      }
      break
    }
    case 'stop':
      if (id(threadId) && id(turnId)) action = { type, threadId, turnId }
      break
    case 'decide':
      if (id(threadId) && id(approvalId) && typeof allow === 'boolean') {
        action = { type, threadId, approvalId, allow }
      }
  }
  return action && { id: data.id, action }
}
