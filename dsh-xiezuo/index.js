// ═══════════════════════════════════════════════════════════════════════════
// dsh-xiezuo — Host 半侧（ESM 模块，由 cordis loader 挂载）
//
// 一、为什么走 CDP 而不是拖放 / 剪贴板
//   「WPS 协作」是 Electron 应用（Chrome/108 + Electron 22.3.27），启动时带了
//   `--remote-debugging-port=9333`。实测三条通道：
//
//     · 拖放   —— 只给 Chromium 内部格式（DragContext / DragImageBits /
//                 chromium/x-renderer-taint），**一个标准格式都没有**，
//                 内容根本不在里面。浏览器侧和原生 OLE 侧都拿不到。
//     · 剪贴板 —— 取决于应用实现，且只有原应用能解私有格式。
//     · CDP    —— 端口敞开，`Runtime.evaluate` 能直接跑页面里的 JS，
//                 整个 DOM 和 Vuex store 都读得到。
//
//   所以本插件用 CDP：连 `http://127.0.0.1:9333`，找到消息页 target，
//   在页面里跑提取表达式，把聊天记录取回来。
//
// 二、为什么读 DOM 而不是 Vuex store
//   store 里的 `msg.msgOutlines` 只有消息**索引**（msgid / cid / ctime /
//   seq / msgType / sender），正文不在里面 —— 正文是渲染时才拼进 DOM 的。
//   而 `.message-item` 的 DOM 里同时有：
//     · `.display-name`            —— 发送者昵称
//     · `.message-time-split[content]` —— 时间分隔（「昨天 22:33」）
//     · `.__dev_tips__`            —— 调试信息，带 cid / 会话 id / 时间戳 / uid
//     · `.message-body-content pre` —— 正文
//   所以按 DOM 抓，拿到的就是用户眼前看到的那份。
//
// 三、安全边界
//   · 只连 127.0.0.1，只读，不点任何按钮、不改任何状态。
//   · 只取「当前已渲染」的消息 —— 虚拟滚动之外的历史需要先把列表滚上去，
//     v0.1.0 不代劳（那会改变用户的滚动位置）。
//   · 端口可用环境变量 DSH_XIEZUO_CDP_PORT 覆盖。
// ═══════════════════════════════════════════════════════════════════════════

export const name = 'xiezuo'

/** 硬依赖：工具注册表。 */
export const inject = ['tools']

/** 默认 CDP 端口（协作启动参数 --remote-debugging-port 的值）。 */
const DEFAULT_PORT = 9333

/** 单次 CDP 往返的超时。 */
const DEFAULT_TIMEOUT_MS = 15_000

/** 消息条数上限：再多也没有意义，模型吃不下。 */
const MAX_LIMIT = 500

/** CDP 相关失败（区别于页面内异常）。 */
export class CdpError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CdpError'
  }
}

// ── 纯逻辑（test/ 直接测）────────────────────────────────────────────────
/**
 * 解析 `.__dev_tips__` 的 `k:v k:v` 文本。
 * 页面里和 Node 里跑的是**同一个函数**（用 String() 注入页面表达式），
 * 保证两边口径一致。
 * @param {unknown} text - 例如 `cid:3903448852 c:112198098 t:1796090361259 uid:-748580`
 * @returns {Record<string, string>} 键值对；无冒号的 token 忽略
 */
export function parseDevTips(text) {
  const out = {}
  const source = typeof text === 'string' ? text : ''
  for (const token of source.split(/\s+/)) {
    const index = token.indexOf(':')
    if (index <= 0) continue
    out[token.slice(0, index)] = token.slice(index + 1)
  }
  return out
}

/**
 * 从 CDP 的 target 列表里挑出消息页。
 * 优先级：显式 hint（url / title 子串）→ 主消息页 → 任意 page → 第一个。
 * @param {unknown} targets - `/json` 的返回
 * @param {string} [hint] - 用户给的 url / 标题片段
 * @returns {{webSocketDebuggerUrl: string, url?: string, title?: string} | undefined}
 */
export function pickTarget(targets, hint) {
  const list = Array.isArray(targets)
    ? targets.filter((target) => target !== null && typeof target === 'object'
      && typeof target.webSocketDebuggerUrl === 'string' && target.webSocketDebuggerUrl !== '')
    : []
  if (list.length === 0) return undefined

  const pages = list.filter((target) => target.type === 'page')
  const pool = pages.length > 0 ? pages : list

  if (typeof hint === 'string' && hint !== '') {
    const byUrl = pool.find((target) => String(target.url ?? '').includes(hint))
    if (byUrl !== undefined) return byUrl
    const byTitle = pool.find((target) => String(target.title ?? '').includes(hint))
    if (byTitle !== undefined) return byTitle
  }

  return pool.find((target) => String(target.url ?? '').includes('#/messages'))
    ?? pool.find((target) => String(target.url ?? '').includes('/index.html'))
    ?? pool[0]
}

