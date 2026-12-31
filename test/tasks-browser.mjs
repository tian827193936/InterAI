import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { startGateway } from '../src/gateway.ts'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })

async function capture(page, size) {
  await mkdir('.scratch', { recursive: true })
  await page.screenshot({ path: '.scratch/tasks-sim-' + size + '.png', animations: 'disabled' })
}

// Only static assets come from InterAI. The ephemeral loopback listener serves
// synthetic task records and never opens a Codex connection.
async function fixture(t, mobile, supported = true) {
  const projects = [{ id: 'app', name: 'InterAI' }, { id: 'fw', name: '固件项目' }]
  const now = Math.floor(Date.now() / 1000)
  const task = (threadId, title, status, projectId, minutes, turnId = 'turn-' + threadId) => ({
    threadId, title, status, projectId, turnId, updatedAt: now - minutes * 60,
    ...(['running', 'approval'].includes(status) ? { startedAt: now - minutes * 60 } : { completedAt: now - minutes * 60 })
  })
  const records = [
    task('ask', '安装依赖', 'approval', 'app', 1),
    task('build', '编译驱动', 'running', 'fw', 3),
    task('sync', '同步工作区', 'running', 'app', 9, null),
    task('docs', '更新说明', 'completed', 'app', 12),
    task('check', '运行单测', 'failed', 'app', 27),
    task('flash', '写入镜像', 'interrupted', 'fw', 53)
  ]
  const actions = [], errors = []
  let peer, changed = false
  const gateway = await startGateway({
    root: resolve('dist'), port: 0, lanPort: 0, networks: () => [],
    onConnect(socket) {
      peer = socket
      const send = event => socket.send(JSON.stringify(event))
      send({ type: 'ready', host: 'Workstation', projects, serverVersion: supported ? '0.8.0' : '0.7.0',
        ...(supported ? { taskCenter: true } : {}) })
      socket.on('message', raw => {
        const { id, action } = JSON.parse(raw)
        const { type, threadId } = action
        actions.push(action)
        if (type === 'list') send({ type, projectId: action.projectId, threads: [] })
        if (type === 'tasks') {
          const counts = { running: 0, approval: 0, completed: 0, failed: 0, interrupted: 0 }
          for (const row of records) counts[row.status]++
          send({ type, data: { counts, tasks: records, partial: false } })
        }
        if (type === 'open') {
          const row = records.find(x => x.threadId === threadId)
          if (!row) return send({ type: 'ack', id, error: '会话已不可用' })
          const { projectId, title, updatedAt } = row
          const status = row.status === 'running' ? 'active' : row.status === 'approval' ? 'approval' : 'idle'
          const turnId = status === 'idle' ? null : changed ? 'new-turn' : row.turnId
          const approvals = status === 'approval'
            ? [{ id: 'allow', title: '运行命令', detail: 'npm install', canAccept: true }] : []
          send({ type: 'snapshot', data: {
            thread: { id: threadId, projectId, title, updatedAt, status }, turnId, approvals,
            items: [{ id: 'reply', role: 'assistant', text: '已打开' + title }]
          } })
        }
        if (type === 'stop') send({ type: 'state', threadId, turnId: null, status: 'idle' })
        send({ type: 'ack', id })
      })
    }
  })
  t.after(() => gateway.close())
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 928 },
    isMobile: mobile, hasTouch: mobile
  })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== gateway.url) return route.abort()
    if (mobile && url.pathname === '/api/info') return route.fulfill({ json: { paired: true, local: false } })
    return route.continue()
  })
  await page.goto(gateway.url)
  await page.getByLabel('向 Codex 发送消息').waitFor()
  const center = button(page, '任务中心')
  const dialog = page.getByRole('dialog', { name: '任务中心' })
  const rows = dialog.getByTestId('task')
  const row = title => rows.filter({ hasText: title })
  const controls = () => actions.filter(a => ['open', 'stop', 'decide'].includes(a.type))
  return { page, center, dialog, rows, row, actions, controls, errors,
    nextTurn() { changed = true },
    disconnect() { records.length = 0; peer.close(1012) }
  }
}

