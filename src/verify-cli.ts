import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Daemon } from './client.ts'
import type { Session } from './session.ts'

// Remote exec inherits sandbox and cwd from the existing, read-only test thread.
export async function verifyCli(
  daemon: Daemon, cwd: string, threadId: string, observer: Session, prompt: string, expected: string
) {
  const cli = spawn(daemon.managedCodexPath, [
    'exec', 'resume', '--remote', 'unix://', '--json', threadId, prompt
  ], { cwd, windowsHide: true, timeout: 75_000, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(cli, 'close').catch(() => [1])
  let joined = false
  let cliText: string | undefined
  try {
    for await (const line of createInterface({ input: cli.stdout })) {
      const event = JSON.parse(line)
      if (event.type === 'thread.started' && event.thread_id !== threadId) {
        throw new Error('命令行未使用指定的测试会话')
      }
      if (event.type === 'turn.started' && !joined) {
        if (await observer.join() !== 'active') throw new Error('加入时命令行任务未在运行')
        joined = true
        console.log('通过 · 在 codex exec resume 执行期间第二端成功加入')
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
        cliText = event.item.text
      }
    }
    const [code] = await exited
    if (code !== 0 || !joined) throw new Error('命令行续聊失败，检查本机 CLI 的 --remote 支持')
    const turns = await observer.history()
    if (turns.length !== 2) throw new Error('没有找到命令行追加的第二轮记录')
    const observed = await observer.waitFor(turns[1].id, 'completed', 5000)
    if (observed.status !== 'completed' || cliText?.trim() !== expected ||
        observed.text !== cliText || observed.stream !== cliText) {
      throw new Error('实时增量、最终回复和 CLI 输出未能相互验证')
    }
    console.log('通过 · CLI 保留上下文，第二端的实时增量和最终回复均与命令行输出一致')
  } finally {
    if (cli.exitCode === null && !cli.killed) cli.kill()
    await exited
  }
}