/**
 * 规整页面抓回来的消息：补默认值、按 cid 去重、只留最后 limit 条。
 * 去重是必要的 —— 同一条消息可能同时出现在主列表和「回复」预览里。
 * @param {unknown} raw - 页面返回的数组
 * @param {{limit?: number}} [options]
 * @returns {Array<{cid: string, chatId: string, ts: number | null, time: string, sender: string, senderUid: string, text: string}>}
 */
export function normalizeMessages(raw, options = {}) {
  const requested = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50
  const limit = Math.min(requested, MAX_LIMIT)
  const list = Array.isArray(raw) ? raw : []

  const seen = new Set()
  const unique = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const message = {
      cid: typeof entry.cid === 'string' ? entry.cid : '',
      chatId: typeof entry.chatId === 'string' ? entry.chatId : '',
      ts: typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : null,
      time: typeof entry.time === 'string' ? entry.time : '',
      sender: typeof entry.sender === 'string' ? entry.sender : '',
      senderUid: typeof entry.senderUid === 'string' ? entry.senderUid : '',
      text: typeof entry.text === 'string' ? entry.text : '',
    }
    const key = message.cid !== '' ? message.cid : `${String(message.ts)}:${message.text.slice(0, 32)}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(message)
  }
  return unique.slice(-limit)
}

/**
 * 页面里跑的提取表达式（消息）。
 * `parseDevTips` 用 String() 注入，保证页面里和 Node 里是同一份实现。
 */
export function buildMessagesExpression() {
  return `(function () {
  var parseDevTips = ${String(parseDevTips)};
  function txt(el) { return el ? String(el.innerText || el.textContent || '').trim() : ''; }
  var items = document.querySelectorAll('.message-item');
  var out = [];
  var lastTime = '';
  for (var i = 0; i < items.length; i++) {
    var el = items[i];
    var split = el.querySelector('.message-time-split');
    if (split && split.getAttribute('content')) lastTime = split.getAttribute('content');
    var tips = el.querySelector('.__dev_tips__');
    var meta = parseDevTips(tips ? tips.textContent : '');
    var body = el.querySelector('.message-body-content');
    var pre = body ? body.querySelector('pre') : null;
    out.push({
      cid: meta.cid || '',
      chatId: meta.c || '',
      ts: meta.t ? Number(meta.t) : null,
      time: lastTime,
      sender: txt(el.querySelector('.display-name')),
      senderUid: meta.uid || '',
      text: pre ? txt(pre) : txt(body)
    });
  }
  return JSON.stringify(out);
})()`
}

/** 页面里跑的提取表达式（左侧会话列表）。 */
export function buildChatsExpression() {
  return `(function () {
  function txt(el) { return el ? String(el.innerText || el.textContent || '').trim() : ''; }
  var items = document.querySelectorAll('.recent-chat-item');
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var el = items[i];
    out.push({
      name: txt(el.querySelector('.chat-name-text')),
      time: txt(el.querySelector('.chat-time')),
      preview: txt(el.querySelector('.chat-message')) || txt(el.querySelector('.recent-chat-preview')) || txt(el.querySelector('.chat-content'))
    });
  }
  return JSON.stringify(out);
})()`
}

// ── CDP 客户端 ────────────────────────────────────────────────────────────
async function fetchTargets(port, timeoutMs) {
  const url = `http://127.0.0.1:${port}/json`
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new CdpError(
      `连不上 WPS 协作的调试端口 ${port}（${error instanceof Error ? error.message : String(error)}）。`
      + `请确认协作正在运行，且以 --remote-debugging-port=${port} 启动。`,
    )
  }
  if (!response.ok) throw new CdpError(`调试端口 ${port} 返回 HTTP ${response.status}`)
  return response.json()
}

function openSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new WebSocket(url)
    } catch (error) {
      reject(new CdpError(`CDP WebSocket 创建失败：${error instanceof Error ? error.message : String(error)}`))
      return
    }
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* 已关闭 */ }
      reject(new CdpError('CDP WebSocket 连接超时'))
    }, timeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(socket)
    }, { once: true })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new CdpError('CDP WebSocket 连接失败'))
    }, { once: true })
  })
}

function sendEvaluate(socket, expression, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = 1
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      reject(new CdpError('CDP 求值超时'))
    }, timeoutMs)
    function onMessage(event) {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (message === null || typeof message !== 'object' || message.id !== id) return
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      if (message.error !== undefined) {
        reject(new CdpError(`CDP 错误：${message.error.message ?? JSON.stringify(message.error)}`))
        return
      }
      resolve(message)
    }
    socket.addEventListener('message', onMessage)
    socket.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true, includeCommandLineAPI: true },
    }))
  })
}

/**
 * 连上协作的调试端口，在目标页面里求值。
 * @param {number} port - CDP 端口
 * @param {string} expression - 页面里要跑的表达式（应 return 一个字符串）
 * @param {{targetHint?: string, timeoutMs?: number}} [options]
 * @returns {Promise<unknown>} 表达式的返回值
 */
