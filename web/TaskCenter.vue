<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ArrowUpRight, CheckCircle2, CircleAlert, CircleStop, ClipboardCheck, Clock3, Folder,
  ListChecks, LoaderCircle, RefreshCw, X
} from 'lucide-vue-next'
import type { Project, Task, TaskPage } from '../src/protocol.ts'

const props = defineProps<{
  projects: Project[]
  online: boolean
  busy: boolean
  loading: boolean
  data?: TaskPage
  error: string
}>()
const emit = defineEmits<{ refresh: []; close: []; open: [id: string]; stop: [task: Task] }>()
const dialog = ref<HTMLDialogElement>()
const confirm = ref<Task>()
const selection = ref('全部')
const now = ref(Date.now())
const labels = {
  running: '运行中', approval: '待审批', completed: '已完成', interrupted: '已中断', failed: '失败'
}
const icons = { running: LoaderCircle, approval: ClipboardCheck, completed: CheckCircle2, interrupted: CircleStop, failed: CircleAlert }
const groups = computed(() => {
  const counts = props.data?.counts
  return [
    { name: '全部', n: props.data?.tasks.length ?? 0 },
    { name: '运行中', n: counts?.running ?? 0 },
    { name: '待审批', n: counts?.approval ?? 0 },
    { name: '已结束', n: counts ? counts.completed + counts.failed + counts.interrupted : 0 }
  ]
})
const names = computed(() => new Map(props.projects.map(p => [p.id, p.name])))
const visible = computed(() => (props.data?.tasks ?? []).filter(t => {
  if (selection.value === '全部') return true
  if (selection.value === '已结束') return t.status !== 'running' && t.status !== 'approval'
  return labels[t.status] === selection.value
}))
function time(t: Task) {
  const active = t.status === 'running' || t.status === 'approval'
  if (active && t.startedAt) {
    const seconds = Math.max(0, Math.floor(now.value / 1000 - t.startedAt))
    if (seconds < 60) return seconds + ' 秒'
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return minutes + ' 分钟'
    return Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟'
  }
  const d = new Date((t.completedAt || t.updatedAt) * 1000)
  const sameDay = new Date(now.value).toDateString() === d.toDateString()
  return (sameDay ? '' : d.getMonth() + 1 + '/' + d.getDate() + ' ') +
    d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}
