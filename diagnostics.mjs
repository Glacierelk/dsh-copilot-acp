import { mkdtemp, readdir, readFile, readlink, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Diagnostics are opt-in and use one read-only ACP process per runtime. Do not
// run `copilot login`, inspect credential storage, or send a session/prompt.
const inFlight = new WeakMap()
const unknown = '未知'
const status = () => ({ version: unknown, login: unknown, acp: false, image: false, http: false, message: '' })

function safeVersion(value) {
  return typeof value === 'string' && /^v?\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:rc|beta|alpha|preview)\.\d{1,5})?$/.test(value) ? value : unknown
}

// Own the framing here so a malformed CLI cannot push an unlimited amount of
// stdout into the diagnostic response. Never forward stderr or RPC messages.
async function* frames(stream) {
  let buffer = '', total = 0
  stream.setEncoding('utf8')
  for await (const chunk of stream) {
    total += chunk.length
    if (total > 1024 * 1024) throw Error('ACP diagnostics limit')
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (line) yield JSON.parse(line)
    }
  }
}

async function probe(handle, cwd, report, signal) {
  const responses = frames(handle.stdout)
  const send = frame => {
    signal.throwIfAborted()
    handle.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  async function request(id, method, params) {
    send({ id, method, params })
    for (;;) {
      const { value: frame, done } = await responses.next()
      if (done) throw Error('ACP EOF')
      if (frame.method) {
        if (frame.id != null) send(frame.method === 'session/request_permission'
          ? { id: frame.id, result: { outcome: { outcome: 'cancelled' } } }
          : { id: frame.id, error: { code: -32601, message: 'Unsupported' } })
        continue
      }
      if (frame.id !== id) continue
      if (frame.error) {
        if (frame.error.code === -32000 || /authentication required|not (?:logged|signed) in|please (?:log|sign) in|unauthenticated|copilot login/i.test(frame.error.message)) {
          report.login = '需登录'
        }
        throw Error('ACP rejected')
      }
      return frame.result
    }
  }
  const init = await request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
  if (init?.protocolVersion !== 1) throw Error('Invalid ACP handshake')
  report.version = safeVersion(init.agentInfo?.version)
  report.acp = true
  report.http = init.agentCapabilities?.mcpCapabilities?.http === true
  report.image = init.agentCapabilities?.promptCapabilities?.image === true
  const session = await request(2, 'session/new', { cwd, mcpServers: [] })
  if (!session?.sessionId) throw Error('No session')
  report.login = '会话可用（未核验套餐）'
  report.message = 'ACP 握手和空白会话成功，未发送推理请求。'
}

// The official SDK's account.getQuota uses Content-Length framing, not ACP NDJSON.
async function probeQuota(handle, report) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} })
  handle.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  let buf = Buffer.alloc(0), total = 0
  for await (const chunk of handle.stdout) {
    total += chunk.length
    if (total > 262144) throw Error('Quota frame limit')
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) break
      const size = Number(/^Content-Length: *(\d+)\r?$/im.exec(buf.toString('ascii', 0, end))?.[1])
      if (!size || size > 262144) throw Error('Invalid quota frame')
      const next = end + 4 + size
      if (buf.length < next) break
      const frame = JSON.parse(buf.toString('utf8', end + 4, next))
      buf = buf.subarray(next)
      if (frame.id !== 1 || frame.method) continue
      const q = frame.result?.quotaSnapshots?.premium_interactions
      const pct = q?.remainingPercentage, limit = q?.entitlementRequests
      const unlimited = q?.isUnlimitedEntitlement === true
      if (!unlimited && (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(limit) || limit < 0 || q.hasQuota === false && pct > 0)) throw Error('No quota')
      const reset = Number.isFinite(q.resetDateEpochMs) ? q.resetDateEpochMs : Date.parse(q.resetDate)
      report.quota = { unlimited, limit: unlimited ? null : limit, percent: unlimited ? null : pct,
        unit: q.tokenBasedBilling === true ? 'AI 点数' : q.tokenBasedBilling === false ? '高级请求' : '额度单位',
        reset: Number.isFinite(reset) ? reset : null, checked: Date.now() }
      return
    }
  }
  throw Error('No quota response')
}

