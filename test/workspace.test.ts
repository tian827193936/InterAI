import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import WebSocket from 'ws'
import { parseRequest } from '../src/access.ts'
import { Rpc } from '../src/client.ts'
import { startGateway } from '../src/gateway.ts'
import { projectAccess, projectKey } from '../src/projects.ts'
import { serveCodex } from '../src/transport.ts'
import { readWorkspace } from '../src/workspace.ts'
import { WorkspaceError, type WorkspaceQuery } from '../src/workspace-types.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'interai-access-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const [install, a, b] = ['InterAI', 'A', 'B'].map(p => join(dir, p))
  for (const path of [install, a, b]) mkdirSync(path)
  writeFileSync(join(a, 'demo.ts'), 'const value = 123')
  const file = join(dir, 'projects.json')
  writeFileSync(file, JSON.stringify([a, b]))
  const scan = async () => new Map([a, b].map(cwd => [projectKey(cwd), { cwd, count: 1 }]))
  const create = () => projectAccess([install], file, scan, { desktop: true })
  return { a, b, create, projects: create() }
}

test('文件请求仅重建四种只读动作和必要参数', () => {
  const parse = (query: unknown) => parseRequest(JSON.stringify({
    id: 12, action: { type: 'workspace', projectId: 'a', query, cwd: 'unused', files: true }
  }))?.action
  for (const query of [
    { kind: 'tree', path: '' }, { kind: 'tree', path: 'src', offset: 100 }, { kind: 'status' },
    { kind: 'file', path: 'test.txt' }, { kind: 'diff', path: '猫.txt', staged: false }
  ]) assert.deepEqual(parse({ ...query, options: ['unused'] }), { type: 'workspace', projectId: 'a', query })
  for (const invalid of [null, { kind: 'write' }, { kind: 'tree', path: '', offset: -1 },
    { kind: 'file', path: '' }, { kind: 'diff', path: 'a', staged: 1 }, { kind: 'file', path: 'a'.repeat(4097) }
  ]) assert.equal(parse(invalid), undefined)
})

test('旧共享清单只含会话权限，文件授权限于选定目录，移除目录后重选不恢复权限', async t => {
  const { projects, create, a, b } = fixture(t)
  const view = await projects.list()
  const [one, two, installation] = view.projects
  assert.equal(one.cwd, a)
  assert.equal(two.cwd, b)
  assert.equal(installation.canShareFiles, false)
  const read = (id: string) => readWorkspace(projects.current(),
    { type: 'workspace', projectId: id, query: { kind: 'file', path: 'demo.ts' } })
  await assert.rejects(read(one.id), WorkspaceError)
  for (const invalid of [[two.id], [one.id, one.id], [a], [installation.id], 'all']) {
    await assert.rejects(projects.save(view.revision, [one.id, installation.id], false, invalid))
  }
  const saved = await projects.save(view.revision, [one.id, two.id], true, [one.id])
  assert.deepEqual(create().current(), projects.current())
  assert.equal(projects.current()[0].files, true)
  assert.equal(projects.current()[1].files, undefined)
  assert.equal((await read(projects.current()[0].id)).kind, 'file')
  await assert.rejects(read(projects.current()[1].id), WorkspaceError)
  const removed = await projects.save(saved.revision, [two.id], false)
  await projects.save(removed.revision, [one.id, two.id], false)
  assert.ok(create().current().every(p => !p.files))
  await assert.rejects(read(one.id), WorkspaceError)
})

test('回环网关单独开启或撤销文件权限会清退旧连接，手机只收到相对路径', async t => {
  const { projects, a } = fixture(t)
  const view = await projects.list()
  const [one, two] = view.projects
  let codexCalls = 0
  const app = await startGateway({
    root: resolve('web'), port: 0, lanPort: 0, networks: () => [], projects,
    onConnect(ws, valid) {
      void serveCodex(ws, projects.current(), valid, async () => {
        const rpc = new Rpc(() => { codexCalls++ })
        return { rpc, close() { rpc.disconnect() } }
      })
    }
  })
  t.after(() => app.close())
  async function peer() {
    const ws = new WebSocket(app.url.replace('http:', 'ws:') + '/ws', { origin: app.url })
    t.after(() => ws.terminate())
    const message = async () => JSON.parse(String((await once(ws, 'message', { signal: AbortSignal.timeout(3500) }))[0]))
    const ready = await message()
    assert.equal(ready.workspace, true)
    assert.ok(ready.projects.every((p: object) => !('cwd' in p)))
    const request = async (projectId: string, query: WorkspaceQuery) => {
      const reply = message()
      ws.send(JSON.stringify({ id: 5, action: { type: 'workspace', projectId, query } }))
      const result = await reply
      assert.equal(result.id, 5)
      assert.equal(result.type, 'ack')
      assert.ok(!JSON.stringify(result).includes(JSON.stringify(a).slice(1, -1)))
      return result
    }
    return { ws, request, ready }
  }
  async function set(ws: WebSocket, revision: string, fileIds: string[]) {
    const closed = once(ws, 'close')
    const response = await fetch(app.url + '/api/projects', { method: 'POST',
      headers: { origin: app.url, 'content-type': 'application/json' },
      body: JSON.stringify({ revision, ids: [one.id, two.id], fileIds }) })
    assert.equal(response.status, 200)
    assert.equal((await closed)[0], 1012)
    return (await response.json()).revision
  }
  const query = { kind: 'tree', path: '' } as const
  const before = await peer()
  assert.ok((await before.request(one.id, query)).error)
  const rev = await set(before.ws, view.revision, [one.id])
  const enabled = await peer()
  assert.deepEqual(enabled.ready.projects, [{ id: one.id, name: 'A', files: true }, { id: two.id, name: 'B' }])
  assert.equal((await enabled.request(one.id, query)).workspace.entries[0].name, 'demo.ts')
  assert.ok((await enabled.request(two.id, query)).error)
  assert.ok((await enabled.request('unknown', { kind: 'status' })).error)
  await set(enabled.ws, rev, [])
  const after = await peer()
  assert.ok((await after.request(one.id, query)).error)
  assert.equal(codexCalls, 0)
})
