import { hostname } from 'node:os'
import type { WebSocket } from 'ws'
import { connect, runningDaemon } from './client.ts'
import { Bridge } from './bridge.ts'
import { parseRequest } from './access.ts'
import type { Push } from './protocol.ts'
import type { Root } from './projects.ts'
import { readWorkspace } from './workspace.ts'
import { WorkspaceError } from './workspace-types.ts'
import { MAX_MESSAGE_BYTES } from './images.ts'
import { latestRelease } from './releases.ts'
import { version } from './version.ts'
import { listTasks } from './tasks.ts'

export async function serveCodex(ws: WebSocket, projects: Root[], valid: () => boolean,
  open = () => connect(runningDaemon(), 'interai')) {
  const push = (message: Push) => {
    if (ws.readyState !== ws.OPEN) return
    if (ws.bufferedAmount > 12 * 1024 * 1024) return ws.close(1013)
    ws.send(JSON.stringify(message))
  }
  let client: Awaited<ReturnType<typeof connect>>
  try {
    client = await open()
  } catch {
    push({ type: 'error', message: '无法连接 Codex，请在电脑上检查后台服务。' })
    ws.close(1011)
    return
  }
  if (ws.readyState !== ws.OPEN || !valid()) {
    client.close()
    ws.close(4001)
    return
  }
  const bridge = new Bridge(client.rpc, projects, push)
  client.rpc.onDisconnect = () => ws.close(1011)
  let alive = true
  const pulse = setInterval(() => {
    if (!alive) return ws.terminate()
    if (!valid()) return ws.close(4001)
    alive = false
    ws.ping()
  }, 20_000)
  ws.on('pong', () => { alive = true })
  ws.once('close', () => {
    clearInterval(pulse)
    bridge.dispose()
    client.close()
  })
  let queue = Promise.resolve()
  let count = 0
  let queuedBytes = 0
  let checking = false
  let listingTasks = false
  let browsing = 0
  ws.on('message', (raw, binary) => {
    if (binary || count >= 32 || !Buffer.isBuffer(raw) || queuedBytes + raw.length > 2 * MAX_MESSAGE_BYTES) return ws.close(1008)
    const size = raw.length
    const request = parseRequest(raw.toString())
    if (!request) return ws.close(1008)
    const { id, action } = request
    if (!valid()) return ws.close(4001)
    // Probes measure the connection, independent of long history or model requests.
    if (action.type === 'ping') return push({ type: 'ack', id })
    if (action.type === 'workspace') {
      // File and Git reads never queue ahead of approvals or a running turn.
      if (browsing >= 3) return push({ type: 'ack', id, error: '项目读取繁忙，请稍后刷新。' })
      browsing++
      void readWorkspace(projects, action).then(workspace => {
        if (valid()) push({ type: 'ack', id, workspace })
      }).catch(error => {
        if (valid()) push({ type: 'ack', id, error: error instanceof WorkspaceError ?
          error.message : '暂时无法读取项目，请刷新后重试。' })
      }).finally(() => { browsing-- })
      return
    }
    if (action.type === 'tasks') {
      // A slow project must not block the foreground conversation or an approval.
      if (listingTasks) return push({ type: 'ack', id, error: '正在同步任务，请稍后再试。' })
      listingTasks = true
      void listTasks(client.rpc, projects).then(data => {
        if (!valid() || ws.readyState !== ws.OPEN) return
        push({ type: 'tasks', data })
        push({ type: 'ack', id })
      }).catch(() => {
        if (valid()) push({ type: 'ack', id, error: '暂时无法同步任务，请刷新重试。' })
      }).finally(() => { listingTasks = false })
      return
    }
    if (action.type === 'release') {
      if (checking) return push({ type: 'ack', id })
      checking = true
      void latestRelease().then(version => {
        checking = false
        if (!valid()) return
        push({ type: 'release', version })
        push({ type: 'ack', id })
      })
      return
    }
    count++
    queuedBytes += size
    queue = queue.then(async () => {
      try {
        if (ws.readyState !== ws.OPEN) return
        if (!valid()) return ws.close(4001)
        await bridge.handle(action)
        push({ type: 'ack', id })
      } catch (err) {
        push({ type: 'ack', id, error: err instanceof Error ? err.message : '操作失败' })
      } finally {
        count--
        queuedBytes -= size
      }
    })
  })
  push({ type: 'ready', taskCenter: true, serverVersion: version, imageInput: true, workspace: true,
    host: hostname(), projects: projects.map(({ id, name, files }) => ({ id, name, ...(files ? { files: true } : {}) })) })
}
