import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve, sep } from 'node:path'
import { Bridge } from '../src/bridge.ts'
import { Rpc } from '../src/client.ts'
import { startGateway } from '../src/gateway.ts'
import { indexedDirectories, indexedRoot, projectAccess, projectKey, sources } from '../src/projects.ts'
import type { Update } from '../src/protocol.ts'
import { createTaskStatus } from '../src/task-status.ts'
import { listTasks } from '../src/tasks.ts'

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'interai-projects-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const settings = join(folder, 'scope.json')
  const [install, work, blank] = ['InterAI', 'demo', '中文 项目 & test'].map(name => join(folder, name))
  for (const path of [install, work, blank]) mkdirSync(path)
  const scan = async () => new Map([[projectKey(work), { cwd: work, count: 2, allCount: 5 }]])
  const desktop = (pick?: () => Promise<string | null>) =>
    projectAccess([install], settings, scan, { desktop: true, pick })
  return { settings, install, work, blank, desktop }
}

test('安装版初次打开只预览项目，允许显式保存空范围，旧版列表与默认目录兼容', async t => {
  const { install, work, desktop, settings } = fixture(t)
  const fresh = desktop()
  assert.deepEqual(fresh.current(), [])
  const view = await fresh.list()
  assert.equal(view.setup, true)
  assert.equal(view.allProviders, false)
  assert.deepEqual(view.projects.map(p => [p.install, p.shared, p.count, p.allCount]),
    [[true, false, 0, 0], [false, false, 2, 5]])
  assert.equal(existsSync(settings), false)
  const legacy = desktop()
  legacy.restoreLegacyDefault()
  assert.deepEqual(legacy.current().map(p => p.cwd), [install])
  await fresh.save(view.revision, [])
  assert.equal(desktop().needsSetup(), false)
  assert.deepEqual(desktop().current(), [])
  writeFileSync(settings, JSON.stringify([work]))
  const old = desktop()
  const oldView = await old.list()
  assert.equal(oldView.setup, false)
  assert.equal(oldView.allProviders, false)
  assert.deepEqual(old.current().map(p => p.cwd), [work])
  assert.equal(old.current()[0].id, oldView.projects.find(p => p.cwd === work)?.id)
  old.restoreLegacyDefault()
  assert.deepEqual(old.current().map(p => p.cwd), [work])
})

test('手动添加目录只暂存，拒绝无效目录，校验重复选择、并行刷新和保存前目录变化', async t => {
  const { desktop, settings, blank, work } = fixture(t)
  const projects = desktop(async () => blank)
  const { revision } = await projects.list()
  for (const path of ['.', 'src', null, parse(blank).root, resolve('package.json'), join(work, 'missing'),
    ...(process.platform === 'win32' ? ['C:foo', '\\foo', '//server/share/work'] : [])]) {
    await assert.rejects(projects.add(revision, path, undefined))
  }
  const draft = await projects.add(revision, undefined, true)
  assert.ok(draft && !draft.shared && draft.available && draft.count === 0)
  const duplicate = await projects.add(revision, '"' + blank + sep + '"', undefined)
  assert.equal(duplicate?.id, draft.id)
  assert.deepEqual(projects.current(), [])
  assert.equal(existsSync(settings), false)
  assert.ok(!(await projects.list()).projects.some(p => p.cwd === blank))
  rmSync(blank, { recursive: true })
  await assert.rejects(projects.save(revision, [draft.id]), /目录已变更/)
  mkdirSync(blank)
  await projects.save(revision, [draft.id])
  assert.deepEqual(desktop().current().map(p => p.cwd), [blank])
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), [blank])
  await assert.rejects(projects.add(revision, work, undefined), /刷新/)
  await assert.rejects(projects.save(revision, []), /刷新/)
})

