<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  Activity, ArrowUpRight, Bell, BellOff, ChevronDown, CircleAlert, Clock3, Folder, FolderCog, LoaderCircle, LogOut, Menu, MessageSquare,
  FolderOpen, ListChecks, Monitor, PanelLeftClose, PanelLeftOpen, Plus, QrCode, RefreshCw, Search, SquarePen, X
} from 'lucide-vue-next'
import Chat from './Chat.vue'
import Devices from './Devices.vue'
import ProjectAccess from './ProjectAccess.vue'
import ProjectPicker from './ProjectPicker.vue'
import Pair from './Pair.vue'
import { api, useConsole } from './console.ts'
import Computers from './Computers.vue'
import ConnectionStatus from './ConnectionStatus.vue'
import HealthPanel from './HealthPanel.vue'
import TaskCenter from './TaskCenter.vue'
import Workspace from './Workspace.vue'
import { android, computer, computers, isTail, network, networkStatus, saveComputer, tailHint, verification, type Pairing } from './android.ts'

const stage = ref<'boot' | 'pair' | 'work' | 'offline' | 'verify'>('boot')
const local = ref(false)
const drawer = ref(false)
const collapsed = ref(false)
const manage = ref(false)
const health = ref(false)
const tasksOpen = ref(false)
const tasksPanel = ref<InstanceType<typeof TaskCenter>>()
const browsing = ref(false)
const explorer = ref<InstanceType<typeof Workspace>>()
const managingProjects = ref(false)
let pairAfterSave = false
function projectsSaved() {
  if (pairAfterSave) manage.value = true
}
function closeProjects() {
  managingProjects.value = false
  pairAfterSave = false
}
const pickingProject = ref(false)
const choosing = ref(false)
const pasted = ref('')
const suggested = ref('')
const picker = ref<InstanceType<typeof Computers>>()
const pairing = ref<Pairing>({})
const permission = ref('disabled')
const canNotify = computed(() => Boolean(android?.notifications && pairing.value.taskNotifications))
const enabled = computed(() => permission.value === 'enabled')
const expiry = computed(() => pairing.value.expires
  ? new Date(pairing.value.expires).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '')
let bootId = 0
let retry: number | undefined
const query = ref('')
const keyword = computed(() => query.value.trim().toLowerCase())
const hidden = ref(new Set<string>())
const hiddenMatches = ref(new Set<string>())
const folded = computed(() => keyword.value ? hiddenMatches.value : hidden.value)
const waitingToSearch = ref(false)
const { host, online, projects, threads, paging, loading, busy, loadingHistory, error,
  serverVersion, latest, latency, checkRelease, probeConnection,
  taskCenter, taskPage, taskError, loadingTasks, refreshTasks, interruptTask,
  workspace, loadWorkspace,
  searchAll, searching,
  state, draft, images, imageEnabled, connect, reset, report, history, list, refresh, open, fresh, send, stop, decide }
  = useConsole(() => {
    stage.value = 'pair'
    drawer.value = pickingProject.value = health.value = tasksOpen.value = false
    query.value = ''
    hidden.value.clear()
  })
const project = computed(() => projects.value.find(p => p.id === state.value.thread.projectId))
const fileProjects = computed(() => projects.value.filter(p => p.files))
watch(workspace, available => { if (!available) browsing.value = false }, { flush: 'sync' })
function browse() {
  if (local.value && !fileProjects.value.length) managingProjects.value = true
  else browsing.value = true
}
const waiting = computed(() => state.value.approvals.length ||
  [...threads.values()].some(rows => rows.some(t => t.status === 'approval')))
