import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'

// Exercise the compiled web app without starting the real service or contacting Codex.
async function fixture(t, mobile, imageInput) {
  const project = { id: 'p0', name: 'InterAI' }
  const thread = (id, title) => ({
    id, title, projectId: project.id, updatedAt: Math.floor(Date.now() / 1000), status: 'idle'
  })
  const design = thread('design', '移动端会话列表')
  const build = thread('build', '构建检查与打包')
  const threads = [design, build]
  const code = 'const sessions = await loadSessions(project.id, { sort: "updatedAt", direction: "desc" })'
  const items = [
    { id: 'q', role: 'user', text: '帮我检查一下移动端的会话排序。' },
    { id: 'cmd', role: 'command', text: 'npm run typecheck', detail: '退出码 0', status: 'done' },
    { id: 'a', role: 'assistant', text: '**检查完成**，会话按最近更新时间排列。\n\n```ts\n' + code + '\n```' }
  ]
  const actions = []
  const invites = []
  const manage = {
    trustAvailable: true, networks: [{ name: 'WLAN', ip: '192.0.2.20' }], devices: [], inviting: false,
    remote: { state: 'ready', ip: '100.88.66.22', devices: [], inviting: false }
  }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
  let paired = !mobile
  let phoneCode = '12345678'
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/api/info') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ local: !mobile, paired }))
    }
    if (path === '/api/pair' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      paired = JSON.parse(body).code === phoneCode
      if (!paired) res.statusCode = 403
      return res.end(JSON.stringify(paired ? { ok: true } : { error: '配对码不正确' }))
    }
    if (path === '/api/logout' && req.method === 'POST') {
      paired = false
      phoneCode = '87654321'
      return res.end(JSON.stringify({ ok: true }))
    }
    if (!mobile && path === '/api/manage') return res.end(JSON.stringify(manage))
    if (!mobile && path === '/api/projects' && req.method === 'GET') {
      return res.end(JSON.stringify({ revision: '1', projects: [
        { ...project, cwd: 'D:/demo/InterAI', available: true, shared: true, count: 2, home: false }
      ] }))
    }
    if (!mobile && path === '/api/invite' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const invite = JSON.parse(body)
      invites.push(invite)
      const remote = invite.mode === 'tailscale'
      const url = 'https://' + invite.ip + (remote ? ':4319' : ':4318')
      const expires = Date.now() + 120_000
      Object.assign(remote ? manage.remote : manage, { ip: invite.ip, inviting: true, inviteExpires: expires, url })
      return res.end(JSON.stringify({ code: phoneCode, qr: '/mark.svg', expires, url, trusted: !!invite.trusted }))
    }
    try {
      const file = path === '/' ? '/index.html' : path
      const body = await readFile('dist' + file)
      res.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream')
      res.end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  t.after(() => {
    for (const peer of wss.clients) peer.terminate()
    wss.close()
    server.closeAllConnections()
    server.close()
  })
  let client
  const push = update => client.send(JSON.stringify({ threadId: design.id, ...update }))
  wss.on('connection', socket => {
    if (!paired) return socket.close(4001)
    client = socket
    const send = update => socket.send(JSON.stringify(update))
    send({ type: 'ready', projects: [project], host: 'Workstation', imageInput })
    socket.on('message', raw => {
      const { id, action } = JSON.parse(raw)
      const { type, threadId } = action
      actions.push(action)
      if (type === 'list') send({ type, projectId: project.id, threads })
      if (type === 'open' || type === 'create') {
        if (type === 'create') threads.unshift(thread('new', '新会话'))
        const target = type === 'create' ? threads[0] : threads.find(x => x.id === threadId)
        send({ type: 'snapshot', data: {
          thread: target, items: target === design ? items : [], approvals: [], turnId: null,
          model: 'Codex', cursor: target === design ? 'before' : null
        } })
      }
      if (type === 'history') send({ type, threadId, items: [{ id: 'old', role: 'user', text: '上一次的讨论' }] })
      if (type === 'send') {
        send({ type: 'item', threadId, item: { id: 'q2', role: 'user', text: action.text, images: action.images } })
        send({ type: 'state', threadId, status: 'active', turnId: 'running' })
        send({ type: 'item', threadId, item: { id: 'r', role: 'assistant', text: '正在检查' } })
      }
      if (type === 'decide') {
        send({ type: 'approvals', threadId, approvals: [] })
        send({ type: 'state', threadId, status: 'active', turnId: 'running' })
      }
      if (type === 'stop') send({ type: 'state', threadId, status: 'idle', turnId: null })
      send({ type: 'ack', id })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  function restart() {
    items.push({ id: 'back', role: 'assistant', text: '重连后同步的新消息' })
    client.close(1012)
  }
  return { origin: 'http://127.0.0.1:' + server.address().port, actions, invites, code, push, restart }
}

test('托盘链接仅在本机打开一次指定弹窗，不生成配对码或更改共享范围', async t => {
  const desktop = await fixture(t, false)
  const phone = await fixture(t, true)
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const errors = []
  const requests = []
  async function visit(mock, hash) {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== mock.origin) return route.abort()
      if (url.pathname.startsWith('/api/') && url.pathname !== '/api/info') {
        requests.push([req.method(), url.pathname])
      }
      return route.continue()
    })
    await page.goto(mock.origin + '/#' + hash)
    await page.getByLabel('向 Codex 发送消息').waitFor()
    assert.equal(new URL(page.url()).hash, '')
    return page
  }
  // An unpaired browser can still consume an ordinary pairing link.
  const pairing = await visit(phone, 'pair=12345678')
  await pairing.close()
  assert.deepEqual(requests.splice(0), [['POST', '/api/pair']])
  for (const [hash, title, path] of [
    ['devices', '连接手机', '/api/manage'], ['projects', '管理项目', '/api/projects']
  ]) {
    const page = await visit(desktop, hash)
    const dialog = page.getByRole('dialog', { name: title })
    await dialog.waitFor()
    if (hash === 'devices') await dialog.getByText('开启手机访问并生成配对码').waitFor()
    else await dialog.getByRole('checkbox').first().waitFor({ state: 'attached' })
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.reload()
    await page.getByLabel('向 Codex 发送消息').waitFor()
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await page.close()
    assert.ok(requests.length && requests.every(([method, endpoint]) => method === 'GET' && endpoint === path))
    requests.length = 0
    const remote = await visit(phone, hash)
    assert.equal(await remote.locator('dialog[open]').count(), 0)
    assert.deepEqual(requests, [])
    await remote.close()
  }
  assert.deepEqual(desktop.invites, [])
  assert.deepEqual(errors, [])
})

test('Web photo picker, preview, image-only send, and paste into a follow-up', async t => {
  const mock = await fixture(t, false, true)
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === mock.origin
    ? route.continue() : route.abort())
  await page.goto(mock.origin)
  const button = name => page.getByRole('button', { name, exact: true })
  const choose = button('添加图片')
  const send = button('发送消息')
  const remove = button('移除图片 1')
  const input = page.getByLabel('向 Codex 发送消息')
  const images = page.locator('input[type=file]')
  const sends = () => mock.actions.filter(a => a.type === 'send')

  await choose.waitFor()
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 3072
    canvas.height = 1536
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#305ede'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const file = { name: 'demo.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') }
  await images.setInputFiles({ ...file, buffer: Buffer.from('invalid') })
  assert.match(await page.getByRole('alert').innerText(), /无法读取图片/)
  assert.equal(await send.isDisabled(), true)
  const picked = page.waitForEvent('filechooser')
  await choose.click()
  const chooser = await picked
  assert.equal(chooser.isMultiple(), true)
  await chooser.setFiles(file)
  await remove.waitFor()
  await button('预览图片 1').click()
  await button('关闭图片预览').click()
  await remove.click()
  assert.equal(await send.isDisabled(), true)
  assert.equal(sends().length, 0)

  await images.setInputFiles(file)
  await remove.waitFor()
  await send.click()
  await button('中断').waitFor()
  await remove.waitFor({ state: 'hidden' })
  assert.equal(sends().length, 1)
  const action = sends()[0]
  assert.equal(action.text, '')
  assert.equal(action.images.length, 1)
  const [header, content] = action.images[0].split(',')
  assert.equal(header, 'data:image/jpeg;base64')
  assert.ok(Buffer.byteLength(content, 'base64') <= 768 * 1024)
  await button('预览图片 1').click()
  const dimensions = await page.locator('dialog.ia-preview img').evaluate(async img => {
    await img.decode()
    return [img.naturalWidth, img.naturalHeight]
  })
  assert.ok(dimensions[0] <= 2048 && dimensions[0] === 2 * dimensions[1])
  await button('关闭图片预览').click()

  await input.fill('看看这几张图')
  await input.evaluate(async target => {
    const data = new DataTransfer()
    const canvas = document.createElement('canvas')
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    data.items.add(new File([blob], 'paste.png', { type: 'image/png' }))
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await remove.waitFor()
  await images.setInputFiles([file, file, file, file])
  await button('移除图片 4').waitFor()
  assert.match(await page.getByRole('alert').innerText(), /最多添加 4 张图片/)
  assert.equal(await choose.isDisabled(), true)
  assert.equal(await button('移除图片 5').count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await button('追加指令').click()
  await remove.waitFor({ state: 'hidden' })
  assert.equal(sends().length, 2)
  assert.equal(sends()[1].text, '看看这几张图')
  assert.equal(sends()[1].images.length, 4)
  assert.equal(await input.inputValue(), '')
  assert.deepEqual(errors, [])
})

for (const [name, width, height] of [['mobile', 390, 844], ['desktop', 1366, 864]]) {
  test('InterAI ' + name, async t => {
    const mobile = name === 'mobile'
    const mock = await fixture(t, mobile)
    const browser = await chromium.launch({ channel: 'chrome' })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => new URL(route.request().url()).origin === mock.origin
      ? route.continue() : route.abort())
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async s => { window.copiedSource = s } } })
    })
    await mkdir('.scratch', { recursive: true })
    async function capture(stage) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true, stage + ' 页面出现横向溢出')
      await page.screenshot({ path: '.scratch/browser-' + name + '-' + stage + '.png', animations: 'disabled' })
    }
    const button = label => page.getByRole('button', { name: label, exact: true })
    const showMenu = async () => { if (mobile) await page.getByTestId('menu').click() }
    const input = page.getByLabel('向 Codex 发送消息')
    const actions = type => mock.actions.filter(a => a.type === type)
    await page.goto(mock.origin)
    const pairing = page.getByLabel('配对码', { exact: true })
    if (mobile) {
      await pairing.waitFor()
      await capture('pair')
      await pairing.fill('12345679')
      await button('连接电脑').click()
      await page.getByText('配对码不正确').waitFor()
      assert.equal(mock.actions.length, 0)
      await pairing.fill('12345678')
      await button('连接电脑').click()
    }
    await page.getByText('熟悉项目').waitFor()
    await page.getByTestId('thread').first().waitFor({ state: 'attached' })
    await capture('home')
    if (!mobile) {
      await button('连接手机').click()
      await button('开启手机访问并生成配对码').waitFor()
      await capture('devices')
      const trust = page.getByRole('checkbox', { name: '信任此设备 30 天' })
      assert.equal(await trust.isChecked(), false)
      await button('外网 · Tailscale').click()
      await button('开启外网访问并生成配对码').waitFor()
      await page.getByText('100.88.66.22').waitFor()
      await capture('remote')
      assert.equal(await trust.isChecked(), false)
      await trust.check()
      await button('局域网').click()
      // Consent is scoped to one invitation and must not cross network modes.
      assert.equal(await trust.isChecked(), false)
      await button('开启手机访问并生成配对码').click()
      await page.getByText('临时配对 · 12 小时').waitFor()
      assert.deepEqual(mock.invites, [{ ip: '192.0.2.20' }])
      await button('外网 · Tailscale').click()
      assert.equal(await trust.isChecked(), false)
      await trust.check()
      await button('开启外网访问并生成配对码').click()
      await page.getByText('可信设备 · 30 天').waitFor()
      assert.deepEqual(mock.invites[1], { mode: 'tailscale', ip: '100.88.66.22', trusted: true })
      await button('局域网').click()
      await page.getByText('临时配对 · 12 小时').waitFor()
      await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
    }

    await showMenu()
    const rows = page.getByTestId('thread')
    await rows.filter({ hasText: '构建检查' }).waitFor()
    await capture('list')
    const search = page.getByTestId('search')
    await search.fill('会话列表')
    await rows.filter({ hasText: '构建检查' }).waitFor({ state: 'hidden' })
    await search.fill('')
    await rows.filter({ hasText: '移动端会话列表' }).click()
    await page.locator('pre code span').first().waitFor()
    await button('复制代码').click()
    await page.waitForFunction(() => !!window.copiedSource)
    assert.equal((await page.evaluate(() => window.copiedSource)).trim(), mock.code)
    await page.locator('details summary').first().click()
    await page.getByText('退出码 0').waitFor()
    await button('查看更早的消息').click()
    await page.getByText('上一次的讨论').waitFor()
    assert.equal(actions('history')[0].cursor, 'before')
    await capture('chat')

    await input.fill('能顺便检查一下测试吗？')
    await button('发送消息').click()
    await page.getByText('正在检查', { exact: true }).waitFor()
    mock.push({ type: 'item', item: { id: 'r', role: 'assistant', text: '正在检查测试覆盖率。' } })
    await page.getByText('正在检查测试覆盖率。').waitFor()
    assert.equal(await page.getByText('正在检查', { exact: true }).count(), 0)
    mock.push({ type: 'state', status: 'approval', turnId: 'running' })
    mock.push({ type: 'approvals', approvals: [
      { id: 'auth', title: '运行测试', detail: 'npm run test', canAccept: true }
    ] })
    await button('允许一次').waitFor()
    await capture('approval')
    await button(mobile ? '拒绝' : '允许一次').click()
    await button('拒绝').waitFor({ state: 'hidden' })
    assert.deepEqual(actions('decide'), [{ type: 'decide', threadId: 'design', approvalId: 'auth', allow: !mobile }])
    await button('中断').click()
    await button('中断').waitFor({ state: 'hidden' })
    assert.equal(actions('stop')[0].turnId, 'running')

    mock.restart()
    await page.getByText('重连后同步的新消息').waitFor()
    assert.equal(actions('open').at(-1).threadId, 'design')
    assert.equal(actions('send').length, 1)
    await showMenu()
    await page.getByTestId('new').filter({ visible: true }).first().click()
    await page.getByText('规划测试').click()
    assert.match(await input.inputValue(), /测试用例/)
    assert.equal(actions('create').length, 0)
    await input.fill('创建第二个测试任务')
    await button('发送消息').click()
    await page.getByText('正在检查', { exact: true }).waitFor()
    assert.equal(actions('create').length, 1)
    assert.deepEqual(actions('send').at(-1), { type: 'send', threadId: 'new', text: '创建第二个测试任务' })
    if (mobile) {
      await showMenu()
      await button('退出配对').click()
      await pairing.waitFor()
      assert.equal(await page.evaluate(() => sessionStorage.getItem('thread')), null)
      await page.goto(mock.origin + '/index.html#pair=87654321')
      await page.getByText('熟悉项目').waitFor()
      assert.equal(new URL(page.url()).hash, '')
    }
    assert.deepEqual(errors, [])
  })
}
