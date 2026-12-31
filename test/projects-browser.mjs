import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { startGateway } from '../src/gateway.ts'
import { projectAccess, projectKey } from '../src/projects.ts'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const group = (page, id) => page.locator('nav [data-project-id="' + id + '"]')
const editor = page => page.getByLabel('向 Codex 发送消息')

// Only the management page receives paths. The paired client learns the new
// selection from its next WebSocket handshake, never from the management API.
async function fixture(t) {
  const projects = [
    { id: 'app', name: 'InterAI', cwd: 'D:/code/InterAI', count: 1 },
    { id: 'wsl', name: 'Ubuntu', cwd: '//wsl.localhost/Ubuntu/home/demo/code', count: 2 },
    { id: 'home', name: '用户主目录', cwd: 'C:/Users/demo', count: 1 },
    { id: 'away', name: '离线盘', cwd: 'Z:/offline', count: 0 }
  ].map(p => ({ ...p, home: p.id === 'home', available: p.id !== 'away', shared: p.id !== 'away' }))
  const thread = (id, title, projectId) => ({ id, title, projectId, status: 'idle', updatedAt: 1700000000 })
  const threads = [
    thread('chat', '侧栏布局', 'app'),
    thread('build', '编译检查', 'wsl'),
    thread('older', '前一页的串口调试', 'wsl'),
    thread('settings', '系统设置', 'home')
  ]
  const actions = [], saves = [], errors = []
  const revision = () => 'selection-' + saves.length
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const local = req.headers['x-test-client'] !== 'phone'
    const send = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (path === '/api/info') return send({ local, paired: true })
    if (path === '/api/projects') {
      if (!local) {
        errors.push('Phone tried to request the desktop project directory list')
        return res.writeHead(403).end()
      }
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        const change = JSON.parse(body)
        saves.push(change)
        for (const p of projects) p.shared = change.ids.includes(p.id)
        for (const peer of wss.clients) peer.close(1012)
      }
      return send({ revision: revision(), projects })
    }
    try {
      const file = path === '/' ? '/index.html' : path
      const body = await readFile('dist' + file)
      res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' }).end(body)
    } catch { res.writeHead(404).end() }
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  t.after(() => {
    for (const peer of wss.clients) peer.terminate()
    wss.close()
    server.closeAllConnections()
    server.close()
  })
  wss.on('connection', socket => {
    const push = data => socket.send(JSON.stringify(data))
    const shared = projects.filter(p => p.shared).map(({ id, name }) => ({ id, name }))
    push({ type: 'ready', host: 'Workstation', projects: shared, imageInput: true })
    socket.on('message', raw => {
      const { id, action } = JSON.parse(raw)
      const { type, projectId, threadId, cursor } = action
      actions.push(action)
      const row = threads.find(x => x.id === threadId)
      if (!shared.some(p => p.id === (projectId || row?.projectId))) {
        errors.push('Request for unshared project: ' + JSON.stringify(action))
        return push({ type: 'ack', id, error: '项目未共享' })
      }
      if (type === 'list') {
        const rows = threads.filter(x => x.projectId === projectId && (x.id === 'older') === !!cursor)
        push({ type, projectId, threads: rows, append: !!cursor, cursor: projectId === 'wsl' && !cursor ? 'next' : null })
      }
      if (type === 'open' || type === 'create') {
        const target = row || thread('created', '新会话', projectId)
        if (!row) threads.push(target)
        const items = row ? [{ id: 'step', role: 'assistant', text: '已打开' + target.title }] : []
        push({ type: 'snapshot', data: { thread: target, turnId: null, items, approvals: [] } })
      }
      if (type === 'send') {
        row.title = action.text
        push({ type: 'item', threadId, item: { id: 'q', role: 'user', text: action.text } })
      }
      push({ type: 'ack', id })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  async function open(mobile) {
    const page = await browser.newPage({
      viewport: mobile ? { width: 360, height: 740 } : { width: 1280, height: 820 },
      isMobile: mobile, hasTouch: mobile, extraHTTPHeaders: { 'x-test-client': mobile ? 'phone' : 'desktop' }
    })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort())
    await page.goto(origin)
    await editor(page).waitFor()
    return page
  }
  function renameOlder(title) { threads.find(t => t.id === 'older').title = title }
  return { open, actions, saves, errors, renameOlder }
}

test('手机按项目分组，搜索跨页会话，选定项目后才创建并发送', async t => {
  const { open, actions, errors, renameOlder } = await fixture(t)
  const phone = await open(true)
  const menu = phone.getByTestId('menu')
  await menu.click()
  assert.equal(await button(phone, '管理项目').count(), 0)
  await group(phone, 'app').getByText('侧栏布局').waitFor()
  await group(phone, 'home').getByText('系统设置').waitFor()
  const linux = group(phone, 'wsl')
  await linux.getByText('编译检查').waitFor()
  await button(linux, 'Ubuntu').click()
  await linux.getByText('编译检查').waitFor({ state: 'hidden' })
  const search = phone.getByTestId('search')
  await search.fill('串口')
  await linux.getByText('前一页的串口调试').waitFor()
  assert.ok(actions.some(a => a.type === 'list' && a.projectId === 'wsl' && a.cursor === 'next'))
  assert.equal(await phone.getByTestId('thread').count(), 1)
  renameOlder('更新后的串口调试')
  await button(phone, '刷新会话').click()
  await linux.getByText('更新后的串口调试').waitFor()
  await search.fill('ubuNTU')
  await linux.getByText('编译检查').waitFor()
  await linux.getByText('更新后的串口调试').click()
  await phone.getByText('已打开更新后的串口调试').waitFor()
  assert.equal(actions.findLast(a => a.type === 'open').threadId, 'older')
  await menu.click()
  await phone.getByTestId('new').click()
  const choose = phone.getByRole('dialog', { name: '选择项目' })
  await choose.waitFor()
  assert.equal(await choose.getByTestId('project-option').count(), 3)
  await button(choose, '用户主目录').click()
  await choose.waitFor({ state: 'hidden' })
  assert.equal(actions.some(a => a.type === 'create'), false)
  await editor(phone).fill('整理工作区')
  await button(phone, '发送消息').click()
  await phone.locator('.ia-user').getByText('整理工作区').waitFor()
  assert.deepEqual(actions.filter(a => a.type === 'create' || a.type === 'send'), [
    { type: 'create', projectId: 'home' },
    { type: 'send', threadId: 'created', text: '整理工作区' }
  ])
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})

test('电脑管理项目，手机实时移除撤销的内容和草稿，停止全部共享后可重新启用', async t => {
  const { open, saves, errors } = await fixture(t)
  const desktop = await open(false)
  const phone = await open(true)
  const menu = phone.getByTestId('menu')
  await menu.click()
  await group(phone, 'home').getByText('系统设置').click()
  const message = phone.getByText('已打开系统设置')
  await message.waitFor()
  await editor(phone).fill('主目录私有草稿')
  const dialog = desktop.getByRole('dialog', { name: '管理项目' })
  const manage = async () => {
    await button(desktop, '管理项目').click()
    await dialog.getByRole('checkbox').first().waitFor({ state: 'attached' })
  }
  const save = async () => {
    await button(dialog, '保存共享范围').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const check = project => dialog.getByRole('checkbox', { name: '共享 ' + project, exact: true })
  await manage()
  assert.ok(await check('离线盘').isDisabled())
  await dialog.getByLabel('搜索项目或路径').fill('Users/demo')
  await check('用户主目录').uncheck()
  await save()
  assert.deepEqual(saves[0], { revision: 'selection-0', ids: ['app', 'wsl'] })
  await message.waitFor({ state: 'hidden' })
  assert.equal(await editor(phone).inputValue(), '')
  assert.equal(await phone.evaluate(() => sessionStorage.getItem('thread')), null)
  await menu.click()
  await group(phone, 'app').getByText('侧栏布局').waitFor()
  assert.equal(await group(phone, 'home').count(), 0)
  await button(phone, '关闭').click()
  await manage()
  await check('用户主目录').check()
  await save()
  assert.deepEqual(saves[1], { revision: 'selection-1', ids: ['app', 'wsl', 'home'] })
  await group(phone, 'home').waitFor({ state: 'attached' })
  await menu.click()
  await group(phone, 'home').getByText('系统设置').click()
  await message.waitFor()
  assert.equal(await editor(phone).inputValue(), '')
  await manage()
  await button(dialog, '全部取消').click()
  await save()
  assert.deepEqual(saves[2], { revision: 'selection-2', ids: [] })
  for (const page of [desktop, phone]) {
    await page.getByRole('heading', { name: '暂无共享项目' }).waitFor()
    assert.equal(await editor(page).count(), 0)
  }
  await manage()
  await button(dialog, '全选可用').click()
  await save()
  assert.deepEqual(saves[3], { revision: 'selection-3', ids: ['app', 'wsl', 'home'] })
  await editor(phone).waitFor()
  assert.equal(await message.count(), 0)
  assert.equal(await editor(phone).inputValue(), '')
  assert.deepEqual(errors, [])
})

// Real local management routes and reconnection, with no dependency on a
// running Codex daemon, installed tray, personal directories or a physical phone.
test('桌面首次引导、诊断、手动选目录和跨服务商切换，撤回后清除对应草稿', async t => {
  const root = await mkdtemp(join(tmpdir(), 'interai-onboarding-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [install, work, added] = ['InterAI', 'Demo', '开发项目'].map(name => join(root, name))
  for (const path of [install, work, added]) await mkdir(path)
  let picks = 0
  const projects = projectAccess([install], join(root, 'projects.json'),
    async () => new Map([[projectKey(work), { cwd: work, count: 0, allCount: 1 }]]),
    { desktop: true, pick: async () => ++picks === 1 ? null : added })
  const app = await startGateway({
    root: resolve('dist'), port: 0, lanPort: 0, networks: () => [], projects,
    tailStatus: async () => ({ state: 'offline' }),
    onConnect(socket) {
      const scope = projects.current()
      const send = message => socket.send(JSON.stringify(message))
      send({ type: 'ready', host: '测试电脑', projects: scope.map(({ id, name }) => ({ id, name })) })
      const project = scope.find(p => p.cwd === work && p.allProviders)
      const row = { id: 't', projectId: project?.id, title: '其他服务商的旧会话', status: 'idle', updatedAt: 1000 }
      socket.on('message', raw => {
        const { id, action } = JSON.parse(raw)
        if (action.type === 'list') send({ type: 'list', projectId: action.projectId,
          threads: project?.id === action.projectId ? [row] : [], cursor: null, append: false })
        if (action.type === 'open' && project) send({ type: 'snapshot',
          data: { thread: row, turnId: null, items: [{ id: 'a', role: 'assistant', text: '旧消息' }], approvals: [] } })
        send({ type: 'ack', id })
      })
    }
  })
  t.after(() => app.close())
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 690 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  let checks = 0
  await page.route('**/api/diagnostics', route => {
    checks++
    return route.fulfill({ json: {
      cli: { available: true, version: '0.179.0' }, daemon: { state: 'running', version: '0.180.0' },
      index: { current: { directories: 0, threads: 0 }, all: { directories: 1, threads: 1 } },
      lan: 1, tailscale: 'ready'
    } })
  })
  await page.goto(app.url)
  const dialog = page.getByRole('dialog', { name: '管理项目' })
  const check = name => dialog.getByRole('checkbox', { name, exact: true })
  const providers = check('包含其他模型服务商的会话')
  await dialog.getByText('首次设置').waitFor()
  assert.equal(await check('共享 InterAI').isChecked(), false)
  assert.equal(await check('共享 Demo').isChecked(), false)
  await dialog.getByText('其他服务商 1 条').waitFor()
  assert.equal(checks, 0)
  await button(dialog, '环境诊断').click()
  await dialog.getByText('0.179.0').waitFor()
  await button(dialog, '环境诊断').click()
  await check('共享 Demo').check()
  await providers.check()
  await button(dialog, '添加目录').click()
  await button(dialog, '选择文件夹').click()
  await dialog.getByLabel('目录绝对路径').fill(added)
  await button(dialog, '确认添加').click()
  await dialog.getByText('已选 2 个目录 · 1 条未归档会话').waitFor()
  await button(dialog, '添加目录').click()
  await button(dialog, '选择文件夹').click()
  await button(dialog, '添加目录').waitFor()
  assert.equal(picks, 2)
  assert.equal(await check('共享 开发项目').count(), 1)
  assert.equal(projects.current().length, 0)
  await button(dialog, '保存共享范围').click()
  await page.getByText('其他服务商的旧会话', { exact: true }).first().click()
  await page.getByText('旧消息').waitFor()
  await editor(page).fill('该历史中的草稿')
  assert.equal(projects.current().length, 2)
  await button(page, '设置共享目录').click()
  assert.equal(await providers.isChecked(), true)
  await providers.uncheck()
  await dialog.getByText(/未发送的草稿/).waitFor()
  await button(dialog, '保存共享范围').click()
  await page.getByText('旧消息').waitFor({ state: 'hidden' })
  assert.equal(await editor(page).inputValue(), '')
  assert.equal(await page.getByText('其他服务商的旧会话').count(), 0)
  assert.equal(await page.evaluate(() => sessionStorage.getItem('thread')), null)
  await page.reload()
  await editor(page).waitFor()
  assert.equal(await dialog.count(), 0)
  assert.deepEqual(errors, [])
})
