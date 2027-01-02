import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { createElement as h, act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

test('shipped composer: provider filter, open refresh, visible polling, cleanup', async t => {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true, runScripts: 'outside-only' })
  const { window } = dom, { document } = window
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.querySelector('main'))
  t.after(async () => { await act(async () => root.unmount()); window.close() })
  const require = createRequire(import.meta.url)
  let bundle, Entry, provider = 'antigravity-acp', calls = 0, fail = false, opened
  const listeners = new Set(), timers = new Map()
  let now = Date.now()
  window.Date.now = () => now
  window.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn }
  window.clearTimeout = fn => timers.delete(fn)
  window.__ModuleLoader__ = { load(b) { bundle = b } }
  window.eval(await readFile(new URL('./dist/client.js', import.meta.url), 'utf8'))
  const plugin = bundle.factory(id => {
    assert.ok(['react','react-dom','react/jsx-runtime'].includes(id), id)
    return require(id)
  })
  const store = { getSnapshot: () => ({ current: { provider } }), subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
  const ctx = {
    modelDirectories: { directoryFor(id) { assert.equal(id, 'chat'); return { store } } },
    'remote:copilotAcp': { async quota() {
      calls++
      if (fail) return { ok: false }
      return { ok: true, value: { quota: { percent: 75, unit: 'AI 点数', limit: 100, checked: now, reset: now + 3600000 } } }
    } },
    pluginNavigation: { openBundle(name) { opened = name } },
    inject(_, fn) { fn(ctx); return { dispose() {} } }, effect(fn) { fn() },
    remote: { async $mount() { return () => {} } },
    slots: { inject(_, fn) { fn(); return () => {} }, register(meta, component) {
      if (meta.id === 'copilot-acp-quota') { assert.equal(meta.name, 'conversation.input.right'); Entry = component }
      return () => {}
    } },
  }
  plugin.apply(ctx)
  const select = name => act(async () => { provider = name; for (const fn of [...listeners]) fn() })
  const pill = () => document.querySelector('.dp2-quota-pill')
  const click = node => act(async () => node.click())
  await act(async () => root.render(h(StrictMode, null, h(Entry, { sessionId: 'chat', useDocumentPortal: () => ({ children }) => children,
    useDocumentViewport: () => undefined, useTheme: () => 'light', useMobile: () => false }))))
  assert.equal(pill(), null); assert.equal(calls, 0)
  await select('copilot-acp'); assert.equal(calls, 1); assert.match(pill().textContent, /Copilot · 75%/)
  await click(pill()); assert.equal(calls, 2); assert.match(document.body.textContent, /约剩 75 \/ 100 AI 点数/)
  assert.match(document.body.textContent, /后重置/)
  fail = true
  await click([...document.querySelectorAll('button')].find(b => b.textContent.includes('刷新')))
  assert.equal(calls, 3); assert.match(document.body.textContent, /刷新失败/); assert.match(pill().textContent,/75%/)
  await click([...document.querySelectorAll('button')].find(b => b.textContent.includes('设置')))
  assert.equal(opened, bundle.id)
  fail = false
  const tick = async () => {
    const fn = [...timers.keys()].find(f => timers.get(f) === 300000)
    assert.ok(fn); timers.delete(fn); now += 300000; await act(async () => fn())
  }
  await tick(); assert.equal(calls, 4)
  const hide = hidden => act(async () => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  await hide(true); now += 350000; assert.ok(![...timers.values()].includes(300000)); assert.equal(calls, 4)
  await hide(false); assert.equal(calls, 5)
  await select('antigravity-acp'); assert.equal(pill(), null); assert.ok(![...timers.values()].includes(300000))
  await hide(false); assert.equal(calls, 5)
})
