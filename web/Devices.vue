<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import {
  ArrowUpRight, CircleCheck, FolderClosed, LoaderCircle, Network, QrCode,
  RefreshCw, Smartphone, Wifi, X
} from 'lucide-vue-next'
import { api } from './console.ts'
import type { Project } from '../src/protocol.ts'

defineProps<{ projects: Project[] }>()
defineEmits<{ close: [] }>()
type Mode = 'lan' | 'tailscale'
type Endpoint = {
  paused?: boolean
  ip?: string; url?: string; fingerprint?: string; inviting: boolean; inviteExpires?: number
  devices: { id: string; label: string; expires: number; trusted?: boolean }[]
}
type Management = Endpoint & {
  trustAvailable?: boolean
  networks: { name: string; ip: string }[]
  remote?: Endpoint & { state: keyof typeof guidance }
}
type Invite = { code: string; qr: string; expires: number; url: string; trusted?: boolean }
const trusted = ref(false)
const guidance = {
  missing: ['电脑尚未安装 Tailscale', '在电脑和手机上安装 Tailscale，用同一账号登录并开启连接。'],
  login: ['电脑等待登录', '打开电脑上的 Tailscale，使用与手机相同的账号登录。'],
  offline: ['电脑上的 Tailscale 已离线', '请检查电脑的网络，并在 Tailscale 中重新连接。'],
  'no-adapter': ['未找到可用的虚拟网卡', '请重新连接电脑上的 Tailscale，等待分配 IPv4 地址。'],
  unavailable: ['暂时无法读取 Tailscale 状态', '请确认电脑上的 Tailscale 服务正在运行，页面会自动重试。'],
  ready: ['电脑已连接 Tailscale', '手机也要连接同一个 Tailscale 网络。外网需单独配对，配对后可使用 5G 访问。']
}
const data = ref<Management>()
const mode = ref<Mode>('lan')
const remote = computed(() => mode.value === 'tailscale')
const tailState = computed(() => data.value?.remote?.state ?? 'missing')
const ready = computed(() => tailState.value === 'ready' && !!data.value?.remote?.ip)
const endpoint = computed(() => remote.value ? data.value?.remote : data.value)
const invitations = reactive<Partial<Record<Mode, Invite>>>({})
const invite = computed(() => invitations[mode.value])
const lanIp = ref('')
const ip = computed(() => remote.value ? data.value?.remote?.ip : lanIp.value)
const enabled = computed(() => !!endpoint.value?.url)
const error = ref('')
const offline = ref(false)
const busy = ref(false)
const clock = ref(Date.now())
const dialog = ref<HTMLDialogElement>()
const ttl = computed(() => Math.max(0, Math.ceil(((invite.value?.expires ?? 0) - clock.value) / 1000)))

// Ignore a poll started before a command. Another desktop tab may have replaced a code.
let sequence = 0
let polling = false
async function load() {
  const seq = ++sequence
  polling = true
  try {
    const status = await api<Management>('manage')
    if (seq !== sequence) return
    offline.value = false
    data.value = status
    for (const key of ['lan', 'tailscale'] as const) {
      const entry = key === 'lan' ? status : status.remote
      const code = invitations[key]
      if (!entry?.inviting || entry.url !== code?.url ||
          (entry.inviteExpires && entry.inviteExpires !== code?.expires)) delete invitations[key]
    }
    const current = status.networks.find(n => n.ip === lanIp.value)
    lanIp.value = status.ip || current?.ip || status.networks[0]?.ip || ''
  } catch {
    if (seq === sequence) offline.value = true
  } finally {
    if (seq === sequence) polling = false
  }
}

function select(next: Mode) {
  if (mode.value !== next) trusted.value = false
  mode.value = next
  error.value = ''
}
async function run(command: 'invite' | 'disable' | 'revoke', id?: string) {
  if (busy.value) return
  const key = mode.value
  const scope = remote.value ? { mode: key } : {}
  busy.value = true
  error.value = ''
  sequence++
  try {
    if (command === 'invite') {
      invitations[key] = await api<Invite>('invite', { ...scope, ip: ip.value,
        ...(data.value?.trustAvailable && trusted.value ? { trusted: true } : {}) })
      trusted.value = false
      clock.value = Date.now()
    } else {
      await api(command, { ...scope, id })
      if (command === 'disable') delete invitations[key]
    }
  } catch (e) { error.value = (e as Error).message }
  finally {
    await load()
    busy.value = false
  }
}

