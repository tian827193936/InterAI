<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Activity, ArrowUpRight, RefreshCw, X } from 'lucide-vue-next'
import { android, computer, isTail, network, tailHint } from './android.ts'

const props = defineProps<{ online: boolean; host: string; serverVersion: string; appVersion: string
  latency?: number; latest?: string | null; update: boolean }>()
defineEmits<{ close: []; check: [] }>()
const panel = ref<HTMLDialogElement>()
const desktop = !android && location.hostname === '127.0.0.1'
const throughTail = computed(() => isTail(computer.value?.url ?? location.origin))
const signal = computed(() => !props.online ? '重连中' : props.latency ? props.latency + ' ms' : '检测中')
const labels = { wifi: 'Wi-Fi', mobile: '移动数据', ethernet: '以太网', other: '其他网络', offline: '离线', unknown: '未知' }
onMounted(() => panel.value?.showModal())
</script>

<template>
  <dialog ref="panel" class="devices health" aria-label="连接状态" @click.self="$emit('close')" @cancel.prevent="$emit('close')">
    <section>
      <header class="dialog-title">
        <span class="scan"><Activity :size="20" /></span>
        <h2>连接状态</h2>
        <button class="glyph" aria-label="关闭" @click="$emit('close')"><X /></button>
      </header>
      <dl>
        <div><dt>电脑</dt><dd>{{ host || '等待连接' }}</dd></div>
        <div><dt>Codex</dt><dd :class="{ ok: online }">{{ online ? '已连接' : '等待连接' }}</dd></div>
        <div><dt>往返延迟</dt><dd>{{ serverVersion ? signal : '暂不支持' }}</dd></div>
        <div v-if="android"><dt>手机网络</dt><dd>{{ labels[network.type] }}</dd></div>
        <div><dt>访问方式</dt><dd>{{ throughTail ? 'Tailscale' : desktop ? '本机' : '局域网' }}</dd></div>
        <div><dt>电脑端版本</dt><dd>{{ serverVersion || '未知' }}</dd></div>
        <div v-if="appVersion"><dt>应用版本</dt><dd>{{ appVersion }}</dd></div>
      </dl>
      <div v-if="android && throughTail && !online" class="note">
        <p>{{ tailHint }}</p>
        <button class="quiet" @click="android.openTailscale()">打开 Tailscale<ArrowUpRight :size="15" /></button>
      </div>
      <div v-if="appVersion && serverVersion" class="release">
        <span>{{ !online ? '连接后检查更新' : latest === undefined ? '正在检查版本…' : latest === null ? '暂时无法检查更新' :
          update ? '新版本 ' + latest : '暂无更高版本' }}</span>
        <button v-if="update" class="quiet" aria-label="查看新版本" @click="android?.openReleases?.()">
          查看新版本<ArrowUpRight :size="15" />
        </button>
        <button v-else class="glyph" aria-label="检查更新" :disabled="!online || latest === undefined" @click="$emit('check')">
          <RefreshCw :class="{ rotating: online && latest === undefined }" />
        </button>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
.health { width: min(400px, 93vw); max-height: 88dvh; overflow: auto }
section { padding: 20px }
dl { margin: 16px 0 0; font-size: 14px }
dl div, .release { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 0 }
dt, .note { color: var(--muted); flex: none }
dd { font-weight: 550; margin: 0; text-align: right; overflow-wrap: anywhere }
.ok { color: #08785a }
.release { border-top: 1px solid var(--line); padding: 14px 0 0; font-size: 13px; margin-top: 8px }
.quiet { color: var(--blue); gap: 4px }
</style>