watch(taskCenter, available => { if (!available) tasksOpen.value = false })
const canCreate = computed(() => online.value && !busy.value && projects.value.length > 0)
const appVersion = android?.appVersion?.() || ''
const updateAvailable = computed(() => {
  if (!appVersion || !latest.value) return false
  const installed = appVersion.split('.').map(Number)
  const found = latest.value.split('.').map(Number)
  const i = found.findIndex((v, i) => v !== installed[i])
  return i !== -1 && found[i] > installed[i]
})
const tailRecovery = computed(() => android && !online.value && host.value && computer.value && isTail(computer.value.url))
const connecting = computed(() => {
  if (!android || !host.value || !computer.value) return '正在连接电脑上的 Codex…'
  return isTail(computer.value.url)
    ? '正在自动重连。' + tailHint.value
    : '正在自动重连，请检查手机和电脑是否在同一局域网。'
})
const groups = computed(() => projects.value.flatMap(p => {
  const rows = threads.get(p.id) ?? []
  if (!keyword.value || p.name.toLowerCase().includes(keyword.value)) return [{ ...p, rows }]
  const matches = rows.filter(t => t.title.toLowerCase().includes(keyword.value))
  return matches.length ? [{ ...p, rows: matches }] : []
}))
const finding = computed(() => !!keyword.value && (waitingToSearch.value || searching.value || loading.size > 0))
watch([keyword, online], ([text, connected], _, onCleanup) => {
  hiddenMatches.value.clear()
  waitingToSearch.value = !!text && connected
  if (!text) { void searchAll(false); return }
  if (!connected) return
  const timer = window.setTimeout(() => {
    waitingToSearch.value = false
    void searchAll()
  }, 220)
  onCleanup(() => clearTimeout(timer))
})
watch(projects, value => {
  if (!value.length) pickingProject.value = false
})
const status = { idle: '空闲', active: '运行中', approval: '待确认', error: '有错误' }
function time(seconds: number) {
  if (!seconds) return ''
  const d = new Date(seconds * 1000)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : (d.getMonth() + 1) + '/' + d.getDate()
}
function create(projectId?: string) {
  if (!canCreate.value) return
  if (!projectId && projects.value.length > 1) {
    pickingProject.value = true
    return
  }
  const id = projectId ?? projects.value[0].id
  fresh(id)
  hidden.value.delete(id)
  drawer.value = pickingProject.value = false
  query.value = ''
}
function enter(info: Pairing) {
  pairing.value = info
  suggested.value = ''
  stage.value = 'work'
  connect()
}
function choose(link = '') {
  drawer.value = false
  pasted.value = link
  choosing.value = true
}
function closeChooser() {
  choosing.value = false
  pasted.value = ''
  if (stage.value === 'offline') resume()
}
function change(code: string) {
  choosing.value = false
  verification.value = undefined
  pasted.value = ''
  reset()
  pairing.value = {}
  suggested.value = code
  void boot()
}
function trust() {
  const checked = verification.value
  if (!checked || checked.url !== computer.value?.url) return
  saveComputer({ ...computer.value, fingerprint: checked.fingerprint })
  verification.value = undefined
  void boot()
}
watch(verification, value => {
  if (!value) return
  bootId++
  clearTimeout(retry)
  reset()
  stage.value = 'verify'
}, { flush: 'sync' })
async function boot() {
  clearTimeout(retry)
  const current = ++bootId
  if (android && !computer.value) {
    stage.value = 'offline'
    return
  }
  stage.value = 'boot'
  try {
    const info = await api<Pairing & {local: boolean; paired: boolean; projectSetup?: boolean}>('info')
    if (current !== bootId) return
    local.value = !android && info.local
    if (info.paired) {
      const shortcut = location.hash
      if (shortcut) window.history.replaceState({}, '', '/')
      // Tray shortcuts only open a dialog on the local workbench. Pairing
      // fragments are handled separately by Pair when the device is unpaired.
      if (local.value && (info.projectSetup || shortcut === '#projects')) {
        pairAfterSave = shortcut === '#devices'
        managingProjects.value = true
      } else if (local.value && shortcut === '#devices') manage.value = true
      enter(info)
    } else stage.value = 'pair'
  } catch {
    if (current !== bootId) return
    stage.value = 'offline'
    if (android) retry = window.setTimeout(() => {
      if (document.visibilityState === 'visible' && !choosing.value) void boot()
    }, 15_000)
  }
}
async function logout() {
  try {
    await api('logout', {})
    reset()
  } catch (e) { report(e); drawer.value = false }
}
function back() {
  const preview = document.querySelector<HTMLDialogElement>('dialog.ia-preview[open]')
  if (preview) { preview.close(); return true }
  if (health.value) health.value = false
  else if (browsing.value) explorer.value?.back()
  else if (tasksOpen.value) tasksPanel.value?.back()
  else if (choosing.value) picker.value?.back()
  else if (pickingProject.value) pickingProject.value = false
  else if (managingProjects.value) closeProjects()
  else if (manage.value) manage.value = false
  else if (drawer.value) drawer.value = false
  else return false
  return true
}
function keys(e: KeyboardEvent) {
  if (e.key === 'Escape' && back()) e.preventDefault()
}
function updatePermission() {
  permission.value = android?.notifications?.() || 'disabled'
}
function watchRunningTask() {
  const { thread, turnId } = state.value
  const target = computer.value
  if (!android || !canNotify.value || !enabled.value || !target || !online.value ||
      stage.value !== 'work' || !turnId || !thread.id || document.visibilityState !== 'visible') return
  android.watchTask?.(target.url, target.fingerprint, thread.id, turnId)
}
watch([() => state.value.turnId, enabled], watchRunningTask, { flush: 'sync' })

