import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'

const origin = 'https://app.interai.local'
const lan = 'https://192.168.0.100:4318'
const tail = 'https://100.65.0.100:4319'
const pin = Array(32).fill('1E').join(':')
const profiles = [
  { name: '我的电脑 · 局域网', url: lan, fingerprint: pin },
  { name: '我的电脑 · Tailscale', url: tail, fingerprint: pin }
]

// Exercise the packaged UI and Android bridge contract without a phone, server or real network.
async function fixture(t, imageInput, health = false, workspace = false) {
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || !/^\/(?:assets\/[\w.-]+|mark\.svg)?$/.test(url.pathname)) {
      errors.push(url.href)
      return route.abort()
    }
    return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) })
  })
  await page.addInitScript(({ profiles, imageInput, health, workspace }) => {
    const mock = window.mock = {
      paired: false, fingerprint: profiles[0].fingerprint, offline: false,
      drop: '', actions: [], connections: [], addresses: [],
      permission: 'disabled', watches: [], notification: '', opened: [],
      picks: [], sent: [], parts: 0, queries: [], previewChunks: 0,
      network: { type: 'wifi', vpn: true, tailscale: 'likely' },
      silentSocket: null, lostPings: [], releaseVisits: 0
    }
    const fragments = new Map()
    window.InterAI = {
      defaults: () => JSON.stringify(profiles),
      ...(health ? {
        networkStatus: () => JSON.stringify(mock.network),
        appVersion: () => '0.7.1',
        openReleases() { mock.releaseVisits++ }
      } : {}),
      pickImages(requestId, remaining) {
        mock.picks.push({ requestId, remaining })
      },
      postChunk(id, index, total, chunk) {
        const parts = fragments.get(id) || []
        if (index !== parts.length || chunk.length > 65536) throw new Error('Invalid Android chunk')
        parts.push(chunk)
        mock.parts++
        if (parts.length < total) fragments.set(id, parts)
        else {
          fragments.delete(id)
          window.InterAI.postMessage(parts.join(''))
        }
      },
      openTailscale() { mock.launched = true },
      notifications: () => mock.permission,
      setNotifications(enabled) {
        mock.permission = enabled ? 'enabled' : 'disabled'
        queueMicrotask(() => window.__interAINotifications())
      },
      watchTask(url, fingerprint, threadId, turnId) {
        mock.watches.push({ url, fingerprint, threadId, turnId })
      },
      takeNotification() {
        const raw = mock.notification
        mock.notification = ''
        return raw
      },
      postMessage(raw) {
        const { id, method, socketId, url, fingerprint, code, data } = JSON.parse(raw)
        queueMicrotask(() => {
          const reply = (result, error) => window.__interAIReceive({ id, result, error })
          const push = event => {
            const message = { socketId, type: 'message', data: JSON.stringify(event) }
            const raw = JSON.stringify(message)
            const total = Math.ceil(raw.length / 65536)
            if (total === 1) return window.__interAIReceive(message)
            for (let i = 0; i < total; i++) {
              if (event.workspace?.kind === 'file') mock.previewChunks++
              window.__interAIChunk(i, total, raw.slice(i * 65536, (i + 1) * 65536))
            }
          }
          if (method === 'info') mock.addresses.push(url)
          if (mock.offline) return reply(null, 'NETWORK_ERROR')
          if (method === 'probe') return reply({ fingerprint: mock.fingerprint })
          if (mock.fingerprint !== fingerprint) return reply(null, 'CERT_CHANGED')
          if (method === 'info') return reply({ local: false, paired: mock.paired, taskNotifications: true })
          if (method === 'pair') {
            if (code !== '11223344') return reply(null, '配对码不正确')
            mock.paired = true
            return reply({ ok: true, taskNotifications: true, trusted: true, expires: Date.now() + 30 * 86400_000 })
          }
          reply({ ok: true })
          if (method === 'open') {
            mock.connections.push(socketId)
            push({ type: 'ready', host: 'System', imageInput,
              projects: [{ name: 'InterAI', id: 'p0', ...(workspace ? { files: true } : {}) }],
              ...(workspace ? { workspace: true } : {}),
              ...(health ? { serverVersion: '0.7.1' } : {}) })
          }
          if (method !== 'send') return
          const request = JSON.parse(data)
          const { type } = request.action
          mock.actions.push(type)
          if (health && type === 'ping' && mock.silentSocket === socketId) {
            // The old route silently dropped packets. Android has not emitted a socket close.
            mock.lostPings.push(socketId)
            return
          }
          if (health && type === 'release') push({ type: 'release', version: '0.8.0' })
          if (type === 'send') mock.sent.push(request.action)
          if (type === mock.drop) {
            // The bridge accepted the write, but the computer's acknowledgement never arrived.
            mock.drop = ''
            return window.__interAIReceive({ socketId, type: 'close', code: 1006 })
          }
          if (type === 'list') push({ type: 'list', projectId: 'p0', threads: [] })
          if (workspace && type === 'workspace') {
            const { projectId, query } = request.action
            mock.queries.push({ projectId, query })
            const { kind, path } = query
            if (kind === 'tree') {
              const entries = path ? [{ name: '示例.ts', directory: false }] : [{ name: 'src', directory: true }]
              return push({ type: 'ack', id: request.id, workspace: { kind, path, entries } })
            }
            if (kind === 'file') {
              const text = 'export const example = "' + 'a'.repeat(65536) + '中文结尾🚀"'
              return push({ type: 'ack', id: request.id, workspace: {
                kind, path, text, size: new TextEncoder().encode(text).length, truncated: false
              } })
            }
          }
          if (type === 'create' || type === 'open') {
            const threadId = type === 'create' ? 't' : request.action.threadId
            if (type === 'open') mock.opened.push({ url, threadId })
            // A lost acknowledgement does not mean the server lost the image.
            const items = mock.sent.filter(s => s.threadId === threadId && s.images?.length)
              .map(({ text, images }, i) => ({ id: 'image-' + i, role: 'user', text, images }))
            push({ type: 'snapshot', data: {
              thread: { id: threadId, projectId: 'p0', status: 'idle', title: 'Session ' + threadId, updatedAt: 1 },
              items, turnId: null, approvals: []
            } })
          }
          if (type === 'send') push({ type: 'state', threadId: request.action.threadId, status: 'active', turnId: 'turn-1' })
          push({ type: 'ack', id: request.id })
        })
      }
    }
  }, { profiles, imageInput, health, workspace })
  const button = name => page.getByRole('button', { name, exact: true })
  const pair = page.getByLabel('配对码')
  const ready = page.getByText('熟悉项目')
  const draft = page.getByLabel('向 Codex 发送消息')
  const state = () => page.evaluate(() => window.mock)
  await page.goto(origin)
  await pair.waitFor()
  assert.deepEqual((await state()).addresses, [tail])
  assert.equal((await button('切换电脑').innerText()).match(/Tailscale/g)?.length, 1)
  await pair.fill('11223344')
  await button('连接电脑').click()
  await ready.waitFor()
  return { page, button, pair, ready, draft, state, errors }
}

