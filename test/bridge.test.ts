import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Bridge } from '../src/bridge.ts'
import { Rpc } from '../src/client.ts'
import { parseRequest } from '../src/access.ts'
import { displayItem } from '../src/codex-view.ts'
import { JPEG_PREFIX, MAX_IMAGE_EDGE, MAX_IMAGE_URL, MAX_MESSAGE_BYTES, limitPreviews } from '../src/images.ts'
import type { Update } from '../src/protocol.ts'

const root = { id: 'p', cwd: resolve('allowed'), name: '业务项目' }
const thread = { id: 't', cwd: root.cwd, preview: '测试会话', status: { type: 'idle' }, updatedAt: 100 }
const joined = { thread, cwd: root.cwd, model: 'test-model', sandbox: { type: 'workspaceWrite' } }
const outside = { ...thread, id: 'other', cwd: resolve('allowed-neighbor'), preview: 'PRIVATE' }
const first = { id: 'one', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: '一' }] }
const second = { id: 'two', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: '二' }] }
// A 1 x 1 white JPEG generated for these tests.
const jpeg = JPEG_PREFIX + '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z'

function fixture() {
  const pushes: Update[] = []
  const sent: { method?: string; id: number | string; params?: object; result?: unknown }[] = []
  const answers = new Map<string, () => object>([
    ['thread/list', () => ({ data: [thread, outside] })],
    ['thread/resume', () => joined],
    ['thread/start', () => joined],
    ['thread/turns/list', () => ({ data: [second, first], nextCursor: 'older' })],
    ['turn/start', () => ({ turn: { id: 'now', status: 'inProgress' } })]
  ])
  const rpc = new Rpc(data => {
    const request = JSON.parse(data)
    sent.push(request)
    if (!request.method) return
    const result = answers.get(request.method)?.() ?? {}
    rpc.receive(JSON.stringify({ id: request.id, result }))
  })
  const bridge = new Bridge(rpc, [root], u => pushes.push(u))
  function notify(method: string, params: object, id?: number | string) {
    rpc.receive(JSON.stringify({ id, method, params: { threadId: 't', turnId: 'now', itemId: 'a', ...params } }))
  }
  function latest<T extends Update['type']>(type: T) {
    const found = pushes.findLast((u): u is Extract<Update, { type: T }> => u.type === type)
    assert.ok(found)
    return found
  }
  return { bridge, notify, sent, pushes, answers, latest }
}

test('项目目录精确匹配，重连打开也先通过共享索引确认，外部会话不会恢复', async () => {
  const { bridge, sent, latest } = fixture()
  await assert.rejects(bridge.handle({ type: 'create', projectId: 'unknown' }))
  assert.equal(sent.length, 0)
  await bridge.handle({ type: 'list', projectId: root.id })
  assert.deepEqual(latest('list').threads.map(t => t.id), ['t'])
  await assert.rejects(bridge.handle({ type: 'open', threadId: 'other' }))
  assert.deepEqual(sent.map(m => m.method), ['thread/list', 'thread/list'])
  assert.deepEqual(sent[1].params, {
    cwd: [root.cwd], sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], archived: false,
    includedThreadIds: ['other'], limit: 1
  })
})

test('打开会话时复核实际 cwd，切换失败不修改原会话', async () => {
  const { bridge, answers, sent, pushes } = fixture()
  answers.set('thread/resume', () => ({ ...joined, cwd: outside.cwd }))
  await assert.rejects(bridge.handle({ type: 'open', threadId: 't' }))
  await assert.rejects(bridge.handle({ type: 'send', threadId: 't', text: '禁止发送' }))
  assert.equal(pushes.length, 0)
  assert.equal(sent.at(-1)?.method, 'thread/unsubscribe')
})

test('打开期间的事件排在历史快照之后，分页按时间正序，相同条目 ID 按轮次隔离', async () => {
  const { bridge, notify, latest, answers, pushes } = fixture()
  answers.set('thread/turns/list', () => {
    notify('turn/started', { turn: { id: 'now' } })
    notify('item/started', { item: { type: 'agentMessage', text: '部', id: 'a' } })
    notify('item/agentMessage/delta', { delta: '分' })
    return { data: [second, first], nextCursor: 'older' }
  })
  await bridge.handle({ type: 'open', threadId: 't' })
  assert.equal(pushes[0].type, 'snapshot')
  const snapshot = latest('snapshot').data
  assert.deepEqual(snapshot.items.map(i => i.text), ['一', '二'])
  assert.notEqual(snapshot.items[0].id, snapshot.items[1].id)
  assert.equal(latest('state').turnId, 'now')
  notify('turn/completed', { turn: { id: 'now', status: 'completed' } })
  assert.equal(latest('item').item.text, '部分')
  await assert.rejects(bridge.handle({ type: 'history', threadId: 't', cursor: 'other' }))
  answers.set('thread/turns/list', () => ({ data: [second, first] }))
  await bridge.handle({ type: 'history', threadId: 't', cursor: 'older' })
  assert.deepEqual(latest('history').items.map(i => i.text), ['一', '二'])
})