function back() {
  if (confirm.value) confirm.value = undefined
  else emit('close')
}
defineExpose({ back })
function choose(t: Task, stop = false) {
  if (!props.online || props.busy) return
  emit('close')
  if (stop) emit('stop', t)
  else emit('open', t.threadId)
}
function refresh() {
  if (document.visibilityState === 'visible' && props.online && !props.loading) emit('refresh')
}
let timer: number
onMounted(() => {
  dialog.value?.showModal()
  refresh()
  timer = window.setInterval(() => {
    now.value = Date.now()
    refresh()
  }, 8000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
})
watch(() => props.online, connected => {
  if (connected) refresh()
  else confirm.value = undefined
})
watch(() => props.data, data => {
  const target = confirm.value
  if (target && !data?.tasks.some(t => t.threadId === target.threadId && t.turnId === target.turnId &&
    t.status === 'running')) confirm.value = undefined
})
</script>

<template>
  <dialog ref="dialog" class="task-center" aria-label="任务中心" @click.self="back" @cancel.prevent="back">
    <section>
      <header>
        <div class="logo"><ListChecks :size="23" /></div>
        <div class="heading">
          <h2>任务中心</h2>
          <p>{{ online ? '每个会话显示最近一轮' : '正在重新连接电脑' }}</p>
        </div>
        <button class="glyph" aria-label="刷新任务" :disabled="loading || !online" @click="refresh">
          <RefreshCw :class="{ rotating: loading }" />
        </button>
        <button class="glyph" aria-label="关闭" @click="$emit('close')"><X /></button>
      </header>
      <div class="filters" role="group" aria-label="按状态筛选">
        <button v-for="g in groups" :key="g.name" :aria-pressed="selection === g.name"
          @click="selection = g.name; confirm = undefined">{{ g.name }}<b>{{ g.n }}</b></button>
      </div>
      <div v-if="error" role="alert" class="warn">{{ error }}</div>
      <div v-else-if="data?.partial" class="warn">当前仅显示部分任务，优先列出待审批和运行中的任务。</div>
      <div class="list" :key="selection" :aria-busy="loading">
        <article v-for="t in visible" :key="t.threadId" data-testid="task" :class="t.status">
          <div class="line">
            <span class="badge"><component :is="icons[t.status]" :size="15" :class="{rotating:t.status === 'running'}" />
              {{ labels[t.status] }}</span>
            <span class="project ellipsis"><Folder :size="13" /><span class="ellipsis">{{ names.get(t.projectId) }}</span></span>
            <time><Clock3 :size="12" />{{ time(t) }}</time>
          </div>
          <div class="content">
            <h3 :title="t.title">{{ t.title }}</h3>
            <div class="actions">
              <button v-if="t.status === 'running' && t.turnId" class="stop" :disabled="!online || busy"
                @click="confirm = t">中断</button>
              <button class="open" :disabled="!online || busy" @click="choose(t)">
                {{ t.status === 'approval' ? '去审批' : '查看' }}<ArrowUpRight :size="14" />
              </button>
            </div>
          </div>
          <div v-if="confirm && confirm.threadId === t.threadId && confirm.turnId === t.turnId" class="confirm" role="alert">
            <p>中断本轮任务？已执行的操作会保留。</p>
            <div class="actions">
              <button @click="confirm = undefined">取消</button>
              <button class="danger" :disabled="!online || busy" @click="choose(t, true)">确认中断</button>
            </div>
          </div>
        </article>
        <div v-if="!visible.length" class="empty" role="status">
          <ListChecks :size="32" />
          {{ !online ? '等待重连…' : !data && loading ? '同步任务中…' : error ? '请刷新后再试' : '暂无任务' }}
        </div>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
.task-center {
  width: min(660px, 96vw); padding: 0; border: 0; border-radius: 20px; max-width: 96vw;
  color: var(--ink); background: white; box-shadow: 0 24px 110px #0e1f493b
}
.task-center::backdrop { background: #12204261; backdrop-filter: blur(3px) }
section { display: flex; flex-direction: column; max-height: min(85dvh, 815px); padding: 22px 24px 10px }
header, .logo, .line, .line>*, .actions, .content, .confirm, .filters { display: flex; align-items: center }
header { gap: 9px }
.logo { width: 43px; height: 43px; border-radius: 14px; color: var(--blue); background: #eef3ff; justify-content: center }
.heading { margin-right: auto }
h2, p, h3 { margin: 0 }
h2 { font-size: 19px; line-height: 1.4 }
p { color: var(--muted); font-size: 12px; line-height: 1.6 }
.filters { margin: 18px 0 8px; padding: 4px; background: var(--soft); border-radius: 12px; gap: 3px }
.filters button { flex: 1; justify-content: center; color: var(--muted); gap: 6px; border-radius: 9px; min-height: 36px; font-weight: 550 }
.filters button[aria-pressed=true] { color: var(--blue); background: white; box-shadow: 0 1px 4px #22325721 }
.filters b { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums }
.list { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: 5px; margin-right: -5px; scrollbar-width: thin }
article { padding: 16px 1px; border-bottom: 1px solid var(--line) }
article:last-child { border-bottom: 0 }
.line { gap: 11px; font-size: 12px; color: var(--muted) }
.line>* { gap: 5px }
.line svg { flex-shrink: 0 }
.badge { padding: 3px 8px; border-radius: 8px; flex: none; font-weight: 550; background: var(--soft) }
.running .badge { color: #2850c8; background: #edf3ff }
.completed .badge { color: #00745a; background: #e7f8f1 }
.approval .badge { color: #995007; background: #fff3d8 }
.failed .badge { color: #b13737; background: #fff0f0 }
time { margin-left: auto; font-variant-numeric: tabular-nums; flex: none }
.content { gap: 10px; margin-top: 7px }
h3 { font-weight: 550; font-size: 15px; line-height: 1.55; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden }
.actions { margin-left: auto; gap: 8px; flex: none }
.actions button { min-height: 34px; padding: 0 10px; color: var(--muted); background: var(--soft); font-size: 13px; border-radius: 9px; gap: 3px; justify-content: center }
.actions .open { color: var(--blue); background: #eff4ff; font-weight: 550 }
.approval .open { color: white; background: var(--blue) }
.actions .stop { color: #b33131; background: #fff1f1 }
.confirm, .warn { margin-top: 12px; padding: 10px 12px; background: #fff6ee; border-radius: 10px; font-size: 13px; color: #93511c; flex-wrap: wrap; gap: 8px }
.actions .danger { color: white; background: #bf3939 }
.empty { display: grid; justify-items: center; gap: 12px; padding: 60px 0; color: var(--muted) }
@media (max-width: 580px) {
  section { padding: 16px 14px 7px; max-height: 89dvh }
  header { gap: 5px }
  .logo { width: 38px; height: 38px; margin-right: 3px }
  .filters { margin-top: 14px; gap: 1px; padding: 3px }
  .filters button { font-size: 13px; gap: 3px; min-height: 38px; white-space: nowrap }
  .line { gap: 8px }
  .content { flex-wrap: wrap; gap: 7px }
  h3 { flex: 1 1 135px; font-size: 14px }
  .actions { gap: 5px }
  .actions button { min-height: 37px; padding: 0 9px }
  article { padding: 13px 0 }
}
</style>
