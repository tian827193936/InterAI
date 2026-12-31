import { realpathSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { projectAccess, projectFile } from './projects.ts'
import { fileURLToPath } from 'node:url'
import { startGateway, interfaces } from './gateway.ts'
import { serveCodex } from './transport.ts'
import { createTaskStatus } from './task-status.ts'
import { version } from './version.ts'

const args = process.argv.slice(2)
const parallel = args[0] === '--parallel'
if (parallel) args.shift()
const paths = args.length ? args : [process.cwd()]
const initial = [...new Set(paths.map(p => realpathSync(p)))].map(cwd => {
  if (!statSync(cwd).isDirectory() || !basename(cwd)) throw new Error('必须指定项目文件夹')
  return cwd
})
const port = parallel ? 4327 : 4317
const trustScope = JSON.stringify([...initial].sort())
const projects = projectAccess(initial, projectFile(trustScope, port))
let taskStatus = createTaskStatus(projects.current())
const app = await startGateway({
  root: fileURLToPath(new URL('../dist', import.meta.url)),
  port, lanPort: parallel ? 4328 : 4318, remotePort: 4319,
  networks: interfaces,
  trustScope, projects,
  taskStatus: (threadId, turnId) => taskStatus(threadId, turnId),
  onProjectChange() {
    taskStatus.close()
    taskStatus = createTaskStatus(projects.current())
  },
  onShutdown: shutdown,
  onConnect: (ws, valid) => { serveCodex(ws, projects.current(), valid).catch(() => ws.close(1011)) }
})
function shutdown() {
  taskStatus.close()
  app.close()
}
console.log('InterAI ' + version + '  ' + app.url)
console.log('授权项目  ' + (projects.current().map(p => p.name).join('、') || '暂无，在本机管理项目中选择'))
console.log('已检查本机可信设备。点击“连接手机”可管理局域网和 Tailscale 配对。')
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