test('再次进入相同订阅时保留已翻页的历史及最新消息', async () => {
  const { bridge, latest, answers } = fixture()
  await bridge.handle({ type: 'open', threadId: 't' })
  answers.set('thread/turns/list', () => ({ data: [
    { id: 'zero', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: '零' }] }
  ] }))
  await bridge.handle({ type: 'history', threadId: 't', cursor: 'older' })
  await bridge.handle({ type: 'open', threadId: 't' })
  assert.deepEqual(latest('snapshot').data.items.map(i => i.text), ['零', '一', '二'])
})

test('新建采用工作区写入与用户审批，执行中改用 steer，停止等待真实完成事件', async () => {
  const { bridge, notify, latest, sent } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  assert.deepEqual(sent[0].params, {
    cwd: root.cwd, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user'
  })
  await assert.rejects(bridge.handle({ type: 'send', threadId: 'other', text: 'x' }))
  await bridge.handle({ type: 'send', threadId: 't', text: '开始' })
  assert.equal(sent.at(-1)?.method, 'turn/start')
  await bridge.handle({ type: 'send', threadId: 't', text: '补充' })
  assert.equal(sent.at(-1)?.method, 'turn/steer')
  assert.deepEqual(sent.at(-1)?.params, {
    threadId: 't', expectedTurnId: 'now', input: [{ type: 'text', text: '补充' }]
  })
  await assert.rejects(bridge.handle({ type: 'stop', threadId: 't', turnId: 'past' }))
  await bridge.handle({ type: 'stop', threadId: 't', turnId: 'now' })
  assert.equal(sent.at(-1)?.method, 'turn/interrupt')
  assert.equal(latest('state').status, 'active')
  notify('turn/completed', { turn: { id: 'now', status: 'interrupted' } })
  assert.equal(latest('state').status, 'idle')
  assert.equal(latest('item').item.status, 'stopped')
  await assert.rejects(bridge.handle({ type: 'stop', threadId: 't', turnId: 'now' }))
})

test('允许纯图和图文，拒绝超限、损坏或外部图片，不能悄悄只发送文字', () => {
  const request = (images: unknown, text = '看图') => JSON.stringify({
    id: 1, action: { type: 'send', threadId: 't', text, images, path: 'ignored' }
  })
  assert.deepEqual(parseRequest(request([jpeg], '')), {
    id: 1, action: { type: 'send', threadId: 't', text: '', images: [jpeg] }
  })
  assert.ok(parseRequest(request(Array(4).fill(jpeg))))
  assert.equal(parseRequest(request([], '  ')), undefined)
  assert.equal(parseRequest(request([jpeg], 'x'.repeat(32_001))), undefined)
  const data = Buffer.from(jpeg.slice(JPEG_PREFIX.length), 'base64')
  const frame = data.indexOf(Buffer.from([0xff, 0xc0]))
  assert.ok(frame > 0)
  data.writeUInt16BE(MAX_IMAGE_EDGE + 1, frame + 5)
  const large = JPEG_PREFIX + data.toString('base64')
  data.writeUInt16BE(1, frame + 5)
  data.writeUInt16BE(0xffff, frame + 2)
  const broken = JPEG_PREFIX + data.toString('base64')
  for (const invalid of [
    null, jpeg, [null], [{ url: jpeg }], Array(5).fill(jpeg), ['https://example.invalid/test.jpg'],
    ['file:///photo.jpg'], ['data:image/png;base64,' + jpeg.slice(JPEG_PREFIX.length)],
    [jpeg, jpeg.slice(0, -4)], [jpeg + '    '], [large], [broken], [jpeg + 'A'.repeat(MAX_IMAGE_URL)]
  ]) assert.equal(parseRequest(request(invalid)), undefined)
  const biggest = Array(4).fill('A'.repeat(MAX_IMAGE_URL))
  assert.ok(Buffer.byteLength(request(biggest, '\u0000'.repeat(32_000))) <= MAX_MESSAGE_BYTES)
})