async function inspect(runtime, signal, executable, quota = false) {
  const report = status()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean))
  let handle, cwd
  const stop = Promise.withResolvers()
  const interrupt = () => stop.resolve(false)
  try {
    deadline.throwIfAborted()
    cwd = await mkdtemp(join(tmpdir(), 'copilot-diagnose-'))
    deadline.throwIfAborted()
    handle = runtime.spawn({
      argv: [executable, quota ? '--headless' : '--acp', '--stdio', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions', '--no-ask-user', '--available-tools='],
      cwd, signal: deadline, graceMs: 1500,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1024 } },
    })
    handle.done.catch(interrupt)
    handle.stdin.on('error', interrupt)
    deadline.addEventListener('abort', interrupt, { once: true })
    deadline.throwIfAborted()
    const task = quota ? probeQuota(handle, report) : probe(handle, cwd, report, deadline)
    if (!await Promise.race([task.then(() => true), stop.promise])) throw Error('Stopped')
  } catch {
    report.message = signal?.aborted ? '诊断已取消。' : deadline.aborted ? '诊断超时。'
      : report.login === '需登录' ? '请在终端运行 copilot login 后重试。'
      : report.acp ? '握手成功，但无法建立空白会话。' : '无法连接 Copilot CLI，请检查安装路径和版本。'
  } finally {
    deadline.removeEventListener('abort', interrupt)
    if (handle) {
      try {
        handle.terminate()
        if (!await handle.waitForExit(AbortSignal.timeout(8000))) throw Error('Cleanup incomplete')
      } catch { report.message = '无法确认诊断进程已退出，请检查进程状态。' }
    }
    if (cwd) await rmdir(cwd).catch(() => {})
  }
  return { ...report }
}

export async function diagnose(runtime, signal, executable = 'copilot', quota = false) {
  if (executable !== 'copilot' && executable !== '/home/linuxbrew/.linuxbrew/bin/copilot') {
    return { ...status(), message: '未允许的 Copilot CLI 路径。' }
  }
  const current = inFlight.get(runtime)
  if (current) {
    if (current.quota === quota) return current.task
    throw Error('正在查询 Copilot，请稍后重试')
  }
  const task = inspect(runtime, signal, executable, quota).finally(() => inFlight.delete(runtime))
  inFlight.set(runtime, { task, quota })
  return task
}

// Linux, current UID, *all* Copilot CLI binaries, including other terminals.
// This is aggregate RSS in MiB, not PSS. It can double-count shared pages. The
// CLI's comm can be 'MainThread', so checking only the process name is wrong.
async function sampleRSS() {
  const uid = process.getuid()
  const pids = (await readdir('/proc')).filter(id => /^\d+$/.test(id))
  let kb = 0
  for (let i = 0; i < pids.length; i += 16) {
    await Promise.all(pids.slice(i, i + 16).map(async pid => {
      try {
        const dir = `/proc/${pid}`
        if ((await stat(dir)).uid !== uid) return
        if (!/\/copilot(?: \(deleted\))?$/.test(await readlink(`${dir}/exe`))) return
        const info = await readFile(`${dir}/status`, 'utf8')
        kb += Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(info)?.[1] ?? 0)
      } catch { /* process gone, inaccessible or kernel thread */ }
    }))
  }
  return Math.round(kb / 1024)
}
let sample, updated = 0
export async function rssMB() {
  if (process.platform !== 'linux' || !process.getuid) return null
  if (!sample || Date.now() - updated >= 3000) {
    updated = Date.now()
    sample = sampleRSS().catch(() => null)
  }
  return sample
}
