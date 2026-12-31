import { computed, onBeforeUnmount, ref } from 'vue'
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from '../src/images.ts'
import { android } from './android.ts'

const unreadable = '无法读取图片，请换一张或先转为 JPG、PNG 格式。'
const limit = `每次最多添加 ${MAX_IMAGES} 张图片。`
let sequence = 0

function dataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error(unreadable))
    reader.readAsDataURL(blob)
  })
}

// Re-encode locally so the original file, its name and its metadata stay on the device.
async function compress(file: File) {
  if (file.size > 20 * 1024 * 1024) throw new Error('原图不能超过 20 MB。')
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml') throw new Error(unreadable)
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const canvas = document.createElement('canvas')
  try {
    const longest = Math.max(bitmap.width, bitmap.height)
    if (longest > 32768 || bitmap.width * bitmap.height > 80_000_000) throw new Error('原图分辨率过高，请先缩小图片。')
    const context = canvas.getContext('2d')
    if (!context) throw new Error(unreadable)
    for (let edge = MAX_IMAGE_EDGE; edge >= 640; edge *= .75) {
      const scale = Math.min(1, edge / longest)
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.imageSmoothingQuality = 'high'
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      for (const quality of [.9, .8, .68]) {
        const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
        if (!jpeg) throw new Error(unreadable)
        if (jpeg.size <= MAX_IMAGE_BYTES) return dataUrl(jpeg)
      }
    }
    throw new Error('图片压缩后仍然过大，请先缩小图片。')
  } finally {
    bitmap.close()
    canvas.width = canvas.height = 0
  }
}

export function useImageInput(
  props: { images: string[]; imageEnabled: boolean; busy: boolean },
  update: (images: string[]) => void
) {
  const fileInput = ref<HTMLInputElement>()
  const imageError = ref('')
  const pending = ref(0)
  const available = computed(() => props.imageEnabled && (!android || !!android.pickImages))
  const remaining = computed(() => MAX_IMAGES - props.images.length)
  const canPick = computed(() => available.value && !props.busy && !pending.value && remaining.value > 0)

  function cancel() {
    if (window.__interAIImages === finish) delete window.__interAIImages
    pending.value = 0
  }
  // Chat is keyed by conversation. Ignore late results after cancellation or navigation.
  onBeforeUnmount(cancel)
  function finish(id: number, images: string[], error: string) {
    if (!id || id !== pending.value) return
    cancel()
    imageError.value = error || (images.length > remaining.value ? limit : '')
    if (images.length) update([...props.images, ...images.slice(0, remaining.value)])
  }
  function pick() {
    if (!canPick.value) return
    imageError.value = ''
    if (!android?.pickImages) return fileInput.value?.click()
    pending.value = ++sequence
    window.__interAIImages = finish
    try { android.pickImages(pending.value, remaining.value) }
    catch { finish(pending.value, [], '无法打开相册，请重新打开应用。') }
  }
  async function add(files: File[]) {
    if (!remaining.value) imageError.value = limit
    if (!files.length || !canPick.value) return
    const id = pending.value = ++sequence
    imageError.value = ''
    const images: string[] = []
    let error = files.length > remaining.value ? limit : ''
    for (const file of files.slice(0, remaining.value)) {
      if (id !== pending.value) return
      try { images.push(await compress(file)) }
      catch (err) { error = err instanceof Error && !(err instanceof DOMException) ? err.message : unreadable }
    }
    finish(id, images, error)
  }
  function selected() {
    const input = fileInput.value
    if (!input?.files) return
    const files = Array.from(input.files)
    input.value = ''
    void add(files)
  }
  function paste(event: ClipboardEvent) {
    if (!available.value || props.busy) return
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    void add(files)
  }
  function remove(index: number) {
    imageError.value = ''
    update(props.images.filter((_, i) => i !== index))
  }
  return { fileInput, imageError, pending, available, canPick, cancel, pick, selected, paste, remove }
}
