<script setup lang="ts">
import { ref } from 'vue'
import { ArrowUpRight, Check, ChevronDown, LoaderCircle, Monitor, RefreshCw, ShieldAlert, WifiOff } from 'lucide-vue-next'
import { android, computer, isTail, verification } from './android.ts'

defineProps<{ loading: boolean }>()
const emit = defineEmits<{ retry: []; manage: []; trust: [] }>()
const checked = ref(false)
</script>

<template>
  <main class="pair mobile-link">
    <div class="brand"><img src="/mark.svg" alt="" width="34">InterAI</div>
    <section>
      <button v-if="computer" class="choose-computer" @click="emit('manage')">
        <Monitor :size="15" /><span class="ellipsis">{{ computer.name }}</span><ChevronDown :size="15" />
      </button>
      <template v-if="verification">
        <span class="badge alert"><ShieldAlert :size="29" /></span>
        <h1>{{ computer?.fingerprint ? '电脑证书已更换' : '核对电脑证书' }}</h1>
        <p>请在电脑工作台打开「连接手机 → 首次连接与证书核对」，逐项比对以下地址和 SHA-256 指纹。</p>
        <div class="identity">
          <b>{{ verification.url }}</b>
          <code>{{ verification.fingerprint }}</code>
        </div>
        <label><input type="checkbox" v-model="checked">已核对地址和完整指纹，两者均一致</label>
        <button class="primary" :disabled="!checked" @click="emit('trust')"><Check :size="17" />信任这台电脑并连接</button>
        <button class="secondary" @click="emit('manage')">选择其他电脑</button>
      </template>
      <template v-else-if="!computer">
        <span class="badge"><Monitor :size="29" /></span>
        <h1>连接你的电脑</h1>
        <p>添加一次地址，之后从手机桌面打开 InterAI 即可连接。</p>
        <button class="primary" @click="emit('manage')">添加电脑</button>
      </template>
      <template v-else-if="loading">
        <span class="badge"><LoaderCircle class="rotating" :size="28" /></span>
        <h1>正在连接电脑</h1>
        <p>{{ isTail(computer.url) ? '正在通过 Tailscale 建立连接' : '正在连接局域网中的电脑' }}</p>
      </template>
      <template v-else>
        <span class="badge"><WifiOff :size="27" /></span>
        <h1>暂时连不上电脑</h1>
        <p v-if="isTail(computer.url)">打开 Tailscale 检查连接，返回后会自动重试。请确认电脑已接入同一网络并开启外网访问。</p>
        <p v-else>请确认手机和电脑在同一 Wi-Fi 下，且工作台已开启局域网访问。</p>
        <div class="url">{{ computer.url }}</div>
        <button class="primary" @click="emit('retry')"><RefreshCw :size="16" />重新连接</button>
        <button v-if="isTail(computer.url)" class="secondary" @click="android?.openTailscale()">
          打开 Tailscale<ArrowUpRight :size="16" />
        </button>
        <button class="secondary" @click="emit('manage')">切换或编辑电脑</button>
      </template>
    </section>
  </main>
</template>

<style>
.pair.mobile-link section { width: min(100%,400px); padding: 14px 22px 22px; border-radius: 23px; margin: auto;
  box-shadow: 0 20px 60px #32457712; background: white; border: 1px solid var(--line); text-align: center }
.pair button.choose-computer { color: var(--blue); border-radius: 18px; font-size: 13px; height: 36px; margin: 0 auto 16px; gap: 7px;
  padding: 0 12px; background: #f1f5ff; max-width: 100% }
.mobile-link .badge { display: inline-grid; place-items: center; width: 58px; height: 58px; border-radius: 18px; background: #eff4ff; color: var(--blue) }
.mobile-link .alert { background: #fff3df; color: #a46010 }
.mobile-link .identity, .mobile-link .url { padding: 12px 14px; border-radius: 10px; color: var(--ink); background: var(--soft);
  overflow-wrap: anywhere; font-size: 13px; margin-top: -7px; text-align: left }
.mobile-link .url { color: var(--muted); text-align: center }
.mobile-link code { display: block; font: 13px/1.7 monospace; margin-top: 8px; user-select: text }
.mobile-link label { display: flex; gap: 9px; font-size: 13px; align-items: center; text-align: left; margin: 19px auto 5px }
.mobile-link input[type=checkbox] { margin: 0; width: 19px; height: 19px; padding: 0; accent-color: var(--blue); flex: none }
.mobile-link button.secondary { color: var(--blue); font-size: 14px; justify-content: center; width: 100%; height: 36px; margin-top: 10px }
</style>
