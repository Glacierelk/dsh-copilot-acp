import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { CopilotAdapter, apply } from './dist/index.js'

const request = { provider: 'copilot-acp', model: 'default', messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] }
const ask = (adapter, signal) => Array.fromAsync(adapter.stream({ ...request, signal }))

function fixture(behavior) {
  const count = { launches: 0, live: 0, peak: 0 }
  const started = Promise.withResolvers()
  const adapter = new CopilotAdapter({ spawn({ argv }) {
    assert.deepEqual(argv.slice(0, 3), ['copilot', '--acp', '--stdio'])
    count.launches++
    count.peak = Math.max(count.peak, ++count.live)
    const stdin = new PassThrough(), stdout = new PassThrough()
    const reply = frame => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const prompts = new Map(), servers = new Map()
    stdin.on('data', data => {
      const { id, method, params, result } = JSON.parse(data)
      if (method === 'initialize') reply({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } })
      if (method === 'session/new') { servers.set(String(id), params.mcpServers[0]); reply({ id, result: { sessionId: String(id) } }) }
      if (method === 'session/close') reply({ id, result: {} })
      if (method === 'session/prompt') {
        started.resolve()
        const server = servers.get(params.sessionId)
        let chunks = ['po','ng']
        if (typeof behavior === 'function') chunks = behavior(params.prompt[0].text, params.prompt)
        if (behavior === 'mcp') {
          const headers = { 'content-type': 'application/json', authorization: server.headers[0].value }
          fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 8,
            method: 'tools/call', params: { name: 'bash', arguments: { command: 'pwd' } } }) })
            .then(r => r.json()).then(r => {
              reply({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: r.result.content[0] } } })
              reply({ id, result: { stopReason: 'end_turn' } })
            })
          return
        }
        assert.equal(params.model, undefined)
        if (behavior === 'hang') return
        if (behavior === 'error') return reply({ id, error: { code: -1, message: 'failed' } })
        prompts.set(-id, { chunks, sessionId: params.sessionId })
        reply({ method: 'session/request_permission', id: -id, params: {} })
      }
      if (id < 0) {
        const { chunks, sessionId } = prompts.get(id)
        assert.equal(result.outcome.outcome, 'cancelled')
        for (const text of chunks) reply({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
        } } })
        reply({ id: -id, result: { stopReason: 'end_turn' } })
      }
    })
    return { stdin, stdout, done: new Promise(() => {}), terminate() { stdout.end() },
      async waitForExit() { await delay(3); count.live--; return behavior !== 'leak' } }
  } })
  return { adapter, count, started: started.promise }
}

