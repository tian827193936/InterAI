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
async function fixture(t) {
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
  await page.addInitScript(profiles => {
    const mock = window.mock = {
      paired: false, fingerprint: profiles[0].fingerprint, offline: false,
      drop: '', actions: [], connections: [], addresses: [],
      permission: 'disabled', watches: [], notification: '', opened: []
    }
    window.InterAI = {
      defaults: () => JSON.stringify(profiles),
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
          const push = event => window.__interAIReceive({ socketId, type: 'message', data: JSON.stringify(event) })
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
            push({ type: 'ready', host: 'System', projects: [{ name: 'InterAI', id: 'p0' }] })
          }
          if (method !== 'send') return
          const request = JSON.parse(data)
          const { type } = request.action
          mock.actions.push(type)
          if (type === mock.drop) {
            // The bridge accepted the write, but the computer's acknowledgement never arrived.
            mock.drop = ''
            return window.__interAIReceive({ socketId, type: 'close', code: 1006 })
          }
          if (type === 'list') push({ type: 'list', projectId: 'p0', threads: [] })
          if (type === 'create' || type === 'open') {
            const threadId = type === 'create' ? 't' : request.action.threadId
            if (type === 'open') mock.opened.push({ url, threadId })
            push({ type: 'snapshot', data: {
              thread: { id: threadId, projectId: 'p0', status: 'idle', title: 'Session ' + threadId, updatedAt: 1 },
              items: [], turnId: null, approvals: []
            } })
          }
          if (type === 'send') push({ type: 'state', threadId: request.action.threadId, status: 'active', turnId: 'turn-1' })
          push({ type: 'ack', id: request.id })
        })
      }
    }
  }, profiles)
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
