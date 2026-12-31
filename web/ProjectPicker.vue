<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ChevronRight, Folder, Search, X } from 'lucide-vue-next'
import type { Project } from '../src/protocol.ts'

const props = defineProps<{ projects: Project[]; current?: string; disabled: boolean }>()
defineEmits<{ pick: [id: string]; close: [] }>()
const dialog = ref<HTMLDialogElement>()
const query = ref('')
const options = computed(() => props.projects.filter(p => p.name.toLowerCase().includes(query.value.trim().toLowerCase())))
onMounted(() => dialog.value?.showModal())
</script>

<template>
  <dialog ref="dialog" class="project-picker" aria-label="选择项目"
    @cancel.prevent="$emit('close')" @click.self="$emit('close')">
    <div class="project-card">
      <div class="dialog-title">
        <h2>选择项目</h2>
        <button class="glyph" aria-label="关闭" @click="$emit('close')"><X /></button>
      </div>
      <p>发送第一条消息后，会在所选项目中新建会话。</p>
      <label v-if="projects.length > 8 || query" class="searchbar">
        <Search :size="16" />
        <input v-model="query" aria-label="搜索项目" placeholder="搜索项目">
        <button v-if="query" aria-label="清除项目搜索" @click="query = ''"><X :size="16" /></button>
      </label>
      <div class="options">
        <button v-for="p in options" :key="p.id" :aria-label="p.name" data-testid="project-option"
          :disabled="disabled" :class="{ current: p.id === current }" @click="$emit('pick', p.id)">
          <Folder :size="18" />
          <span>{{ p.name }}</span>
          <small v-if="p.id === current">当前项目</small>
          <ChevronRight :size="16" />
        </button>
        <p v-if="!options.length" role="status">没有匹配的项目</p>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.project-picker {
  color: var(--ink); padding: 0; border: 0; border-radius: 20px; max-width: 94vw;
  width: 410px; box-shadow: 0 18px 100px #101e4338;
}
.project-picker::backdrop { background: #12204261; backdrop-filter: blur(3px) }
.project-card { display: flex; flex-direction: column; max-height: 85dvh; padding: 20px }
p { color: var(--muted); margin: 6px 0 16px; font-size: 13px; line-height: 1.7 }
.searchbar { flex-shrink: 0; margin-bottom: 12px }
.options { overflow: auto; overscroll-behavior: contain; min-height: 0; margin: 0 -5px; padding: 2px }
.options button {
  width: 100%; min-height: 48px; padding: 10px 12px; border-radius: 10px; text-align: left;
  font-weight: 550; gap: 10px;
}
.options button:focus-visible { outline-offset: -2px }
.options svg, small { color: var(--muted) }
.options span { overflow-wrap: anywhere; flex: 1 }
.options small { font-size: 12px; font-weight: 400 }
.options button:hover, .options .current { color: var(--blue); background: #edf2ff }
.options button:hover svg, .options .current :is(svg, small) { color: inherit }
.options p { text-align: center }
</style>
