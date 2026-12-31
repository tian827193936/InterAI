<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ArrowDown, ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronUp, CircleAlert,
  FileCode2, FolderTree, ImagePlus, ListChecks, LoaderCircle, ScanSearch, ShieldCheck, Square,
  SquareTerminal, Terminal, Wrench, X
} from 'lucide-vue-next'
import type { Snapshot } from '../src/protocol.ts'
import { MAX_IMAGES } from '../src/images.ts'
import { useImageInput } from './image-input.ts'
import Markdown from './Markdown.vue'
import './chat.css'

const props = defineProps<{
  data: Snapshot
  online: boolean
  busy: boolean
  loadingHistory: boolean
  draft: string
  images: string[]
  imageEnabled: boolean
}>()
const emit = defineEmits<{
  send: [text: string]
  stop: []
  decide: [approvalId: string, allow: boolean]
  history: []
  'update:draft': [value: string]
  'update:images': [value: string[]]
}>()

const suggestions = [
  { label: '熟悉项目', hint: '梳理目录与代码入口', icon: FolderTree,
    prompt: '请梳理当前项目的目录结构、主要模块和启动方式，告诉我从哪些文件开始阅读。' },
  { label: '审查改动', hint: '查找潜在问题与风险', icon: ScanSearch,
    prompt: '请检查当前项目中尚未提交的改动，按风险高低列出问题、相关文件和修复建议。先不要修改代码。' },
  { label: '规划测试', hint: '找出缺失的测试用例', icon: ListChecks,
    prompt: '请检查当前项目的测试覆盖情况，列出最值得补充的三个测试用例，并说明原因。' }
]
const traces = { command: SquareTerminal, file: FileCode2, tool: Wrench }
const traceStatus = { running: '执行中', done: '完成', error: '失败', stopped: '已中断' }
const timeline = ref<HTMLDivElement>()
const content = ref<HTMLDivElement>()
const editor = ref<HTMLTextAreaElement>()
const preview = ref<HTMLDialogElement>()
const previewImage = ref('')
const { fileInput, imageError, pending, available, canPick, cancel, pick, selected, paste, remove }
  = useImageInput(props, value => emit('update:images', value))
const pinned = ref(true)
const active = computed(() => !!props.data.turnId || ['active', 'approval'].includes(props.data.thread.status))
const empty = computed(() => !active.value && !props.data.items.length && !props.data.approvals.length)
const enabled = computed(() => props.online && !props.busy)
const canSend = computed(() => enabled.value && !pending.value && !props.data.approvals.length &&
  (props.images.length ? props.imageEnabled : !!props.draft.trim()))

function showImage(image: string) {
  previewImage.value = image
  preview.value?.showModal()
}

function toBottom() {
  pinned.value = true
  if (timeline.value) timeline.value.scrollTop = timeline.value.scrollHeight
}

function measureScroll() {
  const el = timeline.value
  if (el) pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight < 56
}