test('图片按选取顺序发送到 Codex，支持任务追加，重复事件只推送一次', async () => {
  const { bridge, sent, notify, pushes, latest } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  await assert.rejects(bridge.handle({ type: 'send', threadId: 't', text: '图', images: ['file:///test.jpg'] }))
  assert.equal(sent.length, 1)
  await bridge.handle({ type: 'send', threadId: 't', text: '', images: [jpeg] })
  assert.equal(sent.at(-1)?.method, 'turn/start')
  const image = { type: 'image', url: jpeg }
  assert.deepEqual(sent.at(-1)?.params, { threadId: 't', input: [image] })
  // Insert a JPEG comment so we can distinguish two images without a second fixture.
  const secondUrl = JPEG_PREFIX + Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0, 4, 65, 66]),
    Buffer.from(jpeg.slice(JPEG_PREFIX.length), 'base64').subarray(2)
  ]).toString('base64')
  await bridge.handle({ type: 'send', threadId: 't', text: '对比', images: [secondUrl, jpeg] })
  assert.equal(sent.at(-1)?.method, 'turn/steer')
  const content = [{ type: 'text', text: '对比' }, { type: 'image', url: secondUrl }, image]
  assert.deepEqual(sent.at(-1)?.params, { threadId: 't', expectedTurnId: 'now', input: content })
  const item = { type: 'userMessage', id: 'photo', content }
  notify('item/started', { item })
  notify('item/completed', { item })
  notify('turn/completed', { turn: { id: 'now', status: 'completed', items: [item] } })
  assert.equal(pushes.filter(p => p.type === 'item' && p.item.images).length, 1)
  assert.deepEqual(latest('item').item.images, [secondUrl, jpeg])
  await bridge.handle({ type: 'open', threadId: 't' })
  assert.deepEqual(latest('snapshot').data.items[0].images, [secondUrl, jpeg])
})

test('在同一连接重新打开刚创建的图片会话时，标题保留首条说明或图片消息', async () => {
  for (const text of ['', '图一\n  图二']) {
    const { bridge, answers, notify, latest } = fixture()
    answers.set('thread/start', () => ({ ...joined, thread: { ...thread, preview: '' } }))
    await bridge.handle({ type: 'create', projectId: root.id })
    assert.equal(latest('snapshot').data.thread.title, '新会话')
    const content = [...(text ? [{ type: 'text', text }] : []), { type: 'image', url: jpeg }]
    notify('item/completed', { item: { type: 'userMessage', id: 'first', content } })
    notify('item/completed', { item: { type: 'userMessage', id: 'next', content: [{ type: 'text', text: '追问' }] } })
    await bridge.handle({ type: 'open', threadId: thread.id })
    assert.equal(latest('snapshot').data.thread.title, text ? '图一 图二' : '图片消息')
  }
})

test('历史只回显受限的内联图片，隐藏本地路径和外部地址并控制预览大小', () => {
  const item = displayItem('turn', { type: 'userMessage', id: 'm', content: [
    { type: 'image', url: 'https://example.invalid/photo.jpg' }, { type: 'localImage', url: 'file:///photo.jpg' },
    { type: 'image', url: jpeg }
  ] })
  assert.deepEqual(item, { id: 'turn/m', role: 'user', text: '[图片]\n[图片]', images: [jpeg] })
  const recent = { text: '', images: Array(4).fill('A'.repeat(MAX_IMAGE_URL)) }
  assert.deepEqual(limitPreviews([{ text: '旧图', images: [jpeg] }, recent]), [
    { text: '旧图\n[图片 × 1]' }, recent
  ])
})

test('仅显示共享会话的对话和执行摘要，不转发内部推理、工具参数及原始日志', async () => {
  const { bridge, notify, pushes, latest } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  notify('item/agentMessage/delta', { threadId: 'other', delta: 'PRIVATE' })
  for (const item of [
    { type: 'reasoning', summary: ['PRIVATE'] },
    { type: 'mcpToolCall', tool: 'grep', arguments: { key: 'PRIVATE' } },
    { type: 'commandExecution', command: 'npm test', aggregatedOutput: 'PRIVATE', exitCode: 1, status: 'failed' }
  ]) notify('item/completed', { item: { id: 'a', ...item } })
  assert.ok(!JSON.stringify(pushes).includes('PRIVATE'))
  assert.equal(latest('item').item.status, 'error')
  assert.equal(latest('item').item.detail, 'npm test')
  bridge.dispose()
  notify('item/completed', { item: { id: 'a', type: 'agentMessage', text: '忽略' } })
  assert.equal(latest('item').item.role, 'command')
})