test('只有本机工作台可打开选择器，取消不变更范围，切换服务商时原项目缓存失效', async t => {
  const { desktop, work } = fixture(t)
  let picks = 0
  let resets = 0
  const projects = desktop(async () => ++picks === 1 ? null : work)
  const app = await startGateway({ root: resolve('web'), port: 0, lanPort: 0, networks: () => [],
    projects, onConnect() {}, onProjectChange() { resets++ } })
  t.after(() => app.close())
  const get = async (path: string) => (await fetch(app.url + '/api/' + path)).json()
  const post = async (path: string, data: object, origin = app.url) => fetch(app.url + '/api/' + path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data)
  })
  assert.equal((await get('info')).projectSetup, true)
  const state = await get('projects')
  assert.equal(state.canPick, true)
  const add = { revision: state.revision, pick: true }
  assert.equal((await post('projects/add', add, 'http://localhost')).status, 403)
  assert.equal((await post('projects/add', { ...add, path: work })).status, 409)
  assert.equal(picks, 0)
  assert.deepEqual(await (await post('projects/add', add)).json(), { project: null })
  const { project } = await (await post('projects/add', add)).json()
  assert.equal(project.count, 2)
  assert.equal(resets, 0)
  const save = (revision: string, allProviders: unknown) =>
    post('projects', { revision, ids: [project.id], allProviders })
  assert.equal((await save(state.revision, 1)).status, 409)
  const first = await (await save(state.revision, false)).json()
  assert.equal((await get('info')).projectSetup, undefined)
  const id = projects.current()[0].id
  const all = await (await save(first.revision, true)).json()
  assert.equal(resets, 2)
  assert.equal(all.allProviders, true)
  assert.notEqual(projects.current()[0].id, id)
  assert.deepEqual(desktop().current(), projects.current())
  await save(all.revision, false)
  assert.equal(resets, 3)
  assert.equal(desktop().current()[0].id, id)
})

test('全部服务商的预览出错时保留默认目录，丢弃半页结果，仍可手动添加和保存', async t => {
  const { install, work, settings, blank } = fixture(t)
  const rpc = new Rpc(raw => {
    const { id, params } = JSON.parse(raw)
    if (params.cursor) return rpc.receive(JSON.stringify({ id, error: { code: -1 } }))
    const result = params.modelProviders ? { data: [{ id: 'half', cwd: blank }], nextCursor: 'next' }
      : { data: [{ id: 't', cwd: work }] }
    rpc.receive(JSON.stringify({ id, result }))
  })
  const projects = projectAccess([install], settings, () => indexedDirectories(rpc), { desktop: true })
  const view = await projects.list()
  assert.equal(view.allUnavailable, true)
  assert.deepEqual(view.projects.map(p => p.count), [0, 1])
  const added = await projects.add(view.revision, blank, undefined)
  assert.ok(added)
  await assert.rejects(projects.save(view.revision, [added.id], true), /暂不可用/)
  await projects.save(view.revision, [added.id], false)
  assert.equal(projects.current()[0].cwd, blank)
})

test('跨服务商选择同步应用于会话列表、按 ID 回查、任务中心和通知，保持目录隔离', async t => {
  const { work, blank } = fixture(t)
  const item = { id: 't', cwd: work, status: { type: 'idle' }, updatedAt: 4, preview: '旧对话' }
  const rpc = new Rpc(raw => {
    const { id, method, params } = JSON.parse(raw)
    let data
    if (method === 'thread/list') {
      assert.deepEqual(params.sourceKinds, sources)
      assert.equal(params.archived, false)
      if (params.modelProviders) assert.deepEqual(params.modelProviders, [])
      data = params.cwd || !params.modelProviders ? [] : [item, { ...item, id: 'private', cwd: blank }]
    } else {
      assert.equal(method, 'thread/turns/list')
      assert.equal(params.threadId, 't')
      data = [{ id: 'turn', status: 'completed' }]
    }
    rpc.receive(JSON.stringify({ id, result: { data } }))
  })
  const index = await indexedDirectories(rpc)
  assert.deepEqual(index.get(projectKey(work)), { cwd: work, count: 0, allCount: 1 })
  for (const allProviders of [false, true]) {
    const roots = [{ id: 'p', name: 'demo', cwd: work, allProviders }]
    const updates: Update[] = []
    const bridge = new Bridge(rpc, roots, m => updates.push(m))
    await bridge.handle({ type: 'list', projectId: 'p' })
    bridge.dispose()
    const list = updates[0]
    assert.ok(list.type === 'list')
    assert.deepEqual(list.threads.map(row => row.id), allProviders ? ['t'] : [])
    assert.equal(await indexedRoot(rpc, roots, 't'), allProviders ? roots[0] : undefined)
    assert.equal(await indexedRoot(rpc, roots, 'private'), undefined)
    const page = await listTasks(rpc, roots)
    assert.deepEqual(page.tasks.map(row => row.threadId), allProviders ? ['t'] : [])
    const check = createTaskStatus(roots, async () => ({ rpc, close() {} }))
    t.after(check.close)
    assert.equal(await check('t', 'turn'), allProviders ? 'completed' : 'unavailable')
    assert.equal(await check('private', 'turn'), 'unavailable')
  }
})
