import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isLoaded, Rpc } from '../src/client.ts'

function fixture() {
  const sent: { id: number, method?: string, params?: object, result?: unknown }[] = []
  const rpc = new Rpc(data => sent.push(JSON.parse(data)))
  const receive = (message: object) => rpc.receive(JSON.stringify(message))
  return { rpc, sent, receive }
}

test('乱序响应按请求 ID 交付', async () => {
  const { rpc, sent, receive } = fixture()
  const first = rpc.call('thread/list')
  const second = rpc.call('thread/loaded/list')
  receive({ id: sent[1].id, result: 'second' })
  receive({ id: sent[0].id, result: 'first' })
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second'])
})

test('同 ID 的服务端审批请求不占用客户端响应', async () => {
  const { rpc, sent, receive } = fixture()
  const pending = rpc.call('turn/start')
  const { id } = sent[0]
  const request = { id, method: 'item/commandExecution/requestApproval', params: {} }
  rpc.onMessage = message => {
    assert.deepEqual(message, request)
    rpc.reply(message.id, { decision: 'decline' })
  }
  receive(request)
  assert.deepEqual(sent[1], { id, result: { decision: 'decline' } })
  receive({ id, result: 'started' })
  assert.equal(await pending, 'started')
})

test('断开后所有待处理请求失败，新请求不会发出', async () => {
  const { rpc, sent } = fixture()
  const pending = [rpc.call('thread/read'), rpc.call('thread/list')]
  rpc.disconnect()
  await Promise.all(pending.map(call => assert.rejects(call, /连接已关闭/)))
  await assert.rejects(rpc.call('thread/start'), /连接已关闭/)
  assert.equal(sent.length, 2)
})

test('超时后的迟到响应不影响下一次请求', async () => {
  const { rpc, sent, receive } = fixture()
  await assert.rejects(rpc.call('thread/list', {}, 1), /请求超时/)
  const retry = rpc.call('thread/list')
  receive({ id: sent[0].id, result: 'old' })
  receive({ id: sent[1].id, result: 'new' })
  assert.equal(await retry, 'new')
})

test('已加载会话按游标翻页，命中时提前停止，遍历完仍未命中则返回 false', async () => {
  const pages = [
    { data: ['one'], nextCursor: 'c1' },
    { data: ['two'], nextCursor: 'c2' },
    { data: ['three'] }
  ]
  for (const target of ['two', 'missing']) {
    let index = 0
    const rpc = new Rpc(data => {
      const { id, method, params } = JSON.parse(data)
      assert.equal(method, 'thread/loaded/list')
      assert.deepEqual(params, { cursor: index === 0 ? null : pages[index - 1].nextCursor })
      rpc.receive(JSON.stringify({ id, result: pages[index++] }))
    })
    assert.equal(await isLoaded(rpc, target), target === 'two')
    assert.equal(index, target === 'two' ? 2 : 3)
  }
})
