import { computed, ref } from 'vue'

export type Computer = { name: string; url: string; fingerprint: string }
export type Pairing = { taskNotifications?: boolean; trusted?: boolean; expires?: number }
type Method = 'probe' | 'info' | 'pair' | 'logout' | 'forget' | 'open' | 'send' | 'close'
type Reply = { id: number; result?: { error?: string }; error?: string }
type SocketEvent = { socketId: number; type: 'message'; data: string }
  | { socketId: number; type: 'close'; code: number }

declare global {
  interface Window {
    InterAI?: {
      defaults(): string
      postMessage(value: string): void
      postChunk?(id: number, index: number, total: number, chunk: string): void
      pickImages?(requestId: number, remaining: number): void
      openTailscale(): void
      networkStatus?(): string
      appVersion?(): string
      openReleases?(): void
      notifications?(): string
      setNotifications?(enabled: boolean): void
      watchTask?(url: string, fingerprint: string, threadId: string, turnId: string): void
      takeNotification?(): string
    }
    __interAIReceive?: (event: Reply | SocketEvent) => void
    __interAIChunk?: (index: number, total: number, chunk: string) => void
    __interAIImages?: (id: number, images: string[], error: string) => void
    __interAIBack?: () => boolean
    __interAINetwork?: () => void
    __interAINotifications?: () => void
    __interAINotification?: () => void
  }
}

// Only the bundled application origin has access to the Android transport.
export const android = location.origin === 'https://app.interai.local' ? window.InterAI : undefined
export type NetworkStatus = {
  type: 'wifi' | 'mobile' | 'ethernet' | 'other' | 'offline' | 'unknown'
  tailscale: 'likely' | 'off' | 'missing' | 'unknown'
  vpn: boolean
}
export function networkStatus(): NetworkStatus {
  try {
    if (android?.networkStatus) return JSON.parse(android.networkStatus())
  } catch { /* An older native bridge may not supply network details. */ }
  return { type: 'unknown', tailscale: 'unknown', vpn: false }
}
export const network = ref(networkStatus())
export const tailHint = computed(() => {
  if (network.value.type === 'offline') return '手机当前没有网络，请检查 Wi-Fi 或移动数据。'
  if (network.value.tailscale === 'missing') return '手机未安装或未启用 Tailscale。'
  if (network.value.tailscale === 'off') return '手机上的 Tailscale 未连接，请打开并连接。'
  return '请检查两端的 Tailscale 连接及电脑上的外网入口。'
})
const privateKey = 'interai.computers.v1'
const validPin = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/
export function isTail(url: string) { return url.startsWith('https://100.') }
export function parseAddress(input: string) {
  const match = /^(?:https:\/\/)?((?:\d{1,3}\.){3}\d{1,3}):([1-9]\d{0,4})\/?(?:#pair=(\d{8}))?$/i.exec(input.trim())
  if (!match || Number(match[2]) > 65535 || match[2] === '443') return
  const segments = match[1].split('.').map(Number)
  if (segments.some(n => n > 255) || segments.join('.') !== match[1]) return
  const [a, b] = segments
  if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) ||
      (a === 100 && b >= 64 && b < 128)) {
    return { url: 'https://' + match[1] + ':' + match[2], code: match[3] || '' }
  }
}

function initial() {
  if (android) {
    try {
      const saved = localStorage.getItem(privateKey)
      const values = saved ? JSON.parse(saved) : { computers: JSON.parse(android.defaults()) }
      const entries: Computer[] = []
      for (const item of values.computers) {
        const url = parseAddress(item.url)?.url
        if (!url || entries.some(entry => entry.url === url)) continue
        const fingerprint = validPin.test(item.fingerprint) ? item.fingerprint : ''
        entries.push({ url, name: String(item.name || '我的电脑').slice(0, 32), fingerprint })
      }
      const selected = entries.find(item => item.url === values.active) ?? entries.find(item => isTail(item.url))
      return { computers: entries, active: selected?.url || entries[0]?.url || '' }
    } catch { /* Manual setup is still available when bundled defaults are empty. */ }
  }
  return { computers: [] as Computer[], active: '' }
}
const registry = ref(initial())
export const computers = computed(() => registry.value.computers)
export const computer = computed(() => computers.value.find(item => item.url === registry.value.active))
export const verification = ref<Pick<Computer, 'url' | 'fingerprint'>>()

// Persist only public connection metadata. Cookies are held in Android private storage.
export function saveComputer(item: Computer, previous?: string) {
  const list = [...computers.value]
  const index = list.findIndex(c => c.url === (previous || item.url))
  if (index < 0) list.push(item)
  else list[index] = item
  registry.value = { computers: list, active: item.url }
  localStorage.setItem(privateKey, JSON.stringify(registry.value))
}
export async function forget(item: Computer) {
  await call('forget', item)
  const list = computers.value.filter(c => c.url !== item.url)
  const active = computer.value?.url === item.url ? list[0]?.url ?? '' : registry.value.active
  registry.value = { computers: list, active }
  localStorage.setItem(privateKey, JSON.stringify(registry.value))
}

