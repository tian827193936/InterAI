import { connect, isLoaded, runningDaemon } from './client.ts'

async function probe() {
  const daemon = runningDaemon()
  console.log('Codex CLI %s / App Server %s', daemon.cliVersion, daemon.appServerVersion)
  const { rpc, close } = await connect(daemon)
  try {
    const threadId = process.env.CODEX_THREAD_ID
    const page = await rpc.call<{ data: { id: string }[], nextCursor?: string }>('thread/list', {
      cwd: process.cwd(), useStateDbOnly: true, limit: 50,
      ...(threadId ? { includedThreadIds: [threadId] } : {})
    })
    if (!threadId) {
      console.log('本目录会话数（首 50 条）', page.data.length)
      console.log('当前终端未提供 CODEX_THREAD_ID，跳过运行中会话核对。')
      return
    }
    const found = page.data.some(t => t.id === threadId)
    console.log('当前会话在项目列表中', found)
    if (!found) throw new Error('未在本目录匹配当前会话。')
    const loaded = await isLoaded(rpc, threadId)
    console.log('当前会话已由该服务加载', loaded)
    const { thread } = await rpc.call<{ thread: { status: { type: string } } }>(
      'thread/read', { threadId, includeTurns: false }
    )
    console.log('会话状态', thread.status.type)
    if (!loaded) throw new Error('只能确认会话已保存，尚未确认它在此服务中运行。')
  } finally {
    close()
  }
}

probe().catch(error => {
  console.error('只读检查失败', error.message)
  process.exitCode = 1
})