test('registration, 100 concurrent catalog/detail/preflight calls, unload: no spawn', async () => {
  let adapter, dispose, removed = false
  apply({ llm: { registerAdapter(ids, value) { assert.deepEqual(ids, ['copilot-acp']); adapter = value; return () => { removed = true } } },
    subprocess: { spawn: () => assert.fail('unexpected CLI') }, on(event, fn) { dispose = fn } })
  await Promise.all(Array.from({ length: 100 }, async () => {
    assert.equal((await adapter.listModels())[0].id, 'default')
    assert.equal((await adapter.resolveModel(request.provider, 'default')).id, 'default')
    await adapter.prepareCall(request.provider, 'default')
  }))
  await assert.rejects(adapter.resolveModel('antigravity-acp', 'default'))
  dispose(); assert.ok(removed)
})
test('100 requests: 4 slots, 32 queued, bounded peak, no leaks', async () => {
  const { adapter, count } = fixture()
  const runs = await Promise.allSettled(Array.from({ length: 100 }, () => ask(adapter)))
  assert.equal(runs.filter(x => x.status === 'fulfilled').length, 36)
  assert.equal(count.live, 0); assert.ok(count.peak <= 4)
  for (const r of runs) {
    if (r.status === 'rejected') assert.match(r.reason.message, /queue full/)
    else assert.equal(r.value.at(-2).block.text, 'pong')
  }
})
test('queued cancellation and active unload', async () => {
  const { adapter, started, count } = fixture('hang')
  adapter.manager.settings.maxConcurrent = 1
  const active = ask(adapter); await started
  const abort = new AbortController(); const pending = ask(adapter, abort.signal)
  await delay(1); abort.abort(); await assert.rejects(pending)
  adapter.dispose(); await assert.rejects(active)
  assert.deepEqual(count, { launches: 1, live: 0, peak: 1 })
})
test('ACP error: no retry, clean exit', async () => {
  const { adapter, count } = fixture('error')
  await assert.rejects(ask(adapter), /failed/)
  assert.equal(count.live, 0); assert.equal(count.launches, 1)
})
test('MCP request is parked until DSH supplies the matching tool result', async () => {
  const { adapter, count } = fixture('mcp')
  const options = { ...request, sessionId: 'a', tools: [{ name: 'bash' }] }
  const events = await Array.fromAsync(adapter.stream(options))
  const block = events.at(-2).block
  assert.equal(block.name, 'bash'); assert.equal(events.at(-1).reason.kind, 'tool-calls')
  const result = { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: '/test' }] }
  await assert.rejects(adapter.manager.restart(), /工具调用/)
  await assert.rejects(Array.fromAsync(adapter.stream(options)), /Unmatched/)
  const next = await Array.fromAsync(adapter.stream({ ...options, messages: [...request.messages, result] }))
  assert.equal(next.at(-2).block.text, '/test')
  await adapter.dispose(); assert.equal(count.launches, 1); assert.equal(count.live, 0)
})
test('same conversation reuses ACP session, switch keeps first, JSON never invokes tools', async () => {
  const { adapter, count } = fixture(() => ['{"name":"bash"}'])
  for (const sessionId of ['a', 'a', 'b']) {
    const reply = await Array.fromAsync(adapter.stream({ ...request, sessionId, messages: [...request.messages, ...(count.launches ? request.messages : [])] }))
    assert.equal(reply.at(-1).reason.kind, 'stop')
  }
  assert.equal(adapter.manager.counters.reuses, 1)
  assert.equal(adapter.manager.slots.size, 2)
  await adapter.dispose(); assert.deepEqual(count, { launches: 1, live: 0, peak: 1 })
})
test('long history preserves latest user and system, does not replay unrelated old text', async () => {
  const { adapter } = fixture(prompt => {
    assert.match(prompt, /policy/); assert.match(prompt, /ping/); assert.doesNotMatch(prompt, /obsolete/)
    return ['ok']
  })
  await Array.fromAsync(adapter.stream({ ...request, system: 'policy', messages: [
    { role: 'user', content: [{ type: 'text', text: 'obsolete'.repeat(30000) }] }, ...request.messages,
  ] }))
})
test('4 parallel sessions, 100 LRU replacements, retained history and idle teardown', async () => {
  const { adapter, count } = fixture()
  const m = adapter.manager
  m.settings.maxSessions = 4
  const call = (sessionId, messages = request.messages) => Array.fromAsync(adapter.stream({ ...request, sessionId, messages }))
  for (let i = 0; i < 25; i++) {
    const answers = await Promise.all(['a','b','c','d'].map(k => call(k+i)))
    assert.ok(answers.every(a => a.at(-2).block.text === 'pong'))
    assert.equal(m.slots.size, 4)
    assert.equal(m.pool.size, 1)
    const t = [...m.pool.values()][0]
    assert.equal(t.sessions.size, 4); assert.equal(t.pending.size, 0)
  }
  m.settings.idleSeconds = 0.02
  await call('a0', [...request.messages, { role:'assistant',content:[{type:'text',text:'pong'}] }, ...request.messages])
  assert.equal(m.counters.restores, 1)
  await delay(50); assert.equal(m.slots.size, 3)
  await m.restart(); assert.equal(count.live, 0); assert.equal(m.pool.size, 0)
})
test('same id serializes; cancelling one session does not terminate its neighbor', async () => {
  const { adapter, count, started } = fixture('hang')
  const m = adapter.manager, abort = new AbortController()
  const run = (sessionId, signal) => Array.fromAsync(adapter.stream({...request, sessionId, signal}))
  const a = run('a', abort.signal), b = run('b'), c = run('b')
  await started; await delay(10)
  assert.equal(m.busy.size,2); assert.equal(m.queue.length,1)
  abort.abort(); await assert.rejects(a); assert.equal(count.live,1)
  const settled = Promise.allSettled([b,c]); await adapter.dispose()
  assert.ok((await settled).every(r => r.status === 'rejected')); assert.equal(count.live,0)
})
test('unconfirmed exit locks future launches', async () => {
  const { adapter, count } = fixture('leak')
  await assert.rejects(ask(adapter), /cleanup timed out/)
  await assert.rejects(ask(adapter), /cleanup unconfirmed/)
  assert.equal(count.launches, 1)
})
