<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import {
  ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, FileCode2, Files,
  Folder, FolderOpen, GitBranch, GitCompareArrows, LoaderCircle, RefreshCw, X
} from 'lucide-vue-next'
import type { Project } from '../src/protocol.ts'
import type { FileEntry, FileTree, GitChange, GitStatus, WorkspaceQuery, WorkspaceResult } from '../src/workspace-types.ts'
import WorkspaceCode from './workspace-code.vue'

const props = defineProps<{
  projects: Project[]
  current: string
  load: (projectId: string, query: WorkspaceQuery) => Promise<WorkspaceResult>
}>()
const emit = defineEmits<{ close: [] }>()
const project = ref(props.projects.find(p => p.id === props.current)?.id ?? props.projects[0]?.id)
const dialog = ref<HTMLDialogElement>()
const content = ref<HTMLDivElement>()
const trail = ref<HTMLDivElement>()
const git = ref(false)
const directory = ref('')
const request = shallowRef<WorkspaceQuery>({ kind: 'tree', path: '' })
const result = shallowRef<WorkspaceResult>()
const preview = computed(() => request.value.kind === 'file' || request.value.kind === 'diff')
const loading = ref(false)
const error = ref('')
let sequence = 0
let previous: { data: FileTree | GitStatus; offset: number; focus: number } | undefined
const crumbs = computed(() => directory.value ? directory.value.split('/') : [])
const changeLabels: Record<string, string> = {
  M: '修改', A: '新增', D: '删除', C: '复制', R: '重命名', T: '类型变更', U: '冲突', '?': '新增'
}
const groups = computed(() => {
  if (result.value?.kind !== 'status') return []
  const group = (name: string, staged = false) => ({ name, staged, rows: [] as { file: GitChange; code: string }[] })
  const conflicts = group('冲突'), index = group('已暂存', true), worktree = group('工作区'), untracked = group('未跟踪')
  for (const file of result.value.changes) {
    const xy = file.index + file.worktree
    if (xy === '??') untracked.rows.push({ file, code: '?' })
    else if (xy.includes('U') || xy === 'AA' || xy === 'DD') conflicts.rows.push({ file, code: 'U' })
    else {
      if (file.index.trim()) index.rows.push({ file, code: file.index })
      if (file.worktree.trim()) worktree.rows.push({ file, code: file.worktree })
    }
  }
  return [conflicts, index, worktree, untracked].filter(g => g.rows.length)
})
function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
}
function listing(): WorkspaceQuery {
  return git.value ? { kind: 'status' } : { kind: 'tree', path: directory.value }
}
async function read(query: WorkspaceQuery) {
  const id = ++sequence
  const earlier = query.kind === 'tree' && query.offset && result.value?.kind === 'tree' ? result.value : undefined
  request.value = query
  if (!earlier) result.value = undefined
  error.value = ''
  loading.value = true
  try {
    const data = await props.load(project.value, query)
    if (id !== sequence) return
    if (data.kind !== query.kind || ('path' in query && (!('path' in data) || data.path !== query.path))) {
      throw new Error('项目内容已变化，请刷新。')
    }
    result.value = earlier && data.kind === 'tree' ? { ...data, entries: [...earlier.entries, ...data.entries] } : data
  } catch (e) {
    if (id === sequence) error.value = e instanceof Error ? e.message : '未能读取项目内容。'
  } finally {
    if (id === sequence) {
      loading.value = false
      await nextTick()
      if (id === sequence && trail.value) trail.value.scrollLeft = trail.value.scrollWidth
    }
  }
}
function navigate(toGit: boolean, path = directory.value) {
  previous = undefined
  git.value = toGit
  directory.value = path
  void read(listing())
}
function inspect(query: WorkspaceQuery) {
  if (content.value && (result.value?.kind === 'tree' || result.value?.kind === 'status')) {
    const buttons = Array.from(content.value.querySelectorAll('button'))
    previous = { data: result.value, offset: content.value.scrollTop, focus: buttons.findIndex(b => b === document.activeElement) }
  }
  void read(query)
}
function open(entry: FileEntry) {
  const path = directory.value ? directory.value + '/' + entry.name : entry.name
  if (entry.directory) navigate(false, path)
  else inspect({ kind: 'file', path })
}
function back() {
  if (preview.value && previous) {
    // Returning from a preview keeps the pages the user loaded and their scroll position.
    const saved = previous
    previous = undefined
    const id = ++sequence
    result.value = saved.data
    request.value = listing()
    error.value = ''
    loading.value = false
    void nextTick(() => {
      if (id !== sequence || !content.value) return
      content.value.scrollTop = saved.offset
      content.value.querySelectorAll('button')[saved.focus]?.focus({ preventScroll: true })
      if (trail.value) trail.value.scrollLeft = trail.value.scrollWidth
    })
  } else if (!git.value && directory.value) navigate(false, crumbs.value.slice(0, -1).join('/'))
  else emit('close')
}
defineExpose({ back })
onMounted(() => {
  dialog.value?.showModal()
  if (project.value) void read(listing())
})
onBeforeUnmount(() => { sequence++; dialog.value?.close() })
</script>

