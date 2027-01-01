import { Transport } from './transport.mjs'
import { diagnose, rssMB } from './diagnostics.mjs'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

const schema = z.strictObject({
  maxConcurrent: z.int().min(1).max(8), maxSessions: z.int().min(1).max(16),
  idleSeconds: z.int().min(10).max(3600), timeoutSeconds: z.int().min(30).max(3600),
  startupSeconds: z.int().min(5).max(120), tools: z.boolean(), images: z.boolean(), debug: z.boolean(), cli: z.enum(['path','brew']),
})
const domain = defineDomain({ name: 'copilot_acp', version: 1, tables: { prefs: domainTable(schema) } })
export class Runtime {
  shutdown = new AbortController()
  pool = new Map()
  slots = new Map()
  busy = new Set()
  queue = []
  blocked = false
  counters = { launches: 0, reuses: 0, failures: 0, restores: 0 }
  settings = { maxConcurrent: 4, maxSessions: 8, idleSeconds: 300, timeoutSeconds: 600, startupSeconds: 30, tools: true, images: true, debug: false, cli: 'path' }
  constructor(runtime) { this.runtime = runtime }
  get executable() { return this.settings.cli === 'brew' ? '/home/linuxbrew/.linuxbrew/bin/copilot' : 'copilot' }
  connect(names) {
    if (this.blocked) throw Error('Copilot cleanup unconfirmed')
    const group = JSON.stringify(names.toSorted())
    let t = Array.from(this.pool.values()).find(t => t.group === group && !t.dead && !t.closing && !t.draining)
    if (!t) {
      t = new Transport(this, names)
      t.group = group
      this.pool.set(t.key = Symbol(), t)
    }
    t.refs++
    return t
  }
  acquire(id, signal) {
    signal.throwIfAborted()
    if (this.maintenance) throw Error('Copilot 正在重启')
    const resume = this.slots.get(id)?.calls.length
    if (this.queue.length >= 32 && !resume) throw Error('Copilot queue full')
    if (this.queue.length >= 48) throw Error('Copilot queue full')
    const p = { ...Promise.withResolvers(), id }
    const cancel = () => { this.queue = this.queue.filter(q => q !== p); p.reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true })
    if (resume) this.queue.unshift(p)
    else this.queue.push(p)
    this.drain()
    return p.promise.finally(() => signal.removeEventListener('abort', cancel))
  }
  drain() {
    if (this.blocked) {
      for (const q of this.queue.splice(0)) q.reject(Error('Copilot cleanup unconfirmed'))
      return
    }
    while (this.queue.length && this.busy.size < this.settings.maxConcurrent) {
      const full = this.slots.size >= this.settings.maxSessions
      const victim = full && Array.from(this.slots).find(([id, s]) => s && !this.busy.has(id) && !s.calls.length)
      const i = this.queue.findIndex(q => !this.busy.has(q.id) && (!full || this.slots.has(q.id) || victim))
      if (i < 0) return
      const [q] = this.queue.splice(i, 1)
      const old = this.slots.get(q.id)
      clearTimeout(old?.idle)
      let retired
      if (!old && victim) { this.slots.delete(victim[0]); retired = victim[1] }
      this.busy.add(q.id)
      this.slots.set(q.id, old)
      q.resolve(retired)
    }
  }
  release(id, s) {
    this.slots.delete(id)
    this.busy.delete(id)
    if (s) {
      this.slots.set(id, s)
      const ttl = s.calls.length ? this.settings.timeoutSeconds : this.settings.idleSeconds
      s.idle = setTimeout(() => {
        if (this.slots.get(id) !== s || this.busy.has(id)) return
        this.busy.add(id)
        s.close().catch(() => this.counters.failures++).finally(() => this.release(id))
      }, ttl * 1000).unref()
    }
    if (this.settings.debug) console.info('[copilot-acp]', this.counters, this.busy.size, this.queue.length)
    this.drain()
    if (!this.busy.size) this.empty?.resolve()
  }
  async reset() {
    const sessions = [...this.slots.values()]
    this.slots.clear()
    await Promise.all(sessions.map(s => s.close()))
  }
  async dispose() {
    this.shutdown.abort()
    if (this.busy.size) await (this.empty ??= Promise.withResolvers()).promise
    await this.reset()
  }
  storage(ctx) {
    ctx.inject?.(['storageDomain'], scope => {
      this.loaded = (async () => {
        const d = await scope.storageDomain.open(domain)
        this.table = d.table('prefs')
        this.profile = process.env.DSH_PROFILE || 'web'
        this.settings = this.table.get(this.profile) ?? this.settings
        scope.effect(() => () => { this.table = undefined; return d.close() })
      })()
      return this.loaded
    })
  }
  async status() {
    await this.loaded
    return { settings: { ...this.settings }, models: ['default'], diagnostic: this.diagnostic ?? null, quota: this.balance ?? null,
      stats: { ...this.counters, blocked: this.blocked, active: this.busy.size, queued: this.queue.length,
        sessions: this.slots.size, parked: [...this.slots.values()].filter(s => s?.calls.length).length,
        processes: this.pool.size, rssMB: await rssMB() } }
  }
  async quota() {
    await this.loaded
    if (this.blocked || this.maintenance) throw Error('Copilot 服务暂不可用')
    const executable = this.executable
    const result = await diagnose(this.runtime, this.shutdown.signal, executable, true)
    if (result.message.startsWith('无法确认')) { this.blocked = true; throw Error(result.message) }
    if (!result.quota || executable !== this.executable) throw Error('未获取到新额度，请检查 CLI 登录或使用 /usage 核对。')
    this.balance = result.quota
    return this.status()
  }
  async diagnose() {
    if (this.blocked || this.maintenance) throw Error('Copilot 服务暂不可用')
    this.diagnostic = await diagnose(this.runtime, this.shutdown.signal, this.executable)
    if (this.diagnostic.message.startsWith('无法确认')) this.blocked = true
    return this.status()
  }
  save(settings) { return this.restart(schema.parse(settings)) }
  async restart(settings) {
    await this.loaded
    if (this.maintenance || this.busy.size || this.queue.length || [...this.slots.values()].some(s => s.calls.length)) throw Error('仍有任务或工具调用，请等待完成')
    if (this.blocked) throw Error('进程退出未确认，请检查后重启宿主')
    this.maintenance = true
    try {
      await this.reset()
      if (settings) {
        if (!this.table) throw Error('DSH 设置存储不可用')
        await this.table.put(this.profile, settings)
        this.settings = settings
        this.notify?.()
      }
      this.diagnostic = null
      this.balance = null
      return this.status()
    } finally { this.maintenance = false }
  }
}
