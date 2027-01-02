import { createElement as h, useEffect, useRef, useSyncExternalStore } from 'react'
import { registerComposerQuotaSlot, ComposerQuotaPill, QuotaGroup, QuotaProgressBar } from 'dsh-provider-ui'

const interval = 5 * 60 * 1000
const messages = { stale: '上次结果', refreshing: '刷新中…', refresh: '刷新', settings: '设置' }

// One cache per client, not one CLI query per mounted chat or settings view.
function createFeed(remote) {
  const listeners = new Set()
  let state = { quota: null, loading: false, error: false, navigation: null }
  let pending, lastAttempt = 0
  function update(fields) {
    state = { ...state, ...fields }
    for (const fn of listeners) fn()
  }
  function query() {
    if (pending) return pending
    lastAttempt = Date.now()
    pending = Promise.resolve().then(() => remote.quota()).then(result => {
      if (result.ok && result.value.quota) update({ quota: result.value.quota, error: false })
      else update({ error: true })
      return result
    }).catch(() => {
      update({ error: true })
      return { ok: false, error: { message: '额度查询失败，请稍后刷新。' } }
    }).finally(() => { pending = undefined; update({ loading: false }) })
    update({ loading: true })
    return pending
  }
  function reset(result) {
    if (result.ok) { lastAttempt = 0; update({ quota: null, error: false }) }
    return result
  }
  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    snapshot: () => state,
    navigate: navigation => update({ navigation }),
    due: () => Math.max(0, lastAttempt + interval - Date.now()),
    api: { status: () => remote.status(), diagnose: () => remote.diagnose(), quota: query,
      restart: () => remote.restart().then(reset), save: value => remote.save(value).then(reset) },
  }
}

function resetLabel(time) {
  if (!time) return undefined
  const minutes = Math.ceil((time - Date.now()) / 60000)
  if (minutes <= 0) return '已到重置时间，请刷新'
  const hours = Math.floor(minutes / 60)
  const left = hours >= 24 ? `${Math.floor(hours / 24)} 天 ${hours % 24} 小时` : hours ? `${hours} 小时 ${minutes % 60} 分` : `${minutes} 分`
  return `${left}后重置 · ${new Date(time).toLocaleString('zh-CN', { hour12: false })}`
}

function Pill({ feed, pkg }) {
  const anchor = useRef(null)
  const { quota: q, loading, error, navigation } = useSyncExternalStore(feed.subscribe, feed.snapshot)
  useEffect(() => {
    const el = anchor.current, doc = el.ownerDocument, win = doc.defaultView
    let visible = !win.IntersectionObserver, timer, disposed = false
    function schedule() {
      clearTimeout(timer)
      if (disposed || !visible || doc.hidden) return
      if (!feed.due()) void feed.api.quota()
      timer = setTimeout(schedule, Math.max(100, feed.due()))
    }
    const observer = win.IntersectionObserver && new win.IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      schedule()
    })
    observer?.observe(el)
    doc.addEventListener('visibilitychange', schedule)
    schedule()
    return () => {
      disposed = true
      clearTimeout(timer)
      observer?.disconnect()
      doc.removeEventListener('visibilitychange', schedule)
    }
  }, [feed])
  const value = q?.unlimited ? '不限量' : q ? `${q.percent}%` : error ? '暂不可用' : '查询中…'
  const refresh = () => { void feed.api.quota() }
  const amount = q?.limit > 0 ? `约剩 ${Number((q.limit * q.percent / 100).toFixed(2))} / ${q.limit} ${q.unit}` : '套餐余量'
  return h('div', { ref: anchor, style: { display: 'flex', minWidth: 0 } },
    h(ComposerQuotaPill, {
      label: `Copilot · ${value}`, title: 'GitHub Copilot', ariaLabel: `Copilot 订阅额度 · ${value}`,
      percent: q?.percent ?? null, compact: 'auto', align: 'end', stale: error && !!q, unavailable: !q,
      onOpenChange: open => { if (open) refresh() }, onRefresh: refresh, refreshing: loading,
      refreshPlacement: 'header', refreshLabel: '刷新', showClose: false, settingsLabel: '设置',
      onOpenSettings: navigation ? () => navigation.openBundle(pkg) : undefined,
    },
    q && h(QuotaGroup, { title: '订阅额度' },
      h(QuotaProgressBar, { label: amount, valueText: value, percent: q.percent, subtitle: resetLabel(q.reset), stale: error })),
    error && h('div', { role: 'status' }, '刷新失败，请检查 Copilot 登录状态或稍后重试。'),
    !q && !error && h('div', { role: 'status' }, '正在查询订阅额度…'),
    q && h('small', { style: { opacity: 0.72 } }, `上次更新：${new Date(q.checked).toLocaleString('zh-CN', { hour12: false })}`)))
}

export function installQuota(scope, pkg) {
  const feed = createFeed(scope['remote:copilotAcp'])
  scope.inject?.(['pluginNavigation'], ctx => ctx.effect(() => {
    feed.navigate(ctx.pluginNavigation)
    return () => feed.navigate(null)
  }))
  scope.inject?.(['slots', 'modelDirectories'], ctx => {
    function Entry(props) {
      const store = ctx.modelDirectories.directoryFor(props.sessionId).store
      const active = useSyncExternalStore(fn => store.subscribe(fn), () => store.getSnapshot().current?.provider === 'copilot-acp')
      if (!active) return null
      return h(Pill, { feed, pkg, key: props.sessionId })
    }
    ctx.effect(() => registerComposerQuotaSlot(ctx, { id: 'copilot-acp-quota', order: 1003, messages, uiLocale: 'zh-CN' }, Entry))
  })
  return feed.api
}
