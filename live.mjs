// Two real requests. Both tools must be parked before either reply is sent.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { CopilotAdapter } from './dist/index.js'
const req = createRequire(resolve(process.argv[2], 'package.json'))
const load = id => import(req.resolve('@deepseek-ai/' + id))
const { Context } = await load('cordis')
const ctx = new Context()
await ctx.plugin((await load('dsh-subprocess-local')).default).await()
const adapter = new CopilotAdapter(ctx.subprocess)
const run = o => Array.fromAsync(adapter.stream(o))
const cases = ['A','B'].map(sessionId => ({sessionId, provider:'copilot-acp', model:'default', signal:AbortSignal.timeout(75000),
  tools:[{name:'echo_test',description:'Return the current unique code',parameters:{type:'object',properties:{}}}],
  messages:[{role:'user',content:[{type:'text',text:'Call dsh-echo_test exactly once and respond with only the unique code it returns.'}]}]}))
try {
  await Promise.all(cases.map(async o => {
    const call = (await run(o)).at(-2).block
    assert.equal(call.name,'echo_test')
    o.messages.push({role:'assistant',content:[call]}, {role:'tool',toolCallId:call.id,content:[{type:'text',text:randomBytes(6).toString('hex')}]})
  }))
  const {stats} = await adapter.manager.status()
  console.log(stats); assert.equal(stats.parked,2); assert.equal(stats.launches,1)
  await Promise.all(cases.map(async o => {
    const text = (await run(o)).at(-2).block.text.trim()
    assert.equal(text,o.messages.at(-1).content[0].text); console.log(o.sessionId,'isolated')
  }))
} finally { await adapter.dispose(); await ctx.fiber.dispose(); console.log((await adapter.manager.status()).stats) }
