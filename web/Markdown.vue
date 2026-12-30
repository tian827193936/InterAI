<script setup lang="ts">
import { computed } from 'vue'
import { renderMarkdown } from './chat-markdown.ts'

const props = defineProps<{ text: string }>()
const html = computed(() => renderMarkdown(props.text))

async function copyCode(event: MouseEvent) {
  const button = (event.target as Element).closest<HTMLButtonElement>('button[data-copy-code]')
  const code = button?.closest('.ia-code')?.querySelector('code')
  if (!button || !code) return

  try {
    await navigator.clipboard.writeText(code.textContent || '')
    button.textContent = '已复制'
  } catch {
    // Browsers on plain LAN HTTP may only support selecting the code manually.
    const selection = window.getSelection()
    if (!selection) return
    selection.selectAllChildren(code)
    button.textContent = '已选中，请手动复制'
    try {
      if (document.execCommand?.('copy')) {
        button.textContent = '已复制'
        selection.removeAllRanges()
      }
    } catch { /* Keep the code selected for manual copying. */ }
  }
  window.setTimeout(() => { button.textContent = '复制代码' }, 2000)
}
</script>

<template>
  <div class="ia-markdown" @click="copyCode" v-html="html"></div>
</template>
