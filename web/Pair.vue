<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ArrowRight, Check, ChevronDown, LoaderCircle, Monitor, ShieldCheck, Smartphone, Terminal } from 'lucide-vue-next'
import { api } from './console.ts'
import { android, computer, isTail, parseAddress, type Pairing } from './android.ts'

const props = defineProps<{ suggested?: string }>()
const emit = defineEmits<{ paired: [info: Pairing]; manage: [link?: string] }>()
const code = ref(props.suggested ?? '')
const error = ref('')
const busy = ref(false)
function input(e: Event) {
  const el = e.target as HTMLInputElement
  code.value = el.value = el.value.replace(/\D/g, '').slice(0, 8)
  error.value = ''
}
function paste(event: ClipboardEvent) {
  if (!android) return
  const value = event.clipboardData?.getData('text')?.trim()
  if (!value) return
  event.preventDefault()
  const target = parseAddress(value)
  error.value = ''
  if (target && (target.url !== computer.value?.url || !target.code)) emit('manage', value)
  else if (target) code.value = target.code
  else if (/^\d{8}$/.test(value.replace(/\s/g, ''))) code.value = value.replace(/\s/g, '')
  else error.value = '请粘贴 8 位配对码或完整的 InterAI 配对链接。'
}
async function submit() {
  if (busy.value || code.value.length !== 8) return
  busy.value = true
  try {
    emit('paired', await api<Pairing>('pair', { code: code.value }))
  } catch (e) {
    error.value = (e as Error).message || '无法连接，请检查电脑是否在线。'
    if (android && /^[A-Z_]+$/.test(error.value)) error.value = '配对失败，请检查网络和电脑上的配对码。'
    code.value = ''
  } finally { busy.value = false }
}
onMounted(() => {
  const match = /^#pair=(\d{8})$/.exec(location.hash)
  if (location.hash) history.replaceState({}, '', '/')
  if (match) {
    code.value = match[1]
    void submit()
  }
})
</script>

<template>
  <main class="pair">
    <div class="brand"><img src="/mark.svg" alt="" width="34">InterAI</div>
    <form @submit.prevent="submit">
      <button v-if="android && computer" class="choose-computer" type="button" :disabled="busy"
        aria-label="切换电脑" @click="emit('manage')">
        <Monitor :size="15" /><span class="ellipsis">{{ computer.name }}</span><ChevronDown :size="15" />
      </button>
      <div class="art" aria-hidden="true">
        <span><Monitor :size="75" :stroke-width="1.3"/><Terminal :size="28"/></span>
        <b></b>
        <span><Smartphone :size="60" :stroke-width="1.45"/><Check :size="18"/></span>
      </div>
      <h1>配对你的电脑</h1>
      <p v-if="android && computer">电脑工作台 → 连接手机 → {{ isTail(computer.url) ? '外网 · Tailscale' : '局域网' }}<br>输入 8 位配对码或粘贴配对链接。</p>
      <p v-else>在电脑上打开 InterAI，点击「连接手机」<br>输入电脑上显示的 8 位配对码。</p>
      <input :value="code" aria-label="配对码" inputmode="numeric" pattern="[0-9]{8}"
        autocomplete="one-time-code" placeholder="00000000" @input="input" @paste="paste">
      <small v-if="error" role="alert">{{ error }}</small>
      <button class="primary" :disabled="busy || code.length !== 8">
        <LoaderCircle v-if="busy" class="rotating" :size="18" />连接电脑<ArrowRight :size="18"/>
      </button>
    </form>
    <div class="secure"><ShieldCheck :size="16"/>仅在可信网络中与自己的电脑配对</div>
  </main>
</template>
