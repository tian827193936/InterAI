import assert from 'node:assert/strict'
import { test } from 'node:test'
import { releaseChecker } from '../src/releases.ts'
import { parseRequest } from '../src/access.ts'

test('仅接受正式版与对应的 APK，重复连接共用查询，不接受自定义更新地址', async () => {
  const release = { tag_name: 'v0.8.0', assets: [{ name: 'InterAI-0.8.0.apk' }] }
  let calls = 0
  const latest = releaseChecker(async (url, init) => {
    calls++
    assert.equal(url, 'https://api.github.com/repos/tian827193936/InterAI/releases/latest')
    assert.equal(init?.redirect, 'error')
    assert.ok(!new Headers(init?.headers).has('Authorization'))
    return Response.json(release)
  })
  assert.deepEqual(await Promise.all([latest(), latest(), latest()]), ['0.8.0', '0.8.0', '0.8.0'])
  assert.equal(calls, 1)
  for (const bad of [{ draft: true }, { prerelease: true }, { assets: [] }, { tag_name: 'v0.9.0' }]) {
    assert.equal(await releaseChecker(async () => Response.json({ ...release, ...bad }))(), null)
  }
  assert.equal(await releaseChecker(async () => { throw new Error('offline') })(), null)
  for (const type of ['ping', 'release']) {
    assert.deepEqual(parseRequest(JSON.stringify({ id: 1, action: { type, url: 'ignored' } })), { id: 1, action: { type } })
  }
})
