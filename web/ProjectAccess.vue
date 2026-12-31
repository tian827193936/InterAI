<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { FolderCog, FolderOpen, FolderPlus, LoaderCircle, RefreshCw, Search, TriangleAlert, X } from 'lucide-vue-next'
import Diagnostics from './Diagnostics.vue'
import { api } from './console.ts'

type Directory = {
  id: string; name: string; cwd: string; count: number; allCount?: number; install?: boolean
  shared: boolean; home: boolean; available: boolean
  files?: boolean; canShareFiles?: boolean
}
type Catalog = {
  revision: string; projects: Directory[]; setup?: boolean; canPick?: boolean
  allProviders?: boolean; allUnavailable?: boolean
}
const emit = defineEmits<{ saved: []; close: [] }>()
const dialog = ref<HTMLDialogElement>()
const data = ref<Catalog>()
const selected = ref(new Set<string>())
const files = ref(new Set<string>())
const allProviders = ref(false)
const query = ref('')
const adding = ref<'path' | 'pick'>()
const showPath = ref(false)
const path = ref('')
const pathInput = ref<HTMLInputElement>()
const added = ref<Directory>()
const addError = ref('')
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const busy = computed(() => loading.value || saving.value || !!adding.value)
const projects = computed(() => data.value?.projects ?? [])
const keyword = computed(() => query.value.trim().toLowerCase())
const visible = computed(() => projects.value.filter(p =>
  p.name.toLowerCase().includes(keyword.value) || p.cwd.toLowerCase().includes(keyword.value)))
const chosen = computed(() => projects.value.filter(p => selected.value.has(p.id)))
const fileIds = computed(() => chosen.value.filter(p => files.value.has(p.id)).map(p => p.id))
const supportsFiles = computed(() => projects.value.some(p => p.canShareFiles !== undefined))
const unknownCount = computed(() => allProviders.value && data.value?.allUnavailable)
const showOther = computed(() => !allProviders.value && !data.value?.allUnavailable)
function sessions(p: Directory) {
  return allProviders.value ? p.allCount ?? p.count : p.count
}
const count = computed(() => chosen.value.reduce((sum, p) => sum + sessions(p), 0))
const extra = computed(() => chosen.value.reduce((sum, p) => sum + Math.max(0, (p.allCount ?? p.count) - p.count), 0))
const changed = computed(() => allProviders.value !== !!data.value?.allProviders ||
  projects.value.some(p => selected.value.has(p.id) !== p.shared || files.value.has(p.id) !== !!p.files))
const canSave = computed(() => !busy.value && (changed.value || data.value?.setup) && !path.value.trim())
const canAdd = computed(() => visible.value.some(p => p.available && !selected.value.has(p.id)))
const canRemove = computed(() => visible.value.some(p => selected.value.has(p.id)))

