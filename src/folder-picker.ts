import { execFile, type ExecFileOptionsWithBufferEncoding } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// Anchor the executable to the installed service, independent of PATH and the
// selected project. Source-only installations can still enter paths manually.
const desktop = fileURLToPath(new URL('../InterAI.exe', import.meta.url))

export function canPickFolder(): boolean {
  if (process.platform !== 'win32' || !/^[a-z]:\\/i.test(desktop)) return false
  try { return lstatSync(desktop).isFile() }
  catch { return false }
}

type Launch = (file: string, args: string[], options: ExecFileOptionsWithBufferEncoding) => Promise<{ stdout: Buffer }>

export function createFolderPicker(available: () => boolean, launch: Launch) {
  let busy = false
  return async function pickFolder(): Promise<string | null> {
    if (busy) throw new Error('文件夹选择窗口已打开，请先完成选择。')
    if (!available()) throw new Error('此电脑暂不支持选择文件夹，请手动输入路径。')
    busy = true
    try {
      const { stdout } = await launch(desktop, ['--pick-folder'], {
        shell: false, windowsHide: true, encoding: 'buffer',
        timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024
      })
      if (!stdout.length) return null
      const path = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
      if (!win32.isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error()
      return path
    } catch (error) {
      // execFile failures may include the full command, output and private paths.
      if (error instanceof Error && 'killed' in error && error.killed) {
        throw new Error('选择文件夹超时，请重试或手动输入路径。')
      }
      throw new Error('无法选择文件夹，请重试或手动输入路径。')
    } finally {
      busy = false
    }
  }
}

export const pickFolder = createFolderPicker(canPickFolder, promisify(execFile))
