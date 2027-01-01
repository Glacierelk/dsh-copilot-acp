import assert from 'node:assert/strict'
import test from 'node:test'
import { imageBlocks } from './images.mjs'

const image = (fields = {}) => ({ type: 'image', attachment: {
  attachmentId: 'test', mediaType: 'image/png', bytes: 3, width: 1, height: 1, ...fields,
} })
const messages = (...content) => [{ role: 'user', content }]
const host = readImage => ({ attachments: { readImage } })

test('only inline images, in transcript order, with exact buffer view and no metadata', async () => {
  const signal = new AbortController().signal
  const calls = []
  const ctx = host(async (ref, received) => {
    assert.equal(received, signal)
    calls.push(ref.attachmentId)
    return { ref, data: new Uint8Array([255, 1, 2, 3, 255]).subarray(1, 4) }
  })
  const blocks = await imageBlocks(ctx, [
    ...messages({ type: 'text', text: 'x' }, image(), { type: 'image', offloaded: true }),
    { role: 'tool', content: [image({ attachmentId: 'next', mediaType: 'image/jpeg' })] },
  ], signal)
  assert.deepEqual(calls, ['test', 'next'])
  assert.deepEqual(blocks, ['image/png', 'image/jpeg'].map(mimeType => ({ type: 'image', mimeType, data: 'AQID' })))
})

test('optional store for text and offloaded media only', async () => {
  assert.deepEqual(await imageBlocks({}, messages({ type: 'image', offloaded: true })), [])
  await assert.rejects(imageBlocks({}, messages(image())), /附件服务/)
})

test('metadata and aggregate budgets checked before any attachment I/O', async () => {
  const ctx = host(() => assert.fail('unexpected read'))
  for (const fields of [{ bytes: 0 }, { bytes: -1 }, { mediaType: 'image/svg+xml' }, { width: Infinity }]) {
    await assert.rejects(imageBlocks(ctx, messages(image(), image(fields))), /无效/)
  }
  for (const blocks of [Array(9).fill(image()), Array(2).fill(image({ bytes: 7 * 1024 * 1024 })),
    [image({ width: 8000, height: 8000 })]]) {
    await assert.rejects(imageBlocks(ctx, messages(...blocks)), /最多/)
  }
})

test('reject mismatched references, bytes and data types', async () => {
  for (const result of [{ data: 'abc' }, { data: Buffer.alloc(2) }, { ref: image({ attachmentId: 'other' }).attachment }]) {
    const ctx = host(async ref => ({ ref, data: Buffer.alloc(3), ...result }))
    await assert.rejects(imageBlocks(ctx, messages(image())), /不一致/)
  }
})

test('cancellation interrupts a stalled attachment store', async () => {
  const controller = new AbortController()
  const pending = imageBlocks(host(() => new Promise(() => {})), messages(image()), controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(imageBlocks({}, messages(), controller.signal), { name: 'AbortError' })
})
