// Only DSH's attachment service can resolve refs. Never interpret an ID as a
// file path or URL, or include names, IDs or offloaded images in the ACP data.
const formats = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const maxBytes = 12 * 1024 * 1024 // <= 16 MiB of base64, plus padding
const maxImages = 8
const maxPixels = 48_000_000

async function read(store, ref, signal) {
  signal?.throwIfAborted()
  if (!signal) return store.readImage(ref)
  // Handle cancellation even for stores which only inspect signal on entry.
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([cancelled.promise, store.readImage(ref, signal)])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function imageBlocks(ctx, messages, signal) {
  signal?.throwIfAborted()
  const refs = []
  let bytes = 0, pixels = 0
  // Check the entire request before allocating or reading the first image.
  for (const { content } of messages) {
    for (const block of content) {
      if (block.type !== 'image' || block.offloaded) continue
      const ref = block.attachment
      if (typeof ref?.attachmentId !== 'string' || !ref.attachmentId || !formats.has(ref.mediaType) ||
          ![ref.bytes, ref.width, ref.height].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw Error('Copilot ACP: 无效的 DSH 图片引用或不支持的图片格式')
      }
      bytes += ref.bytes
      pixels += ref.width * ref.height
      if (refs.length >= maxImages || bytes > maxBytes || pixels > maxPixels) {
        throw Error('Copilot ACP: 单次请求最多 8 张图片，合计 12 MiB、4800 万像素；请缩小图片或精简历史')
      }
      refs.push(ref)
    }
  }
  if (!refs.length) return []
  const store = ctx?.attachments
  if (typeof store?.readImage !== 'function') throw Error('Copilot ACP: DSH 附件服务不可用，无法读取图片')
  const output = []
  for (const ref of refs) {
    const stored = await read(store, ref, signal)
    signal?.throwIfAborted()
    const data = stored?.data
    if (!(data instanceof Uint8Array) || data.byteLength !== ref.bytes ||
        ['attachmentId', 'mediaType', 'width', 'height', 'bytes'].some(k => stored.ref?.[k] !== ref[k])) {
      throw Error('Copilot ACP: 读取的图片与 DSH 引用不一致，已停止发送')
    }
    output.push({ type: 'image', mimeType: ref.mediaType,
      data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64') })
  }
  return output
}