<template>
  <dialog ref="dialog" aria-label="项目浏览" class="explorer" @click.self="emit('close')"
    @keydown.esc.stop.prevent="back" @cancel.prevent="back">
    <section>
      <header>
        <span class="scan"><FolderOpen :size="21" /></span>
        <h2>项目浏览</h2><span class="readonly">只读</span>
        <button class="glyph" aria-label="刷新" title="刷新" :disabled="loading || !project"
          @click="read(preview ? request : listing())"><RefreshCw :class="{ rotating: loading }" /></button>
        <button class="glyph" aria-label="关闭" @click="emit('close')"><X /></button>
      </header>
      <div v-if="!project" class="message permission" role="status">
        <span class="scan"><Folder :size="23" /></span>
        <strong>暂无可浏览的项目</strong>
        <p>在电脑工作台打开「管理项目」，勾选工作目录旁的「文件与 Git」，再点「保存共享范围」。</p>
      </div>
      <template v-else>
        <div class="controls">
          <label class="selector">
            <Folder :size="16" />
            <select v-model="project" aria-label="选择项目" @change="navigate(git, '')">
              <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select>
            <ChevronDown :size="16" />
          </label>
          <div class="switch" role="group" aria-label="浏览内容">
            <button :aria-pressed="!git" @click="navigate(false)"><Files :size="15" />文件</button>
            <button :aria-pressed="git" @click="navigate(true)"><GitBranch :size="15" />Git</button>
          </div>
        </div>
        <div v-if="preview" class="location">
          <button class="glyph" aria-label="返回" @click="back"><ArrowLeft /></button>
          <div v-if="'path' in request" class="filename">
            <b :title="request.path">{{ request.path.split('/').pop() }}</b>
            <small v-if="request.path.includes('/')" class="ellipsis">{{ request.path.slice(0, request.path.lastIndexOf('/')) }}</small>
          </div>
        </div>
        <div v-else-if="!git" class="location">
          <button v-if="directory" class="glyph" aria-label="返回" @click="back"><ArrowLeft /></button>
          <div ref="trail" class="trail" aria-label="目录路径">
            <button @click="navigate(false, '')">根目录</button>
            <template v-for="(part, i) of crumbs" :key="i">
              <ChevronRight :size="13" />
              <button @click="navigate(false, crumbs.slice(0, i + 1).join('/'))">{{ part }}</button>
            </template>
          </div>
          <small v-if="result?.kind === 'tree'">{{ result.entries.length }} 项</small>
        </div>
        <div v-else-if="result?.kind === 'status'" class="location">
          <GitBranch :size="16" /><strong class="ellipsis" :title="result.branch">{{ result.branch }}</strong>
          <small>{{ result.changes.length }} 个文件有变更</small>
        </div>
        <div v-if="!result" class="message" :role="error ? 'alert' : 'status'">
          <template v-if="error">
            <CircleAlert :size="30" />{{ error }}
            <button class="quiet" @click="read(request)">重试</button>
          </template>
          <template v-else><LoaderCircle class="rotating" :size="24" />正在读取…</template>
        </div>
        <WorkspaceCode v-else-if="result.kind === 'file' || result.kind === 'diff'" :data="result" />
        <div v-else ref="content" class="listing" :key="result.kind + directory" :aria-busy="loading">
          <div class="partial" v-if="result.partial">当前只显示部分{{ git ? '变更' : '文件' }}。</div>
          <template v-if="result.kind === 'tree'">
            <button v-for="entry in result.entries" :key="entry.name" class="row"
              :aria-label="(entry.directory ? '打开目录 ' : '查看文件 ') + entry.name" @click="open(entry)">
              <Folder v-if="entry.directory" :size="18" class="dir" />
              <FileCode2 v-else :size="18" class="file" />
              <span class="name">{{ entry.name }}</span>
              <small v-if="!entry.directory && entry.size != null">{{ size(entry.size) }}</small>
              <ChevronRight class="arrow" :size="16" />
            </button>
            <div v-if="!result.entries.length && !result.partial" class="message"><FolderOpen :size="30" />暂无可浏览的文件</div>
            <div v-if="error" role="alert">{{ error }}</div>
            <button v-if="result.next != null" class="more" :disabled="loading"
              @click="read({ kind: 'tree', path: directory, offset: result.next })">
              <LoaderCircle v-if="loading" class="rotating" :size="15" />{{ error ? '重试' : '加载更多' }}
            </button>
          </template>
          <template v-else>
            <div v-for="group in groups" :key="group.name" class="changes">
              <h3>{{ group.name }} <span>{{ group.rows.length }}</span></h3>
              <button v-for="{ file, code } in group.rows" :key="file.path" class="row"
                :aria-label="group.name + ' ' + file.path"
                @click="inspect({ kind: 'diff', path: file.path, staged: group.staged })">
                <span class="change" :data-code="code">{{ changeLabels[code] || code }}</span>
                <span class="name">{{ file.path }}<small v-if="file.from">原路径 {{ file.from }}</small></span>
                <GitCompareArrows class="arrow" :size="16" />
              </button>
            </div>
            <div v-if="!groups.length && !result.partial" class="message"><CheckCircle2 :size="32" />工作区干净</div>
          </template>
        </div>
      </template>
    </section>
  </dialog>