test('Android pairing, reconnect, computer selection and certificate verification', async t => {
  const { page, button, pair, ready, draft, state, errors } = await fixture(t)
  const banner = page.locator('.banner')
  // A 0.5 server does not offer image input, even if the native picker is present.
  assert.equal(await button('添加图片').count(), 0)
  assert.equal(await button('项目浏览').count(), 0)
  assert.equal((await state()).actions.includes('workspace'), false)

  // A dropped list refresh should only show the transient reconnect banner.
  await page.evaluate(() => {
    window.mock.drop = 'list'
    window.dispatchEvent(new Event('online'))
  })
  assert.match(await banner.innerText(), /自动重连/)
  assert.equal((await state()).launched, undefined)
  await button('打开 Tailscale').click()
  assert.equal((await state()).launched, true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.waitForFunction(() => window.mock.connections.length === 2)
  await banner.waitFor({ state: 'hidden' })

  // Reopening a conversation must preserve the draft and warning without replaying a write.
  await page.evaluate(() => { window.mock.drop = 'send' })
  await draft.fill('只执行一次')
  await button('发送消息').click()
  assert.match(await banner.innerText(), /核对执行结果/)
  await page.waitForFunction(() => window.mock.actions.includes('open'))
  assert.match(await banner.innerText(), /核对执行结果/)
  assert.equal(await draft.inputValue(), '只执行一次')
  assert.equal((await state()).actions.filter(type => type === 'send').length, 1)

  await button('我的电脑').click()
  assert.equal(await page.evaluate(() => window.__interAIBack()), true)
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await button('我的电脑').click()
  await page.locator('.pc-row:not(.picked) .pc-select').click()
  await ready.waitFor()
  assert.equal((await state()).addresses.at(-1), lan)
  await page.evaluate(() => {
    window.mock.drop = 'list'
    window.dispatchEvent(new Event('online'))
  })
  assert.match(await banner.innerText(), /局域网/)
  assert.equal(await button('打开 Tailscale').count(), 0)
  await button('重连').click()
  await banner.waitFor({ state: 'hidden' })
  assert.equal(await draft.inputValue(), '')
  assert.equal((await state()).actions.filter(type => type === 'open').length, 1)
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('11223344')), false)
  await page.evaluate(() => {
    window.mock.paired = false
    window.__interAIReceive({ socketId: window.mock.connections.at(-1), type: 'close', code: 4001 })
  })
  await pair.waitFor()
  await page.reload()
  await pair.waitFor()
  assert.deepEqual((await state()).addresses, [lan])

  await page.evaluate(() => { window.mock.fingerprint = Array(32).fill('2A').join(':') })
  await pair.fill('11223344')
  await button('连接电脑').click()
  await page.getByText('电脑证书已更换').waitFor()
  const trust = button('信任这台电脑并连接')
  assert.equal(await trust.isDisabled(), true)
  assert.deepEqual((await state()).connections, [])
  await page.getByRole('checkbox').check()
  await trust.click()
  await pair.waitFor()
  await page.evaluate(() => { window.mock.offline = true })
  await pair.fill('11223344')
  await button('连接电脑').click()
  await page.getByRole('alert').waitFor()
  assert.deepEqual(errors, [])
})

