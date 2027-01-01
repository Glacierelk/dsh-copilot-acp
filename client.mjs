window.__ModuleLoader__.load({
  id: 'dsh-bundle-copilot-acp',
  factory(require) {
    const { createElement: h, useState, useRef, useEffect } = require('react')
    const pkg = 'dsh-bundle-copilot-acp', namespace = 'copilotAcp'
    const numbers = [
      ['maxConcurrent', '并发任务', 1, 8], ['maxSessions', '保留会话', 1, 16],
      ['idleSeconds', '空闲回收（秒）', 10, 3600], ['timeoutSeconds', '请求超时（秒）', 30, 3600],
      ['startupSeconds', '启动超时（秒）', 5, 120],
    ]
    function valid(s) {
      return ['path', 'brew'].includes(s?.cli) && ['tools', 'images', 'debug'].every(k => typeof s[k] === 'boolean') &&
        numbers.every(([k, , min, max]) => Number.isInteger(s[k]) && s[k] >= min && s[k] <= max)
    }
    const codec = (name, check) => ({ mode: 'strict', typeSymbol: `${pkg}#${name}`, create: () => ({ parse(value) {
      if (!check(value)) throw TypeError('Copilot ACP 数据格式不匹配')
      return value
    } }) })
    const descriptors = ['status', 'save', 'diagnose', 'restart', 'quota'].map(method => ({
      id: `${pkg}#${namespace}/${method}`, service: namespace, namespace, method, invocation: { kind: 'direct' },
      parameters: method === 'save' ? [{ name: 'request', wire: 'request', source: 'json', codec: codec('Settings', valid) }] : [],
      result: codec('Snapshot', v => valid(v?.settings) && v.stats && Array.isArray(v.models)),
    }))
    const border = '1px solid color-mix(in srgb,currentColor 16%,transparent)'
    const card = { border, borderRadius: 12, padding: 16, display: 'grid', gap: 14, minWidth: 0 }
    const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12 }
    const control = { font: 'inherit', color: 'inherit', background: 'transparent', border, borderRadius: 7, padding: '6px 10px' }
    const muted = { opacity: 0.75, fontSize: 12 }
    const grid = size => ({ display: 'grid', gap: 14, gridTemplateColumns: `repeat(auto-fit,minmax(min(100%,${size}px),1fr))` })
    const display = v => v === true ? '是' : v === false ? '否' : String(v ?? '—')
    function Panel({ api }) {
      const [data, update] = useState(null), [draft, edit] = useState(null)
      const [busy, pending] = useState(''), [error, fail] = useState(''), [notice, notify] = useState('')
      const lock = useRef(false), opened = useRef(false)
      async function run(method, silent = false) {
        if (lock.current) return
        lock.current = true
        if (!silent) { pending(method); notify('') }
        try {
          const result = await (method === 'save' ? api.save(draft) : api[method]())
          if (!result.ok) throw Error(result.error.message)
          update(result.value)
          if (method === 'save') edit(null)
          if (!silent) fail('')
          if (!silent) notify(({ quota: '订阅额度已更新', save: '设置已保存', restart: '运行时已重置，下次请求时启动', diagnose: '诊断已完成', status: '状态已刷新' })[method])
        } catch (e) { fail(e.message || '无法连接 Copilot ACP') }
        finally { lock.current = false; pending('') }
      }
      useEffect(() => {
        run('status', true)
        const timer = setInterval(() => { if (!document.hidden) run('status', true) }, 5000)
        return () => clearInterval(timer)
      }, [api])
      useEffect(() => {
        if (!data || opened.current) return
        opened.current = true
        if (!data.stats.blocked) void run('quota')
      }, [data, api])
      const s = draft ?? data?.settings, stats = data?.stats, d = data?.diagnostic, q = data?.quota
      const localTime = t => new Date(t).toLocaleString('zh-CN', { hour12: false })
      const occupied = Boolean(stats?.active || stats?.queued || stats?.parked)
      const set = (key, value) => edit({ ...s, [key]: value })
      const button = (label, name, disabled = false, primary = false) => h('button', {
        type: 'button', disabled: Boolean(busy || disabled), onClick: () => run(name),
        style: { ...control, cursor: busy || disabled ? 'default' : 'pointer', opacity: busy || disabled ? 0.5 : 1,
          ...(primary ? { background: '#166c61', color: 'white' } : {}) },
      }, busy === name ? '处理中…' : label)
      return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 16, fontSize: 14, lineHeight: 1.5, padding: '16px 0 32px', width: '90%', minWidth: 0, boxSizing: 'border-box', margin: '0 auto', overflowWrap: 'anywhere' } },
        h('div', { style: row }, h('strong', { style: { fontSize: 20, flex: 1 } }, 'Copilot ACP'), button('刷新', 'status')),
        h('div', { role: 'status', style: muted }, error || notice || (data ? '面板打开时每 5 秒刷新运行状态' : '正在连接宿主…')),
        data && h('section', { style: card },
          h('div', { style: row }, h('strong', { style: { flex: 1 } }, '订阅额度'), button(q ? '刷新额度' : '查询额度', 'quota', stats.blocked)),
          !q ? h('div', { style: muted }, busy === 'quota' ? '正在查询订阅额度…' : '打开页面时自动查询一次，不发送推理请求。') :
            h('div', { style: { display: 'grid', gap: 8 } },
              h('div', { style: row }, h('strong', { style: { fontSize: 22 } }, q.unlimited ? '不限量' : `剩余 ${q.percent}%`),
                !q.unlimited && q.limit > 0 && h('span', null, `约剩 ${Number((q.limit * q.percent / 100).toFixed(2))} / ${q.limit} ${q.unit}`)),
              !q.unlimited && h('progress', { 'aria-label': '套餐剩余比例', max: 100, value: q.percent, style: { width: '100%', accentColor: '#159678' } }),
              h('div', { style: muted }, `${q.reset ? `重置时间：${localTime(q.reset)} · ` : ''}上次查询：${localTime(q.checked)}`))),
        data && h('section', { style: card },
          h('strong', null, stats.blocked ? '已暂停启动 · 未确认进程回收' : occupied ? '任务运行中' : '空闲'),
          h('div', { style: grid(104) }, ...Object.entries({ active: '活动任务', parked: '等待工具', queued: '排队', sessions: '会话', processes: '进程', rssMB: 'RSS (MiB)', launches: '累计启动', reuses: '复用', restores: '历史恢复', failures: '失败' }).map(([k, title]) =>
            h('div', { key: k }, h('div', { style: muted }, title), h('strong', { style: { fontSize: 19, fontVariantNumeric: 'tabular-nums' } }, display(stats[k]))))),
          h('div', { style: muted }, 'RSS 可能是系统中所有 Copilot 进程的内存估算。')),
        data && h('section', { style: card },
          h('strong', null, '连接与模型'),
          h('div', null, data.models.map(id => `copilot-acp/${id}`).join(' · '), ' · 由 Copilot CLI 自动选择模型'),
          h('div', { style: row }, button('连接诊断', 'diagnose'), button('重启 ACP', 'restart', occupied)),
          d && h('div', { style: grid(140) }, ...Object.entries({ version: 'CLI 版本', login: '登录状态', acp: 'ACP', image: '图片输入', http: 'HTTP MCP' }).map(([k, title]) => h('div', { key: k }, h('span', { style: muted }, title + ' · '), display(d[k])))),
          d?.message && h('div', null, d.message)),
        data && h('section', { style: card },
          h('strong', null, '运行设置'),
          h('label', { style: row }, 'CLI 来源', h('select', { style: { ...control, maxWidth: '100%' }, value: s.cli, disabled: !!busy, onChange: e => set('cli', e.target.value) },
            h('option', { value: 'path' }, '系统 PATH · copilot'), h('option', { value: 'brew' }, 'Linuxbrew · /home/linuxbrew/.linuxbrew/bin/copilot'))),
          h('div', { style: grid(160) }, ...numbers.map(([k, title, min, max]) => h('label', { key: k, style: { display: 'grid', gap: 4 } }, title,
            h('input', { type: 'number', min, max, step: 1, style: { ...control, minWidth: 0 }, disabled: !!busy, value: s[k], onChange: e => set(k, e.target.value === '' ? '' : Number(e.target.value)) }),
            h('span', { style: muted }, `${min} – ${max}`)))),
          h('div', { style: row }, ...Object.entries({ tools: 'DSH 工具桥接', images: '图片输入', debug: '调试日志' }).map(([k, title]) =>
            h('label', { key: k }, h('input', { type: 'checkbox', checked: s[k], disabled: !!busy, onChange: e => set(k, e.target.checked) }), ' ', title))),
          h('div', { style: row }, button('保存设置', 'save', occupied || !draft || !valid(s), true),
            draft && h('button', { type: 'button', style: control, disabled: !!busy, onClick: () => edit(null) }, '撤销修改'),
            h('span', { style: muted }, !valid(s) ? '请在标注范围内输入整数。' : occupied ? '任务全部结束后才能保存或重启。' : '重启仅影响 Copilot ACP。'))))
    }
    return { name: pkg, inject: ['slots', 'remote'], apply(ctx) {
      ctx.effect(() => {
        const mounted = ctx.remote.$mount({ package: pkg, descriptors })
        mounted.catch(e => console.error('Copilot ACP 挂载失败', e))
        return () => mounted.then(dispose => dispose(), () => {})
      }, 'Copilot ACP: mount RPC')
      ctx.inject(['remote:copilotAcp'], scope => {
        const api = scope['remote:copilotAcp']
        scope.slots.inject('settings.section', () => scope.slots.register({
          name: 'settings.section', id: 'copilot-acp', order: 43, label: () => 'Copilot ACP',
        }, () => h(Panel, { api })))
      })
    } }
  },
})