</template>

<style scoped>
.explorer { width: min(860px,96vw); max-width: 96vw; max-height: 95dvh; padding: 0; border: 0;
  border-radius: 20px; color: var(--ink); background: white; box-shadow: 0 24px 110px #0e1f493b }
.explorer::backdrop { background: #12204261; backdrop-filter: blur(3px) }
section { display: flex; flex-direction: column; padding: 20px 24px 16px; height: min(86dvh, 910px) }
header, .controls, .selector, .switch, .location, .trail { display: flex; align-items: center; gap: 8px; flex-shrink: 0 }
header .scan { margin-right: 3px }
.glyph { width: 38px; height: 38px }
h2 { font-size: 19px; margin: 0 }
.readonly { font-size: 11px; border-radius: 6px; padding: 2px 6px; background: var(--soft); color: var(--muted); margin-right: auto }
.controls { margin: 14px 0 4px; justify-content: space-between }
.selector { position: relative; min-width: 0; flex: 1; max-width: 360px }
.selector svg { position: absolute; color: var(--blue); left: 12px; pointer-events: none }
.selector svg:last-child { left: auto; right: 10px; color: var(--muted) }
select { width: 100%; height: 41px; appearance: none; background: white; border: 1px solid #dce2ed; border-radius: 10px;
  padding: 0 31px 0 35px; text-overflow: ellipsis; cursor: pointer; font-weight: 550; font-size: 14px }
.switch { padding: 3px; background: var(--soft); border-radius: 11px; gap: 2px }
.switch button { border-radius: 9px; min-height: 35px; color: var(--muted); gap: 6px; justify-content: center;
  font-size: 13px; width: 84px; font-weight: 550 }
.switch [aria-pressed=true] { color: var(--blue); background: white; box-shadow: 0 1px 4px #22325721 }
.location { min-height: 49px; margin: 0 2px; gap: 6px; font-size: 13px; color: var(--muted) }
.location .glyph { margin-left: -8px }
.location>small { margin-left: auto; flex: none }
small { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums }
.filename { min-width: 0; padding: 4px 0 }
.filename b { color: var(--ink); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden }
.filename small { display: block }
.trail { overflow-x: auto; flex: 1; scrollbar-width: thin; gap: 3px }
.trail button { flex: none; min-height: 37px; padding: 0 3px; color: var(--blue); max-width: 56vw; line-break: anywhere }
.trail button:last-child { color: var(--ink); font-weight: 550 }
.listing { min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; border-top: 1px solid var(--line) }
.listing .row { width: 100%; text-align: left; min-height: 48px; border-bottom: 1px solid #edf0f6; padding: 10px 7px; gap: 11px }
.row:hover { background: var(--soft) }
.row:focus-visible, .trail button:focus-visible { outline-offset: -2px }
.dir { color: #5470d8; fill: #dfebff }
.file { color: #7588a4 }
.arrow { color: #98a7bc }
.name { min-width: 0; flex: 1; overflow-wrap: anywhere; white-space: pre-wrap }
.name small { display: block; margin-top: 2px }
h3 { padding: 8px; margin: 0; font-size: 12px; color: #52607b; background: var(--soft) }
h3 span { font-weight: 400; margin-left: 4px }
.change { font-size: 11px; font-weight: 550; padding: 3px 6px; color: #315bde; border-radius: 6px; background: #eef3ff }
.change:is([data-code=A], [data-code="?"]) { color: #00745a; background: #e7f8f1 }
.change:is([data-code=D], [data-code=U]) { color: #b13737; background: #fff0f0 }
.partial { padding: 9px 12px; color: #89501d; background: #fff6ee; font-size: 12px }
.message { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; text-align: center;
  color: var(--muted); padding: 20px; flex: 1; overflow-wrap: anywhere; min-height: min(180px, 28dvh) }
.permission .scan { width: 48px; height: 48px; border-radius: 15px }
.permission strong { font-size: 17px; color: var(--ink) }
.permission p { max-width: 322px; margin: 0; font-size: 13px; line-height: 1.8 }
.message .quiet, .more { color: var(--blue); margin-inline: auto; min-height: 42px }
@media (max-width: 600px) {
  .explorer { width: 100vw; max-width: 100vw; max-height: 100dvh; border-radius: 0 }
  section { height: 100dvh; padding: max(12px,env(safe-area-inset-top)) 13px max(10px,env(safe-area-inset-bottom)) }
  h2 { font-size: 18px }
  header { gap: 5px }
  .controls { margin: 10px 0 2px }
  .switch button { width: 63px; gap: 4px }
  .listing .row { padding: 11px 4px; gap: 8px }
}
@media (max-width: 360px) {
  .switch button { width: 49px }
  .switch svg { display: none }
}
@media (max-height: 480px) {
  section { height: 94dvh; padding-block: 6px }
  .controls { margin: 3px 0 0 }
  .location { min-height: 39px }
}
</style>
