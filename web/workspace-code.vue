<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { Check, Copy, WrapText } from 'lucide-vue-next'
import hljs from 'highlight.js/lib/core'
import './chat-markdown.ts' // Register the same language set used by chat.
import type { FileView, GitDiff } from '../src/workspace-types.ts'

const props = defineProps<{ data: FileView | GitDiff }>()
const code = ref<HTMLElement>()
const wrapped = ref(false)
const notice = ref('')
const limit = ref(500)
let timer: number
onBeforeUnmount(() => clearTimeout(timer))

const language = computed(() => {
  const ext = props.data.path.split('.').pop()?.toLowerCase() ?? ''
  const aliases: Record<string, string> = {
    vue: 'xml', html: 'xml', svg: 'xml', h: 'c', hpp: 'cpp', cc: 'cpp', mjs: 'javascript',
    cjs: 'javascript', js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
    sh: 'bash', ps1: 'powershell', py: 'python'
  }
  const name = Object.hasOwn(aliases, ext) ? aliases[ext] : ext
  return /^[a-z0-9]+$/.test(name) && hljs.getLanguage(name) ? name : ''
})
const source = computed(() => props.data.text.replace(/\r\n?/g, '\n'))
const lines = computed(() => {
  const rows = source.value.split('\n')
  if (rows.at(-1) === '') rows.pop()
  return rows
})
const highlighted = computed(() => {
  if (props.data.kind !== 'file' || !language.value || source.value.length > 32000 ||
      lines.value.some(line => line.length > 1500)) return
  // Highlight.js escapes source text. Balance its generated spans at line
  // boundaries so multi-line comments keep their style across numbered rows.
  const spans: string[] = []
  try {
    const html = hljs.highlight(source.value, { language: language.value, ignoreIllegals: true }).value
    return html.split('\n').map(line => {
      const start = spans.join('')
      for (const [tag] of line.matchAll(/<span [^>]*>|<\/span>/g)) {
        if (tag === '</span>') spans.pop()
        else spans.push(tag)
      }
      return start + line + '</span>'.repeat(spans.length)
    })
  } catch { return }
})
const visible = computed(() => {
  const diff = props.data.kind === 'diff'
  let before = 0, after = 0, inHunk = false, combined = false
  return lines.value.slice(0, limit.value).map((text, i) => {
    if (!diff) return { text, html: highlighted.value?.[i], number: String(i + 1), type: '' }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (hunk) {
      inHunk = true
      combined = false
      before = Number(hunk[1])
      after = Number(hunk[2])
      return { text, number: '', type: 'hunk' }
    }
    // A merge conflict has one prefix column per parent. Only the resulting
    // worktree has a single unambiguous line number.
    const merge = /^@@@ -\d+(?:,\d+)? -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@@/.exec(text)
    if (merge) {
      combined = true
      after = Number(merge[1])
      return { text, number: '', type: 'hunk' }
    }
    if (combined && /^[ +\-]{2}/.test(text)) {
      const prefix = text.slice(0, 2)
      if (prefix.includes('-')) return { text, number: '', type: 'deletion' }
      return { text, number: String(after++), type: prefix.includes('+') ? 'addition' : '' }
    }
    if (!inHunk) return { text, number: '', type: 'meta' }
    if (text.startsWith('+')) return { text, number: inHunk ? String(after++) : '', type: 'addition' }
    if (text.startsWith('-')) return { text, number: inHunk ? String(before++) : '', type: 'deletion' }
    if (inHunk && text.startsWith(' ')) {
      before++
      return { text, number: String(after++), type: '' }
    }
    return { text, number: '', type: 'meta' }
  })
})
async function copy() {
  const text = props.data.text
  try {
    await navigator.clipboard.writeText(text)
    notice.value = '已复制'
  } catch {
    // Use a temporary plain-text field to avoid copying line numbers.
    if (!code.value) return
    const field = document.createElement('textarea')
    field.readOnly = true
    field.value = text
    field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0'
    code.value.parentElement?.append(field)
    notice.value = '请长按手动复制'
    try {
      field.select()
      if (document.execCommand('copy')) notice.value = '已复制'
    } catch { /* Some webviews do not offer clipboard access. */ }
    finally { field.remove() }
  }
  if (!code.value) return
  clearTimeout(timer)
  timer = window.setTimeout(() => { notice.value = '' }, 2000)
}
</script>

