// ═══════════════════════════════════════════════════════════════════════════
// dsh-context-optimize — Client 半侧：侧边栏「上下文大纲」
//
// 主路径：装到用户当前的侧边栏（dsh-better-sidebar 的 `ctx.betterSidebar`
//   registerTab），作为独立一页。
// 回退路径：没有 betterSidebar 时，退化成输入框 dock 里的一行窄轴
//   （只用官方插槽注入面，不碰私有 API）。
//
// 数据来源：本插件 Host 半侧（压缩后端）自己记的折叠历史，
//   GET /context-optimize/outline?session=<id>。
//   为什么不用 `useProjection` / `useChat`：侧边栏 tab 的 props 里没有这两个
//   插槽钩子，只有 ctx / store / scope / tab / visible；与其猜客户端内部
//   结构，不如让 Host 报它自己确知的事实。
//   拿不到的数字一律显示「—」，不估算、不编。
// ═══════════════════════════════════════════════════════════════════════════
window.__ModuleLoader__.load({
  id: 'dsh-context-optimize',
  factory: (require) => {
    const React = require('react')

    const NS = 'dsh-context-optimize'
    const VERSION = '0.1.0'
    const ENDPOINT = '/context-optimize/outline'
    /** 只有这个 preset 才有折叠，其它模式看大纲没有意义。 */
    const OPTIMIZE_PRESET = 'context-optimize'
    const POLL_MS = 5000
    const log = (...args) => console.log('[context-optimize]', ...args)

    const DICT = {
      zh: {
        tab: '上下文大纲',
        tabDesc: '本会话的折叠状态：折了几段、多少 token、还要几步才允许再折',
        title: '上下文大纲',
        summary: '已折叠 {n} 段 · {t} tok · {nodes} 节点',
        autoRule: '自动折叠：上下文约达到 {p}% 即触发，近期约 {r}% 原文逐字保留',
        none: '这个会话还没有折叠。',
        noneHint: '上下文约达到 {p}% 且距上次折叠已过 {n} 个工具步后，最早的平衡区间会自动折成一页卡片。',
        gateReady: '现在可折（已过 {n} 个工具步）',
        gateWait: '距下次可折还需 {n} 个工具步',
        entry: '{t} tok · {nodes} 节点 · {time}',
        triggerPressure: '压力触发',
        triggerOverflow: '溢出恢复',
        triggerManual: '手动触发',
        loadFailed: '读取折叠状态失败',
        unknown: '—',
        mode: '当前模式：{name}',
        modeHint: '这一页只对「上下文优化」模式有意义；当前模式不折叠历史，所以没有大纲可看。',
        optimizeName: '上下文优化',
        unknownMode: '未知',
      },
      en: {
        tab: 'Context outline',
        tabDesc: 'Folding state for this session: spans, tokens, and the gate countdown',
        title: 'Context outline',
        summary: '{n} spans folded · {t} tok · {nodes} nodes',
        autoRule: 'Auto-fold at ~{p}% context; the newest ~{r}% stays verbatim',
        none: 'Nothing folded in this session yet.',
        noneHint: 'At ~{p}% context and after {n} tool steps since the last fold, the oldest balanced span automatically becomes a card.',
        gateReady: 'foldable now ({n} tool steps)',
        gateWait: '{n} more tool steps before the next fold',
        entry: '{t} tok · {nodes} nodes · {time}',
        triggerPressure: 'pressure',
        triggerOverflow: 'overflow recovery',
        triggerManual: 'manual',
        loadFailed: 'failed to read folding state',
        unknown: '—',
        mode: 'Mode: {name}',
        modeHint: 'This page only matters in the Context Optimize mode; the current mode does not fold history.',
        optimizeName: 'Context Optimize',
        unknownMode: 'unknown',
      },
    }

    const CSS = `
.dco-panel { display: flex; flex-direction: column; gap: 10px; padding: 12px; font-size: 12px;
  color: var(--dsw-alias-label-secondary, rgba(0,0,0,.62)); height: 100%; overflow: auto; box-sizing: border-box; }
.dco-panel__head { display: flex; align-items: baseline; gap: 8px; }
.dco-panel__title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, rgba(0,0,0,.88)); }
.dco-panel__sum { font-variant-numeric: tabular-nums; }
.dco-panel__axis { position: relative; border-left: 2px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12));
  padding-left: 12px; display: flex; flex-direction: column; gap: 8px; margin: 2px 0 2px 4px; }
.dco-panel__node { position: relative; }
.dco-panel__dot { position: absolute; left: -19px; top: 4px; width: 8px; height: 8px; border-radius: 50%;
  background: var(--dsw-alias-label-primary, rgba(0,0,0,.8)); }
.dco-panel__entry { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary, rgba(0,0,0,.8)); }
.dco-panel__meta { opacity: .7; }
.dco-panel__gate { margin-top: auto; padding-top: 8px; opacity: .8; }
.dco-panel__mode { font-variant-numeric: tabular-nums; opacity: .9; }
.dco-panel__err { color: var(--dsw-alias-label-warning, #b45309); }
`

    function injectStyleOnce() {
      if (typeof document === 'undefined') return
      if (document.getElementById(`${NS}:style`)) return
      const style = document.createElement('style')
      style.id = `${NS}:style`
      style.textContent = CSS
      document.head.appendChild(style)
    }

    // ── 纯函数（可测）──────────────────────────────────────────────────────

    function formatTokens(value) {
      if (!Number.isFinite(value)) return '—'
      if (value >= 1000) return `${(value / 1000).toFixed(1)}K`
      return String(value)
    }

    function formatTime(at) {
      const date = new Date(Number(at))
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function translate(dict, template, params) {
      const text = dict[template] ?? template
      return text.replace(/\{(\w+)\}/g, (_, key) => String(params?.[key] ?? `{${key}}`))
    }

    /** 把 Host 的 outline 载荷整理成渲染用的行；缺字段一律降级为「—」。 */
    function outlineRows(payload) {
      const entries = Array.isArray(payload?.entries) ? payload.entries : []
      return entries.map((entry) => ({
        tokens: formatTokens(Number(entry?.tokens)),
        nodes: Number.isFinite(Number(entry?.nodes)) ? String(Number(entry.nodes)) : '—',
        time: formatTime(entry?.at),
        trigger: entry?.trigger === 'context-overflow' || entry?.trigger === 'overflow'
          ? 'overflow'
          : entry?.trigger === 'manual' ? 'manual' : 'pressure',
      }))
    }

    /** 是否已经可以再折（与 Host 闸门口径一致，仅用于展示）。 */
    function gateState(payload) {
      const min = Number(payload?.minToolSteps ?? 0)
      const steps = Number(payload?.stepsSinceFold ?? 0)
      if (!Number.isFinite(min) || min <= 0) return { ready: true, remaining: 0, min, steps }
      return { ready: steps >= min, remaining: Math.max(0, min - steps), min, steps }
    }

    // ── 侧边栏页 ───────────────────────────────────────────────────────────

    function OutlinePanel(props) {
      const { scope, visible, labels } = props
      const dict = resolveDict(labels)
      const sessionId = scope?.sessionId
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        if (sessionId === undefined || sessionId === null) return undefined
        let alive = true
        const load = async () => {
          try {
            const response = await fetch(`${ENDPOINT}?session=${encodeURIComponent(String(sessionId))}`)
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            if (alive) { setState(payload); setError(null) }
          } catch (failure) {
            if (alive) setError(String(failure?.message ?? failure))
          }
        }
        void load()
        const timer = setInterval(load, POLL_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [sessionId])

      const folded = Number(state?.folded ?? 0)
      const rows = outlineRows(state)
      const gate = gateState(state)
      const modeView = describeMode(dict, state?.preset)
      const thresholdPercent = Math.round(Number(state?.thresholdRatio ?? 0.25) * 100)
      const retainPercent = Math.round(Number(state?.retainRatio ?? 0.16) * 100)
      const minSteps = gate.min || 3
      const triggerLabel = (trigger) => trigger === 'overflow'
        ? dict.triggerOverflow
        : trigger === 'manual' ? dict.triggerManual : dict.triggerPressure

      let content
      if (!modeView.optimize) {
        content = React.createElement('div', { className: 'dco-panel__meta' }, dict.modeHint)
      } else {
        const rule = React.createElement('div', { className: 'dco-panel__meta' },
          translate(dict, 'autoRule', { p: thresholdPercent, r: retainPercent }))
        if (folded === 0) {
          content = React.createElement(React.Fragment, null,
            rule,
            React.createElement('div', null,
              React.createElement('div', null, dict.none),
              React.createElement('div', { className: 'dco-panel__meta' },
                translate(dict, 'noneHint', { n: minSteps, p: thresholdPercent }))))
        } else {
          content = React.createElement(React.Fragment, null,
            rule,
            React.createElement('div', { className: 'dco-panel__axis' },
              rows.map((row, index) => React.createElement('div', { className: 'dco-panel__node', key: index },
                React.createElement('span', { className: 'dco-panel__dot' }),
                React.createElement('div', { className: 'dco-panel__entry' },
                  translate(dict, 'entry', { t: row.tokens, nodes: row.nodes, time: row.time })),
                React.createElement('div', { className: 'dco-panel__meta' },
                  triggerLabel(row.trigger))))))
        }
      }

      return React.createElement('div', { className: 'dco-panel' },
        React.createElement('div', { className: 'dco-panel__head' },
          React.createElement('span', { className: 'dco-panel__title' }, dict.title),
          React.createElement('span', { className: 'dco-panel__sum' },
            modeView.optimize && folded > 0
              ? translate(dict, 'summary', { n: folded, t: formatTokens(Number(state?.tokens)), nodes: Number(state?.nodes ?? 0) })
              : '')),

        // 模式判定：不是「上下文优化」模式就没有折叠，不显示大纲，只说明一句。
        React.createElement('div', { className: 'dco-panel__mode' },
          translate(dict, 'mode', { name: modeView.label })),

        error !== null ? React.createElement('div', { className: 'dco-panel__err' }, `${dict.loadFailed}: ${error}`) : null,
        content,
        modeView.optimize
          ? React.createElement('div', { className: 'dco-panel__gate' },
            gate.ready
              ? translate(dict, 'gateReady', { n: gate.steps })
              : translate(dict, 'gateWait', { n: gate.remaining }))
          : null)
    }

    /** 当前模式是否上下文优化；preset id 读不到时按「不是」处理（宁可少显示）。 */
    function describeMode(dict, preset) {
      const id = typeof preset === 'string' ? preset : ''
      if (id === '') return { id, optimize: false, label: dict.unknownMode }
      if (id === OPTIMIZE_PRESET) return { id, optimize: true, label: dict.optimizeName }
      return { id, optimize: false, label: id }
    }

    // ── 公共 ───────────────────────────────────────────────────────────────

    function resolveDict(labels) {
      const injected = labels && typeof labels.get === 'function' ? labels.get() : labels
      return injected && typeof injected.title === 'string' ? injected : DICT.zh
    }

    const inject = ['locale']

    function apply(ctx) {
      injectStyleOnce()
      const locale = ctx.get('locale')
      const localeOf = () => (locale && typeof locale.getLocale === 'function' && locale.getLocale().active === 'en' ? 'en' : 'zh')

      const createStore = (initial) => {
        let value = initial
        const listeners = new Set()
        return {
          get: () => value,
          set: (next) => { value = next; for (const listener of listeners) listener() },
          subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        }
      }
      const labels = createStore(DICT[localeOf()])

      ctx.effect(() => {
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        return locale.subscribe(() => labels.set(DICT[localeOf()]))
      }, `${NS}: locale`)

      // betterSidebar 是可选服务，注册顺序不保证先于本插件：用 ctx.inject 等它出现，
      // 而不是 apply 时 ctx.get 一次（那样会静默落到别的宿主位置）。
      ctx.inject(['betterSidebar'], (scope) => {
        const sidebar = scope.betterSidebar
        if (!sidebar || typeof sidebar.registerTab !== 'function') {
          log('betterSidebar 不可用，上下文大纲页不挂载')
          return
        }
        scope.effect(() => sidebar.registerTab({
          id: 'dsh-context-optimize:outline',
          title: () => labels.get().tab,
          description: () => labels.get().tabDesc,
          order: 60,
          component: (props) => React.createElement(OutlinePanel, { ...props, labels }),
        }))
        log(`ready (v${VERSION})：侧边栏 tab dsh-context-optimize:outline`)
      })
    }

    // 仅供 test/ 使用：不参与运行时契约。
    const __internals = {
      NS, VERSION, DICT, ENDPOINT, OPTIMIZE_PRESET,
      formatTokens, formatTime, translate, outlineRows, gateState, describeMode,
    }

    return { name: NS, inject, apply, __internals }
  },
})
