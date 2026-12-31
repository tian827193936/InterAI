import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import {
  allowedPath, checkedPath, listProjectFiles, readProjectFile, workspaceRootAllowed
} from '../src/workspace-files.ts'
import { WorkspaceError } from '../src/workspace-types.ts'

function fixture(t: TestContext) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'interai-files-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const root = join(folder, '项目 & 演示')
  mkdirSync(root)
  return { folder, root }
}

test('只允许明确的项目根目录和规范的相对路径，逐段过滤隐私文件', t => {
  const { root } = fixture(t)
  assert.equal(workspaceRootAllowed(root), true)
  for (const path of [homedir(), dirname(homedir()), parse(root).root, '.', join(root, '.ssh', 'other'),
    ...(process.platform === 'win32' ? [
      'D:/Users/other', '\\\\wsl.localhost\\Ubuntu\\home\\demo', '\\\\wsl$\\Ubuntu\\root',
      '\\\\wsl$\\Ubuntu\\mnt\\c', '\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\demo',
      '\\\\server\\share\\test', '\\\\?\\C:\\test', 'D:project', '/folder'
    ] : ['/home/other', '/root'])]) {
    assert.equal(workspaceRootAllowed(path), false, path)
  }
  if (process.platform === 'win32') {
    assert.ok(workspaceRootAllowed('\\\\wsl.localhost\\Ubuntu\\home\\demo\\project'))
    assert.ok(workspaceRootAllowed('\\\\wsl$\\Ubuntu\\root\\project'))
    assert.ok(workspaceRootAllowed('\\\\wsl$\\Ubuntu\\mnt\\c\\dev\\project'))
  }
  for (const path of ['中文 & data/files 01.ts', '.gitignore', '.github/workflows/ci.yml', 'app/#1.ts']) {
    assert.ok(allowedPath(path), path)
  }
  for (const path of ['', '.', '/src', 'D:/dir', 'src\\file', 'a//b', 'a/', '..', 'src/../x',
    'src/./x', 'alt.txt:stream', 'bad ', 'bad.', 'strange\x00', 'file\r\n', 'CON.txt', 'device/Lpt9',
    'docs/COM¹.txt', 'a/.Git/log', '.codex/config.toml', 'src/.env.local', '.env', 'App/.NPMRC',
    'docs/test.pfx', 'keys/id_ed25519', '.ssh/extra', 'folder/private.key', 'folder/passwords.yaml',
    'nested/credentials.json', '.scratch/data', 'private.jks', 'a.gpg', 'session.dpapi', 'x'.repeat(256)]) {
    assert.equal(allowedPath(path), false, path)
  }
})

test('目录按文件夹优先自然排序并分页，仅返回相对名称和大小', async t => {
  const { root } = fixture(t)
  mkdirSync(join(root, 'Z'))
  mkdirSync(join(root, 'A'))
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.env.local'), 'placeholder')
  for (let n = 100; n > 0; n--) writeFileSync(join(root, 'demo' + n), '中')
  const first = await listProjectFiles(root, '')
  assert.equal(first.kind, 'tree')
  assert.equal(first.path, '')
  assert.equal(first.entries.length, 100)
  assert.deepEqual(first.entries.slice(0, 3), [
    { name: 'A', directory: true }, { name: 'Z', directory: true }, { name: 'demo1', directory: false, size: 3 }
  ])
  assert.equal(first.next, 100)
  const second = await listProjectFiles(root, '', first.next)
  assert.deepEqual(second.entries.map(item => item.name), ['demo99', 'demo100'])
  assert.equal(second.next, undefined)
  assert.deepEqual(await listProjectFiles(root, 'Z'), { kind: 'tree', path: 'Z', entries: [] })
  assert.deepEqual(await listProjectFiles(root, ''), first)
  for (const offset of [-1, 2.5, NaN, 1e9]) await assert.rejects(listProjectFiles(root, '', offset), WorkspaceError)
})

test('文本预览保留行尾、去掉 BOM，截断 UTF-8 时不输出损坏字符', async t => {
  const { root } = fixture(t)
  const path = '目录/示例 文件.ts'
  const text = 'const greeting = "你好 👋"\r\n'
  mkdirSync(join(root, '目录'))
  writeFileSync(join(root, path), '\ufeff' + text)
  assert.deepEqual(await readProjectFile(root, path), {
    kind: 'file', path, text, size: Buffer.byteLength(text) + 3, truncated: false
  })
  writeFileSync(join(root, 'empty'), '')
  assert.equal((await readProjectFile(root, 'empty')).size, 0)
  const limit = 128 * 1024
  writeFileSync(join(root, path), 'x'.repeat(limit))
  assert.equal((await readProjectFile(root, path)).truncated, false)
  writeFileSync(join(root, path), 'x'.repeat(limit - 1) + '汉字')
  const preview = await readProjectFile(root, path)
  assert.equal(preview.size, limit + 5)
  assert.equal(preview.truncated, true)
  assert.ok(preview.text === 'x'.repeat(limit - 1))
})

test('拒绝二进制和无效编码，不向设备暴露系统路径或原始错误', async t => {
  const { root } = fixture(t)
  writeFileSync(join(root, 'a.bin'), Buffer.from([0x41, 0, 0x42]))
  writeFileSync(join(root, 'b.bin'), Buffer.from([0x80]))
  writeFileSync(join(root, '.env'), 'placeholder')
  for (const name of ['a.bin', 'b.bin']) {
    await assert.rejects(readProjectFile(root, name), (error: unknown) =>
      error instanceof WorkspaceError && error.message.includes('UTF-8') && !error.message.includes(root))
  }
  for (const job of [
    () => readProjectFile(root, '.env'), () => listProjectFiles(root, 'missing'),
    () => readProjectFile(root, 'missing'), () => readProjectFile(root, ''), () => listProjectFiles(root, 'a.bin'),
    () => checkedPath(root, 'a.bin/child', true), () => checkedPath(join(root, 'gone'), 'missing', true)
  ]) {
    await assert.rejects(job(), (error: unknown) =>
      error instanceof WorkspaceError && !error.message.includes(root) && !/ENOENT|EACCES/.test(error.message))
  }
  assert.equal(await checkedPath(root, 'removed/f.txt', true), join(root, 'removed', 'f.txt'))
})

test('目录链接和硬链接在列表、文本预览及 Git 路径检查中均不可访问', async t => {
  const { folder, root } = fixture(t)
  const other = join(folder, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'file.txt'), 'placeholder')
  symlinkSync(other, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  linkSync(join(other, 'file.txt'), join(root, 'hard.txt'))
  assert.deepEqual((await listProjectFiles(root, '')).entries, [])
  await assert.rejects(listProjectFiles(root, 'linked'), WorkspaceError)
  await assert.rejects(listProjectFiles(join(root, 'linked'), ''), WorkspaceError)
  for (const path of ['linked/file.txt', 'hard.txt']) {
    await assert.rejects(readProjectFile(root, path), WorkspaceError)
    await assert.rejects(checkedPath(root, path, true), WorkspaceError)
  }
  await assert.rejects(checkedPath(root, 'linked/removed.txt', true), WorkspaceError)
})
