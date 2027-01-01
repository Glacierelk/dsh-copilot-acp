// Explicit live probe: exactly one CLI, up to two inference requests, no profile.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openBridge } from './bridge.mjs'
import assert from 'node:assert/strict'

const cwd = await mkdtemp(join(tmpdir(), 'dsh-parallel-'))
const time = Date.now(), log = (...v) => console.log(`${Date.now() - time}ms`, ...v)
const bridges = [], sessions = new Map(), pending = new Map()
const barrier = Promise.withResolvers(), entered = new Set()
let child, seq = 0, overlap = false, expired = false
function send(frame) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n') }
function rpc(method, params) {
  const id = ++seq, rpc = Promise.withResolvers()
  pending.set(id, rpc)
  send({ id, method, params })
  return rpc.promise
}
function fail(e) { for (const rpc of pending.values()) rpc.reject(e); pending.clear() }
function kill() {
  if (!child?.pid) return
  try { process.kill(-child.pid, 'SIGKILL') } catch (e) { if (e.code !== 'ESRCH') throw e }
}
const deadline = setTimeout(() => { fail(Error('ACP timeout')); kill() }, 70000)
try {
  const parties = ['A', 'B'].map(label => ({ label, code: randomBytes(5).toString('hex'), text: '', calls: 0 }))
  for (const p of parties) {
    const b = await openBridge([{ name: 'echo_test', description: 'Returns the unique code for the current session', parameters: { type: 'object', properties: {} } }], async () => {
      p.calls++
      log('entered', p.label, 'attempt', p.calls)
      entered.add(p.label)
      if (entered.size === 2 && !expired) { overlap = true; barrier.resolve() }
      await Promise.race([barrier.promise, delay(15000, null, { ref: false })])
      if (!overlap) { expired = true; barrier.resolve() }
      log('returning', p.label)
      return { content: [{ type: 'text', text: p.code }] }
    })
    bridges.push(b); p.server = b.server
  }
  child = spawn('copilot', ['--acp', '--stdio', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions', '--no-ask-user', '--allow-tool=dsh', '--available-tools=dsh-echo_test', '--deny-tool=shell', '--deny-tool=write', '--deny-tool=read'], { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.on('error', fail); child.on('error', fail); child.once('exit', () => fail(Error('CLI exited')))
  createInterface({ input: child.stdout }).on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { fail(Error('Invalid frame')); return }
    const { id, method, params, result, error } = frame
    if (method) {
      if (id != null) send(method === 'session/request_permission' ? { id, result: { outcome: { outcome: 'cancelled' } } } : { id, error: { code: -32601, message: 'Unsupported' } })
      if (params?.update?.sessionUpdate === 'agent_message_chunk') {
        const p = sessions.get(params.sessionId)
        if (!p) fail(Error('Unknown session'))
        else p.text += params.update.content.text ?? ''
      }
      return
    }
    const request = pending.get(id)
    if (error) request?.reject(Error(`ACP ${id} failed: ${error.code}`))
    else request?.resolve(result)
    pending.delete(id)
  })
  const info = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
  log('version', info.agentInfo.version, 'close advertised', !!info.agentCapabilities?.sessionCapabilities?.close)
  for (const p of parties) {
    const res = await rpc('session/new', { cwd, mcpServers: [p.server] })
    p.id = res.sessionId
    assert.ok(p.id && !sessions.has(p.id))
    sessions.set(p.id, p)
    log('new', p.label)
  }
  await Promise.all(parties.map(async p => {
    const res = await rpc('session/prompt', { sessionId: p.id, prompt: [{ type: 'text', text: 'Call the MCP tool dsh-echo_test exactly once. Return only the exact unique code it gives you, no other text. Never use any other tool.' }] })
    log('done', p.label, res.stopReason, 'own code', p.text.trim() === p.code, 'other code', p.text.includes(parties.find(x => x !== p).code))
  }))
  for (const p of parties) {
    await rpc('session/close', { sessionId: p.id })
    log('closed', p.label)
  }
  assert.ok(overlap, 'Two sessions did not reach the tool barrier concurrently')
  assert.ok(parties.every(p => p.text.trim() === p.code && p.calls === 1), 'Missing or misrouted code')
  log('PASS: isolated, concurrent, close supported')
} finally {
  clearTimeout(deadline); barrier.resolve()
  child?.stdin.end()
  await Promise.all(bridges.map(b => b.close()))
  if (child?.pid && child.exitCode == null) await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(2500, null, { ref: false })])
  kill()
  await rmdir(cwd).catch(() => {})
}