<template>
  <div class="viewer">
    <div class="actions">
      <span class="ellipsis">{{ data.kind === 'diff' ? (data.staged ? '已暂存差异' : '工作区差异') : language || '文本' }}
        · {{ lines.length }} 行</span>
      <button aria-label="自动换行" :aria-pressed="wrapped" title="自动换行" @click="wrapped = !wrapped">
        <WrapText :size="16" /><span>换行</span>
      </button>
      <button :aria-label="data.kind === 'diff' ? '复制差异' : '复制代码'" :disabled="!data.text"
        title="复制已读取的内容" @click="copy">
        <component :is="notice === '已复制' ? Check : Copy" :size="15" /><span aria-live="polite">{{ notice || '复制' }}</span>
      </button>
    </div>
    <div v-if="data.truncated" class="warning" role="status">内容较长，预览和复制仅包含已读取的部分。</div>
    <div v-if="data.text" class="scroll" tabindex="0">
      <code ref="code" data-testid="workspace-code" :class="{ wrapped }">
        <span v-for="(line, i) in visible" :key="i" class="line" :class="line.type" :data-number="line.number">
          <span v-if="line.html != null" v-html="line.html"></span>
          <span v-else>{{ line.text }}</span>
        </span>
      </code>
      <button v-if="limit < lines.length" class="next" @click="limit += 500">继续显示 · 还有 {{ lines.length - limit }} 行</button>
    </div>
    <div v-else role="status" class="empty">{{ data.kind === 'diff' ? '当前没有可显示的差异' : '空文件' }}</div>
  </div>
</template>

<style scoped>
.viewer { flex: 1; min-height: 0; display: flex; flex-direction: column; border: 1px solid var(--line);
  border-radius: 12px; overflow: hidden; background: #fbfcff }
.actions { display: flex; flex: none; align-items: center; gap: 5px; min-height: 45px; padding: 3px 6px 3px 13px;
  border-bottom: 1px solid var(--line); background: var(--soft); color: #58647b; font-size: 12px }
.actions>span { margin-right: auto }
.actions button { flex: none; min-height: 36px; padding: 0 8px; gap: 5px; border-radius: 8px }
.actions [aria-pressed=true], .actions button:hover { color: var(--blue); background: #e4ebff }
.warning { background: #fff7e9; color: #85501a; font-size: 12px; padding: 7px 12px }
.empty { margin: auto; color: var(--muted); font-size: 13px }
.scroll { flex: 1; min-height: 0; overflow: auto; scrollbar-width: thin; overscroll-behavior: contain; padding: 8px 0 }
code { display: block; width: max-content; min-width: 100%; white-space: pre; tab-size: 4;
  font: 13px/1.7 ui-monospace, "Cascadia Mono", Consolas, monospace; color: #202c46 }
code.wrapped { width: 100%; white-space: pre-wrap; overflow-wrap: anywhere }
.line { display: flex; padding-right: 12px; min-height: 1.7em }
.line>span { min-width: 0 }
.line::before { content: attr(data-number); width: 5ch; text-align: right; flex: none; user-select: none;
  color: #79869d; padding: 0 9px 0 3px; border-right: 1px solid #e7ebf3; margin-right: 11px; background: inherit }
.line:hover { box-shadow: inset 0 0 0 200px #315bde06 }
.addition { color: #075b39; background: #dff8ea }
.deletion { color: #92243a; background: #ffe7ec }
.hunk { color: #2551a8; background: #e7efff }
.meta { color: #63718d }
.next { position: sticky; left: 0; margin: 10px auto 0; color: var(--blue); min-height: 40px; font-size: 13px }
:deep(.hljs-comment) { color: #66748e; font-style: italic }
:deep(.hljs-string), :deep(.hljs-regexp), :deep(.hljs-addition) { color: #11724c }
:deep(.hljs-number), :deep(.hljs-literal), :deep(.hljs-attr) { color: #9d460e }
:deep(.hljs-keyword), :deep(.hljs-name), :deep(.hljs-tag), :deep(.hljs-deletion) { color: #a02663 }
:deep(.hljs-type), :deep(.hljs-built_in), :deep(.hljs-title) { color: #3059cd }
@media (max-width: 480px) {
  .actions button { padding: 0 6px }
  code { font-size: 12px }
  .line::before { margin-right: 7px; padding-right: 5px }
}
</style>
