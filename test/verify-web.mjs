// Opt-in live smoke test. Uses one short model turn in a new, empty project.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { startGateway } from '../src/gateway.ts'
import { serveCodex } from '../src/transport.ts'
import { connect, runningDaemon } from '../src/client.ts'

await mkdir('.scratch', { recursive: true })
const cwd = await mkdtemp(resolve('.scratch/web-check-'))
const projects = [{ id: 'p0', name: 'InterAI', cwd }]
const app = await startGateway({
  root: resolve('dist'), port: 0, lanPort: 0,
  networks: () => [{ ip: '127.0.0.1', name: '本机测试' }],
  onConnect: (ws, valid) => serveCodex(ws, projects, valid).catch(() => ws.close(1011))
})
let browser
let created
const token = 'IA' + randomBytes(4).toString('hex')
const errors = []
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const pc = await browser.newPage()
  pc.setDefaultTimeout(15_000)
  pc.on('pageerror', error => errors.push(error.message))
  await pc.goto(app.url)
  await pc.getByRole('button', { name: '连接手机' }).click()
  const pending = pc.waitForResponse(r => r.url() === app.url + '/api/invite')
  await pc.getByRole('button', { name: '开启手机访问并生成配对码' }).click()
  const invite = await (await pending).json()
  assert.equal(new URL(invite.url).hostname, '127.0.0.1')
  assert.equal(await pc.locator('.invitation img').getAttribute('src'), invite.qr)
  // The disposable browser context is restricted to this loopback TLS listener.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true,
    isMobile: true, ignoreHTTPSErrors: true })
  await phone.route('**/*', route => new URL(route.request().url()).origin === invite.url
    ? route.continue() : route.abort())
  phone.setDefaultTimeout(15_000)
  phone.on('pageerror', e => errors.push(e.message))
  phone.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const event = JSON.parse(payload.toString())
    if (event.type === 'snapshot' && !created) created = event.data.thread.id
    if (event.type === 'error' || event.error) console.log(event.message ?? event.error)
  }))
  await phone.goto(invite.url + '/#pair=' + invite.code)
  await phone.getByText('InterAI · 已连接', { exact: false }).waitFor()
  assert.equal(new URL(phone.url()).hash, '')
  console.log('通过 · 电脑生成邀请码，手机视口通过 HTTPS 配对并建立 WSS 连接')
  await phone.getByLabel('向 Codex 发送消息').fill('只回复 ' + token + ' 这串字符，不调用任何工具，不修改文件。')
  await phone.getByRole('button', { name: '发送消息' }).click()
  await phone.getByText(token, { exact: true }).waitFor({ timeout: 60_000 })
  assert.ok(created)
  console.log('通过 · 网页新建会话并收到真实 Codex 的回复')
  await phone.reload()
  await phone.getByText(token, { exact: true }).waitFor()
  console.log('通过 · 刷新后配对和会话历史均恢复')
  await pc.getByRole('button', { name: '移除', exact: true }).click()
  await phone.getByLabel('配对码').waitFor()
  assert.deepEqual(errors, [])
  assert.deepEqual(await readdir(cwd), [])
  console.log('通过 · 电脑移除设备后手机立即返回配对页')
} finally {
  await browser?.close()
  app.close()
  if (created && created !== process.env.CODEX_THREAD_ID) {
    const client = await connect(runningDaemon())
    try {
      const { thread } = await client.rpc.call('thread/read', { threadId: created })
      if (resolve(thread.cwd) === cwd) {
        await client.rpc.call('thread/archive', { threadId: created })
        console.log('已归档网页测试会话')
      }
    } finally { client.close() }
  }
}