export async function evaluate(port, expression, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const targets = await fetchTargets(port, timeoutMs)
  const target = pickTarget(targets, options.targetHint)
  if (target === undefined) throw new CdpError(`调试端口 ${port} 上没有可用的页面 target`)

  const socket = await openSocket(target.webSocketDebuggerUrl, timeoutMs)
  try {
    const response = await sendEvaluate(socket, expression, timeoutMs)
    const result = response?.result
    if (result?.exceptionDetails !== undefined && result?.exceptionDetails !== null) {
      const detail = result.exceptionDetails
      const description = detail.exception?.description ?? detail.text ?? ''
      throw new CdpError(`页面内 JS 异常：${description}`)
    }
    return result?.result?.value
  } finally {
    try { socket.close() } catch { /* 已关闭 */ }
  }
}

// ── 工具 ──────────────────────────────────────────────────────────────────
function resolvePort() {
  const raw = Number(process.env.DSH_XIEZUO_CDP_PORT)
  return Number.isInteger(raw) && raw > 0 && raw < 65_536 ? raw : DEFAULT_PORT
}

function textContent(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'JSON 结果；失败时 execute 抛错。',
}

export function apply(ctx) {
  const tools = ctx.get('tools')
  if (tools === undefined) return

  const port = resolvePort()
  const log = (...args) => console.log('[xiezuo]', ...args)

  ctx.effect(() => tools.register({
    name: 'xiezuo_messages',
    description: '读取 WPS 协作（xiezuo）当前会话里**已渲染**的聊天记录。'
      + '通过协作的 DevTools 调试端口（默认 127.0.0.1:9333）在页面内提取，只读、不改变任何状态。'
      + '返回每条消息的发送者、时间、时间戳、正文与 cid。'
      + '注意：只包含当前滚动位置已渲染的消息，更早的历史需要先在协作里向上滚动。',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `最多返回多少条（默认 50，上限 ${MAX_LIMIT}）。取最后 N 条。`,
        },
        targetHint: {
          type: 'string',
          description: '页面 url 或标题片段，用于在多个窗口里定位协作的消息页（默认自动挑 #/messages）。',
        },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => textContent(value) },
    async execute(args) {
      const limit = Number.isInteger(args?.limit) ? args.limit : 50
      const raw = await evaluate(port, buildMessagesExpression(), {
        targetHint: typeof args?.targetHint === 'string' ? args.targetHint : undefined,
      })
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : []
      const messages = normalizeMessages(parsed, { limit })
      return {
        ok: true,
        source: `wps-xiezuo@127.0.0.1:${port}`,
        chatId: messages.length > 0 ? messages[messages.length - 1].chatId : null,
        count: messages.length,
        messages,
      }
    },
  }), 'xiezuo: xiezuo_messages')

  ctx.effect(() => tools.register({
    name: 'xiezuo_chats',
    description: '列出 WPS 协作（xiezuo）左侧会话列表里**已渲染**的会话（名称 / 时间 / 最后一条预览）。'
      + '只读，用于先定位要读哪个会话。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => textContent(value) },
    async execute() {
      const raw = await evaluate(port, buildChatsExpression())
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : []
      const chats = (Array.isArray(parsed) ? parsed : [])
        .filter((chat) => chat !== null && typeof chat === 'object' && typeof chat.name === 'string' && chat.name !== '')
        .map((chat) => ({
          name: chat.name,
          time: typeof chat.time === 'string' ? chat.time : '',
          preview: typeof chat.preview === 'string' ? chat.preview : '',
        }))
      return { ok: true, source: `wps-xiezuo@127.0.0.1:${port}`, count: chats.length, chats }
    },
  }), 'xiezuo: xiezuo_chats')

  ctx.effect(() => tools.register({
    name: 'xiezuo_status',
    description: '检查 WPS 协作（xiezuo）的调试端口是否可用，并列出可访问的页面 target。'
      + '协作没开、或没带 --remote-debugging-port 启动时，用它先定位问题。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => textContent(value) },
    async execute() {
      try {
        const targets = await fetchTargets(port, DEFAULT_TIMEOUT_MS)
        const pages = (Array.isArray(targets) ? targets : []).map((target) => ({
          type: String(target.type ?? ''),
          title: String(target.title ?? ''),
          url: String(target.url ?? ''),
        }))
        return { ok: true, port, reachable: true, targets: pages }
      } catch (error) {
        return {
          ok: false,
          port,
          reachable: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }), 'xiezuo: xiezuo_status')

  log(`ready (v0.1.0)：CDP 端口 ${port}，工具 xiezuo_messages / xiezuo_chats / xiezuo_status`)
}

// 仅供 test/ 使用：不参与运行时契约。
export const __internals = {
  DEFAULT_PORT,
  MAX_LIMIT,
  CdpError,
  parseDevTips,
  pickTarget,
  normalizeMessages,
  buildMessagesExpression,
  buildChatsExpression,
  evaluate,
}
