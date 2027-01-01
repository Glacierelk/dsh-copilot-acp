import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { diagnose, rssMB } from './diagnostics.mjs'

function fixture(mode) {
  const launches = [], calls = []
  let stopped = 0
  const started = Promise.withResolvers()
  const runtime = { spawn(spec) {
    launches.push(spec.argv)
    const stdin = new PassThrough(), stdout = new PassThrough()
    const send = frame => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    stdin.on('data', data => {
      if (spec.argv.includes('--headless')) {
        calls.push(JSON.parse(data.toString().split('\r\n\r\n')[1]).method)
        const body = JSON.stringify({ id: 1, result: { quotaSnapshots: { premium_interactions: mode, private: 'SECRET_PRIVATE' } } })
        stdout.write('Content-Len')
        stdout.write(`gth: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
        return
      }
      const { id, method, result } = JSON.parse(data)
      if (method) calls.push(method)
      if (method === 'initialize') {
        started.resolve()
        if (mode === 'hang') return
        if (mode === 'overflow') return stdout.write('x'.repeat(1048577))
        if (mode === 'private') return send({ id, error: { code: -32000, message: 'SECRET_PRIVATE' } })
        send({ id, result: { protocolVersion: 1, agentInfo: { version: mode === 'invalid' ? 'SECRET_PRIVATE' : '1.0.129' },
          agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } })
      }
      if (method === 'session/new') send({ method: 'session/request_permission', id: 10 })
      if (id === 10) {
        assert.equal(result.outcome.outcome, 'cancelled')
        send({ id: 2, result: { sessionId: 'SECRET_PRIVATE' } })
      }
    })
    return { stdin, stdout, done: new Promise(() => {}), terminate() { stopped++; stdout.end() },
      waitForExit: async () => mode !== 'leaked' }
  } }
  return { runtime, launches, calls, started: started.promise, stopped: () => stopped }
}

test('quota: only account.getQuota, coalesced, bounded, no raw account data', async () => {
  for (const percent of [0, 75, 101, null]) {
    const f = fixture({ remainingPercentage: percent, entitlementRequests: 200, tokenBasedBilling: true, resetDate: '2030-01-01T00:00:00Z' })
    const [r] = await Promise.all(Array.from({ length: 10 }, () => diagnose(f.runtime, undefined, 'copilot', true)))
    assert.deepEqual(f.calls, ['account.getQuota']); assert.equal(f.stopped(), 1)
    assert.doesNotMatch(JSON.stringify(r), /SECRET_PRIVATE/)
    if (percent === null || percent > 100) assert.equal(r.quota, undefined)
    else { assert.equal(r.quota.percent, percent); assert.equal(r.quota.unit, 'AI 点数'); assert.equal(r.quota.reset, 1893456000000) }
  }
})

test('diagnostics: coalesce concurrent requests, no inference, deny permission, do not leak session ID', async () => {
  const f = fixture()
  const reports = await Promise.all(Array.from({ length: 25 }, () => diagnose(f.runtime)))
  assert.equal(f.launches.length, 1); assert.equal(f.stopped(), 1)
  assert.deepEqual(f.calls, ['initialize', 'session/new'])
  assert.doesNotMatch(JSON.stringify(reports), /SECRET_PRIVATE/)
  assert.equal(reports[0].version, '1.0.129')
  assert.ok(reports.every(r => r.acp && r.http && r.image && r.login.includes('会话可用')))
})

test('diagnostics: version and failures are redacted, bounded frames, cleanup checked', async () => {
  for (const mode of ['private', 'invalid', 'overflow', 'leaked']) {
    const f = fixture(mode)
    const result = await diagnose(f.runtime)
    assert.equal(f.stopped(), 1)
    assert.doesNotMatch(JSON.stringify(result), /SECRET_PRIVATE/)
    if (mode === 'leaked') assert.match(result.message, /退出/)
    else assert.equal(result.version, '未知')
    if (mode === 'private') assert.equal(result.login, '需登录')
  }
})

test('diagnostics: cancellation and path restrictions', async () => {
  const f = fixture('hang'), abort = new AbortController()
  assert.equal((await diagnose(f.runtime, undefined, '/bin/sh')).acp, false)
  await diagnose(f.runtime, AbortSignal.abort())
  assert.equal(f.launches.length, 0)
  const result = diagnose(f.runtime, abort.signal, '/home/linuxbrew/.linuxbrew/bin/copilot')
  await f.started
  abort.abort()
  assert.match((await result).message, /取消/)
  assert.equal(f.stopped(), 1)
  assert.equal(f.launches[0][0], '/home/linuxbrew/.linuxbrew/bin/copilot')
})

test('RSS: no path, command line or credential metadata returned', async () => {
  const value = await rssMB()
  assert.ok(value === null || Number.isSafeInteger(value) && value >= 0)
})
