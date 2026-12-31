import { JPEG_PREFIX, MAX_IMAGE_EDGE, MAX_IMAGE_URL, MAX_IMAGES } from './images.ts'

// Only accept inline JPEGs. Neither paths nor URLs supplied by the client are opened.
export function isImage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_IMAGE_URL || !value.startsWith(JPEG_PREFIX)) return false
  const raw = value.slice(JPEG_PREFIX.length)
  if (raw.length % 4 || !raw.startsWith('/9j/')) return false
  const data = Buffer.from(raw, 'base64')
  if (data.toString('base64') !== raw || data.length < 24 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false
  let frame = false
  // Inspect marker lengths and dimensions without decompressing any user-provided pixels.
  for (let offset = 2; offset + 4 < data.length;) {
    if (data[offset++] !== 0xff) return false
    while (data[offset] === 0xff) offset++
    if (offset + 3 > data.length) return false
    const marker = data[offset++]
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length - 2) return false
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || length < 11 || data[offset + 2] !== 8) return false
      const h = data.readUInt16BE(offset + 3)
      const w = data.readUInt16BE(offset + 5)
      if (!w || !h || w > MAX_IMAGE_EDGE || h > MAX_IMAGE_EDGE) return false
      frame = true
    }
    if (marker === 0xda) return frame && length >= 8 && offset + length < data.length - 2
    offset += length
  }
  return false
}

export function validImages(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_IMAGES && value.every(isImage)
}