test('Android network changes recover a silent connection, preserve drafts and offer releases', async t => {
  const { page, button, draft, state, errors } = await fixture(t, true, true)
  page.setDefaultTimeout(12_000)
  const probes = (await state()).actions.filter(type => type === 'ping').length
  assert.ok(probes > 0)
  // A network hint alone should not discard a healthy socket.
  await page.evaluate(() => window.__interAINetwork())
  await page.waitForFunction(count => window.mock.actions.filter(type => type === 'ping').length > count, probes)
  assert.equal((await state()).connections.length, 1)
  await draft.fill('仅提交一次')
  await button('发送消息').click()
  await button('中断').waitFor()
  await draft.fill('网络切换前尚未发送的草稿')

  // Change the underlying transport while Android still reports an active VPN.
  const first = (await state()).connections[0]
  await page.evaluate(() => {
    window.mock.silentSocket = window.mock.connections.at(-1)
    window.mock.network.type = 'mobile'
    window.__interAINetwork()
  })
  await page.waitForFunction(() => window.mock.lostPings.length > 0)
  assert.equal((await state()).lostPings[0], first)
  await page.waitForFunction(() => window.mock.opened.length > 0)
  const recovered = await state()
  assert.equal(recovered.connections.length, 2)
  assert.deepEqual(recovered.opened, [{ url: tail, threadId: 't' }])
  assert.equal(await draft.inputValue(), '网络切换前尚未发送的草稿')
  assert.deepEqual(recovered.sent.map(action => action.text), ['仅提交一次'])

  await page.evaluate(() => {
    window.mock.offline = true
    window.mock.network = { type: 'mobile', vpn: false, tailscale: 'off' }
    window.__interAINetwork()
    window.__interAIReceive({ socketId: window.mock.connections.at(-1), type: 'close', code: 1006 })
  })
  await page.getByText(/Tailscale 未连接/).first().waitFor()
  await button('打开 Tailscale').click()
  assert.equal((await state()).launched, true)
  await page.evaluate(() => {
    window.mock.offline = false
    window.mock.network = { type: 'wifi', vpn: true, tailscale: 'likely' }
    window.__interAINetwork()
  })
  await page.waitForFunction(() => window.mock.opened.length === 2)
  await page.locator('.banner').waitFor({ state: 'hidden' })
  assert.equal(await draft.inputValue(), '网络切换前尚未发送的草稿')
  assert.equal((await state()).sent.length, 1)

  await button('会话菜单').click()
  await button('连接状态').click()
  const dialog = page.getByRole('dialog', { name: '连接状态' })
  const release = dialog.getByRole('button', { name: '查看新版本' })
  await release.waitFor()
  await dialog.getByText(/^\d+ ms$/).waitFor()
  assert.match(await dialog.innerText(), /Wi-Fi/)
  assert.match(await dialog.innerText(), /0\.7\.1/)
  assert.match(await dialog.innerText(), /0\.8\.0/)
  assert.ok((await state()).actions.includes('release'))
  assert.equal((await state()).releaseVisits, 0)
  await release.click()
  assert.equal((await state()).releaseVisits, 1)
  assert.deepEqual(errors, [])
})