function toggleVisible(add: boolean) {
  for (const p of visible.value) {
    if (!add) {
      selected.value.delete(p.id)
      files.value.delete(p.id)
    }
    else if (p.available) selected.value.add(p.id)
  }
}
function close() {
  if (!saving.value) emit('close')
}
function togglePath(open: boolean) {
  showPath.value = open
  path.value = addError.value = ''
  if (open) void nextTick(() => pathInput.value?.focus())
}
async function addDirectory(pick = false) {
  if (!data.value || busy.value || (!pick && !path.value.trim())) return
  adding.value = pick ? 'pick' : 'path'
  addError.value = error.value = ''
  try {
    const { project } = await api<{ project: Directory | null }>('projects/add', {
      revision: data.value.revision, ...(pick ? { pick: true } : { path: path.value.trim() })
    })
    if (!project) return
    const rows = data.value.projects
    const index = rows.findIndex(p => p.id === project.id)
    if (index < 0) rows.push(project)
    else rows[index] = project
    selected.value.add(project.id)
    added.value = project
    query.value = ''
    togglePath(false)
  } catch (e) {
    addError.value = e instanceof Error ? e.message : '无法添加目录，请检查路径后重试。'
    return
  } finally { adding.value = undefined }
  await nextTick()
  dialog.value?.querySelector<HTMLInputElement>('input[data-added]')?.focus()
}
async function load() {
  if (busy.value) return
  loading.value = true
  error.value = ''
  try {
    const latest = await api<Catalog>('projects')
    selected.value = new Set(latest.projects.filter(p => p.shared).map(p => p.id))
    files.value = new Set(latest.projects.filter(p => p.files && p.shared).map(p => p.id))
    allProviders.value = !!latest.allProviders
    added.value = undefined
    togglePath(false)
    data.value = latest
  } catch (e) {
    error.value = e instanceof Error ? e.message : '无法读取项目，请刷新重试。'
  } finally { loading.value = false }
}
async function save() {
  if (!data.value || !canSave.value) return
  saving.value = true
  error.value = ''
  try {
    await api<Catalog>('projects', {
      revision: data.value.revision, ids: chosen.value.map(p => p.id),
      ...(supportsFiles.value ? { fileIds: fileIds.value } : {}),
      ...(data.value.allProviders !== undefined ? { allProviders: allProviders.value } : {})
    })
    emit('saved')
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
        <span v-if="data?.setup" class="badge setup">首次设置</span>
        <button class="glyph" aria-label="关闭" :disabled="saving" @click="close"><X /></button>
      </header>
      <p v-if="data?.setup" class="description">
        <b>勾选工作目录，再点「保存共享范围」。</b>
        手机只显示已共享的项目。未列出的目录可手动添加，一般无需勾选安装目录。
      </p>
      <p v-else class="description">所有已配对设备都可以操作所选目录的会话并新建任务。<template v-if="supportsFiles">如需只读浏览代码与变更，请为对应目录勾选「文件与 Git」。</template></p>
      <div class="tools">
        <div class="searchbar">
          <Search :size="16" />
          <input v-model="query" aria-label="搜索项目或路径" placeholder="搜索项目或路径" autocomplete="off">
          <button v-if="query" aria-label="清除搜索" @click="query = ''"><X :size="16" /></button>
        </div>
        <button v-if="data?.setup !== undefined" class="quiet add" :disabled="busy" :aria-expanded="showPath"
          @click="togglePath(!showPath)"><FolderPlus :size="16" />{{ showPath ? '取消添加' : '添加目录' }}</button>
        <button class="quiet refresh" aria-label="刷新项目" :disabled="busy"
          :title="changed ? '重新读取已保存的共享范围，放弃未保存的选择' : '重新读取项目'" @click="load">
          <RefreshCw :size="15" :class="{ rotating: loading }" /><span>{{ changed ? '重置并刷新' : '刷新' }}</span>
        </button>
      </div>
      <form v-if="showPath" @submit.prevent="addDirectory()">
        <div class="tools">
          <div class="searchbar">
            <input ref="pathInput" v-model="path" :disabled="busy" aria-label="目录绝对路径"
              autocomplete="off" spellcheck="false" placeholder="目录绝对路径，如 D:\Work\Demo">
          </div>
          <button v-if="data?.canPick" class="quiet" type="button" :disabled="busy" @click="addDirectory(true)">
            <LoaderCircle v-if="adding === 'pick'" :size="16" class="rotating" />
            <FolderOpen v-else :size="16" />选择文件夹
          </button>
          <button class="quiet add" type="submit" :disabled="busy || !path.trim()">
            <LoaderCircle v-if="adding === 'path'" :size="16" class="rotating" />确认添加
          </button>
        </div>
        <div v-if="addError" role="alert">{{ addError }}</div>
      </form>
      <p v-else-if="added && selected.has(added.id)" role="status" class="added">
        已勾选「{{ added.name }}」{{ added.shared ? '，该目录已共享。' : '，保存后即可共享。' }}
      </p>
      <label v-if="data?.allProviders !== undefined" class="providers">
        <input v-model="allProviders" type="checkbox" aria-label="包含其他模型服务商的会话"
          :aria-describedby="data.allUnavailable ? 'providers-unavailable' : undefined"
          :disabled="busy || (data.allUnavailable && !data.allProviders)">
        包含其他模型服务商的会话
        <small v-if="showOther && extra">已选目录另有 {{ extra }} 条</small>
      </label>
      <p v-if="data?.allUnavailable" id="providers-unavailable" role="status" class="notice">
        <TriangleAlert :size="15" />全部服务商的会话统计暂不可用，请刷新项目后重试。
      </p>
      <div v-if="data" class="bulk">
        <span>{{ keyword ? '匹配' : '共' }} {{ visible.length }} 个目录</span>
        <button :disabled="busy || !canAdd" @click="toggleVisible(true)">{{ keyword ? '全选匹配' : '全选可用' }}</button>
        <button :disabled="busy || !canRemove" @click="toggleVisible(false)">{{ keyword ? '取消匹配' : '全部取消' }}</button>
      </div>
      <div v-if="data" class="directories" role="group" aria-label="项目目录">
        <div v-for="(p, index) in visible" :key="p.id" class="entry" :class="{ chosen: selected.has(p.id), offline: !p.available }">
          <label class="share">
            <input v-model="selected" type="checkbox" :value="p.id" :aria-label="'共享 ' + p.name"
              @change="!($event.target as HTMLInputElement).checked && files.delete(p.id)"
              :data-added="p.id === added?.id ? '' : undefined"
              :aria-describedby="'directory-' + index" :disabled="busy || (!p.available && !selected.has(p.id))">
            <span class="directory" :id="'directory-' + index">
              <span class="name">
                <b>{{ p.name }}</b>
                <span v-if="p.install" class="badge">安装目录</span>
                <span v-if="p.home" class="badge home">个人文件</span>
                <span v-if="showOther && p.count === 0 && p.allCount" class="badge other">其他服务商 {{ p.allCount }} 条</span>
                <span v-if="!p.available" class="badge">目录未就绪</span>
              </span>
              <small>{{ p.cwd }}</small>
            </span>
            <span v-if="unknownCount" class="total" aria-label="会话数暂不可用">—</span>
            <span v-else class="total">{{ sessions(p) }} 条</span>
          </label>
          <label v-if="p.canShareFiles && selected.has(p.id)" class="files" :class="{ enabled: files.has(p.id) }">
            <input v-model="files" type="checkbox" :value="p.id" :aria-label="'文件与 Git ' + p.name"
              :disabled="busy || (!p.available && !files.has(p.id))">
            文件与 Git
          </label>
        </div>
        <p v-if="!visible.length" class="empty">{{ keyword ? '没有匹配的目录' : '暂未发现项目，请刷新重试。' }}</p>
      </div>
      <p v-else-if="loading" class="empty" role="status">正在读取 Codex 项目…</p>
      <Diagnostics v-if="!data || data.setup !== undefined" />
      <p v-if="fileIds.length" class="notice">
        <TriangleAlert :size="15" />保存后，所有已配对设备可只读浏览 {{ fileIds.length }} 个目录及其子目录。请确认文件和 Git 差异中没有敏感内容。
      </p>
      <p v-if="chosen.some(p => p.home)" class="notice">
        <TriangleAlert :size="15" />已选用户主目录，任务可能访问其中的个人文件。
      </p>
      <div v-if="error" role="alert">{{ error }}</div>
      <footer v-if="data">
        <div>
          <b aria-live="polite">已选 {{ chosen.length }} 个目录 · {{ unknownCount ? '会话数暂不可用' : count + ' 条未归档会话' }}</b>
          <small v-if="path.trim()">请先确认添加目录或取消添加。</small>
          <small v-else-if="data.setup && !chosen.length">未选择目录，保存后暂不共享任何项目。</small>
          <small v-else-if="!chosen.length">保存后将停止共享所有项目，保留原配对。</small>
          <small v-else-if="data.setup || allProviders !== !!data.allProviders">所有已配对设备都能查看和操作这些会话并新建任务。</small>
          <small v-else>保存后设备将自动重连，保留原配对。</small>
          <small v-if="allProviders !== !!data.allProviders" class="draft-warning" role="status">
            切换服务商范围后设备将重连，未发送的草稿可能会被清除。
          </small>
        </div>
        <button class="primary" :disabled="!canSave" @click="save">
          <LoaderCircle v-if="saving" :size="16" class="rotating" />保存共享范围
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
.access { width: min(600px, 94vw); max-width: 94vw; max-height: 92dvh; overscroll-behavior: contain }
.access-card { display: flex; flex-direction: column; max-height: 92dvh; overflow: auto; padding: 24px; scrollbar-width: thin }
.access-card > :not(.directories) { flex-shrink: 0 }
.description { margin: 12px 0 14px }
.description b { display: block; color: var(--ink); font-weight: 550 }
.tools, .bulk, .name, footer, .notice, .providers { display: flex; align-items: center; gap: 10px }
.searchbar { flex: 1; min-width: 0 }
.tools .quiet { min-height: 38px; flex-shrink: 0; padding: 0 11px; gap: 6px }
.tools .add { color: var(--blue) }
form { margin-top: 10px }
.providers { margin-top: 14px; gap: 4px 8px; flex-wrap: wrap; font-size: 13px; cursor: pointer }
.providers small { margin: 0 0 0 auto }
.added { color: #19775b; margin: 10px 0 0; font-size: 12px; overflow-wrap: anywhere }
.bulk { color: var(--muted); font-size: 12px; gap: 15px; margin: 7px 0 6px; flex-wrap: wrap }
.bulk span { margin-right: auto }
.bulk button { color: var(--blue); min-height: 30px; font-size: 13px }
.bulk button:hover:enabled { text-decoration: underline }
.directories { overflow: auto; min-height: 130px; scrollbar-width: thin; border: 1px solid var(--line); border-radius: 12px }
.directories + .diagnostics { margin-top: 5px }
.entry, .entry label { display: flex; align-items: center }
.entry label { cursor: pointer }
.share { min-width: 0; flex: 1; gap: 12px; padding: 11px 13px }
.files { gap: 6px; min-height: 38px; padding: 0 12px; font-size: 12px; border-left: 1px solid var(--line); color: var(--muted) }
.files.enabled { color: var(--blue) }
.entry+.entry { border-top: 1px solid var(--line) }
.entry.chosen { background: #f3f6ff }
.entry.offline:not(.chosen) .share { color: var(--muted); cursor: default }
.entry:focus-within, .entry:hover:not(.offline) { background: #ecf1ff }
input[type=checkbox] { margin: 0; flex: none; width: 17px; height: 17px; accent-color: var(--blue); cursor: inherit }
.directory { flex: 1; min-width: 0; overflow-wrap: anywhere }
.name { flex-wrap: wrap; gap: 5px 8px }
.badge { font-size: 11px; color: #5c6575; background: #e9edf4; padding: 1px 6px; border-radius: 5px }
.setup, .other { color: var(--blue); background: #e8efff }
.setup { font-size: 12px; padding: 2px 7px }
.home { color: #854a07; background: #ffeac1 }
.total, small, .empty { font-size: 12px; color: var(--muted) }
.total { font-variant-numeric: tabular-nums }
small { display: block; margin-top: 3px }
.empty { text-align: center; margin: 34px 0 }
.notice { margin: 8px 0 0; color: #894e07; font-size: 12px; gap: 6px }
.draft-warning { color: #894e07 }
footer { justify-content: space-between; margin-top: 12px; border-top: 1px solid var(--line); padding-top: 15px; font-size: 13px; flex-wrap: wrap }
.primary { width: auto; padding: 0 18px }
@media (max-width: 540px) {
  .access-card { padding: 16px }
  .tools { gap: 7px }
  .tools .quiet { padding: 0 9px }
  .refresh span { display: none }
  form .tools { flex-wrap: wrap; justify-content: flex-end }
  form .searchbar { flex-basis: 100% }
  .bulk { gap: 9px }
  .entry { flex-wrap: wrap }
  .share { flex-basis: 100%; padding: 11px 9px; gap: 9px }
  .files { margin: -8px 0 2px 25px; border: 0 }
  footer .primary { width: 100% }
}
</style>