test('审批仅使用当前会话的原请求，分别验证单次命令、当前轮权限和失效操作', async () => {
  const { bridge, notify, sent, latest, pushes } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  const command = 'item/commandExecution/requestApproval'
  notify(command, { threadId: 'other', command: 'PRIVATE' }, 7)
  assert.equal(pushes.length, 1)
  notify(command, { command: 'npm test' }, 0)
  const card = latest('approvals').approvals[0]
  assert.equal(card.canAccept, true)
  const decision = { type: 'decide', threadId: 't', approvalId: card.id, allow: true } as const
  await bridge.handle(decision)
  assert.deepEqual(sent.at(-1), { id: 0, result: { decision: 'accept' } })
  await assert.rejects(bridge.handle(decision))
  const permissions = { fileSystem: { write: [root.cwd] } }
  notify('item/permissions/requestApproval', { permissions }, 'ask')
  await bridge.handle({ ...decision, approvalId: latest('approvals').approvals[0].id })
  assert.deepEqual(sent.at(-1), { id: 'ask', result: { permissions, scope: 'turn' } })
  notify('item/fileChange/requestApproval', { grantRoot: root.cwd }, 'file')
  const file = latest('approvals').approvals[0]
  assert.equal(file.canAccept, false)
  await assert.rejects(bridge.handle({ ...decision, approvalId: file.id }))
  await bridge.handle({ ...decision, approvalId: file.id, allow: false })
  assert.deepEqual(sent.at(-1), { id: 'file', result: { decision: 'decline' } })
  notify(command, { command: 'npm run test' }, 3)
  const stale = latest('approvals').approvals[0]
  notify('serverRequest/resolved', { requestId: 3 })
  assert.deepEqual(latest('approvals').approvals, [])
  await assert.rejects(bridge.handle({ ...decision, approvalId: stale.id }))
})

test('仅提供永久授权或内容超长时禁止同意，单次 accept 明确可用时允许', async () => {
  const { bridge, notify, latest } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  const method = 'item/commandExecution/requestApproval'
  notify(method, { command: 'npm test', availableDecisions: ['acceptForSession', 'decline'] }, 1)
  notify(method, { command: 'npm test', availableDecisions: ['accept', 'decline'] }, 2)
  notify(method, { command: 'x'.repeat(16_385) }, 3)
  assert.deepEqual(latest('approvals').approvals.map(card => card.canAccept), [false, true, false])
})

test('切换中仅退订被替换的订阅，旧审批和后到的旧事件不影响新会话', async () => {
  const { bridge, notify, sent, answers, latest, pushes } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  notify('item/commandExecution/requestApproval', { command: 'npm test' }, 8)
  const old = latest('approvals').approvals[0]
  const next = { ...thread, id: 'next' }
  answers.set('thread/list', () => ({ data: [next] }))
  answers.set('thread/resume', () => ({ ...joined, thread: next }))
  await bridge.handle({ type: 'open', threadId: next.id })
  assert.equal(sent.at(-1)?.method, 'thread/unsubscribe')
  assert.deepEqual(sent.at(-1)?.params, { threadId: thread.id })
  assert.deepEqual(latest('snapshot').data.approvals, [])
  const count = pushes.length
  notify('turn/completed', { turn: { id: 'now', status: 'failed' } })
  notify('thread/closed', {})
  notify('item/commandExecution/requestApproval', { command: 'npm test' }, 9)
  for (const threadId of ['t', next.id]) {
    await assert.rejects(bridge.handle({ type: 'decide', threadId, approvalId: old.id, allow: true }))
  }
  assert.equal(pushes.length, count)
  assert.ok(sent.every(m => m.method && m.method.startsWith('thread/')))
})

test('完成事件先于发送响应时不会错误恢复执行状态或迟到的审批', async () => {
  const { bridge, notify, answers, latest, pushes } = fixture()
  await bridge.handle({ type: 'create', projectId: root.id })
  answers.set('turn/start', () => {
    notify('turn/completed', { turn: { id: 'now', status: 'completed' } })
    return { turn: { id: 'now', status: 'inProgress' } }
  })
  await bridge.handle({ type: 'send', threadId: 't', text: 'x' })
  assert.equal(latest('state').status, 'idle')
  const count = pushes.length
  notify('item/commandExecution/requestApproval', { command: 'npm test' }, 1)
  assert.equal(pushes.length, count)
})