let tick: number
onMounted(() => {
  dialog.value?.showModal()
  void load()
  let ticks = 0
  tick = window.setInterval(() => {
    clock.value = Date.now()
    if (++ticks % 3 === 0 && !busy.value && !polling) void load()
  }, 1000)
})
onUnmounted(() => { sequence++; clearInterval(tick) })
</script>

<template>
  <dialog ref="dialog" class="devices" aria-labelledby="devices-title"
    @cancel.prevent="$emit('close')" @click.self="$emit('close')">
    <div class="device-card">
      <div class="dialog-title"><span class="scan"><QrCode :size="21" /></span>
        <h2 id="devices-title">连接手机</h2><button class="glyph" aria-label="关闭" @click="$emit('close')"><X /></button>
      </div>
      <div class="modes" role="group" aria-label="连接方式">
        <button :aria-pressed="!remote" :disabled="busy" @click="select('lan')">
          <Wifi :size="16" />局域网<i v-if="data?.url" aria-hidden="true" :class="{ paused: data.paused }"
            :title="data.paused ? '局域网已暂停' : '局域网已开启'"></i>
        </button>
        <button :aria-pressed="remote" :disabled="busy" @click="select('tailscale')">
          <Network :size="16" />外网 · Tailscale
          <i v-if="data?.remote?.url" aria-hidden="true" :class="{ paused: !ready }" :title="ready ? '外网已开启' : '外网已暂停'"></i>
        </button>
      </div>
      <template v-if="data">
        <section v-if="remote" class="tail">
          <div class="signal" role="status">
            <i :class="{ paused: !ready }"></i>{{ guidance[tailState][0] }}
            <code v-if="ready">{{ ip }}</code>
          </div>
          <p>{{ guidance[tailState][1] }}</p>
          <p v-if="enabled && !ready">外网访问已暂停。短暂断线后，使用原地址重新连接可自动恢复。</p>
          <div class="downloads">
            <a href="https://tailscale.com/download/windows" target="_blank" rel="noopener noreferrer">Windows 版<ArrowUpRight :size="14" /></a>
            <a href="https://tailscale.com/download/android" target="_blank" rel="noopener noreferrer">Android 版<ArrowUpRight :size="14" /></a>
          </div>
        </section>
        <p v-else-if="data.paused" class="description">原局域网地址暂时不可用，恢复后会自动重连。若要改用新地址，请关闭原局域网入口并重新配对，或切换到 Tailscale。</p>
        <p v-else class="description">请将手机和电脑连接到同一个可信 Wi-Fi。</p>
        <div class="scope">
          <FolderClosed :size="16" /><span>{{ projects.map(p => p.name + (p.files ? '（含文件与 Git）' : '')).join('、') || '暂无共享项目，请先在「管理项目」中选择目录' }}</span>
        </div>
        <p class="access-note">配对后可操作以上项目中的会话，已有会话保留原权限。请勿分享配对码。</p>
        <template v-if="!remote && !data.ip">
          <label class="network" v-if="data.networks.length"><Wifi :size="17" />
            <select v-model="lanIp" aria-label="选择局域网地址">
              <option v-for="n in data.networks" :key="n.ip" :value="n.ip">{{ n.name }} · {{ n.ip }}</option>
            </select>
          </label>
          <p v-else class="description">未找到局域网 IPv4 地址，请先连接 Wi-Fi。</p>
        </template>
        <template v-if="!remote ? !data.paused : ready">
          <div class="invitation" v-if="invite && ttl && !offline">
            <img :src="invite.qr" width="156" alt="手机浏览器扫描此二维码配对">
            <div><b>手机扫码或输入配对码</b>
              <strong>{{ invite.code.slice(0,4) }} {{ invite.code.slice(4) }}</strong>
              <small>{{ ttl }} 秒内有效 · 仅限一次</small>
              <small>{{ invite.trusted ? '可信设备 · 30 天' : '临时配对 · 12 小时' }}</small>
            </div>
          </div>
          <template v-else>
          <label v-if="data.trustAvailable" class="trust-option">
            <input type="checkbox" v-model="trusted" :disabled="busy" aria-label="信任此设备 30 天">
            <span>信任此设备 30 天<small>{{ trusted ? '仅限自己的设备。重启后将恢复此入口，可随时移除。' : '未勾选时配对有效 12 小时，服务重启后失效。' }}</small></span>
          </label>
          <button class="primary" :disabled="busy || offline || !ip || !projects.length" @click="run('invite')">
            <LoaderCircle v-if="busy" class="rotating" :size="17" /><RefreshCw v-else-if="enabled" :size="17" /><QrCode v-else :size="17" />
            {{ enabled ? '生成新的配对码' : remote ? '开启外网访问并生成配对码' : '开启手机访问并生成配对码' }}
          </button>
          </template>
          <template v-if="endpoint?.url">
            <p class="device-url"><CircleCheck :size="15" />{{ remote ? '外网访问地址' : '手机访问地址' }} <b>{{ endpoint.url }}</b></p>
            <details :key="mode"><summary>首次连接与证书核对</summary>
              <p>电脑使用自签名 HTTPS 证书。请比对地址和证书的 SHA-256 指纹，无法核实时请勿连接。</p>
              <code>{{ endpoint.fingerprint }}</code>
            </details>
          </template>
        </template>
        <div v-if="endpoint?.devices.length" class="paired">
          <div v-for="d in endpoint.devices" :key="d.id">
            <Smartphone :size="17" />{{ d.label }}
            <small>{{ d.trusted ? '可信 · ' : '临时 · ' }}{{ new Date(d.expires).toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) }} 到期</small>
            <button :disabled="busy" @click="run('revoke', d.id)">移除</button>
          </div>
        </div>
        <button v-if="enabled" class="disable" :disabled="busy" @click="run('disable')">
          {{ remote ? '关闭外网访问并移除外网配对' : '关闭局域网访问并移除局域网配对' }}
        </button>
      </template>
      <p v-else-if="!offline" class="description">正在读取连接状态…</p>
      <div v-if="error || offline" role="alert">{{ error || '设备信息加载失败，正在重试。' }}</div>
    </div>
  </dialog>
