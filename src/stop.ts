const origin = process.argv.includes('--parallel') ? 'http://127.0.0.1:4327' : 'http://127.0.0.1:4317'
try {
  const res = await fetch(origin + '/api/shutdown', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ service: 'interai' }),
    redirect: 'error', signal: AbortSignal.timeout(5000)
  })
  if (!res.ok || !(await res.json()).stopped) throw new Error()
  console.log('InterAI 已停止，Codex 后台服务不受影响。')
} catch {
  console.error('未能停止 InterAI，请确认本机服务是否正在运行。')
  process.exitCode = 1
}
