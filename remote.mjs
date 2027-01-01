import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

const pkg = 'dsh-bundle-copilot-acp', namespace = 'copilotAcp'
const limits = { maxConcurrent: [1, 8], maxSessions: [1, 16], idleSeconds: [10, 3600], timeoutSeconds: [30, 3600], startupSeconds: [5, 120] }
function settings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 9 || !['path', 'brew'].includes(value.cli)) throw TypeError('无效的 Copilot 配置')
  const result = { cli: value.cli }
  for (const [key, [min, max]] of Object.entries(limits)) {
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) throw TypeError(`${key} 必须为 ${min}–${max} 的整数`)
    result[key] = value[key]
  }
  for (const key of ['tools', 'images', 'debug']) {
    if (typeof value[key] !== 'boolean') throw TypeError(`无效的 ${key} 开关`)
    result[key] = value[key]
  }
  return result
}
function snapshot(value) {
  if (!value?.stats || !Array.isArray(value.models) || !value.models.every(m => typeof m === 'string')) throw TypeError('无效的 Copilot 状态')
  return { settings: settings(value.settings), stats: value.stats, models: value.models, diagnostic: value.diagnostic ?? null, quota: value.quota ?? null }
}
const codec = (name, parse) => ({ mode: 'strict', typeSymbol: `${pkg}#${name}`, create: () => ({ parse }) })
const invocations = ['status', 'save', 'diagnose', 'restart', 'quota'].map(method => ({
  id: `${pkg}#${namespace}/${method}`, service: namespace, namespace, method, invocation: { kind: 'direct' },
  parameters: method === 'save' ? [{ name: 'request', wire: 'request', source: 'json', codec: codec('Settings', settings) }] : [],
  result: codec('Snapshot', snapshot),
}))

class CopilotRemote extends TypertRemoteService {
  constructor(ctx, { api }) { super(ctx, namespace); this.panelApi = api }
  status() { return this.panelApi.status() }
  save(request) { return this.panelApi.save(settings(request)) }
  diagnose() { return this.panelApi.diagnose() }
  restart() { return this.panelApi.restart() }
  quota() { return this.panelApi.quota() }
}

export function installPanel(ctx, api) {
  ctx.inject?.(['typert'], scope => {
    scope.effect(() => scope.typert.register({ package: pkg, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations }), 'Copilot ACP: panel RPC')
    scope.plugin(CopilotRemote, { api })
  })
}
