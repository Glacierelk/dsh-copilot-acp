import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentStreamFromSubprocess } from './vendor/agent-stream.ts'
import { withAbort } from './vendor/abort.ts'

// One reader per process. RPC ids and ACP session ids are separate namespaces.
export class Transport {
  seq = 0
  pending = new Map()
  sessions = new Map()
  refs = 0
  constructor(owner, names) {
    this.owner = owner
    this.ready = this.start(names)
  }
  async start(names) {
    this.cwd = await mkdtemp(join(tmpdir(), 'dsh-copilot-cli-'))
    this.owner.shutdown.signal.throwIfAborted()
    if (this.closing || this.owner.blocked) throw Error('Copilot launch cancelled')
    const flags = names.length ? ['--allow-tool=dsh', '--available-tools', ...names.map(n => `dsh-${n}`)] : ['--available-tools=']
    this.handle = this.owner.runtime.spawn({
      argv: [this.owner.executable, '--acp', '--stdio', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions',
        '--no-ask-user', ...flags, '--deny-tool=shell', '--deny-tool=write', '--deny-tool=read'],
      cwd: this.cwd, graceMs: 1500, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 16384 } },
    })
    this.owner.counters.launches++
    const io = agentStreamFromSubprocess(this.handle)
    this.writer = io.writable.getWriter()
    this.pump(io.readable.getReader()).catch(e => this.fail(e))
    this.handle.done.then(() => this.fail(), () => this.fail())
    const init = await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} }, AbortSignal.timeout(this.owner.settings.startupSeconds * 1000))
    if (init.protocolVersion !== 1) throw Error('Unsupported ACP version')
    this.capabilities = init.agentCapabilities
    if (names.length && !this.capabilities?.mcpCapabilities?.http) throw Error('Copilot does not support HTTP MCP')
  }
  fail(error = Error('Copilot ACP connection closed')) {
    this.dead ??= error
    for (const p of this.pending.values()) p.reject(this.dead)
    this.pending.clear()
    for (const s of this.sessions.values()) s.wake.resolve()
  }
  async pump(reader) {
    for (;;) {
      const { value: frame, done } = await reader.read()
      if (done) return this.fail()
      const { method, id, params, error, result } = frame
      if (method && id != null) {
        await this.send(method === 'session/request_permission' ? { id, result: { outcome: { outcome: 'cancelled' } } }
          : { id, error: { code: -32601, message: 'Unsupported' } })
      } else if (method === 'session/update') {
        if (params?.update?.sessionUpdate === 'agent_message_chunk') this.sessions.get(params.sessionId)?.push(frame)
      } else if (!method) {
        const p = this.pending.get(id)
        this.pending.delete(id)
        if (error) p?.reject(Error(`Copilot ACP failed: ${error.code}`))
        else p?.resolve(result)
      }
    }
  }
  send(frame) { return this.writer.write({ jsonrpc: '2.0', ...frame }) }
  async rpc(method, params, signal) {
    if (this.dead) throw this.dead
    const id = ++this.seq, p = Promise.withResolvers()
    this.pending.set(id, p)
    try {
      this.send({ id, method, params }).catch(p.reject)
      return await withAbort(p.promise, signal, 'Copilot ACP timed out')
    } finally { this.pending.delete(id) }
  }
  async release(s) {
    if (s.id) this.sessions.delete(s.id)
    if (--this.refs === 0) {
      this.closing = true
      this.fail()
      await this.ready.catch(() => {})
      try {
        if (this.handle) {
          this.handle.terminate()
          if (!await this.handle.waitForExit(AbortSignal.timeout(8000))) throw Error('Copilot cleanup timed out')
        }
      } catch (e) { this.owner.blocked = true; throw e }
      finally {
        if (this.cwd) await rmdir(this.cwd).catch(() => {})
        this.owner.pool.delete(this.key)
      }
    } else if (!this.dead && s.id) {
      const signal = AbortSignal.timeout(3000), params = { sessionId: s.id }
      try {
        if (s.active) await withAbort(this.send({ method: 'session/cancel', params }), signal, 'cancel timeout')
        await this.rpc('session/close', params, signal)
      } catch { if (!this.closing) this.draining = true }
    } else if (!s.id) this.draining = true
  }
}
