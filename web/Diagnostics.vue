<script setup lang="ts">
import { computed, ref } from 'vue'
import { Activity, ChevronDown, RefreshCw } from 'lucide-vue-next'
import type { DiagnosticReport } from '../src/diagnostics.ts'
import { api } from './console.ts'

const expanded = ref(false)
const loading = ref(false)
const report = ref<DiagnosticReport>()
const failed = ref(false)
const daemonLabels = {
  running: '已连接', offline: '未启动', unavailable: '无法检测', unreachable: '连接失败'
}
const tailLabels = {
  ready: '已连接', missing: '未安装', login: '请登录', offline: '未连接',
  'no-adapter': '网卡未就绪', unavailable: '无法检测'
}
const advice = computed(() => {
  if (!report.value) return
  const { cli, daemon, index, lan, tailscale } = report.value
  if (!cli.available) return '请在电脑终端运行 codex --version，检查 CLI 是否已安装并加入 PATH。'
  if (daemon.state !== 'running') return '请在电脑终端运行 codex app-server daemon version，检查服务状态。'
  if (!index.current || !index.all) return '未能读完会话索引，请重新诊断。若仍失败，请检查 Codex 版本。'
  if (!index.all.threads) return '没有查到未归档会话。请确认运行 Codex 的用户和 CODEX_HOME 与工作台一致。'
  if (index.current.threads < index.all.threads) return '其他服务商也有会话。勾选「包含其他模型服务商的会话」可查看共享目录中的这些记录。'
  if (!lan && tailscale !== 'ready') return '手机远程访问需要电脑接入同一局域网，或两端都连接 Tailscale。'
})

async function run() {
  if (loading.value) return
  loading.value = true
  failed.value = false
  try { report.value = await api<DiagnosticReport>('diagnostics') }
  catch {
    report.value = undefined
    failed.value = true
  } finally { loading.value = false }
}
function toggle() {
  expanded.value = !expanded.value
  if (expanded.value) void run()
}
</script>

<template>
  <section class="diagnostics">
    <div class="bar">
      <button :aria-expanded="expanded" @click="toggle">
        <Activity :size="15" />环境诊断<ChevronDown :size="14" :class="{ flipped: expanded }" />
      </button>
      <button v-if="expanded" :disabled="loading" @click="run">
        <RefreshCw :size="13" :class="{ rotating: loading }" />重新诊断
      </button>
    </div>
    <div v-if="expanded" class="result" aria-live="polite" :aria-busy="loading">
      <p v-if="loading">正在检查 Codex、会话索引和网络…</p>
      <p v-else-if="failed" role="alert">无法获取诊断结果，请检查电脑端服务后重试。</p>
      <template v-else-if="report">
        <dl>
          <div>
            <dt>Codex CLI</dt>
            <dd :class="{ warn: !report.cli.available }">
              {{ report.cli.version || (report.cli.available ? '可用' : '未检测到') }}
            </dd>
          </div>
          <div>
            <dt>后台服务</dt>
            <dd :class="{ warn: report.daemon.state !== 'running' }">
              {{ daemonLabels[report.daemon.state] }} {{ report.daemon.version }}
            </dd>
          </div>
          <div v-for="(value, key) in report.index" :key="key">
            <dt>{{ key === 'all' ? '全部服务商' : '默认服务商' }}</dt>
            <dd v-if="value">{{ value.directories }} 个目录 · {{ value.threads }} 条</dd>
            <dd v-else class="warn">{{ report.daemon.state === 'running' ? '读取失败' : '未检测' }}</dd>
          </div>
          <div>
            <dt>局域网</dt>
            <dd>{{ report.lan === null ? '无法检测' : report.lan ? report.lan + ' 张网卡' : '无可用网卡' }}</dd>
          </div>
          <div>
            <dt>Tailscale</dt>
            <dd>{{ tailLabels[report.tailscale] }}</dd>
          </div>
        </dl>
        <p v-if="advice">{{ advice }}</p>
      </template>
    </div>
  </section>
</template>

<style scoped>
.diagnostics { font-size: 12px; color: var(--muted) }
.bar, dl div { display: flex; align-items: center; justify-content: space-between; gap: 6px }
.bar button { min-height: 36px; gap: 6px; color: var(--blue) }
.bar button:first-child { color: var(--ink); font-size: 13px }
.flipped { transform: rotate(180deg) }
.result { background: var(--soft); padding: 10px 12px; border-radius: 10px; max-height: min(170px, 28dvh); overflow: auto }
dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 212px), 1fr)); gap: 6px 24px; margin: 0 }
dd { margin: 0; color: var(--ink); font-variant-numeric: tabular-nums }
.warn { color: #96500b }
p { margin: 0; overflow-wrap: anywhere }
dl + p { border-top: 1px solid var(--line); padding-top: 7px; margin-top: 7px }
</style>
