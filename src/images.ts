// The picker, browser encoder and gateway share the same limits. Android mirrors them.
export const MAX_IMAGES = 4
export const MAX_IMAGE_EDGE = 2048
export const MAX_IMAGE_BYTES = 768 * 1024
export const JPEG_PREFIX = 'data:image/jpeg;base64,'
export const MAX_IMAGE_URL = JPEG_PREFIX.length + Math.ceil(MAX_IMAGE_BYTES / 3) * 4
export const MAX_MESSAGE_BYTES = MAX_IMAGES * MAX_IMAGE_URL + 256 * 1024

// Keep recent images in a bounded working set even when the user pages through a long chat.
export function limitPreviews<T extends { images?: string[]; text: string }>(items: T[]): T[] {
  let remaining = MAX_IMAGES * MAX_IMAGE_URL
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!item.images?.length) continue
    const size = item.images.reduce((n, url) => n + url.length, 0)
    if (size <= remaining) remaining -= size
    else {
      const { images, ...rest } = item
      items[i] = { ...rest, text: [rest.text, '[图片 × ' + images.length + ']'].filter(Boolean).join('\n') } as T
    }
  }
  return items
}
