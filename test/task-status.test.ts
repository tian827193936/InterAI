import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Rpc } from '../src/client.ts'
import { createTaskStatus } from '../src/task-status.ts'

const project = { id: 'p', name: '文档', cwd: resolve('shared') }
const thread = { id: 't', cwd: project.cwd }
type Request = { id: number; method: string; params: Record<string, unknown> }
function fixture(answer: (req: Request) => object) {
  const calls: Request[] = []
  const peers: Rpc[] = []
  const check = createTaskStatus([project], async () => {
    const rpc = new Rpc(raw => {
      const request = JSON.parse(raw)
      calls.push(request)
      rpc.receive(JSON.stringify({ id: request.id, result: answer(request) }))
    })
    peers.push(rpc)
    return { rpc, close: () => rpc.disconnect() }
  })
  return { calls, check, peers }
}

test('任务查询只读取精确匹配的共享会话，每次轮询重新校验范围', async t => {
  let found = thread
  const { check, calls } = fixture(({ method }) => method === 'thread/list'
    ? { data: [found] } : { data: [{ id: 'turn', status: 'completed' }] })
  t.after(check.close)
  assert.equal(await check('t', 'turn'), 'completed')
  assert.deepEqual(calls[0].params, {
    cwd: [project.cwd], includedThreadIds: ['t'], archived: false,
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], limit: 1
  })
  assert.deepEqual(calls[1].params, { threadId: 't', limit: 32, sortDirection: 'desc', itemsView: 'notLoaded' })
  for (found of [
    { ...thread, id: 'foreign' }, { ...thread, cwd: resolve('shared/subdir') },
    { ...thread, cwd: resolve('other') }, { ...thread, cwd: 'shared' }
  ]) assert.equal(await check('t', 'turn'), 'unavailable')
  assert.deepEqual(calls.map(c => c.method), ['thread/list', 'thread/turns/list', ...Array(4).fill('thread/list')])
})

test('按指定轮次读取状态，翻页时不使用新一轮的执行结果', async t => {
  let status = 'inProgress'
  const { check } = fixture(({ method, params }) => {
    if (method === 'thread/list') return { data: [thread] }
    if (params.cursor === 'previous') return { data: [{ id: 'old', status }] }
    return { data: [{ id: 'latest', status: 'completed' }], nextCursor: 'previous' }
  })
  t.after(check.close)
  assert.equal(await check('t', 'old'), 'running')
  for (status of ['interrupted', 'failed', 'completed']) assert.equal(await check('t', 'old'), status)
  status = 'unsupported'
  assert.equal(await check('t', 'old'), 'unavailable')
  assert.equal(await check('t', 'absent'), 'unavailable')
})

test('合并并发轮询，限制重复游标，断线后重新建立连接，关闭后停止查询', async t => {
  const { check, calls, peers } = fixture(({ method }) =>
    method === 'thread/list' ? { data: [thread] } : { data: [], nextCursor: 'repeated' })
  t.after(check.close)
  assert.deepEqual(await Promise.all([check('t', 'one'), check('t', 'one')]), ['unavailable', 'unavailable'])
  assert.equal(peers.length, 1)
  assert.equal(calls.length, 3)
  peers[0].disconnect()
  assert.equal(await check('t', 'one'), 'unavailable')
  assert.equal(peers.length, 2)
  check.close()
  await assert.rejects(check('t', 'one'), /已关闭/)
  await assert.rejects(peers[1].call('thread/list'), /已关闭/)
})

test('连接故障可重试，不伪报完成或返回底层错误详情', async t => {
  let failed = true
  const { check } = fixture(({ method }) => {
    if (failed) throw new Error('private content')
    return method === 'thread/list' ? { data: [thread] } : { data: [{ id: 'v', status: 'inProgress' }] }
  })
  t.after(check.close)
  const pending = [check('t', 'v'), check('t', 'v')]
  for (const request of pending) await assert.rejects(request, { message: '暂时无法查询任务状态' })
  failed = false
  assert.equal(await check('t', 'v'), 'running')
})

test('并发查询共享一个连接，超过并发上限时拒绝，连接建立失败后可以再次尝试', async t => {
  let attempts = 0
  const check = createTaskStatus([project], async () => {
    attempts++
    throw new Error('daemon unavailable')
  })
  t.after(check.close)
  const pending = Array.from({ length: 8 }, (_, i) =>
    assert.rejects(check('t', String(i)), /暂时无法查询任务状态/))
  await assert.rejects(check('t', 'overflow'), /查询繁忙/)
  await Promise.all(pending)
  assert.equal(attempts, 1)
  await assert.rejects(check('t', 'retry'), /暂时无法查询任务状态/)
  assert.equal(attempts, 2)
})