let sequence = 0
const callbacks = new Map<number, (reply: Reply) => void>()
const sockets = new Map<number, AndroidSocket>()
const chunkSize = 64 * 1024
if (android) {
  window.__interAIReceive = event => {
    if ('socketId' in event) sockets.get(event.socketId)?.receive(event)
    else callbacks.get(event.id)?.(event)
  }
  // Native dispatch posts one uninterrupted sequence of chunks per event.
  let parts: string[] = []
  let count = 0
  window.__interAIChunk = (index, total, chunk) => {
    if (index === 0) { parts = []; count = total }
    if (index !== parts.length || total !== count || total < 1 || total > 512 || chunk.length > chunkSize) {
      parts = []
      return
    }
    parts.push(chunk)
    if (parts.length === total) {
      const payload = parts.join('')
      parts = []
      window.__interAIReceive?.(JSON.parse(payload))
    }
  }
}

function call<T>(method: Method, target: Computer, args?: { code?: string; socketId?: number; data?: string }) {
  return new Promise<T>((resolve, reject) => {
    if (!android) return reject(new Error('当前设备无法连接'))
    const id = ++sequence
    const timer = window.setTimeout(() => {
      callbacks.delete(id)
      reject(new Error('等待电脑响应超时，请检查连接。'))
    }, 20_000)
    callbacks.set(id, ({ error, result }) => {
      callbacks.delete(id)
      clearTimeout(timer)
      const message = error || result?.error
      if (message) reject(new Error(message))
      else resolve(result as T)
    })
    try {
      const payload = JSON.stringify({ id, method, url: target.url,
        fingerprint: target.fingerprint || undefined, ...args })
      if (payload.length <= chunkSize || !android.postChunk) android.postMessage(payload)
      else {
        // Keep surrogate pairs intact when passing fixed-length chunks through WebView.
        const safe = payload.replace(/[\ud800-\udfff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16))
        const total = Math.ceil(safe.length / chunkSize)
        if (total > 80) throw new Error('消息过大')
        for (let i = 0; i < total; ++i) {
          android.postChunk(id, i, total, safe.slice(i * chunkSize, (i + 1) * chunkSize))
        }
      }
    } catch { callbacks.get(id)?.({ id, error: '手机网络组件不可用，请重新打开应用。' }) }
  })
}

async function checkFingerprint(target: Computer) {
  const result = await call<{ fingerprint: string }>('probe', target)
  if (!validPin.test(result.fingerprint)) throw new Error('无法读取电脑证书，请检查设备地址。')
  if (result.fingerprint === target.fingerprint) throw new Error('连接暂时中断，请稍后重试。')
  if (target.url === computer.value?.url && target.fingerprint === computer.value.fingerprint) {
    verification.value = { url: target.url, fingerprint: result.fingerprint }
  }
  throw new Error('请先核对电脑证书')
}

export async function androidApi<T>(path: string, data?: object): Promise<T> {
  const target = computer.value
  if (!target) throw new Error('请先添加电脑')
  if (path !== 'info' && path !== 'pair' && path !== 'logout') throw new Error('此操作请在电脑端完成')
  if (!target.fingerprint) await checkFingerprint(target)
  try {
    const args = path === 'pair' ? { code: (data as { code: string }).code } : undefined
    return await call<T>(path, target, args)
  } catch (err) {
    if (err instanceof Error && err.message === 'CERT_CHANGED') await checkFingerprint(target)
    throw err
  }
}

export class AndroidSocket {
  private target: Computer
  private id = ++sequence
  readyState: number = WebSocket.CONNECTING
  onmessage?: (event: MessageEvent) => void
  onclose?: (event: CloseEvent) => void

  constructor(target: Computer) {
    this.target = target
    sockets.set(this.id, this)
    call('open', target, { socketId: this.id }).catch(() => this.finish(1006))
  }
  receive(event: SocketEvent) {
    if (event.type === 'close') return this.finish(event.code)
    this.readyState = WebSocket.OPEN
    this.onmessage?.(new MessageEvent('message', { data: event.data }))
  }
  send(data: string) {
    call('send', this.target, { socketId: this.id, data }).catch(() => this.close())
  }
  close() {
    if (!sockets.has(this.id)) return
    void call('close', this.target, { socketId: this.id }).catch(() => {})
    this.finish(1000)
  }
  private finish(code: number) {
    if (!sockets.delete(this.id)) return
    this.readyState = WebSocket.CLOSED
    // Match WebSocket.close() asynchronous delivery during deliberate disconnects.
    queueMicrotask(() => this.onclose?.(new CloseEvent('close', { code })))
  }
}
