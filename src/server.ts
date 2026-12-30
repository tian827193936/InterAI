import { realpathSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startGateway, interfaces } from './gateway.ts'
import { serveCodex } from './transport.ts'
import { createTaskStatus } from './task-status.ts'

const args = process.argv.slice(2)
const parallel = args[0] === '--parallel'
if (parallel) args.shift()
const paths = args.length ? args : [process.cwd()]
const projects = [...new Set(paths.map(p => realpathSync(p)))].map((cwd, index) => {
  if (!statSync(cwd).isDirectory() || !basename(cwd)) throw new Error('必须指定项目文件夹')
  return { id: 'p' + index, name: basename(cwd), cwd }
})
const taskStatus = createTaskStatus(projects)
const app = await startGateway({
  root: fileURLToPath(new URL('../dist', import.meta.url)),
  port: parallel ? 4327 : 4317, lanPort: parallel ? 4328 : 4318, remotePort: 4319,
  networks: interfaces,
  trustScope: JSON.stringify(projects.map(p => p.cwd).sort()),
  taskStatus,
  onShutdown: shutdown,
  onConnect: (ws, valid) => { serveCodex(ws, projects, valid).catch(() => ws.close(1011)) }
})
function shutdown() {
  taskStatus.close()
  app.close()
}
console.log('InterAI 0.5.0  ' + app.url)
console.log('授权项目  ' + projects.map(p => p.name).join('、'))
console.log('已检查本机可信设备。点击“连接手机”可管理局域网和 Tailscale 配对。')
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
