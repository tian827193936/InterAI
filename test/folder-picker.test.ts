import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createFolderPicker } from '../src/folder-picker.ts'

test('选择器只调用安装目录的桌面程序，支持中文、空格、特殊符号和取消', async () => {
  const path = 'D:\\研发 & 工程\\设备 🚀'
  let stdout = Buffer.from(path)
  const pick = createFolderPicker(() => true, async (file, args, options) => {
    assert.equal(file, fileURLToPath(new URL('../InterAI.exe', import.meta.url)))
    assert.deepEqual(args, ['--pick-folder'])
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
    assert.equal(options.encoding, 'buffer')
    assert.equal(options.timeout, 120_000)
    return { stdout }
  })
  assert.equal(await pick(), path)
  stdout = Buffer.alloc(0)
  assert.equal(await pick(), null)
})

test('没有桌面程序时不启动进程，重复请求不打开第二个窗口', async () => {
  let available = false
  let calls = 0
  const pick = createFolderPicker(() => available, async () => {
    calls++
    return { stdout: Buffer.alloc(0) }
  })
  await assert.rejects(pick(), /手动输入路径/)
  assert.equal(calls, 0)
  available = true
  const first = pick()
  await assert.rejects(pick(), /已打开/)
  assert.equal(await first, null)
  assert.equal(calls, 1)
  assert.equal(await pick(), null)
  assert.equal(calls, 2)
})

test('超时后能重新选择，错误不泄露本机路径，拒绝无效编码和多行输出', async () => {
  const failure = Object.assign(new Error('D:\\private'), { killed: true })
  let response: Error | Buffer = failure
  const pick = createFolderPicker(() => true, async () => {
    if (response instanceof Error) throw response
    return { stdout: response }
  })
  await assert.rejects(pick(), { message: '选择文件夹超时，请重试或手动输入路径。' })
  for (response of [new Error('private'), Buffer.from('relative'), Buffer.from('D:\\private\r\nD:\\other'),
    Buffer.from('D:\\private\0'), Buffer.from([68, 58, 92, 255])]) {
    await assert.rejects(pick(), { message: '无法选择文件夹，请重试或手动输入路径。' })
  }
  response = Buffer.from('D:\\work')
  assert.equal(await pick(), 'D:\\work')
})
