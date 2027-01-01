// Standalone Cordis context; never load a profile, Web server or AGY plugin.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import * as plugin from './dist/index.js'
const require = createRequire(resolve(process.argv[2], 'package.json'))
const load = id => import(require.resolve('@deepseek-ai/' + id))
const { Context } = await load('cordis')
const ctx = new Context()
ctx.plugin((await load('dsh-subprocess-local')).default)
ctx.plugin((await load('dsh-llm')).default)
const entry = ctx.plugin(plugin)
await entry.await()
try {
  const provider = 'copilot-acp'
  console.log(ctx.llm.listProviders(), await ctx.llm.listModels(provider))
  assert.equal((await ctx.llm.resolveModelInfo(provider, 'default')).id, 'default')
  if (process.argv.includes('--live')) {
    const output = await Array.fromAsync(ctx.llm.stream({ provider, model: 'default', signal: AbortSignal.timeout(60000),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Return exactly ACP_OK_73. No tools.' }] }] }))
    const end = output.at(-1)
    console.log('finish:', end?.reason?.kind, end?.reason?.failure?.message?.slice(0, 200))
    assert.equal(end?.reason?.kind, 'stop')
    assert.equal(output.filter(x => x.type === 'text-delta').map(x => x.text).join('').trim(), 'ACP_OK_73')
    console.log('ACP_OK_73')
  }
} finally { await ctx.fiber.dispose() }
