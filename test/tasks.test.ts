import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Rpc } from '../src/client.ts'
import { listTasks } from '../src/tasks.ts'

const first = { id: 'one', name: '文档', cwd: resolve('docs') }
const second = { id: 'two', name: '项目', cwd: resolve('app') }
const idle = { type: 'notLoaded' }
const active = { type: 'active', activeFlags: [] }
const approval = { type: 'active', activeFlags: ['waitingOnApproval'] }
type Request = { method: string; id: number; params: Record<string, unknown> }

function thread(id: string, updatedAt: number, status: { type: string; activeFlags?: string[] } = idle, cwd = first.cwd) {
  return { id, updatedAt, status, cwd, name: '标题 ' + id, preview: 'PRIVATE' }
}

function mock(read: (method: string, params: Request['params']) => object) {
  const calls: Request[] = []
  let reading = 0
  let peak = 0
  const rpc = new Rpc(raw => {
    const req: Request = JSON.parse(raw)
    calls.push(req)
    const result = read(req.method, req.params)
    peak = Math.max(peak, ++reading)
    queueMicrotask(() => {
      reading--
      rpc.receive(JSON.stringify({ id: req.id, result }))
    })
  })
  const turns = () => calls.filter(c => c.method === 'thread/turns/list').map(c => c.params.threadId)
  return { rpc, calls, turns, peak: () => peak }
}

test('任务中心只展示共享目录中每个会话的最新一轮，未打开的会话也可见', async () => {
  const { rpc, calls, turns } = mock((method, params) => {
    if (method === 'thread/list') {
      if (params.cursor) return { data: [
        thread('a', 1, approval, second.cwd), thread('d', 5), thread('e', 4), thread('b', 2, active)
      ] }
      return { data: [
        thread('PRIVATE', 9, approval, resolve('docs/subfolder')), thread('b', 2, active),
        thread('c', 3), thread('empty', 6), thread('other', 7, active, resolve('other'))
      ], nextCursor: 'page2' }
    }
    if (params.threadId === 'empty') return { data: [] }
    const statuses: Record<string, string> = {
      a: 'inProgress', b: 'inProgress', c: 'completed', d: 'failed', e: 'interrupted'
    }
    return { data: [{
      id: 'latest', status: statuses[String(params.threadId)], items: ['PRIVATE'], error: 'PRIVATE',
      startedAt: 1, completedAt: params.threadId === 'c' ? 3 : null
    }, { id: 'older', status: 'completed' }] }
  })
  const result = await listTasks(rpc, [first, second])
  assert.equal(result.partial, false)
  assert.deepEqual(result.tasks.map(t => t.threadId), ['a', 'b', 'd', 'e', 'c'])
  assert.deepEqual(result.counts, { running: 1, approval: 1, completed: 1, failed: 1, interrupted: 1 })
  assert.deepEqual(result.tasks[0], {
    threadId: 'a', turnId: 'latest', status: 'approval', projectId: second.id,
    title: '标题 a', updatedAt: 1, startedAt: 1
  })
  assert.equal(result.tasks.at(-1)?.completedAt, 3)
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.deepEqual(turns().sort(), ['a', 'b', 'c', 'd', 'e', 'empty'])
  for (const { method, params } of calls) {
    if (method === 'thread/list') {
      assert.equal(params.archived, false)
      assert.equal(params.useStateDbOnly, true)
    } else {
      assert.equal(method, 'thread/turns/list')
      assert.deepEqual(params, { threadId: params.threadId, itemsView: 'notLoaded', limit: 1, sortDirection: 'desc' })
    }
  }
})

test('限制并发和查询数量，优先展示较早开始的待审批和运行中任务', async () => {
  const { rpc, turns, peak } = mock(method => {
    if (method === 'thread/list') return { data: [
      ...Array.from({ length: 70 }, (_, i) => thread('done-' + i, i + 10)),
      thread('running', 4, active), thread('approval', 3, approval)
    ] }
    return { data: [{ id: 'current', status: 'inProgress' }] }
  })
  const result = await listTasks(rpc, [first])
  assert.equal(result.partial, true)
  assert.equal(turns().length, 40)
  assert.ok(peak() > 1 && peak() <= 4)
  assert.deepEqual(turns().slice(0, 3), ['approval', 'running', 'done-69'])
  assert.equal(result.tasks[0].status, 'approval')
})

test('任务查询局部失败不会伪报成功或错误中断旧轮次', async () => {
  const { rpc, calls } = mock((method, params) => {
    if (method === 'thread/list') return { data: [
      thread('run', 1, active), thread('idle', 2), thread('done', 3), thread('approval', 4, approval)
    ] }
    if (params.threadId === 'done') return { data: [{ id: 'current', status: 'completed' }] }
    if (params.threadId === 'approval') return { data: [] }
    throw new Error('PRIVATE')
  })
  assert.equal((await listTasks(rpc, [])).tasks.length, 0)
  assert.equal(calls.length, 0)
  const result = await listTasks(rpc, [first])
  assert.equal(result.partial, true)
  assert.deepEqual(result.tasks.map(t => [t.threadId, t.status, t.turnId]), [
    ['approval', 'approval', null], ['run', 'running', null], ['done', 'completed', 'current']
  ])
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
})

test('新任务开始而历史尚未同步时，保留实时状态且不使用上一轮的中断目标', async () => {
  let live = false
  let synced = false
  const { rpc } = mock(method => {
    if (method === 'thread/list') return { data: [
      thread('run', 3, live ? active : idle), thread('wait', 2, live ? approval : idle)
    ] }
    return { data: [synced ? { id: 'new', status: 'inProgress' } : { id: 'old', status: 'completed' }] }
  })
  assert.equal((await listTasks(rpc, [first])).counts.completed, 2)
  live = true
  const pending = await listTasks(rpc, [first])
  assert.equal(pending.partial, true)
  assert.deepEqual(pending.tasks.map(t => [t.status, t.turnId]), [['approval', null], ['running', null]])
  synced = true
  const ready = await listTasks(rpc, [first])
  assert.equal(ready.partial, false)
  assert.deepEqual(ready.tasks.map(t => [t.status, t.turnId]), [['approval', 'new'], ['running', 'new']])
})

test('只有未变更的已结束任务复用元数据，撤销项目后立即失效', async () => {
  let rows = [thread('done', 2), thread('run', 1, active, second.cwd)]
  const { rpc, turns } = mock((method, params) => {
    if (method === 'thread/list') return { data: rows }
    return { data: [{ id: 'turn', status: params.threadId === 'run' ? 'inProgress' : 'completed' }] }
  })
  await listTasks(rpc, [first, second])
  await listTasks(rpc, [first, second])
  assert.deepEqual(turns(), ['run', 'done', 'run'])
  rows[0].updatedAt++
  await listTasks(rpc, [first, second])
  assert.deepEqual(turns().slice(3), ['run', 'done'])
  const revoked = await listTasks(rpc, [second])
  assert.deepEqual(revoked.tasks.map(t => t.threadId), ['run'])
  rows = [thread('done', 3)]
  await listTasks(rpc, [first, second])
  assert.equal(turns().at(-1), 'done')
})
