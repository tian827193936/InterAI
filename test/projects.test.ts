import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'
import { Bridge } from '../src/bridge.ts'
import { Rpc } from '../src/client.ts'
import { startGateway } from '../src/gateway.ts'
import { indexedDirectories, indexedRoot, projectAccess, projectKey } from '../src/projects.ts'
import type { Update } from '../src/protocol.ts'

const a = resolve('src')
const b = resolve('web')
const first = { cwd: a, name: 'src', id: 'p0' }
const second = { cwd: b, name: 'web', id: 'p1' }
function rpcFor(list: (params: Record<string, unknown>) => object) {
  const rpc = new Rpc(raw => {
    const { id, method, params } = JSON.parse(raw)
    assert.equal(method, 'thread/list')
    rpc.receive(JSON.stringify({ id, result: list(params) }))
  })
  return rpc
}

test('项目发现以当前目录计数，旧目录保留为候选，跨页重复不重计', async () => {
  const rpc = rpcFor(({ cursor, useStateDbOnly }) => {
    const moved = { id: 't', cwd: useStateDbOnly ? b : a }
    return cursor ? { data: [moved, { id: 't2', cwd: b }] } : { data: [moved], nextCursor: 'c' }
  })
  const rows = await indexedDirectories(rpc)
  assert.equal(rows.get(projectKey(a))?.count, 0)
  assert.equal(rows.get(projectKey(b))?.count, 2)
})

test('多个共享项目共用一次索引，按目录隔离，翻页和刷新后仍然独立', async () => {
  const pushes: Update[] = []
  let scans = 0
  const rpc = rpcFor(({ useStateDbOnly, archived }) => {
    assert.equal(useStateDbOnly, true)
    assert.equal(archived, false)
    scans++
    const data = Array.from({ length: 41 }, (_, i) => ({
      id: String(i), cwd: a, status: { type: 'idle' }, preview: 'a' + i
    }))
    data.push({ ...data[0], id: 'other', cwd: b }, { ...data[0], id: 'PRIVATE', cwd: join(a, 'private') })
    return { data }
  })
  const bridge = new Bridge(rpc, [first, second], m => pushes.push(m))
  async function page(projectId: string, cursor?: string) {
    await bridge.handle({ type: 'list', projectId, cursor })
    const found = pushes.at(-1)
    assert.ok(found?.type === 'list')
    return found
  }
  const initial = await page('p0')
  assert.equal(initial.threads.length, 40)
  assert.equal((await page('p1')).threads[0].id, 'other')
  assert.deepEqual((await page('p0', initial.cursor!)).threads.map(t => t.id), ['40'])
  assert.equal(scans, 1)
  await page('p0')
  assert.equal(scans, 2)
  assert.ok(!JSON.stringify(pushes).includes('PRIVATE'))
  await assert.rejects(page('unshared'))
  bridge.dispose()
})

test('按 ID 找回目录筛选遗漏的会话时，仍然检查返回会话的标识和精确目录', async () => {
  for (const item of [{ id: 'a', cwd: a }, { id: 'b', cwd: a }, { id: 'a', cwd: b }]) {
    const rpc = rpcFor(({ cwd }) => ({ data: cwd ? [] : [item] }))
    assert.equal(await indexedRoot(rpc, [first], 'a'), item.id === 'a' && item.cwd === a ? first : undefined)
  }
})

test('只允许本机工作台保存已发现的项目，重连清退旧范围并持久化空选择', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'interai-project-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, 'share.json')
  const scan = async () => new Map([a, b].map(cwd => [projectKey(cwd), { cwd, count: 2 }]))
  const projects = projectAccess([a], file, scan)
  let previous: (() => boolean) | undefined
  let resets = 0
  const app = await startGateway({
    root: resolve('web'), port: 0, lanPort: 0, networks: () => [], projects,
    onProjectChange() { resets++ }, onConnect(_, valid) { previous = valid }
  })
  t.after(() => app.close())
  const ws = new WebSocket(app.url.replace('http:', 'ws:') + '/ws', { origin: app.url })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const path = app.url + '/api/projects'
  const handle = (revision: string, ids: string[], origin = app.url) => fetch(path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ revision, ids })
  })
  const state = await (await fetch(path)).json()
  assert.equal(state.projects.length, 2)
  const [one, two] = state.projects
  assert.ok(one.shared && !two.shared)
  assert.equal((await handle(state.revision, [two.id], 'http://localhost')).status, 403)
  assert.equal((await handle(state.revision, [b])).status, 409)
  assert.equal((await handle(state.revision, [one.id, one.id])).status, 409)
  assert.equal((await handle(state.revision, [one.id])).status, 200)
  assert.equal(previous?.(), true)
  const closed = once(ws, 'close')
  const response = await handle(state.revision, [two.id])
  assert.equal(response.status, 200)
  assert.equal((await closed)[0], 1012)
  assert.equal(previous?.(), false)
  assert.equal(resets, 1)
  assert.equal((await handle(state.revision, [one.id])).status, 409)
  assert.equal(projectAccess([a], file, scan).current()[0].id, two.id)
  assert.equal((await handle((await response.json()).revision, [])).status, 200)
  assert.deepEqual(projectAccess([a], file, scan).current(), [])
})
