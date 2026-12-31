import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { Rpc } from '../src/client.ts'
import { startGateway } from '../src/gateway.ts'
import { projectAccess } from '../src/projects.ts'
import { serveCodex } from '../src/transport.ts'
import { repository } from './git-fixture.ts'

const button = (root, name) => root.getByRole('button', { name, exact: true })

// Exercise the actual file/Git and WebSocket implementations on loopback.
// Only the Codex history and the phone's local/remote UI flag are simulated.
test('电脑按目录授权，手机查看代码和两份 Git 差异，撤销后关闭预览并保留对话草稿', async t => {
  const { cwd, path, write, commit, git } = repository(t)
  const source = 'src/checkout.ts'
  mkdirSync(path('src'))
  const code = n => [
    'export function total(price: number) {', '  // 计算含税价格',
    '  const rate = ' + n, '  return price * (1 + rate)', '}', ''
  ].join('\n')
  write(source, code(0.05))
  write('README.md', '示例商店')
  write('.gitignore', '.env*\n')
  commit()
  git('checkout', '-qb', 'topic')
  write('README.md', '示例商城\n')
  commit()
  git('checkout', '-q', 'main')
  write('README.md', '示例商店首页\n')
  commit()
  assert.throws(() => git('merge', 'topic'))
  write(source, code(0.06))
  git('add', '--', source)
  write(source, code(0.08))
  write('样例.html', '<img src="https://invalid.example/hidden">')
  write('.env.local', 'EXAMPLE')
  const originalIndex = readFileSync(path('.git/index'))
  const extra = join(cwd, '..', '仅会话')
  mkdirSync(extra)
  const projects = projectAccess([cwd, extra], join(cwd, '..', 'share.json'), async () => new Map())
  const errors = []
  const app = await startGateway({
    port: 0, lanPort: 0, root: resolve('dist'), networks: () => [], projects,
    onConnect(ws, valid) {
      void serveCodex(ws, projects.current(), valid, async () => {
        const rpc = new Rpc(raw => {
          const { id, method } = JSON.parse(raw)
          if (method !== 'thread/list') errors.push(method)
          rpc.receive(JSON.stringify({ id, result: { data: [] } }))
        })
        return { rpc, close: () => rpc.disconnect() }
      })
    }
  })
  t.after(() => app.close())
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  async function page(mobile) {
    const p = await browser.newPage({
      isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 360, height: 720 } : { width: 1230, height: 800 }
    })
    p.setDefaultTimeout(10000)
    p.on('pageerror', error => errors.push(error.message))
    await p.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== app.url) { errors.push('external request'); return route.abort() }
      if (mobile && url.pathname === '/api/info') return route.fulfill({ json: { local: false, paired: true } })
      if (mobile && url.pathname.startsWith('/api/projects')) errors.push('unexpected management request')
      return route.continue()
    })
    await p.goto(app.url)
    await p.getByLabel('向 Codex 发送消息').waitFor()
    return p
  }
  const desktop = await page(false)
  const phone = await page(true)
  const draft = phone.getByLabel('向 Codex 发送消息')
  await draft.fill('保留对话草稿')
  const viewer = phone.getByRole('dialog', { name: '项目浏览' })
  const modal = desktop.getByRole('dialog', { name: '管理项目' })
  const grant = modal.getByRole('checkbox', { name: '文件与 Git 示例工程' })
  const browse = button(phone, '项目浏览')
  await browse.click()
  await viewer.getByText('暂无可浏览的项目').waitFor()
  await button(viewer, '关闭').click()
  await button(desktop, '项目浏览').click()
  await grant.waitFor()
  assert.equal(await grant.isChecked(), false)
  await grant.check()
  assert.equal(projects.current().some(p => p.files), false)
  const restored = phone.waitForEvent('websocket')
  await button(modal, '保存共享范围').click()
  await restored
  await browse.click()
  const select = viewer.getByLabel('选择项目')
  await select.waitFor()
  assert.deepEqual(await select.locator('option').allTextContents(), ['示例工程'])
  const preview = viewer.getByTestId('workspace-code')
  await button(viewer, '打开目录 src').waitFor()
  assert.equal(await viewer.getByText('.env.local').count(), 0)
  await button(viewer, '打开目录 src').click()
  await button(viewer, '查看文件 checkout.ts').click()
  await preview.waitFor()
  assert.match(await preview.innerText(), /0\.08/)
  assert.equal(await preview.locator('.line').count(), 5)
  await button(viewer, '自动换行').click()
  assert.equal(await button(viewer, '自动换行').getAttribute('aria-pressed'), 'true')
  await phone.keyboard.press('Escape')
  await button(viewer, '查看文件 checkout.ts').waitFor()
  await button(viewer, '根目录').click()
  await button(viewer, '查看文件 样例.html').click()
  await preview.waitFor()
  assert.equal(await preview.locator('img').count(), 0)
  assert.match(await preview.textContent(), /<img src=/)
  await button(viewer, 'Git').click()
  await viewer.getByText('main', { exact: true }).waitFor()
  await button(viewer, '冲突 README.md').click()
  await preview.waitFor()
  assert.match(await preview.locator('.hunk').innerText(), /^@@@ /)
  assert.match(await preview.locator('.addition').first().innerText(), /<<<<<<< HEAD/)
  assert.equal(await preview.locator('.addition').first().getAttribute('data-number'), '1')
  await button(viewer, '返回').click()
  await button(viewer, '未跟踪 样例.html').click()
  await preview.waitFor()
  assert.match(await preview.locator('.addition').innerText(), /^\+<img src=/)
  assert.equal(await preview.locator('img').count(), 0)
  await button(viewer, '返回').click()
  await phone.setViewportSize({ width: 320, height: 568 })
  for (const [label, oldRate, newRate] of [['已暂存', '0.05', '0.06'], ['工作区', '0.06', '0.08']]) {
    await button(viewer, label + ' ' + source).click()
    await preview.waitFor()
    assert.ok((await preview.locator('.deletion').innerText()).includes(oldRate))
    assert.ok((await preview.locator('.addition').innerText()).includes(newRate))
    assert.ok(await viewer.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetWidth <= innerWidth))
    if (label === '已暂存') await button(viewer, '返回').click()
  }
  await button(desktop, '管理项目').click()
  await grant.uncheck()
  await button(modal, '保存共享范围').click()
  await viewer.waitFor({ state: 'detached' })
  assert.equal(await preview.count(), 0)
  await browse.click()
  await viewer.getByText('暂无可浏览的项目').waitFor()
  assert.equal(await draft.inputValue(), '保留对话草稿')
  assert.deepEqual(readFileSync(path('.git/index')), originalIndex)
  assert.equal(readFileSync(path(source), 'utf8'), code(0.08))
  assert.deepEqual(errors, [])
})
