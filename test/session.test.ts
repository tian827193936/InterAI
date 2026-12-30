import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Rpc } from '../src/client.ts'
import { Session } from '../src/session.ts'

function setup(denyTestApprovals = false) {
  const sent: unknown[] = []
  const rpc = new Rpc(data => sent.push(JSON.parse(data)))
  const session = new Session(rpc, 'test', { denyTestApprovals })
  function emit(method: string, params: object, id?: number | string) {
    rpc.receive(JSON.stringify({ method, id, params: { threadId: 'test', ...params } }))
  }
  return { session, sent, emit }
}

test('审批默认不答复，测试拒绝只限指定会话和已知请求', () => {
  const method = 'item/commandExecution/requestApproval'
  const observer = setup()
  observer.emit(method, {}, 1)
  assert.deepEqual(observer.sent, [])
  const { session, sent, emit } = setup(true)
  emit(method, { threadId: 'other' }, 3)
  emit('item/unknown', {}, 2)
  emit(method, {}, 0)
  emit(method, {}, 0)
  emit('item/fileChange/requestApproval', {}, 'file')
  emit('item/permissions/requestApproval', {}, 'scope')
  emit('serverRequest/resolved', { requestId: 'scope', threadId: 'other' })
  assert.equal(session.resolved.size, 0)
  emit('serverRequest/resolved', { requestId: 'scope' })
  assert.ok(session.resolved.has('scope'))
  assert.deepEqual(sent, [
    { id: 0, result: { decision: 'decline' } },
    { id: 'file', result: { decision: 'decline' } },
    { id: 'scope', result: { permissions: {}, scope: 'turn' } }
  ])
})

test('不同会话、轮次和条目的增量互不混合，结束后的迟到增量不改变结果', async () => {
  const { session, emit } = setup()
  const method = 'item/agentMessage/delta'
  const chunk = { turnId: 't', itemId: 'i', delta: 'X' }
  emit(method, { ...chunk, threadId: 'other' })
  emit(method, { ...chunk, turnId: 'other' })
  emit(method, { ...chunk, itemId: 'other' })
  emit(method, { ...chunk, delta: '你' })
  emit(method, { ...chunk, delta: '好' })
  emit('item/completed', { turnId: 't', item: { id: 'i', type: 'agentMessage', text: '你好' } })
  emit('turn/completed', { turn: { id: 't', status: 'completed' } })
  emit(method, chunk)
  const result = await session.waitFor('t', 'completed')
  assert.equal(result.stream, '你好')
  assert.equal(result.text, result.stream)
})

test('禁止中断未开始、其他会话或已完成的轮次', async () => {
  const { session, emit, sent } = setup()
  emit('turn/started', { threadId: 'other', turn: { id: 'a' } })
  await assert.rejects(session.interrupt('a'), /取消中断/)
  emit('turn/started', { turn: { id: 'a' } })
  emit('turn/completed', { turn: { id: 'a', status: 'interrupted' } })
  await assert.rejects(session.interrupt('a'), /取消中断/)
  assert.deepEqual(sent, [])
})