test('Android 项目浏览分块接收代码，硬件返回键逐级退出，保留草稿且不触发 Codex 操作', async t => {
  const { page, button, draft, state, errors } = await fixture(t, true, false, true)
  const viewer = page.getByRole('dialog', { name: '项目浏览' })
  const back = () => page.evaluate(() => window.__interAIBack())
  const text = '打开文件前的未发送草稿'
  await draft.fill(text)
  assert.deepEqual((await state()).queries, [])
  await button('项目浏览').click()
  await button('打开目录 src').click()
  await button('查看文件 示例.ts').click()
  const code = viewer.getByTestId('workspace-code')
  await code.waitFor()
  assert.ok((await state()).previewChunks > 1)
  assert.ok(await code.evaluate(el => el.textContent === 'export const example = "' + 'a'.repeat(65536) + '中文结尾🚀"'))
  assert.equal(await back(), true)
  await button('查看文件 示例.ts').waitFor()
  assert.equal(await code.count(), 0)
  assert.equal(await back(), true)
  await button('打开目录 src').waitFor()
  assert.equal(await back(), true)
  await viewer.waitFor({ state: 'hidden' })
  assert.equal(await back(), false)
  assert.equal(await draft.inputValue(), text)
  const { actions, queries } = await state()
  assert.deepEqual(queries, [
    { projectId: 'p0', query: { kind: 'tree', path: '' } },
    { projectId: 'p0', query: { kind: 'tree', path: 'src' } },
    { projectId: 'p0', query: { kind: 'file', path: 'src/示例.ts' } },
    { projectId: 'p0', query: { kind: 'tree', path: '' } }
  ])
  assert.deepEqual(actions.filter(action => action !== 'list' && action !== 'workspace'), [])
  assert.deepEqual(errors, [])
})

