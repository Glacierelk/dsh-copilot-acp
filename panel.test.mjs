import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { installPanel } from './remote.mjs'

const settings = { maxConcurrent: 4, maxSessions: 8, idleSeconds: 300, timeoutSeconds: 600, startupSeconds: 30, cli: 'path', tools: true, images: true, debug: false }
const snapshot = { settings, stats: { active: 1, queued: 0 }, models: ['default'], diagnostic: null }

test('optional panel: real Cordis service and strict settings allowlist', async () => {
  installPanel({}, {})
  const ctx = new Context()
  let registration, released = false
  ctx.provide('typert', { register(meta) { registration = meta; return () => { released = true } } })
  try {
    installPanel(ctx, { status: async () => snapshot, save: async s => s })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(registration.face, 'host')
    assert.deepEqual(registration.invocations.map(x => x.method), ['status', 'save', 'diagnose', 'restart', 'quota'])
    assert.deepEqual(await ctx.copilotAcp.status(), snapshot)
    assert.deepEqual(await ctx.copilotAcp.save(settings), settings)
    const parse = registration.invocations[1].parameters[0].codec.create().parse
    for (const change of [{ cli: '/bin/sh' }, { maxConcurrent: 9 }, { timeoutSeconds: 2 }, { debug: 1 }, { extra: true }]) {
      assert.throws(() => parse({ ...settings, ...change }), TypeError)
    }
  } finally { await ctx.fiber.dispose() }
  assert.ok(released)
})

test('client mounts Typert, registers Settings, renders metrics and disables restart when busy', async () => {
  let bundle, mount, unmount, section, component, detached = false
  const source = await readFile(new URL('./client.mjs', import.meta.url), 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load(entry) { bundle = entry } } } })
  const state = [{ ...snapshot, quota: { percent: 75, limit: 200, checked: Date.now(), unit: 'AI 点数' } }, settings, '', '', '']
  const plugin = bundle.factory(() => ({
    createElement: (type, props, ...children) => typeof type === 'function' ? type(props) : { type, props, children },
    useState: () => [state.shift(), () => {}], useRef: () => ({}), useEffect() {},
  }))
  plugin.apply({
    effect(fn) { unmount = fn() },
    remote: { async $mount(meta) { mount = meta; return () => { detached = true } } },
    inject(names, fn) {
      assert.equal(names[0], 'remote:copilotAcp')
      fn({ 'remote:copilotAcp': {}, slots: {
        inject(key, register) { assert.equal(key, 'settings.section'); register() },
        register(options, render) { section = options; component = render },
      } })
    },
  })
  assert.equal(mount.package, bundle.id)
  assert.equal(section.label(), 'Copilot ACP')
  assert.equal(mount.descriptors[0].result.create().parse(snapshot), snapshot)
  const tree = component()
  assert.equal(tree.props.style.width, '90%')
  assert.equal(tree.props.style.maxWidth, undefined)
  assert.match(JSON.stringify(tree), /约剩 150 \/ 200 AI 点数/)
  const buttons = tree.children.flatMap(n => n?.children ?? []).flatMap(n => n?.children ?? []).filter(n => n?.type === 'button')
  for (const label of ['重启 ACP', '保存设置']) assert.equal(buttons.find(b => b.children[0] === label).props.disabled, true)
  assert.match(JSON.stringify(tree), /历史恢复/)
  await unmount()
  assert.ok(detached)
})

test('quota runs once per open, not on status rerenders or when blocked', async () => {
  let bundle, render, calls = 0, refs, effects, index
  const source = await readFile(new URL('./client.mjs', import.meta.url), 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load(entry) { bundle = entry } } } })
  const plugin = bundle.factory(() => ({
    createElement: (type, props) => typeof type === 'function' ? type(props) : null,
    useState: () => [index++ === 0 ? { ...snapshot, stats: { blocked: refs.blocked } } : null, () => {}],
    useRef: v => refs[index++] ??= { current: v }, useEffect: fn => effects.push(fn),
  }))
  plugin.apply({ effect() {}, inject(_, fn) {
    fn({ 'remote:copilotAcp': { async quota() { calls++; return { ok: true, value: snapshot } } },
      slots: { inject(_, register) { register() }, register(_, component) { render = component } } })
  } })
  for (const expected of [1, 2, 2]) {
    refs = { blocked: calls === 2 }
    for (let i = 0; i < 5; i++) {
      index = 0; effects = []; render(); effects.at(-1)()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(calls, expected)
    }
  }
})
