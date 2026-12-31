<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { FolderCog, LoaderCircle, RefreshCw, Search, TriangleAlert, X } from 'lucide-vue-next'
import { api } from './console.ts'

type Directory = {
  id: string; name: string; cwd: string; count: number
  shared: boolean; home: boolean; available: boolean
}
type Catalog = { revision: string; projects: Directory[] }
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const data = ref<Catalog>()
const selected = ref(new Set<string>())
const query = ref('')
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const busy = computed(() => loading.value || saving.value)
const projects = computed(() => data.value?.projects ?? [])
const keyword = computed(() => query.value.trim().toLowerCase())
const visible = computed(() => projects.value.filter(p =>
  p.name.toLowerCase().includes(keyword.value) || p.cwd.toLowerCase().includes(keyword.value)))
const chosen = computed(() => projects.value.filter(p => selected.value.has(p.id)))
const count = computed(() => chosen.value.reduce((sum, p) => sum + p.count, 0))
const changed = computed(() => projects.value.some(p => selected.value.has(p.id) !== p.shared))
const canAdd = computed(() => visible.value.some(p => p.available && !selected.value.has(p.id)))
const canRemove = computed(() => visible.value.some(p => selected.value.has(p.id)))

function toggleVisible(add: boolean) {
  for (const p of visible.value) {
    if (!add) selected.value.delete(p.id)
    else if (p.available) selected.value.add(p.id)
  }
}
function close() {
  if (!saving.value) emit('close')
}
async function load() {
  if (busy.value) return
  loading.value = true
  error.value = ''
  try {
    const latest = await api<Catalog>('projects')
    selected.value = new Set(latest.projects.filter(p => p.shared).map(p => p.id))
    data.value = latest
  } catch (e) {
    error.value = e instanceof Error ? e.message : '无法读取项目，请刷新重试。'
  } finally { loading.value = false }
}
async function save() {
  if (!data.value || !changed.value || busy.value) return
  saving.value = true
  error.value = ''
  try {
    await api<Catalog>('projects', { revision: data.value.revision, ids: chosen.value.map(p => p.id) })
    emit('close')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存失败，请重试。'
  } finally { saving.value = false }
}
onMounted(() => {
  dialog.value?.showModal()
  void load()
})
</script>

