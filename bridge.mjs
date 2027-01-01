import { createServer } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'

const MAX_BODY = 2 * 1024 * 1024
const MAX_RESULT = 16 * 1024 * 1024
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Allow room for a client-added MCP server prefix in the model's tool name.
function catalog(tools) {
  const routes = new Map()
  const originals = new Set()
  const list = tools.map(({ name, description, parameters }) => {
    if (typeof name !== 'string' || !name || originals.has(name)) throw Error('Invalid or duplicate DSH tool name')
    originals.add(name)
    let alias = name
    if (!/^[\w-]{1,48}$/.test(name)) {
      const digest = createHash('sha256').update(name).digest('hex').slice(0, 16)
      alias = `${name.slice(0, 31).replace(/[^\w-]/g, '_')}_${digest}`
    }
    if (routes.has(alias)) throw Error('Ambiguous MCP tool alias')
    routes.set(alias, name)
    return { name: alias, description, inputSchema: { ...parameters, type: 'object' } }
  })
  return { routes, list }
}

function authorized(req, authority, secret) {
  if (req.headers.host !== authority || req.socket.remoteAddress !== '127.0.0.1') return false
  if (req.headers.origin !== undefined && req.headers.origin !== `http://${authority}`) return false
  const headers = req.headersDistinct.authorization
  if (headers?.length !== 1) return false
  const actual = Buffer.from(headers[0])
  return actual.length === secret.length && timingSafeEqual(actual, secret)
}

function send(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  const payload = body === undefined ? undefined : JSON.stringify(body)
  if (payload && Buffer.byteLength(payload) > MAX_RESULT) {
    return send(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'MCP response too large' } })
  }
  res.setHeader('Cache-Control', 'no-store')
  if (payload) res.setHeader('Content-Type', 'application/json')
  res.writeHead(status)
  res.end(payload)
}

/** Stateless Streamable HTTP (JSON mode). One listener/token per DSH session.
 * This transport never invokes tools itself: onCall must hand off to DSH.
 */
export async function openBridge(tools, onCall) {
  const { routes, list } = catalog(tools)
  const secret = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  let authority, closing
  async function dispatch(req, res) {
    if (closing || !authorized(req, authority, secret)) return send(res, 403)
    if (req.url !== '/mcp') return send(res, 404)
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return send(res, 405)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415)
    const version = req.headers['mcp-protocol-version']
    if (version && !PROTOCOLS.includes(version)) return send(res, 400)
    let length = 0
    const chunks = []
    if (Number(req.headers['content-length']) > MAX_BODY) return send(res, 413)
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > MAX_BODY) {
        res.setHeader('Connection', 'close')
        return send(res, 413)
      }
      chunks.push(chunk)
    }
    let id = null, frame
    const fail = (code, message, status = 200) => send(res, status, { jsonrpc: '2.0', id, error: { code, message } })
    const ok = result => send(res, 200, { jsonrpc: '2.0', id, result })
    try { frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
    catch { return fail(-32700, 'Parse error', 400) }
    if (!object(frame) || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') return fail(-32600, 'Invalid request', 400)
    if (!Object.hasOwn(frame, 'id')) return send(res, 202) // no notification may dispatch a tool
    if (!Number.isSafeInteger(frame.id) && typeof frame.id !== 'string') return fail(-32600, 'Invalid request id', 400)
    id = frame.id
    const { method, params = {} } = frame
    if (!object(params)) return fail(-32602, 'Invalid parameters')
    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh', version: '1.0.0' },
        })
      case 'ping': return ok({})
      case 'tools/list': return ok({ tools: list })
      case 'tools/call': {
        const name = routes.get(params.name)
        const args = params.arguments === undefined ? {} : params.arguments
        if (!name || !object(args)) return fail(-32602, 'Unknown tool or invalid arguments')
        if (closing || res.destroyed) return
        try { return ok(await onCall(name, args)) }
        catch { return ok({ isError: true, content: [{ type: 'text', text: 'DSH tool request failed or cancelled' }] }) }
      }
      default: return fail(-32601, 'Method not found')
    }
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 15000 }, (req, res) => {
    dispatch(req, res).catch(() => send(res, 500))
  })
  server.maxConnections = 16
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  authority = `127.0.0.1:${server.address().port}`
  return {
    names: [...routes.keys()],
    server: { type: 'http', name: 'dsh', url: `http://${authority}/mcp`, headers: [{ name: 'Authorization', value: secret.toString() }] },
    close() {
      closing ??= new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      return closing
    },
  }
}