// Native notification intents are consumed once. Only navigate to a saved origin.
function notificationTarget() {
  const raw = android?.takeNotification?.()
  if (!raw) return
  try {
    const { url, threadId } = JSON.parse(raw)
    const target = computers.value.find(c => c.url === url)
    if (target && typeof threadId === 'string' && /^[\w-]{1,128}$/.test(threadId)) return { target, threadId }
  } catch { /* An expired notification does not affect the current computer. */ }
}
let pendingLink: ReturnType<typeof notificationTarget>
function followNotification() {
  pendingLink = notificationTarget() || pendingLink
  if (!pendingLink || busy.value) return
  const { target, threadId } = pendingLink
  pendingLink = undefined
  drawer.value = choosing.value = pickingProject.value = health.value = tasksOpen.value = browsing.value = false
  if (computer.value?.url === target.url && online.value) {
    void open(threadId)
    return
  }
  reset()
  verification.value = undefined
  suggested.value = query.value = ''
  saveComputer(target)
  sessionStorage.setItem('thread', threadId)
  void boot()
}
watch(busy, value => { if (!value && pendingLink) followNotification() })
function resume() {
  if (android && document.visibilityState === 'visible') {
    updatePermission()
    watchRunningTask()
  }
  if (android && stage.value === 'offline' && !choosing.value && document.visibilityState === 'visible') {
    void boot()
    return
  }
  if (document.visibilityState !== 'visible' || stage.value !== 'work') return
  if (!online.value) connect()
  else { void probeConnection(); refresh() }
}
function networkChanged() {
  network.value = networkStatus()
  if (document.visibilityState !== 'visible' || choosing.value || network.value.type === 'offline') return
  if (stage.value === 'offline') void boot()
  else if (stage.value === 'work') {
    if (online.value) void probeConnection(4000)
    else connect()
  }
}
onMounted(() => {
  if (android) {
    window.__interAIBack = back
    window.__interAINetwork = networkChanged
    window.__interAINotifications = updatePermission
    window.__interAINotification = followNotification
    updatePermission()
    pendingLink = notificationTarget()
  }
  if (pendingLink) followNotification()
  else void boot()
  window.addEventListener('keydown', keys)
  window.addEventListener('online', resume)
  document.addEventListener('visibilitychange', resume)
})
onUnmounted(() => {
  if (android) delete window.__interAIBack
  delete window.__interAINetwork
  delete window.__interAINotifications
  delete window.__interAINotification
  clearTimeout(retry)
  window.removeEventListener('keydown', keys)
  window.removeEventListener('online', resume)
  document.removeEventListener('visibilitychange', resume)
})
</script>

