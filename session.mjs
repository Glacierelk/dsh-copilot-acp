import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { withAbort } from './vendor/abort.ts'
import { openBridge } from './bridge.mjs'

const fail = text => ({ isError: true, content: [{ type: 'text', text }] })
const wait = (p, signal) => withAbort(p, signal, 'Copilot ACP cancelled or timed out')

// One active ACP prompt at a time. A tools/call HTTP request stays parked while
// DSH runs its normal permission, execution, and audit loop, never in this process.
export class Session {
  constructor(owner, key) {
    this.owner = owner
    this.key = key
    this.frames = []
    this.abort = new AbortController()
    this.calls = []
    this.wake = Promise.withResolvers()
  }

  park(name, args) {
    if (!this.active || this.closing || this.calls.length >= 8) return fail('No active DSH tool slot')
    const response = Promise.withResolvers()
    this.calls.push({ name, args, id: randomUUID(), response })
    this.wake.resolve()
    return response.promise
  }

  async start(tools, signal) {
    this.cwd = await mkdtemp(join(tmpdir(), 'dsh-copilot-'))
    if (tools.length) this.bridge = await openBridge(tools, (name, args) => this.park(name, args))
    signal.throwIfAborted()
    const t = this.transport = this.owner.connect(this.bridge?.names ?? [])
    await wait(t.ready, signal)
    this.capabilities = t.capabilities
    const session = await t.rpc('session/new', { cwd: this.cwd, mcpServers: this.bridge ? [this.bridge.server] : [] }, signal)
    if (!session.sessionId || t.sessions.has(session.sessionId)) throw Error('Invalid ACP session')
    this.id = session.sessionId
    t.sessions.set(this.id, this)
  }
  push(frame) {
    if (!this.active || this.closing) return
    this.buffered += frame.params?.update?.content?.text?.length ?? 0
    if (this.frames.length >= 16384 || this.buffered > 2000000) this.error = Error('Copilot response too large')
    else this.frames.push(frame)
    this.wake.resolve()
  }
  async next(signal) {
    for (;;) {
      signal.throwIfAborted()
      if (this.error || this.transport.dead) throw this.error || this.transport.dead
      if (this.calls.length) return null
      if (this.frames.length) return this.frames.shift()
      this.wake = Promise.withResolvers()
      await wait(this.wake.promise, signal)
    }
  }

  async *round(prompt, images, result, signal) {
    if (images.length && !this.capabilities?.promptCapabilities?.image) throw Error('Copilot CLI 未声明图片能力')
    if (result) {
      const call = this.calls.shift()
      if (!call || call.id !== result.toolCallId) throw Error('Unmatched DSH tool result')
      this.wake = Promise.withResolvers()
      const content = result.content.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }))
      content.push(...images)
      if (!content.length) content.push({ type: 'text', text: '(empty result)' })
      call.response.resolve({ content, isError: !!result.isError })
    } else {
      this.active = true
      this.buffered = 0
      this.transport.rpc('session/prompt', { sessionId: this.id,
        prompt: [{ type: 'text', text: prompt }, ...images] }, this.abort.signal)
        .then(result => this.push({ result }), error => { this.error = error; this.wake.resolve() })
    }
    let text = ''
    for (;;) {
      const frame = await this.next(signal)
      if (!frame) {
        const { id, name, args } = this.calls[0]
        const raw = JSON.stringify(args), index = text ? 1 : 0
        if (text) yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta: raw }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } }
        return 'tool-calls'
      }
      if (frame.method === 'session/update' && frame.params?.sessionId === this.id) {
        const u = frame.params.update
        if (u?.sessionUpdate !== 'agent_message_chunk' || u.content?.type !== 'text' || !u.content.text) continue
        if (!text) yield { type: 'block-start', index: 0, blockType: 'text' }
        text += u.content.text
        if (text.length > 2_000_000) throw Error('Copilot response too large')
        yield { type: 'text-delta', index: 0, text: u.content.text }
      } else if (!frame.method) {
        this.active = false
        if (frame.result?.stopReason !== 'end_turn' || !text.trim()) throw Error(`Incomplete Copilot reply: ${frame.result?.stopReason}`)
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        return 'stop'
      }
    }
  }

  close() {
    return this.closing ??= this.cleanup()
  }
  async cleanup() {
    clearTimeout(this.idle)
    this.abort.abort()
    for (const call of this.calls.splice(0)) call.response.resolve(fail('DSH session closed'))
    try {
      await this.transport?.release(this)
    } finally {
      await this.bridge?.close()
      if (this.cwd) await rmdir(this.cwd).catch(() => {})
    }
  }
}