test('手机任务中心按状态筛选，查看历史和前往审批均不自动执行操作', async t => {
  const { page, center, dialog, rows, row, controls, errors } = await fixture(t, true)
  await center.click()
  await row('编译驱动').waitFor()
  await capture(page, 'mobile')
  await page.setViewportSize({ width: 360, height: 740 })
  assert.equal(await rows.count(), 6)
  assert.match(await row('编译驱动').innerText(), /固件项目/)
  assert.equal(await button(dialog, '中断').count(), 1)
  assert.deepEqual(await dialog.getByRole('group', { name: '按状态筛选' }).locator('b').allTextContents(),
    ['6', '2', '1', '3'])
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  const filter = name => dialog.getByRole('button', { name: new RegExp('^' + name) }).click()
  await filter('运行中')
  assert.equal(await rows.count(), 2)
  assert.equal(await button(row('同步工作区'), '中断').count(), 0)
  await filter('已结束')
  assert.equal(await rows.count(), 3)
  for (const title of ['更新说明', '运行单测', '写入镜像']) await row(title).waitFor()
  await filter('全部')
  assert.equal(await rows.count(), 6)
  await button(row('更新说明'), '查看').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('已打开更新说明').waitFor()
  await center.click()
  await row('安装依赖').waitFor()
  await filter('待审批')
  assert.equal(await rows.count(), 1)
  await button(row('安装依赖'), '去审批').click()
  await button(page, '允许一次').waitFor()
  await button(page, '拒绝').waitFor()
  assert.deepEqual(controls(), [{ type: 'open', threadId: 'docs' }, { type: 'open', threadId: 'ask' }])
  assert.deepEqual(errors, [])
})

for (const changed of [false, true]) {
  test(changed ? '手机确认时任务已进入下一轮，不得中断新轮次' : '电脑确认中断后先打开会话并复核轮次', async t => {
    const { page, center, row, controls, errors, nextTurn } = await fixture(t, changed)
    await center.click()
    await row('编译驱动').waitFor()
    if (!changed) await capture(page, 'desktop')
    await button(row('编译驱动'), '中断').click()
    const confirm = button(page, '确认中断')
    await confirm.waitFor()
    if (!changed) {
      await button(page, '取消').click()
      await confirm.waitFor({ state: 'hidden' })
      await button(row('编译驱动'), '中断').click()
    }
    assert.deepEqual(controls(), [])
    if (changed) nextTurn()
    await confirm.click()
    const expected = [{ type: 'open', threadId: 'build' }]
    if (changed) await page.getByText('任务已结束或轮次已改变，未执行中断。').waitFor()
    else {
      await page.getByText('已打开编译驱动').waitFor()
      await button(page, '中断').waitFor({ state: 'hidden' })
      expected.push({ type: 'stop', threadId: 'build', turnId: 'turn-build' })
    }
    assert.deepEqual(controls(), expected)
    assert.deepEqual(errors, [])
  })
}

test('断线后清理旧任务和中断确认，重连时重新获取空任务列表', async t => {
  const { page, center, dialog, rows, row, actions, controls, errors, disconnect } = await fixture(t, true)
  await center.click()
  await button(row('编译驱动'), '中断').click()
  const confirm = button(page, '确认中断')
  await confirm.waitFor()
  const reads = () => actions.filter(a => a.type === 'tasks').length
  const before = reads()
  disconnect()
  await confirm.waitFor({ state: 'hidden' })
  await dialog.getByText('暂无任务').waitFor()
  assert.ok(reads() > before)
  assert.equal(await rows.count(), 0)
  assert.deepEqual(controls(), [])
  assert.deepEqual(errors, [])
})

test('旧电脑端未提供任务中心时隐藏入口并继续使用对话', async t => {
  const { center, page, actions, errors } = await fixture(t, false, false)
  await page.locator('[data-testid=new]:enabled').waitFor()
  assert.equal(await center.count(), 0)
  assert.equal(actions.some(a => a.type === 'tasks'), false)
  assert.deepEqual(errors, [])
})
