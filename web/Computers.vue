<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Monitor, Pencil, Plus, Trash2, Wifi, X } from 'lucide-vue-next'
import { computer, computers, forget, isTail, parseAddress, saveComputer, type Computer } from './android.ts'

const props = defineProps<{ pasted: string }>()
const emit = defineEmits<{ close: []; change: [code: string] }>()
const dialog = ref<HTMLDialogElement>()
const page = ref<'list' | 'edit' | 'remove'>('list')
const previous = ref<Computer>()
const name = ref('')
const address = ref('')
const error = ref('')
const busy = ref(false)
function back() {
  if (busy.value) return
  error.value = ''
  if (page.value === 'list' || (!computers.value.length && page.value === 'edit')) emit('close')
  else page.value = 'list'
}
defineExpose({ back })
function edit(item?: Computer) {
  page.value = 'edit'
  previous.value = item
  name.value = item?.name ?? ''
  address.value = item?.url ?? ''
  error.value = ''
}
function select(item: Computer, code = '') {
  const changed = computer.value?.url !== item.url
  saveComputer(item)
  if (changed || code) emit('change', code)
  else emit('close')
}
async function submit() {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    const old = previous.value
    if (page.value === 'remove' && old) {
      const selected = computer.value?.url === old.url
      await forget(old)
      if (selected) emit('change', '')
      else page.value = 'list'
      return
    }
    const parsed = parseAddress(address.value)
    if (!parsed) {
      error.value = '请填写完整的局域网或 Tailscale 地址和端口。'
      return
    }
    const { url, code } = parsed
    const saved = computers.value.find(c => c.url === url)
    if (old && saved && saved.url !== old.url) {
      error.value = '这个地址已保存，请返回列表选择。'
      return
    }
    if (old && old.url !== url) await forget(old)
    select({
      name: name.value.trim() || saved?.name || (isTail(url) ? '远程电脑' : '局域网电脑'),
      url, fingerprint: saved?.fingerprint || ''
    }, code)
  } catch { error.value = '保存设备设置失败，请重试。' }
  finally { busy.value = false }
}
onMounted(() => {
  if (props.pasted || !computers.value.length) {
    edit()
    address.value = props.pasted
  }
  dialog.value?.showModal()
})
</script>

<template>
  <dialog class="devices computers" ref="dialog" @cancel.prevent="back" @click.self="back">
    <div class="device-card">
      <header class="dialog-title">
        <span v-if="page === 'list'" class="scan"><Monitor :size="20" /></span>
        <button v-else class="glyph" aria-label="返回" @click="back"><ChevronLeft /></button>
        <h2>{{ page === 'list' ? '我的电脑' : page === 'remove' ? '移除电脑' : previous ? '编辑电脑' : '添加电脑' }}</h2>
        <button class="glyph" aria-label="关闭" :disabled="busy" @click="emit('close')"><X /></button>
      </header>
      <template v-if="page === 'list'">
        <p class="description">打开应用时会连接上次选择的地址。每个地址单独配对。</p>
        <div class="pc-row" v-for="item in computers" :key="item.url" :class="{ picked: item.url === computer?.url }">
          <button class="pc-select" @click="select(item)">
            <component :is="isTail(item.url) ? Monitor : Wifi" :size="19" />
            <span><b>{{ item.name }}</b><small>{{ isTail(item.url) ? 'Tailscale' : '局域网' }} · {{ item.url.slice(8) }}</small></span>
            <Check v-if="item.url === computer?.url" :size="17" aria-label="已选择" />
            <ChevronRight v-else :size="16" />
          </button>
          <button class="glyph" :aria-label="'编辑 ' + item.name" @click="edit(item)"><Pencil /></button>
        </div>
        <button class="quiet add-pc" @click="edit()"><Plus :size="17" />添加电脑</button>
      </template>
      <form v-else @submit.prevent="submit">
        <template v-if="page === 'remove'">
          <p class="description">从这台手机移除「{{ previous?.name }}」和本地配对信息？可以在电脑的「连接手机」中撤销该设备的权限。</p>
          <button class="primary destructive" :disabled="busy">确认移除</button>
        </template>
        <template v-else>
          <p class="description">电脑工作台 → 连接手机 → 生成配对码，复制左侧二维码中的链接或下方访问地址。</p>
          <label>电脑名称 <small>选填</small><input v-model="name" placeholder="例如 办公电脑" maxlength="32"></label>
          <label>访问地址
            <input v-model="address" type="text" autocomplete="off" inputmode="url" autocapitalize="none" spellcheck="false"
              placeholder="粘贴配对链接或 HTTPS 地址">
          </label>
          <small v-if="previous && previous.url !== parseAddress(address)?.url" class="address-note">
            修改地址会移除原地址的配对信息。
          </small>
          <button class="primary" :disabled="busy || !address.trim()">
            <LoaderCircle v-if="busy" class="rotating" :size="16" />保存并连接
          </button>
          <button v-if="previous" class="disable" type="button" :disabled="busy" @click="page = 'remove'; error = ''">
            <Trash2 :size="15" />移除这台电脑
          </button>
        </template>
        <div v-if="error" role="alert">{{ error }}</div>
      </form>
    </div>
  </dialog>
</template>

<style scoped>
.computers { max-height: 92dvh; overscroll-behavior: contain }
.dialog-title button:first-child { margin: 0 0 0 -10px }
.pc-row { display: flex; align-items: center; margin: 12px 0; border: 1px solid var(--line); border-radius: 14px; padding-right: 5px }
.pc-row.picked { color: var(--blue); border-color: #c4d4fe; background: #f1f5ff }
.pc-select { flex: 1; min-width: 0; text-align: left; padding: 15px 9px 15px 13px; gap: 11px }
.pc-select span { flex: 1; min-width: 0; overflow-wrap: anywhere }
.pc-select small, .address-note { display: block; font-size: 12px; color: var(--muted); margin-top: 4px }
.pc-row .glyph { height: 42px; width: 40px }
.pc-row .glyph svg { width: 16px; height: 16px }
.add-pc { color: var(--blue); width: 100%; height: 45px; margin-top: 17px; border-style: dashed }
label { display: block; font-weight: 550; font-size: 13px; margin-top: 15px }
input { width: 100%; display: block; margin-top: 7px; border: 1px solid var(--line); border-radius: 10px; background: var(--soft);
  padding: 12px; font-size: 16px; font-weight: 400; outline-color: var(--blue) }
label small { color: var(--muted); font-weight: 400 }
.primary { margin-top: 22px; height: 45px }
.destructive { background: #be3a40 }
</style>
