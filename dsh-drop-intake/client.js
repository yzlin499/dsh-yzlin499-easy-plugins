// ═══════════════════════════════════════════════════════════════════════════
// dsh-drop-intake — Client 半侧（__ModuleLoader__ 静态格式，由 dsh-client-modules 提供）
//
// 一、这个插件解决什么问题
//   DSH 官方的拖放接收只有一条链路（`@deepseek-ai/dsh-client-ui-attachment` 的
//   `installDocumentDropEvents`），它只认两种负载：
//     · `dataTransfer.types` 含 `Files`（操作系统文件）
//     · 含 `application/x-dsh-file`（DSH 自己内部拖图）
//   其余一律 `return`，不 preventDefault，交给浏览器默认行为 —— 于是「从微信 / QQ /
//   飞书 / UE 拖一段内容进来」到底会得到什么，**没有任何地方能看见**。
//
//   在写接收规则之前，必须先知道事实。本插件就是这个「探针」：
//   在 document 的**捕获阶段**旁挂 dragenter / dragover / dragleave / drop / dragend，
//   把浏览器交给 DSH 的 DataTransfer 原样抓出来 —— types、每个 item 的 kind/type、
//   `getAsFile()` 的文件、`webkitGetAsEntry()` 的目录 entry、`getData()` 的字符串负载
//   （text/plain、text/html、text/uri-list、DownloadURL…）、effectAllowed / dropEffect，
//   以及落点元素。
//
// 二、为什么是捕获阶段
//   document 上的捕获监听先于冒泡监听执行，所以官方那条链路还没跑，我们就已经拿到了
//   原始负载。我们**不 stopPropagation**，官方该收的照样收 —— 探针只观察，不改变
//   文件拖放的结果。
//
//   唯一的干预是 `preventDefault()`（可关）：不拦的话，拖一个链接进来 Electron 窗口
//   会被整个导航走，探针还没看清页面就没了。拦截只影响「浏览器默认行为」，不影响
//   其它监听器。
//
// 三、怎么用
//   右下角一颗「拖放探针」小胶囊 —— 点一下布防（变强调色），然后从任意 app 往 DSH 里
//   拖东西，面板会列出浏览器实际收到的全部内容，点「复制 JSON」即可把结果贴回来。
//   再点一下撤防，DSH 恢复原样。
//
// 四、安全
//   面板里所有外来内容一律走 `textContent`，绝不 `innerHTML` —— 拖进来的 HTML 是
//   不可信数据，只当字符串看。
// ═══════════════════════════════════════════════════════════════════════════
window.__ModuleLoader__.load({
  id: 'dsh-drop-intake',
  factory: () => {
    const NS = 'dsh-drop-intake'
    const VERSION = '0.1.0'
    const log = (...args) => console.log('[drop-intake]', ...args)

    /** 单个字符串负载最多预览多少字符（超出截断并标注总长） */
    const DEFAULT_MAX_PREVIEW_CHARS = 2000
    /** 单个事件最多描述多少个 item（防御异常来源） */
    const MAX_ITEMS = 64
    /** dragover 阶段的刷新节流（ms）：dragover 每秒几十次，没必要每次都重排 DOM */
    const OVER_THROTTLE_MS = 120
    /** 布防状态与「是否拦截默认行为」的持久化键 */
    const STORAGE_KEY = 'dsh-drop-intake:v1'

    // ── 文案 ───────────────────────────────────────────────────────────────
    const DICT = {
      zh: {
        chip: '拖放探针',
        title: '拖放探针',
        armed: '已布防',
        disarmed: '未布防',
        arm: '布防',
        disarm: '撤防',
        intercept: '拦截默认行为',
        interceptHint: '开启时阻止浏览器原生拖放（例如拖链接把窗口导航走）；关闭则只观察。',
        copy: '复制 JSON',
        copied: '已复制',
        copyFailed: '复制失败',
        clear: '清空',
        close: '收起',
        empty: '还没有捕获到拖放。点「布防」后从其它 app 拖东西进来。',
        noTypes: '（无类型）',
        filesCount: '{count} 个文件',
        itemsCount: '{count} 项',
        sectionTypes: 'types',
        sectionItems: 'items',
        sectionFiles: 'files',
        sectionStrings: '字符串负载',
        sectionTarget: '落点',
        sectionRaw: '原始 JSON',
        phaseOver: '拖动中',
        phaseDrop: '已放下',
        inComposer: '输入框内',
        outsideComposer: '输入框外',
      },
      en: {
        chip: 'Drop probe',
        title: 'Drop probe',
        armed: 'Armed',
        disarmed: 'Idle',
        arm: 'Arm',
        disarm: 'Disarm',
        intercept: 'Intercept default',
        interceptHint: 'When on, the browser default drag/drop is prevented (so a dropped link cannot navigate the window away). When off, the probe only observes.',
        copy: 'Copy JSON',
        copied: 'Copied',
        copyFailed: 'Copy failed',
        clear: 'Clear',
        close: 'Collapse',
        empty: 'Nothing captured yet. Arm the probe, then drag something in from another app.',
        noTypes: '(no types)',
        filesCount: '{count} files',
        itemsCount: '{count} items',
        sectionTypes: 'types',
        sectionItems: 'items',
        sectionFiles: 'files',
        sectionStrings: 'string payloads',
        sectionTarget: 'target',
        sectionRaw: 'raw JSON',
        phaseOver: 'dragging',
        phaseDrop: 'dropped',
        inComposer: 'inside composer',
        outsideComposer: 'outside composer',
      },
    }

    // ── 纯逻辑（test/ 直接测，不碰 DOM）────────────────────────────────────
    function isRecord(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    /** 截断长字符串，并标注原始长度，避免面板被一坨 HTML 撑爆 */
    function truncate(text, max) {
      const value = typeof text === 'string' ? text : String(text ?? '')
      if (!Number.isFinite(max) || max <= 0) return value
      if (value.length <= max) return value
      return `${value.slice(0, max)}…（共 ${value.length} 字符）`
    }

    /** 人类可读的字节数（探针面板里看文件大小用） */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${Math.round(bytes)} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = bytes / 1024
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      return `${Math.round(value * 10) / 10} ${units[index]}`
    }

    /** 一个 File 的可序列化快照（不保留 File 本体，报告要能 JSON.stringify） */
    function describeFile(file) {
      if (!isRecord(file) && (typeof file !== 'object' || file === null)) return null
      return {
        name: typeof file.name === 'string' ? file.name : '',
        size: typeof file.size === 'number' ? file.size : 0,
        type: typeof file.type === 'string' ? file.type : '',
        lastModified: typeof file.lastModified === 'number' ? file.lastModified : 0,
      }
    }

    /** 一个 FileSystemEntry 的可序列化快照（目录拖放只能靠它区分） */
    function describeEntry(entry) {
      if (typeof entry !== 'object' || entry === null) return null
      return {
        name: typeof entry.name === 'string' ? entry.name : '',
        isFile: entry.isFile === true,
        isDirectory: entry.isDirectory === true,
        fullPath: typeof entry.fullPath === 'string' ? entry.fullPath : '',
      }
    }

    /** 落点元素的简短描述：拖到输入框里还是别处，决定了后续该往哪条链路接 */
    function describeTarget(target) {
      if (typeof target !== 'object' || target === null) return null
      const tagName = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : ''
      if (tagName === '') return null
      const className = typeof target.className === 'string' ? target.className.trim().slice(0, 120) : ''
      const inComposer = typeof target.closest === 'function' && target.closest('[data-composer-card]') !== null
      return { tag: tagName, className, inComposer }
    }

    /**
     * 把一次拖放事件压成可 JSON 序列化的报告。
     *
     * `phase` 区分两个阶段，因为浏览器对它们的约束不同：
     *   · `over`（dragenter / dragover）：只有 `types` 和 `items` 的元信息可读，
     *     `getData()` 在保护模式下返回空串 —— 这是规范行为，不是 bug。
     *   · `drop`：`getData()` 才拿得到真正的字符串负载。
     *
     * @param dataTransfer - 事件上的 DataTransfer（可能为 null）
     * @param options - `phase` / `maxPreviewChars` / `now` / `target`
     * @returns 可 JSON.stringify 的报告对象
     */
    function buildReport(dataTransfer, options = {}) {
      const maxChars = Number.isFinite(options.maxPreviewChars) ? options.maxPreviewChars : DEFAULT_MAX_PREVIEW_CHARS
      const phase = options.phase === 'drop' ? 'drop' : 'over'
      const transfer = isRecord(dataTransfer) || (typeof dataTransfer === 'object' && dataTransfer !== null)
        ? dataTransfer
        : null

      const types = transfer !== null && transfer.types != null ? Array.from(transfer.types).map(String) : []

      const items = []
      const rawItems = transfer !== null && transfer.items != null ? Array.from(transfer.items) : []
      for (let index = 0; index < rawItems.length && index < MAX_ITEMS; index += 1) {
        const item = rawItems[index]
        if (typeof item !== 'object' || item === null) continue
        const record = {
          index,
          kind: typeof item.kind === 'string' ? item.kind : '',
          type: typeof item.type === 'string' ? item.type : '',
        }
        if (typeof item.getAsFile === 'function') {
          try {
            const file = item.getAsFile()
            if (file !== null && file !== undefined) record.file = describeFile(file)
          } catch (error) {
            record.fileError = String((error && error.message) || error)
          }
        }
        if (typeof item.webkitGetAsEntry === 'function') {
          try {
            const entry = item.webkitGetAsEntry()
            if (entry !== null && entry !== undefined) record.entry = describeEntry(entry)
          } catch (error) {
            record.entryError = String((error && error.message) || error)
          }
        }
        items.push(record)
      }

      const files = transfer !== null && transfer.files != null
        ? Array.from(transfer.files).map(describeFile).filter((file) => file !== null)
        : []

      // 字符串负载只在 drop 阶段可读；`Files` 不是字符串类型，跳过。
      const strings = {}
      if (phase === 'drop' && transfer !== null && typeof transfer.getData === 'function') {
        for (const type of types) {
          if (type === 'Files') continue
          let value = ''
          try {
            value = transfer.getData(type)
          } catch {
            continue
          }
          if (typeof value === 'string' && value !== '') strings[type] = truncate(value, maxChars)
        }
      }

      const now = Number.isFinite(options.now) ? options.now : Date.now()
      return {
        at: new Date(now).toISOString(),
        phase,
        types,
        effectAllowed: transfer !== null && typeof transfer.effectAllowed === 'string' ? transfer.effectAllowed : '',
        dropEffect: transfer !== null && typeof transfer.dropEffect === 'string' ? transfer.dropEffect : '',
        files,
        items,
        strings,
        target: describeTarget(options.target),
      }
    }

    /** 面板折叠时的一行摘要 */
    function summarize(report, dict) {
      const labels = isRecord(dict) ? dict : DICT.zh
      if (!isRecord(report)) return ''
      const parts = []
      const types = Array.isArray(report.types) ? report.types : []
      parts.push(types.length === 0 ? labels.noTypes : types.join(' + '))
      const files = Array.isArray(report.files) ? report.files : []
      if (files.length > 0) parts.push(labels.filesCount.replace('{count}', String(files.length)))
      const items = Array.isArray(report.items) ? report.items : []
      if (items.length > 0) parts.push(labels.itemsCount.replace('{count}', String(items.length)))
      return parts.join(' · ')
    }

    /**
     * 在 document 的捕获阶段挂一套拖放监听。
     * 抽成独立函数是为了让 test/ 用假 document 断言「挂了什么、撤了什么」。
     * @param document - 目标 document
     * @param handlers - `{ dragenter, dragover, dragleave, drop, dragend }`
     * @returns 逐个移除这五个监听的清理函数
     */
    function installDocumentProbe(document, handlers) {
      const bound = [
        ['dragenter', handlers.dragenter],
        ['dragover', handlers.dragover],
        ['dragleave', handlers.dragleave],
        ['drop', handlers.drop],
        ['dragend', handlers.dragend],
      ].filter(([, handler]) => typeof handler === 'function')
      for (const [type, handler] of bound) document.addEventListener(type, handler, true)
      return () => {
        for (const [type, handler] of bound) document.removeEventListener(type, handler, true)
      }
    }

    // ── 样式（用 --dsw-alias-* 主题变量，浅深两套自动跟随）───────────────
    const CSS_TEXT = [
      '.di-chip,.di-panel{position:fixed;right:16px;bottom:16px;z-index:2147483000;box-sizing:border-box;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#3c3c43)}',
      '.di-chip{display:inline-flex;align-items:center;gap:6px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:999px;background:var(--dsw-specific-menu,#fff);box-shadow:var(--dsw-elevation-prominent,0 4px 16px rgba(0,0,0,.16));padding:5px 12px;cursor:pointer;font-weight:500}',
      '.di-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.di-chip[data-armed=true]{border-color:var(--dsw-alias-state-warn-primary,#d97706);color:var(--dsw-alias-state-warn-label,#b45309);background:var(--dsw-alias-state-warn-bg,rgba(217,119,6,.1))}',
      '.di-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9ca3af);flex:none}',
      '.di-chip[data-armed=true] .di-dot{background:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.di-panel{display:flex;flex-direction:column;width:min(560px,calc(100vw - 32px));max-height:min(72vh,660px);border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-specific-menu,#fff);box-shadow:var(--dsw-elevation-prominent,0 8px 32px rgba(0,0,0,.18));overflow:hidden}',
      '.di-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));flex:none}',
      '.di-title{font-weight:600;color:var(--dsw-alias-label-primary,#111)}',
      '.di-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-tertiary,#6b7280);white-space:nowrap}',
      '.di-spacer{flex:1 1 auto}',
      '.di-btn{appearance:none;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:var(--dsw-radius-sm,6px);background:transparent;color:inherit;font:inherit;font-size:11px;padding:2px 8px;cursor:pointer;white-space:nowrap}',
      '.di-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.di-btn[data-active=true]{border-color:var(--dsw-alias-state-warn-primary,#d97706);color:var(--dsw-alias-state-warn-label,#b45309)}',
      '.di-body{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:10px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.di-empty{color:var(--dsw-alias-label-tertiary,#6b7280);padding:6px 0}',
      '.di-summary{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#111);word-break:break-all}',
      '.di-section{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.di-label{font-size:11px;text-transform:none;color:var(--dsw-alias-label-tertiary,#6b7280);font-weight:600}',
      '.di-chips{display:flex;flex-wrap:wrap;gap:4px}',
      '.di-type{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;padding:1px 6px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));word-break:break-all}',
      '.di-type[data-files=true]{background:var(--dsw-alias-state-success-bg,rgba(16,185,129,.12));color:var(--dsw-alias-state-success-label,#047857)}',
      '.di-list{margin:0;padding-left:16px;display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.di-list li{word-break:break-all}',
      '.di-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}',
      '.di-dim{color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.di-pre{margin:0;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.04));font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all;max-height:220px;overflow:auto}',
      '.di-details summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px;font-weight:600}',
      '.di-details[open] summary{margin-bottom:4px}',
    ].join('')

    function injectStyleOnce(document) {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return
      const tagId = `${NS}/style`
      if (typeof document.querySelector === 'function'
        && document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS_TEXT
      if (document.head && typeof document.head.appendChild === 'function') document.head.appendChild(tag)
    }

    // ── 小工具 ─────────────────────────────────────────────────────────────
    /** 极简建元素：属性里 `dataset` / `text` 走特殊通道，其余当 attribute */
    function el(document, tag, props, children) {
      const node = document.createElement(tag)
      for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null) continue
        if (key === 'text') {
          node.textContent = String(value)
          continue
        }
        if (key === 'dataset') {
          for (const [name, data] of Object.entries(value)) node.dataset[name] = String(data)
          continue
        }
        if (key === 'onClick') {
          node.addEventListener('click', value)
          continue
        }
        node.setAttribute(key, String(value))
      }
      for (const child of children ?? []) {
        if (child === null || child === undefined) continue
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
      }
      return node
    }

    function loadState() {
      if (typeof localStorage === 'undefined') return { armed: false, intercept: true }
      try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
        if (!isRecord(parsed)) return { armed: false, intercept: true }
        return { armed: parsed.armed === true, intercept: parsed.intercept !== false }
      } catch {
        return { armed: false, intercept: true }
      }
    }

    function saveState(state) {
      if (typeof localStorage === 'undefined') return
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
      } catch (error) {
        log('保存布防状态失败:', String((error && error.message) || error))
      }
    }

    async function copyText(text) {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text)
          return true
        } catch {
          // 落到下面的 textarea 兜底
        }
      }
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      try {
        area.select()
        return typeof document.execCommand === 'function' ? document.execCommand('copy') : false
      } catch {
        return false
      } finally {
        document.body.removeChild(area)
      }
    }

    // ── 挂载 ───────────────────────────────────────────────────────────────
    const inject = ['locale']

    function apply(ctx) {
      if (typeof document === 'undefined' || typeof document.body === 'undefined') {
        log('没有 document（非浏览器环境），跳过')
        return
      }
      injectStyleOnce(document)

      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
      const localeOf = () => (locale && typeof locale.getLocale === 'function' && locale.getLocale().active === 'en' ? 'en' : 'zh')
      let dict = DICT[localeOf()]

      const state = loadState()
      /** 最近一次报告（面板内容源） */
      let report = null
      /** 面板是否展开 */
      let open = false
      let lastOverAt = 0
      let copiedTimer = null

      // ── DOM 骨架 ────────────────────────────────────────────────────────
      const chip = el(document, 'button', {
        type: 'button',
        class: 'di-chip',
        title: dict.chip,
        dataset: { plugin: NS, role: 'chip', armed: String(state.armed) },
      }, [
        el(document, 'span', { class: 'di-dot', 'aria-hidden': 'true' }),
        el(document, 'span', { text: dict.chip }),
      ])

      const head = el(document, 'div', { class: 'di-head' })
      const body = el(document, 'div', { class: 'di-body' })
      const panel = el(document, 'div', {
        class: 'di-panel',
        role: 'dialog',
        'aria-label': dict.title,
        dataset: { plugin: NS, role: 'panel' },
      }, [head, body])
      panel.style.display = 'none'

      const titleNode = el(document, 'span', { class: 'di-title', text: dict.title })
      const badgeNode = el(document, 'span', { class: 'di-badge' })
      const interceptButton = el(document, 'button', {
        type: 'button',
        class: 'di-btn',
        title: dict.interceptHint,
        dataset: { role: 'intercept' },
      }, [dict.intercept])
      const copyButton = el(document, 'button', { type: 'button', class: 'di-btn', dataset: { role: 'copy' } }, [dict.copy])
      const clearButton = el(document, 'button', { type: 'button', class: 'di-btn', dataset: { role: 'clear' } }, [dict.clear])
      const closeButton = el(document, 'button', { type: 'button', class: 'di-btn', dataset: { role: 'close' } }, [dict.close])
      head.append(titleNode, badgeNode, el(document, 'span', { class: 'di-spacer' }), interceptButton, copyButton, clearButton, closeButton)

      // ── 渲染 ────────────────────────────────────────────────────────────
      function renderBadge() {
        badgeNode.textContent = state.armed ? dict.armed : dict.disarmed
        chip.dataset.armed = String(state.armed)
        interceptButton.dataset.active = String(state.intercept)
        interceptButton.textContent = dict.intercept
        copyButton.textContent = dict.copy
        clearButton.textContent = dict.clear
        closeButton.textContent = dict.close
        titleNode.textContent = dict.title
        chip.title = dict.chip
      }

      function renderBody() {
        body.replaceChildren()
        if (report === null) {
          body.appendChild(el(document, 'div', { class: 'di-empty', text: dict.empty }))
          return
        }

        const phaseLabel = report.phase === 'drop' ? dict.phaseDrop : dict.phaseOver
        const where = report.target === null || report.target === undefined
          ? ''
          : ` · ${report.target.inComposer ? dict.inComposer : dict.outsideComposer}`
        body.appendChild(el(document, 'div', { class: 'di-summary' }, [
          el(document, 'span', { class: 'di-badge', text: phaseLabel }),
          `  ${summarize(report, dict)}${where}`,
        ]))

        // types
        const typesSection = el(document, 'div', { class: 'di-section' }, [el(document, 'div', { class: 'di-label', text: dict.sectionTypes })])
        const chips = el(document, 'div', { class: 'di-chips' })
        if (report.types.length === 0) {
          chips.appendChild(el(document, 'span', { class: 'di-dim', text: dict.noTypes }))
        } else {
          for (const type of report.types) {
            chips.appendChild(el(document, 'span', {
              class: 'di-type',
              dataset: { files: String(type === 'Files') },
              text: type,
            }))
          }
        }
        typesSection.appendChild(chips)
        body.appendChild(typesSection)

        // items
        if (report.items.length > 0) {
          const list = el(document, 'ol', { class: 'di-list' })
          for (const item of report.items) {
            const line = [`#${item.index}`, item.kind, item.type === '' ? '—' : item.type]
            if (item.file) line.push(`${item.file.name || '（无名）'} · ${formatBytes(item.file.size)}`)
            if (item.entry) line.push(item.entry.isDirectory ? '目录' : '文件')
            if (item.fileError) line.push(`getAsFile 失败: ${item.fileError}`)
            if (item.entryError) line.push(`webkitGetAsEntry 失败: ${item.entryError}`)
            list.appendChild(el(document, 'li', { class: 'di-mono', text: line.join(' · ') }))
          }
          body.appendChild(el(document, 'div', { class: 'di-section' }, [
            el(document, 'div', { class: 'di-label', text: dict.sectionItems }),
            list,
          ]))
        }

        // files
        if (report.files.length > 0) {
          const list = el(document, 'ul', { class: 'di-list' })
          for (const file of report.files) {
            list.appendChild(el(document, 'li', {
              class: 'di-mono',
              text: `${file.name || '（无名）'} · ${file.type || '未知类型'} · ${formatBytes(file.size)}`,
            }))
          }
          body.appendChild(el(document, 'div', { class: 'di-section' }, [
            el(document, 'div', { class: 'di-label', text: dict.sectionFiles }),
            list,
          ]))
        }

        // 字符串负载
        const stringTypes = Object.keys(report.strings)
        if (stringTypes.length > 0) {
          const section = el(document, 'div', { class: 'di-section' }, [
            el(document, 'div', { class: 'di-label', text: dict.sectionStrings }),
          ])
          for (const type of stringTypes) {
            section.appendChild(el(document, 'div', { class: 'di-dim di-mono', text: type }))
            section.appendChild(el(document, 'pre', { class: 'di-pre', text: report.strings[type] }))
          }
          body.appendChild(section)
        }

        // 落点
        if (report.target !== null && report.target !== undefined) {
          body.appendChild(el(document, 'div', { class: 'di-section' }, [
            el(document, 'div', { class: 'di-label', text: dict.sectionTarget }),
            el(document, 'div', {
              class: 'di-mono',
              text: `<${report.target.tag}${report.target.className === '' ? '' : ` class="${report.target.className}"`}> · `
                + `effectAllowed=${report.effectAllowed || '—'} · dropEffect=${report.dropEffect || '—'}`,
            }),
          ]))
        }

        // 原始 JSON
        const raw = el(document, 'pre', { class: 'di-pre', text: JSON.stringify(report, null, 2) })
        const details = el(document, 'details', { class: 'di-details' }, [
          el(document, 'summary', { text: dict.sectionRaw }),
          raw,
        ])
        body.appendChild(details)
      }

      function render() {
        renderBadge()
        renderBody()
        panel.style.display = open ? 'flex' : 'none'
        chip.style.display = open ? 'none' : 'inline-flex'
      }

      function setReport(next) {
        report = next
        open = true
        render()
      }

      // ── 交互 ────────────────────────────────────────────────────────────
      chip.addEventListener('click', () => {
        state.armed = !state.armed
        saveState(state)
        if (!state.armed) {
          report = null
          open = false
        } else {
          open = false
        }
        render()
        log(state.armed ? '已布防' : '已撤防')
      })

      closeButton.addEventListener('click', () => {
        open = false
        render()
      })

      clearButton.addEventListener('click', () => {
        report = null
        render()
      })

      interceptButton.addEventListener('click', () => {
        state.intercept = !state.intercept
        saveState(state)
        render()
      })

      copyButton.addEventListener('click', () => {
        const text = JSON.stringify(report, null, 2)
        void copyText(text).then((ok) => {
          copyButton.textContent = ok ? dict.copied : dict.copyFailed
          if (copiedTimer !== null) clearTimeout(copiedTimer)
          copiedTimer = setTimeout(() => {
            copiedTimer = null
            copyButton.textContent = dict.copy
          }, 1500)
          if (ok) log('报告已复制到剪贴板')
        })
      })

      // ── 拖放监听（捕获阶段，先于官方链路）────────────────────────────────
      const onOver = (event) => {
        if (!state.armed) return
        if (state.intercept && typeof event.preventDefault === 'function') event.preventDefault()
        const now = Date.now()
        if (now - lastOverAt < OVER_THROTTLE_MS && report !== null) return
        lastOverAt = now
        setReport(buildReport(event.dataTransfer, { phase: 'over', target: event.target }))
      }

      const onDrop = (event) => {
        if (!state.armed) return
        if (state.intercept && typeof event.preventDefault === 'function') event.preventDefault()
        const next = buildReport(event.dataTransfer, { phase: 'drop', target: event.target })
        setReport(next)
        log('捕获到拖放:', next)
      }

      const onLeave = (event) => {
        if (!state.armed) return
        if (state.intercept && typeof event.preventDefault === 'function') event.preventDefault()
        // 拖动离开时保留上一份报告，方便对照；只有完全离开窗口才收起。
        if (report === null) return
        const leftViewport = event.clientX <= 0 || event.clientY <= 0
          || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
        if (leftViewport) {
          open = true
          render()
        }
      }

      const onDragEnd = () => {
        if (!state.armed) return
        render()
      }

      document.body.appendChild(chip)
      document.body.appendChild(panel)
      render()

      const disposeProbe = installDocumentProbe(document, {
        dragenter: onOver,
        dragover: onOver,
        dragleave: onLeave,
        drop: onDrop,
        dragend: onDragEnd,
      })

      const disposeLocale = (() => {
        if (locale === undefined || typeof locale.subscribe !== 'function') return () => {}
        return locale.subscribe(() => {
          dict = DICT[localeOf()]
          render()
        })
      })()

      ctx.effect(() => () => {
        disposeProbe()
        disposeLocale()
        if (copiedTimer !== null) clearTimeout(copiedTimer)
        chip.remove()
        panel.remove()
      }, `${NS}: probe`)

      log(`ready (v${VERSION})：拖放探针${state.armed ? '已布防' : '待命'}，右下角小胶囊点一下开始`)
    }

    // 仅供 test/ 使用：不参与运行时契约。
    const __internals = {
      NS,
      VERSION,
      DICT,
      MAX_ITEMS,
      DEFAULT_MAX_PREVIEW_CHARS,
      isRecord,
      truncate,
      formatBytes,
      describeFile,
      describeEntry,
      describeTarget,
      buildReport,
      summarize,
      installDocumentProbe,
    }

    return { name: NS, inject, apply, __internals }
  },
})
