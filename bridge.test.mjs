import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openBridge } from './bridge.mjs'

const schema = name => ({ name, description: 'test', parameters: { type: 'object', properties: { path: { type: 'string' } } } })
const result = { content: [{ type: 'text', text: 'ok' }] }
async function setup(t, tools = [schema('read')], impl = () => result) {
  const calls = []
  const { server, close, names } = await openBridge(tools, (name, args) => {
    calls.push([name, args])
    return impl(name, args)
  })
  t.after(close)
  assert.equal(server.type, 'http')
  assert.equal(server.name, 'dsh')
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const headers = { 'Content-Type': 'application/json', ...Object.fromEntries(server.headers.map(h => [h.name, h.value])) }
  const post = (body, extra = {}) => fetch(server.url, {
    method: 'POST', headers: { ...headers, ...extra }, body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const rpc = async (method, params = {}) => {
    const response = await post({ jsonrpc: '2.0', id: 0, method, params })
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.id, 0)
    return data
  }
  return { calls, server, headers, post, rpc, close, names }
}

test('stateless MCP handshake, notifications, ping, catalog, call and method errors', async t => {
  const { post, rpc, calls, server, headers } = await setup(t)
  const protocolVersion = '2025-06-18'
  const init = await rpc('initialize', { protocolVersion })
  assert.equal(init.result.protocolVersion, protocolVersion)
  assert.deepEqual(Object.keys(init.result.capabilities), ['tools'])
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  assert.deepEqual((await rpc('ping')).result, {})
  assert.equal((await fetch(server.url, { headers })).status, 405)
  assert.deepEqual((await rpc('tools/list')).result.tools, [{ name: 'read', description: 'test', inputSchema: schema('read').parameters }])
  assert.deepEqual((await rpc('tools/call', { name: 'read', arguments: { path: 'sample' } })).result, result)
  assert.deepEqual(calls, [['read', { path: 'sample' }]])
  assert.equal((await rpc('resources/list')).error.code, -32601)
})

test('auth and origin isolation; no tool dispatch for malformed frames, notifications or invalid inputs', async t => {
  const { post, rpc, calls, server } = await setup(t)
  const other = await setup(t)
  const frame = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'read' } }
  const request = { ...frame, id: 'call' }
  assert.equal((await fetch(server.url, { method: 'POST', body: JSON.stringify(request) })).status, 403)
  assert.equal((await post(request, { Authorization: other.headers.Authorization })).status, 403)
  assert.equal((await post(request, { Origin: 'https://example.org' })).status, 403)
  assert.equal((await post(request, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post(request, { 'MCP-Protocol-Version': 'unknown' })).status, 400)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post([request])).status, 400)
  assert.equal((await post(frame)).status, 202)
  assert.equal((await post({ ...frame, id: null })).status, 400)
  assert.equal((await post('x'.repeat(2 * 1024 * 1024 + 1))).status, 413)
  for (const name of ['bash', '__proto__', 'toString']) assert.equal((await rpc('tools/call', { name })).error.code, -32602)
  for (const args of [null, [], 'x']) assert.equal((await rpc('tools/call', { name: 'read', arguments: args })).error.code, -32602)
  assert.deepEqual(calls, [])
})

test('long tool names remain distinct and map back to exact original names', async t => {
  const tools = ['a', 'b'].map(suffix => schema('mcp__service__' + 'long.'.repeat(16) + suffix))
  const { rpc, calls, names } = await setup(t, tools)
  const list = (await rpc('tools/list')).result.tools
  assert.deepEqual(names, list.map(t => t.name))
  assert.notEqual(list[0].name, list[1].name)
  for (const { name } of list) {
    assert.match(name, /^[a-zA-Z0-9_-]{1,48}$/)
    assert.deepEqual((await rpc('tools/call', { name })).result, result)
  }
  assert.deepEqual(calls, tools.map(t => [t.name, {}]))
  await assert.rejects(openBridge([schema('read'), schema('read')], () => result), /duplicate/)
})

test('callback failures do not expose secrets, pending requests close promptly', { timeout: 3000 }, async t => {
  const entered = Promise.withResolvers()
  const parked = Promise.withResolvers()
  const { rpc, close } = await setup(t, undefined, (_, args) => {
    if (!args.park) throw Error('hidden-secret')
    entered.resolve()
    return parked.promise
  })
  const failure = await rpc('tools/call', { name: 'read' })
  assert.ok(failure.result.isError)
  assert.doesNotMatch(JSON.stringify(failure), /hidden-secret/)
  const closing = assert.rejects(rpc('tools/call', { name: 'read', arguments: { park: true } }))
  await entered.promise
  await Promise.all([close(), close(), closing])
  parked.resolve(result)
})
