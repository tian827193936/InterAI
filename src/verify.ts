import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { connect, isLoaded, runningDaemon } from './client.ts'
import { Session } from './session.ts'
import { verifyCli } from './verify-cli.ts'

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error(label)
  console.log('通过 · ' + label)
}

async function verify() {
  const approval = process.argv.includes('--approval')
  const daemon = runningDaemon()
  const cwd = resolve('.scratch', 'workspace')
  await mkdir(cwd, { recursive: true })
  const a = await connect(daemon)
  let b: typeof a | undefined
  let created: string | undefined
  try {
    b = await connect(daemon)
    const { thread, sandbox, approvalsReviewer, approvalPolicy } = await a.rpc.call<{
      thread: { id: string, cwd: string }, sandbox: { type: string },
      approvalsReviewer: string, approvalPolicy: string
    }>('thread/start', {
      cwd, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
      ...(approval ? { config: { 'features.request_permissions_tool': true } } : {}),
      developerInstructions: approval
        ? 'Only request_permissions may be called for this approval delivery test. Do not run commands or modify files.'
        : 'This is a short message delivery test. Reply in plain text. Never use tools.'
    })
    const threadId = thread.id
    check(threadId && threadId !== process.env.CODEX_THREAD_ID && resolve(thread.cwd) === cwd,
      '新会话使用独立测试目录')
    created = threadId
    check(sandbox.type === 'readOnly', '只读沙箱')
    check(await isLoaded(b.rpc, threadId), '第二个客户端能识别已加载的测试会话')
    const desktop = new Session(a.rpc, threadId)
    const mobile = new Session(b.rpc, threadId, { denyTestApprovals: true })
    if (approval) {
      check(approvalsReviewer === 'user' && approvalPolicy === 'on-request', '测试会话由用户端审批')
      const turn = await desktop.start(
        'This is an approval delivery test. Call request_permissions exactly once to request turn-scoped write ' +
        'access only to the empty test working directory ' + cwd + '. It will be denied. Never write anything, ' +
        'run commands or call any other tool. If unavailable reply UNAVAILABLE. After denial reply DENIED.'
      )
      await desktop.waitFor(turn, 'started', 10_000)
      await mobile.join()
      const results = await Promise.all([desktop, mobile].map(s => s.waitFor(turn, 'completed')))
      if (results[0].text?.trim() === 'UNAVAILABLE') throw new Error('测试会话未提供 request_permissions 工具')
      const denied = [...mobile.denied].find(([, method]) => method === 'item/permissions/requestApproval')
      check(denied, '第二端收到并拒绝权限请求')
      check(mobile.resolved.has(denied[0]) && desktop.resolved.has(denied[0]), '两端都收到审批已处理的通知')
      check(results.every(r => r.status === 'completed' && r.text?.trim() === 'DENIED'), '拒绝结果已返回测试会话')
      return
    }
    const token = 'IA' + randomBytes(5).toString('hex')
    const first = await desktop.start('记住这串字符 ' + token + '，只回复 READY，不使用任何工具。')
    await desktop.waitFor(first, 'started', 10_000)
    const status = await mobile.join()
    check(status === 'active', '第二端在第一轮运行中加入，状态 ' + status)
    const firstResults = await Promise.all([desktop, mobile].map(s => s.waitFor(first, 'completed')))
    for (const [i, result] of firstResults.entries()) {
      check(result.status === 'completed', '第一轮在端 ' + (i + 1) + ' 完成，状态 ' + result.status)
      check(result.stream?.trim() === 'READY' && result.text === result.stream,
        '端 ' + (i + 1) + ' 收到的实时增量与最终回复一致')
    }

    const followup = '上一条消息让我记住的那串字符是什么？只回复原样的字符串，不使用任何工具。'
    if (process.argv.includes('--cli')) {
      b.close()
      b = await connect(daemon)
      await verifyCli(daemon, cwd, threadId, new Session(b.rpc, threadId), followup, token)
      return
    }
    const second = await mobile.start(followup)
    const secondResults = await Promise.all([desktop, mobile].map(s => s.waitFor(second, 'completed')))
    check(secondResults[0].prompt === followup, '第一端看到了第二端提交的消息')
    check(secondResults.every(r => r.status === 'completed' && r.text?.trim() === token && r.stream === r.text),
      '第二端续聊，双端均收到正确的随机字符串，验证上下文连续')

    b.close()
    b = await connect(daemon)
    const reconnected = new Session(b.rpc, threadId)
    await reconnected.join()
    const turns = await reconnected.history()
    check(turns.length === 2 && turns[0].id === first && turns[1].id === second &&
      turns[0].items.some(i => i.type === 'userMessage' && i.content?.some(c => c.text?.includes(token))) &&
      turns[1].items.some(i => i.type === 'agentMessage' && i.text?.trim() === token),
      '断开重连后分页读取到同一会话的两轮历史')
    const third = await desktop.start('不使用工具，依次列出 1 到 100 的中文数字。')
    await reconnected.waitFor(third, 'started', 10_000)
    await reconnected.interrupt(third)
    const stopped = await Promise.all([desktop, reconnected].map(s => s.waitFor(third, 'completed', 15_000)))
    check(stopped.every(r => r.status === 'interrupted'), '第二端中断第三轮，双端均确认已中断')
  } finally {
    b?.close()
    try {
      if (created) {
        await a.rpc.call('thread/archive', { threadId: created })
        console.log('已归档本次测试会话')
      }
    } finally {
      a.close()
    }
  }
}

verify().catch(error => {
  console.error('验证未完成', error.message)
  process.exitCode = 1
})