<template>
  <dialog ref="dialog" class="devices access" aria-labelledby="access-title"
    @keydown.esc.stop @cancel.prevent="close" @click.self="close">
    <div class="access-card">
      <header class="dialog-title">
        <span class="scan"><FolderCog :size="21" /></span>
        <h2 id="access-title">管理项目</h2>
        <button class="glyph" aria-label="关闭" :disabled="saving" @click="close"><X /></button>
      </header>
      <p class="description">已配对设备可以查看和操作所选目录中的会话，也可以在这些目录新建任务。已有会话保留原权限。</p>
      <div class="tools">
        <div class="searchbar">
          <Search :size="16" />
          <input v-model="query" aria-label="搜索项目或路径" placeholder="搜索项目或路径" autocomplete="off">
          <button v-if="query" aria-label="清除搜索" @click="query = ''"><X :size="16" /></button>
        </div>
        <button class="quiet" aria-label="刷新项目" :disabled="busy"
          :title="changed ? '重新读取已保存的共享范围，放弃未保存的选择' : '重新读取项目'" @click="load">
          <RefreshCw :size="15" :class="{ rotating: loading }" />{{ changed ? '重置并刷新' : '刷新' }}
        </button>
      </div>
      <div v-if="data" class="bulk">
        <span>{{ keyword ? '匹配' : '共' }} {{ visible.length }} 个目录</span>
        <button :disabled="busy || !canAdd" @click="toggleVisible(true)">{{ keyword ? '全选匹配' : '全选可用' }}</button>
        <button :disabled="busy || !canRemove" @click="toggleVisible(false)">{{ keyword ? '取消匹配' : '全部取消' }}</button>
      </div>
      <div v-if="data" class="directories" role="group" aria-label="项目目录">
        <label v-for="(p, index) in visible" :key="p.id" :class="{ chosen: selected.has(p.id), offline: !p.available }">
          <input v-model="selected" type="checkbox" :value="p.id" :aria-label="'共享 ' + p.name"
            :aria-describedby="'directory-' + index" :disabled="busy || (!p.available && !selected.has(p.id))">
          <span class="directory" :id="'directory-' + index">
            <span class="name">
              <b>{{ p.name }}</b>
              <span v-if="p.home" class="badge home">用户主目录</span>
              <span v-if="!p.available" class="badge">目录未就绪</span>
            </span>
            <small>{{ p.cwd }}</small>
          </span>
          <span class="total">{{ p.count }} 条</span>
        </label>
        <p v-if="!visible.length" class="empty">{{ keyword ? '没有匹配的目录' : '暂未发现项目，请刷新重试。' }}</p>
      </div>
      <p v-else-if="loading" class="empty" role="status">正在读取 Codex 项目…</p>
      <p v-if="chosen.some(p => p.home)" class="notice">
        <TriangleAlert :size="15" />已选用户主目录，任务可能访问其中的个人文件。
      </p>
      <div v-if="error" role="alert">{{ error }}</div>
      <footer v-if="data">
        <div>
          <b aria-live="polite">已选 {{ chosen.length }} 个目录 · {{ count }} 条未归档会话</b>
          <small>{{ chosen.length ? '保存后设备将自动重连，保留原配对。' : '保存后将停止共享所有项目，保留原配对。' }}</small>
        </div>
        <button class="primary" :disabled="busy || !changed" @click="save">
          <LoaderCircle v-if="saving" :size="16" class="rotating" />保存共享范围
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
.access { width: min(600px, 94vw); max-width: 94vw; max-height: 92dvh; overscroll-behavior: contain }
.access-card { display: flex; flex-direction: column; max-height: 92dvh; padding: 24px }
.description { margin: 13px 0 16px }
.tools, .bulk, .name, footer, .notice { display: flex; align-items: center; gap: 10px }
.searchbar { flex: 1; min-width: 0 }
.tools .quiet { min-height: 38px; flex-shrink: 0 }
.bulk { color: var(--muted); font-size: 12px; gap: 15px; margin: 9px 0 6px }
.bulk span { margin-right: auto }
.bulk button { color: var(--blue); min-height: 30px; font-size: 13px }
.bulk button:hover:enabled { text-decoration: underline }
.directories { overflow: auto; min-height: 100px; scrollbar-width: thin; border: 1px solid var(--line); border-radius: 12px }
.directories label { display: flex; align-items: center; gap: 12px; padding: 11px 13px; cursor: pointer }
.directories label+label { border-top: 1px solid var(--line) }
.directories label.chosen { background: #f3f6ff }
.directories label.offline:not(.chosen) { color: var(--muted); cursor: default }
.directories label:focus-within, .directories label:hover:not(.offline) { background: #ecf1ff }
input[type=checkbox] { margin: 0; flex: none; width: 17px; height: 17px; accent-color: var(--blue); cursor: inherit }
.directory { flex: 1; min-width: 0; overflow-wrap: anywhere }
.name { flex-wrap: wrap; gap: 5px 8px }
.badge { font-size: 11px; color: #5c6575; background: #e9edf4; padding: 1px 6px; border-radius: 5px }
.home { color: #854a07; background: #ffeac1 }
.total, small, .empty { font-size: 12px; color: var(--muted) }
.total { font-variant-numeric: tabular-nums }
small { display: block; margin-top: 3px }
.empty { text-align: center; margin: 34px 0 }
.notice { margin: 12px 0 0; color: #894e07; font-size: 12px; gap: 6px }
footer { justify-content: space-between; margin-top: 18px; font-size: 13px; flex-wrap: wrap }
.primary { width: auto; padding: 0 18px }
@media (max-width: 480px) {
  .access-card { padding: 16px }
  .bulk { gap: 9px }
  .directories label { padding: 11px 9px; gap: 9px }
  footer .primary { width: 100% }
}
</style>