test('Android native picker, chunked image and text send, and reconnect without replay', async t => {
  const { page, button, draft, ready, errors } = await fixture(t, true)
  const choose = button('添加图片')
  const send = button('发送消息')
  const remove = button('移除图片 1')
  await choose.click()
  await page.evaluate(() => window.__interAIImages(window.mock.picks[0].requestId, [], ''))
  assert.equal(await send.isDisabled(), true)
  assert.equal(await remove.count(), 0)

  await choose.click()
  // A real JPEG large enough to cross the old bridge's single-message limit.
  await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 800
    canvas.height = 600
    const context = canvas.getContext('2d')
    const pixels = context.createImageData(canvas.width, canvas.height)
    const colors = new Uint32Array(pixels.data.buffer)
    let seed = 1
    for (let i = 0; i < colors.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      colors[i] = 0xff000000 | (seed >>> 8)
    }
    context.putImageData(pixels, 0, 0)
    window.mock.photo = canvas.toDataURL('image/jpeg', 0.9)
    // A delayed result for the previous request must not finish the current picker.
    window.__interAIImages(window.mock.picks[0].requestId, [], '已取消')
    window.__interAIImages(window.mock.picks.at(-1).requestId, [window.mock.photo], '')
  })
  await remove.waitFor()
  assert.equal(await page.evaluate(() => window.mock.photo.length > 400000), true)
  await choose.click()
  assert.deepEqual(await page.evaluate(() => window.mock.picks.map(p => p.remaining)), [4, 4, 3])
  await page.evaluate(() => {
    window.__interAIImages(window.mock.picks.at(-1).requestId, [], '')
    window.mock.drop = 'send'
  })
  await draft.fill('请分析附图')
  await send.click()
  await page.waitForFunction(() => window.mock.opened.length === 1)
  const received = page.locator('.ia-sent-images img')
  assert.equal(await received.evaluate(img => img.src === window.mock.photo), true)
  assert.match(await page.locator('.banner').innerText(), /核对执行结果/)
  assert.equal(await draft.inputValue(), '请分析附图')
  await remove.waitFor()
  const result = await page.evaluate(() => {
    const { sent, parts, photo } = window.mock
    return {
      count: sent.length, text: sent[0].text, threadId: sent[0].threadId,
      intact: sent[0].images?.length === 1 && sent[0].images[0] === photo,
      chunked: parts > 1,
      saved: [localStorage, sessionStorage].some(s => JSON.stringify(s).includes('data:image/'))
    }
  })
  assert.deepEqual(result, { count: 1, text: '请分析附图', threadId: 't', intact: true, chunked: true, saved: false })
  await button('我的电脑').click()
  await page.locator('.pc-row:not(.picked) .pc-select').click()
  await ready.waitFor()
  assert.equal(await remove.count(), 0)
  assert.equal(await draft.inputValue(), '')
  assert.deepEqual(errors, [])
})

test('Android task notifications require opt-in and reopen the matching computer and conversation', async t => {
  const { page, button, draft, state, errors } = await fixture(t)
  const toggle = button('任务完成通知')
  const task = { url: tail, fingerprint: pin, threadId: 't', turnId: 'turn-1' }
  const updateTurn = turnId => page.evaluate(turnId => {
    window.__interAIReceive({
      socketId: window.mock.connections.at(-1), type: 'message',
      data: JSON.stringify({ type: 'state', threadId: 't', status: turnId ? 'active' : 'idle', turnId })
    })
  }, turnId)
  const tap = (url, threadId) => page.evaluate(link => {
    window.mock.notification = JSON.stringify(link)
    window.__interAINotification()
  }, { url, threadId })

  await draft.fill('检查任务提醒')
  await button('发送消息').click()
  await button('中断').waitFor()
  await button('会话菜单').click()
  await page.getByText(/可信设备 · .*到期/).waitFor()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  assert.deepEqual((await state()).watches, [])
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  assert.deepEqual((await state()).watches, [task])
  await updateTurn(null)
  await updateTurn('turn-2')
  assert.deepEqual((await state()).watches, [task, { ...task, turnId: 'turn-2' }])
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  await updateTurn(null)
  await updateTurn('turn-3')
  assert.equal((await state()).watches.length, 2)
  await updateTurn(null)

  await tap('https://192.168.0.200:4318', 'unknown')
  assert.deepEqual((await state()).addresses, [tail])
  assert.deepEqual((await state()).opened, [])
  await tap(tail, 'thread-2')
  await page.getByRole('main').getByText('Session thread-2').waitFor()
  assert.equal(await page.evaluate(() => window.__interAIBack()), false)
  await page.evaluate(() => window.__interAINotification())
  await tap(lan, 'thread-3')
  await page.getByRole('main').getByText('Session thread-3').waitFor()
  assert.deepEqual((await state()).addresses, [tail, lan])
  assert.deepEqual((await state()).opened, [
    { url: tail, threadId: 'thread-2' }, { url: lan, threadId: 'thread-3' }
  ])
  assert.deepEqual(errors, [])
})