</template>

<style scoped>
.devices { max-height: 90dvh; overflow: auto; overscroll-behavior: contain }
.modes { display: grid; grid-template-columns: .9fr 1.1fr; margin: 20px 0 17px; background: var(--soft); padding: 4px; border-radius: 12px }
.modes button { gap: 7px; font-size: 13px; font-weight: 550; color: var(--muted); min-height: 37px; justify-content: center; border-radius: 9px }
.modes button[aria-pressed=true] { background: white; color: var(--blue); box-shadow: 0 1px 4px #2232571a }
.modes i, .signal i { width: 7px; height: 7px; border-radius: 50%; background: #18af84; flex-shrink: 0 }
i.paused { background: #dfa144 }
.tail { border: 1px solid var(--line); border-radius: 12px; margin-bottom: 15px; padding: 13px 15px; font-size: 13px }
.tail p { color: var(--muted); margin: 6px 0; line-height: 1.7 }
.signal, .scope, .downloads, .downloads a { display: flex; align-items: center; gap: 8px }
.signal { flex-wrap: wrap; font-weight: 600 }
.signal code { margin-left: auto; font: 12px ui-monospace, Consolas, monospace; color: var(--muted) }
.downloads { flex-wrap: wrap; gap: 15px; margin-top: 9px }
.downloads a { gap: 2px; color: var(--blue); text-decoration: none; font-size: 12px }
.downloads a:hover { text-decoration: underline }
.scope { margin: 0 0 5px; color: var(--ink) }
.scope svg { color: var(--muted) }
.access-note { color: var(--muted); font-size: 12px; line-height: 1.7; margin: 0 0 15px }
.trust-option { display: flex; gap: 9px; font-size: 14px; margin: 10px 0 16px; cursor: pointer }
.trust-option input { accent-color: var(--blue); width: 17px; height: 17px; margin: 2px 0 0; flex: none }
.trust-option small { display: block; margin-top: 4px; font-size: 12px; color: var(--muted); line-height: 1.55 }
.paired>div { flex-wrap: wrap }
.paired button { min-height: 34px }
.device-url b { overflow-wrap: anywhere }
@media (max-width: 460px) {
  .device-card { padding: 18px }
  .modes button { gap: 5px; font-size: 12px; min-height: 40px }
  .modes { margin: 15px 0 }
  .tail { padding: 12px }
}
</style>