function resizeEditor() {
  const el = editor.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

// Preserve the reader's anchor on prepend, including the last page when the history control disappears.
watch(() => props.data.items[0]?.id, async (_, previous) => {
  const el = timeline.value
  if (!el || !previous || !props.data.items.some(item => item.id === previous)) return
  const before = el.scrollHeight
  const top = el.scrollTop
  await nextTick()
  el.scrollTop = top + el.scrollHeight - before
  measureScroll()
})
watch(() => props.data.thread.id, toBottom, { flush: 'post' })
watch(() => props.draft, resizeEditor, { flush: 'post' })
let observer: ResizeObserver | undefined
onMounted(() => {
  resizeEditor()
  toBottom()
  observer = new ResizeObserver(() => { if (pinned.value) toBottom() })
  if (timeline.value) observer.observe(timeline.value)
  if (content.value) observer.observe(content.value)
})
onBeforeUnmount(() => observer?.disconnect())

function fill(prompt: string) {
  emit('update:draft', props.draft ? props.draft + '\n' + prompt : prompt)
  editor.value?.focus()
}

function submit() {
  if (!canSend.value) return
  imageError.value = ''
  toBottom()
  emit('send', props.draft.trim())
}

function onKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return
  if (matchMedia('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  submit()
}
</script>

<template>
  <section class="chat ia-chat" aria-label="Codex 对话">
    <div class="ia-scroll-frame">
      <div ref="timeline" class="ia-scroll" @scroll.passive="measureScroll">
        <div ref="content" class="ia-content" :class="{ 'ia-centered': empty }">
          <button v-if="data.cursor" type="button" class="ia-history"
            :disabled="loadingHistory || !online" @click="emit('history')">
            <LoaderCircle v-if="loadingHistory" class="ia-spin" :size="15" />
            <ChevronUp v-else :size="15" />
            {{ loadingHistory ? '正在加载' : '查看更早的消息' }}
          </button>
          <div v-if="empty" class="ia-welcome">
            <span class="ia-mark"><Terminal :size="31" :stroke-width="2.35" /></span>
            <h2>想让 Codex 做什么？</h2>
            <div class="ia-ideas">
              <button v-for="item in suggestions" :key="item.label" type="button"
                :disabled="busy" class="ia-idea" @click="fill(item.prompt)">
                <span class="ia-idea-icon"><component :is="item.icon" :size="19" /></span>
                <span><strong>{{ item.label }}</strong><small>{{ item.hint }}</small></span>
                <ArrowUpRight class="ia-arrow" :size="17" />
              </button>
            </div>
          </div>
          <template v-for="item in data.items" :key="item.id">
            <div v-if="item.role === 'user'" class="ia-user">
              <div v-if="item.images?.length" class="ia-sent-images">
                <button v-for="(image, i) in item.images" :key="i" type="button" class="ia-thumb"
                  :aria-label="'预览图片 ' + (i + 1)" @click="showImage(image)">
                  <img :src="image" alt="" loading="lazy">
                </button>
              </div>
              <span v-if="item.text">{{ item.text }}</span>
            </div>
            <article v-else-if="item.role === 'assistant'" class="ia-reply">
              <header><span><Terminal :size="16" :stroke-width="2.5" /></span>Codex</header>
              <Markdown :text="item.text" />
            </article>
            <div v-else-if="item.role === 'notice'" class="ia-notice" :class="{ 'ia-error': item.status === 'error' }">
              <CircleAlert :size="15" />{{ item.text }}
            </div>
            <details v-else class="ia-trace" :class="{ 'ia-error': item.status === 'error' }">
              <summary>
                <component :is="traces[item.role]" :size="16" />
                <span class="ia-summary">{{ item.text }}</span>
                <span v-if="item.status" class="ia-exec-status">
                  <LoaderCircle v-if="item.status === 'running'" class="ia-spin" :size="14" />
                  <Check v-else-if="item.status === 'done'" :size="14" />
                  {{ traceStatus[item.status] }}
                </span>
                <ChevronDown :size="15" class="ia-caret" />
              </summary>
              <pre>{{ item.detail || item.text }}</pre>
            </details>
          </template>
          <div v-if="active && !data.approvals.length" role="status" class="ia-working">
            <span v-if="online" class="ia-dots"><i></i><i></i><i></i></span>
            {{ !online ? '等待重新连接' : data.thread.status === 'approval' ? '等待电脑端确认' : 'Codex 正在执行' }}
          </div>
        </div>
      </div>
      <button v-if="!pinned && !empty" type="button" aria-label="回到最新消息" class="ia-jump" @click="toBottom">
        <ArrowDown :size="18" />
      </button>
    </div>
    <div class="ia-dock">
      <div v-if="data.approvals.length" class="ia-approvals">
        <article v-for="approval in data.approvals" :key="approval.id" class="ia-approval">
          <h3><ShieldCheck :size="18" />{{ approval.title }}</h3>
          <pre>{{ approval.detail }}</pre>
          <footer>
            <button type="button" :disabled="!enabled" @click="emit('decide', approval.id, false)">
              <X :size="15" />拒绝
            </button>
            <button v-if="approval.canAccept" type="button" :disabled="!enabled" class="ia-allow"
              @click="emit('decide', approval.id, true)"><Check :size="15" />允许一次</button>
          </footer>
        </article>
      </div>
      <form class="ia-composer" @submit.prevent="submit">
        <div v-if="images.length" class="ia-draft-images">
          <div v-for="(image, i) in images" :key="i" class="ia-attachment">
            <button type="button" class="ia-thumb" :aria-label="'预览图片 ' + (i + 1)" @click="showImage(image)">
              <img :src="image" alt="">
            </button>
            <button type="button" class="ia-remove" :aria-label="'移除图片 ' + (i + 1)"
              :disabled="busy || !!pending" @click="remove(i)"><X :size="14" /></button>
          </div>
        </div>
        <div v-if="pending" class="ia-image-status" role="status">
          <LoaderCircle class="ia-spin" :size="15" />正在处理图片…
          <button type="button" @click="cancel">取消</button>
        </div>
        <div v-else-if="images.length && online && !imageEnabled" class="ia-image-status" role="alert">
          请升级电脑端 InterAI，或移除图片后发送文字。
        </div>
        <div v-else-if="imageError" class="ia-image-status" role="alert">
          {{ imageError }}<button type="button" aria-label="关闭图片提示" @click="imageError = ''"><X :size="16" /></button>
        </div>
        <textarea ref="editor" aria-label="向 Codex 发送消息" :value="draft" :readonly="busy" rows="1"
          :placeholder="data.approvals.length ? '请先处理审批请求' : images.length ? '添加图片说明（可选）' : active ? '追加指令…' : '给 Codex 发消息…'"
          @paste="paste"
          @input="emit('update:draft', ($event.target as HTMLTextAreaElement).value)" @keydown="onKey"></textarea>
        <div class="ia-actions">
          <template v-if="available">
            <input ref="fileInput" type="file" accept="image/*" multiple hidden @change="selected">
            <button type="button" class="ia-add-image" aria-label="添加图片" :title="`添加图片（最多 ${MAX_IMAGES} 张）`"
              :disabled="!canPick" @click="pick"><ImagePlus :size="21" /></button>
          </template>
          <span class="ia-model"><SquareTerminal :size="16" /><span>{{ data.model || 'Codex' }}</span></span>
          <button v-if="data.turnId" type="button" class="ia-stop"
            :disabled="!enabled" @click="emit('stop')"><Square :size="11" fill="currentColor" />中断</button>
          <button class="ia-send" type="submit" :disabled="!canSend" :aria-label="active ? '追加指令' : '发送消息'">
            <LoaderCircle v-if="busy" :size="18" class="ia-spin" />
            <ArrowUp v-else :size="20" :stroke-width="2.4" />
          </button>
        </div>
      </form>
    </div>
    <dialog ref="preview" class="ia-preview" aria-label="图片预览" @click.self="preview?.close()" @close="previewImage = ''">
      <button type="button" aria-label="关闭图片预览" @click="preview?.close()"><X :size="22" /></button>
      <img v-if="previewImage" :src="previewImage" alt="图片预览">
    </dialog>
  </section>
</template>