<template>
  <Computers v-if="android && choosing" ref="picker" :pasted="pasted" @close="closeChooser" @change="change" />
  <Pair v-if="stage === 'pair'" :suggested="suggested" @paired="enter" @manage="choose" />
  <ConnectionStatus v-else-if="android && stage !== 'work'" :key="stage" :loading="stage === 'boot'"
    @trust="trust" @retry="boot" @manage="choose" />
  <div v-else-if="stage !== 'work'" class="boot">
    <img src="/mark.svg" width="48" alt="InterAI">
    <button v-if="stage === 'offline'" class="quiet" @click="boot"><RefreshCw :size="17" />重新连接电脑</button>
    <LoaderCircle v-else class="rotating" />
  </div>
  <div v-else class="shell" :class="{ drawer, collapsed }">
    <button v-if="drawer" class="shade" aria-label="收起侧栏" @click="drawer = false"></button>
    <aside>
      <div class="brand"><img src="/mark.svg" width="32" alt="">InterAI
        <button class="glyph desktop" aria-label="收起侧栏" @click="collapsed = true"><PanelLeftClose /></button>
        <button class="glyph phone" aria-label="关闭" @click="drawer = false"><X /></button>
      </div>
      <button class="primary new" data-testid="new" :disabled="!canCreate" @click="create()">
        <SquarePen :size="17" />新建会话
      </button>
      <label class="searchbar"><Search :size="16" />
        <input data-testid="search" v-model="query" placeholder="搜索项目或会话" aria-label="搜索会话">
        <button v-if="query" aria-label="清除搜索" @click="query = ''"><X :size="16" /></button>
      </label>
      <div class="section-title">{{ keyword ? '搜索结果' : '项目与会话' }}
        <span v-if="projects.length" class="sidebar-total">{{ groups.length }} 个项目</span>
        <button v-if="local" class="glyph" aria-label="设置共享目录" title="管理项目和共享范围"
          @click="drawer = false; managingProjects = true"><FolderCog /></button>
        <button class="glyph" aria-label="刷新会话" title="刷新已共享项目的会话" :disabled="!online" @click="refresh">
          <RefreshCw :class="{ rotating: loading.size || finding }" />
        </button>
      </div>
      <nav aria-label="项目与会话" :aria-busy="finding">
        <div v-for="p in groups" :key="p.id" class="group" :data-project-id="p.id">
          <div class="folder" :class="{ 'folder-current': projects.length > 1 && p.id === project?.id }">
            <button :aria-label="p.name" :title="p.name" :aria-expanded="!folded.has(p.id)"
              @click="folded.has(p.id) ? folded.delete(p.id) : folded.add(p.id)">
              <ChevronDown :size="14" :class="{ folded: folded.has(p.id) }" />
              <Folder :size="17" /><span class="ellipsis">{{ p.name }}</span>
              <small class="folder-count">{{ p.rows.length }}{{ paging.get(p.id) ? '+' : '' }}</small>
            </button>
            <button class="glyph" :aria-label="'在 ' + p.name + ' 中新建会话'" :disabled="busy || !online" @click="create(p.id)"><Plus /></button>
          </div>
          <template v-if="!folded.has(p.id)">
            <button v-for="t in p.rows" :key="t.id" class="thread" data-testid="thread"
              :class="{ selected: t.id === state.thread.id }" :title="t.title" :disabled="busy || !online"
              @click="drawer = false; open(t.id)">
              <MessageSquare v-if="t.status === 'idle'" :size="15" />
              <i v-else class="dot" :class="t.status" :aria-label="status[t.status]"></i>
              <span class="ellipsis">{{ t.title }}</span><small>{{ time(t.updatedAt) }}</small>
            </button>
            <p class="nav-note" v-if="!p.rows.length">{{ loading.has(p.id) ? '正在加载…' : '暂无会话' }}</p>
            <button class="nav-note" v-if="paging.get(p.id)" :disabled="loading.has(p.id)"
              @click="list(p.id, paging.get(p.id) || undefined)">加载更多</button>
          </template>
        </div>
        <p v-if="keyword && !groups.length" class="nav-empty" role="status">
          {{ finding ? '正在搜索…' : '没有匹配的项目或会话' }}
        </p>
      </nav>
      <div v-if="android" class="device-tools">
        <button v-if="canNotify" class="task-alerts" :aria-pressed="enabled" aria-label="任务完成通知"
          @click="android.setNotifications?.(!enabled)">
          <component :is="enabled ? Bell : BellOff" :size="17" />任务完成通知
          <span>{{ permission === 'blocked' ? '去设置' : enabled ? '已开启' : '开启' }}</span>
        </button>
        <small v-if="canNotify && enabled">提醒在应用内查看过的运行中任务，最长 2 小时。</small>
        <small v-if="expiry">{{ pairing.trusted ? '可信设备' : '临时配对' }} · {{ expiry }} 到期</small>
      </div>
      <footer class="host">
        <button v-if="android" class="choose-host" aria-label="切换电脑" @click="choose()">
          <span class="monitor"><Monitor :size="19" /><i :class="{ up: online }"></i></span>
          <span class="ellipsis"><b class="ellipsis">{{ host || computer?.name }}</b><small>{{ online ? '已连接 · 切换电脑' : '正在重连…' }}</small></span>
          <ChevronDown :size="14" />
        </button>
        <template v-else>
          <span class="monitor"><Monitor :size="19" /><i :class="{ up: online }"></i></span>
          <div><b class="ellipsis">{{ host || '本地电脑' }}</b><small>{{ online ? 'Codex 已连接' : '正在重连…' }}</small></div>
        </template>
        <button class="health-button" aria-label="连接状态" title="连接状态" @click="health = true; probeConnection()">
          <Activity :size="15" /><span>{{ latency && online ? latency + ' ms' : '状态' }}</span>
          <i v-if="updateAvailable" title="有新版本"></i>
        </button>
        <button class="glyph" v-if="local" aria-label="设备管理" @click="manage = true; drawer = false"><QrCode /></button>
        <button class="glyph" v-else aria-label="退出配对" title="退出配对" @click="logout"><LogOut /></button>
      </footer>
    </aside>
    <main class="workspace">
      <header class="topbar">
        <button class="glyph phone" data-testid="menu" aria-label="会话菜单" @click="drawer = true; refresh()"><Menu /></button>
        <button class="glyph desktop" v-if="collapsed" aria-label="展开侧栏" @click="collapsed = false"><PanelLeftOpen /></button>
        <span class="crumb desktop" :title="project?.name"><Folder :size="16" />
          <span class="ellipsis">{{ project?.name ?? 'InterAI' }}</span>
        </span><span class="slash desktop">/</span>
        <div class="current">
          <strong class="ellipsis">{{ project ? state.thread.title : '项目与会话' }}</strong>
          <small class="phone">
            <i class="dot" :class="{ up: online }"></i>
            <span class="ellipsis">{{ project?.name || 'InterAI' }}</span> ·
            {{ online ? state.thread.status === 'idle' ? '已连接' : status[state.thread.status] : '重连中' }}
          </small>
        </div>
        <span class="state-pill desktop" v-if="state.thread.status !== 'idle'">
          <i class="dot" :class="state.thread.status"></i>{{ status[state.thread.status] }}
        </span>
        <div class="top-actions">
          <button v-if="workspace" class="task-entry browse" aria-label="项目浏览" title="浏览项目文件和 Git 变更" @click="browse">
            <FolderOpen :size="19" /><span>文件与 Git</span>
          </button>
          <button v-if="taskCenter" class="task-entry" aria-label="任务中心" title="任务中心" @click="tasksOpen = true">
            <ListChecks :size="19" /><span>任务中心</span><i v-if="waiting" title="有待审批任务"></i>
          </button>
          <button v-if="android" class="glyph" aria-label="我的电脑" :disabled="busy" @click="choose()"><Monitor /></button>
          <button class="quiet connect" v-if="local" aria-label="管理项目" title="管理项目" @click="managingProjects = true">
            <FolderCog :size="17" /><span class="desktop">管理项目</span>
          </button>
          <button class="quiet connect" v-if="local" aria-label="连接手机" @click="manage = true">
            <QrCode :size="17" /><span class="desktop">连接手机</span>
          </button>
          <button class="glyph phone" aria-label="新建会话" @click="create()" :disabled="!canCreate"><SquarePen /></button>
        </div>
      </header>
      <div class="banner" :class="{ recovery: tailRecovery }" v-if="error || !online" role="status">
        <CircleAlert v-if="error" :size="16" /><Clock3 v-else :size="16" />
        <span>{{ error || connecting }}</span>
        <div v-if="tailRecovery" class="recovery-actions">
          <button @click="android?.openTailscale()">打开 Tailscale<ArrowUpRight :size="15" /></button>
          <button @click="connect()">立即重连</button>
        </div>
        <button v-else-if="!online" @click="connect()">重连</button>
        <button v-else aria-label="关闭提示" @click="error = ''"><X :size="16" /></button>
      </div>
      <Chat v-if="project" :key="state.thread.id || state.thread.projectId" :data="state" :online="online" :busy="busy"
        v-model:images="images" :image-enabled="imageEnabled"
        :loading-history="loadingHistory" v-model:draft="draft" @history="history" @send="send" @stop="stop" @decide="decide" />
      <section v-else-if="online" class="no-project">
        <span class="scan"><Folder :size="24" /></span>
        <h2>暂无共享项目</h2>
        <p>{{ local ? '选择要共享的项目，即可在电脑和手机上查看会话。' : '请在电脑工作台打开「管理项目」，选择要共享的项目。' }}</p>
        <button v-if="local" class="quiet" @click="managingProjects = true"><FolderCog :size="16" />选择共享项目</button>
      </section>
    </main>
    <Workspace v-if="browsing && workspace" ref="explorer" :projects="fileProjects"
      :current="project?.id || ''" :load="loadWorkspace" @close="browsing = false" />
    <TaskCenter v-if="tasksOpen" ref="tasksPanel" :online="online" :busy="busy" :projects="projects"
      :data="taskPage" :loading="loadingTasks" :error="taskError" @refresh="refreshTasks"
      @close="tasksOpen = false" @open="open" @stop="interruptTask" />
    <HealthPanel v-if="health" :online="online" :host="host" :server-version="serverVersion"
      :app-version="appVersion" :latest="latest" :latency="latency" :update="updateAvailable"
      @check="checkRelease" @close="health = false" />
    <ProjectPicker v-if="pickingProject" :projects="projects" :current="project?.id" :disabled="!canCreate"
      @close="pickingProject = false" @pick="create" />
    <ProjectAccess v-if="local && managingProjects" @saved="projectsSaved" @close="closeProjects" />
    <Devices v-if="local && manage" :projects="projects" @close="manage = false" />
  </div>
</template>
