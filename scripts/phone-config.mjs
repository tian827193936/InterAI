// Personal builds include known addresses and public certificate fingerprints only.
import { writeFile, mkdir } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { once } from 'node:events'
import { connect } from 'node:tls'

const config = new URL('../android/.cache/config/', import.meta.url)
const local = new Set(Object.values(networkInterfaces()).flat().map(a => a.address))
const defaults = []
async function add(entry, remote) {
  if (!entry?.url || !entry?.fingerprint || defaults.some(p => p.url === entry.url)) return
  const url = new URL(entry.url)
  if (url.protocol !== 'https:' || !url.port || url.origin !== entry.url ||
      !isIPv4(url.hostname)) throw Error('Invalid InterAI address')
  if (entry.paused || !local.has(url.hostname)) {
    console.warn('Skipping unavailable InterAI endpoint:', remote ? 'Tailscale' : 'LAN')
    return
  }
  // No application traffic is sent. Compare the public certificate to the local management page.
  const socket = connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false })
  socket.setTimeout(4000, () => socket.destroy(new Error('TLS timeout')))
  try {
    await once(socket, 'secureConnect')
    const cert = socket.getPeerX509Certificate()
    if (!cert?.checkIP(url.hostname) || cert.fingerprint256 !== entry.fingerprint) {
      throw Error('InterAI certificate does not match the desktop configuration')
    }
    defaults.push({name: remote ? '我的电脑 · Tailscale' : '我的电脑 · 局域网',
      url: url.origin, fingerprint: cert.fingerprint256})
  } finally { socket.destroy() }
}
if (process.argv.includes('--personal')) {
  for (const port of [4327, 4317]) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/manage',
      { redirect: 'error', signal: AbortSignal.timeout(5000) }).catch(() => null)
    if (!response?.ok) continue
    const state = await response.json()
    if (state.remote?.state === 'ready') await add(state.remote, true)
    await add(state, false)
  }
  if (!defaults.length) throw Error('Enable phone access from the desktop before building a personal APK')
}
await mkdir(config, { recursive: true })
await writeFile(new URL('computers.json', config), JSON.stringify(defaults))
console.log('Verified InterAI endpoints for this APK:', defaults.length)
