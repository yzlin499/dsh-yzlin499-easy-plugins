// ═══════════════════════════════════════════════════════════════════════════
// dsh-ide-context — Host 半侧（ESM 模块，由 cordis loader 挂载）
//
// 每次用户发消息时，向 IDE 内置 MCP Server 的「路由工具」`execute_tool` 要一次
// 当前编辑器状态；和上次注入的 signature 不同，才把这段上下文追加进本轮请求。
//
// 两道门控（缺一不可）：
//   1. 当前会话工作区的工具集里存在 `*__execute_tool`（Rider / IDEA 的 MCP 路由工具）。
//      别的项目没配 MCP → 这个工具不存在 → 直接跳过，不产生任何调用。
//   2. 那次调用必须成功、返回 ok:true 且带 file/signature（IDE 没开、MCP 断线、
//      没有活动编辑器都算失败）→ 失败就不注入。
//
// 去重：注入内容带 signature —— IDE 侧按「IDE 版本 + 项目 + 文件 + 光标 offset +
// 选区 offset + 脏标记 + 选中文本」算出的短哈希。与上一次注入的相同就不注入。
//
// 注入形态：`agent/pre-step` 里往本轮 messages 追加一条 source.kind='ide-context'、
// form='snapshot' 的 user 消息（与官方 time-context 插件同一套机制），所以它会随本轮
// 请求进入模型、并作为持久快照留在会话历史里。
// ═══════════════════════════════════════════════════════════════════════════

export const name = 'ide-context'

// agents：拿 agent.session（工作区 cwd / 事件历史）；tools：查当前 agent 可见的工具；
// settings/loader：配置项与按需 import 官方模块（bundle 源目录里裸 import 会解析失败）。
export const inject = ['agents', 'tools', 'settings', 'loader']

const NS = 'dsh-ide-context'
const SOURCE_KIND = 'ide-context'

/** 认「IDE 的路由工具」：`execute_tool` 或 MCP 限定名 `mcp__<server>__execute_tool`。 */
const EXECUTE_TOOL_RE = /(^|__)execute_tool$/

/** 注入态 Map 的上限（按 session 去重，防止长跑进程无限增长）。 */
const MAX_TRACKED_SESSIONS = 500

/** 倒序扫描 user/message 的最大步数，避免超长会话里每步全量回溯。 */
const MAX_SCAN_EVENTS = 5000

export const DEFAULTS = Object.freeze({
  enabled: true,
  includeSelectionText: true,
  maxSelectionChars: 2000,
  timeoutMs: 3000,
  /** 交给 IDE 路由工具的命令：工具名 + `--参数 值`。 */
  toolCommand: 'ide_get_editor_state',
})

/** 选区代码块的语言标注（够用就行，认不出就不标）。 */
const FENCE_LANGUAGE = Object.freeze({
  c: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', h: 'cpp', hh: 'cpp', hpp: 'cpp', inl: 'cpp',
  cs: 'csharp', csx: 'csharp',
  py: 'python', pyi: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin',
  lua: 'lua', json: 'json', xml: 'xml', md: 'markdown', sh: 'bash', ps1: 'powershell',
  ush: 'cpp', uc: 'cpp', hcs: 'cpp',
})

// ── 纯函数区（可单测，不依赖 ctx）───────────────────────────────────────────

/**
 * 在一组工具定义里挑出 IDE 的路由工具。
 * @param {readonly {name?: string}[] | null | undefined} definitions
 * @returns {{name: string} | null}
 */
export function findExecuteTool(definitions) {
  if (!Array.isArray(definitions)) return null
  return definitions.find(
    (definition) => typeof definition?.name === 'string' && EXECUTE_TOOL_RE.test(definition.name),
  ) || null
}

/**
 * 读路由工具的入参 schema，找出「项目路径」参数名。
 * Rider 把它定制成 `rootFolder`，原生 IDE 叫 `projectPath`；`command` 是路由自己的参数。
 * @param {{parameters?: {properties?: object}}} definition
 * @returns {string | null}
 */
export function projectParamName(definition) {
  const properties = definition?.parameters?.properties
  if (!properties || typeof properties !== 'object') return null
  const keys = Object.keys(properties).filter((key) => key !== 'command')
  return keys.length > 0 ? keys[0] : null
}

/**
 * 拼交给路由工具的调用参数。
 * @param {{parameters?: object}} definition - 路由工具定义（用于发现项目路径参数名）。
 * @param {{toolCommand: string, includeSelectionText: boolean, maxSelectionChars: number}} config
 * @param {string} cwd - 当前会话工作区路径。
 * @returns {Record<string, unknown>}
 */
export function buildToolArguments(definition, config, cwd) {
  const command = `${config.toolCommand}`
    + ` --includeSelectionText ${config.includeSelectionText ? 'true' : 'false'}`
    + ` --maxSelectionChars ${Math.max(0, Math.floor(Number(config.maxSelectionChars) || 0))}`
  const pathKey = projectParamName(definition)
  return pathKey ? { command, [pathKey]: cwd } : { command }
}

/**
 * 从会话尾部向前找「最近一条用户消息」的 seq；跳过本插件自己注入的消息。
 * @param {{seq: number, eventAt: (seq: number) => {type?: string, data?: {source?: {kind?: string}}} | undefined}} session
 * @param {string} [ownKind] - 本插件的 source.kind。
 * @returns {number | null}
 */
export function latestUserMessageSeq(session, ownKind = SOURCE_KIND) {
  if (!session || typeof session.eventAt !== 'function' || typeof session.seq !== 'number') return null
  const start = session.seq - 1
  const floor = Math.max(-1, start - MAX_SCAN_EVENTS)
  for (let seq = start; seq > floor; seq -= 1) {
    const event = session.eventAt(seq)
    if (!event || event.type !== 'user/message') continue
    const source = event.data && event.data.source
    if (source && source.kind === ownKind) continue
    return seq
  }
  return null
}

/**
 * 判断一次 IDE 状态是否可以注入：必须调用成功、有活动文件、有 usable signature。
 * @param {unknown} state - IDE 返回并解析后的 JSON。
 * @returns {boolean}
 */
export function isInjectable(state) {
  return Boolean(
    state
    && typeof state === 'object'
    && state.ok === true
    && state.file && typeof state.file === 'object'
    && typeof state.signature === 'string' && state.signature.length > 0,
  )
}

/**
 * 把 IDE 状态渲染成注入文本。只写模型需要的事实，不写调试字段。
 * @param {{
 *   project?: {name?: string, path?: string},
 *   file?: {path?: string, projectRelativePath?: string, name?: string, dirty?: boolean},
 *   caret?: {line?: number, column?: number},
 *   selection?: {present?: boolean, startLine?: number, startColumn?: number, endLine?: number, endColumn?: number, chars?: number, truncated?: boolean, text?: string},
 * }} state
 * @returns {string}
 */
export function renderContextBlock(state) {
  const project = state?.project || {}
  const file = state?.file || {}
  const caret = state?.caret || {}
  const selection = state?.selection || {}

  const lines = []
  lines.push('[IDE 上下文] 下面是用户此刻在 IDE 里的编辑器状态（自动附带，不是用户输入）。')
  if (project.name || project.path) {
    lines.push(`- 项目: ${project.name || '(未命名)'}${project.path ? ` — ${project.path}` : ''}`)
  }
  const relative = file.projectRelativePath || file.path || file.name || '(未知文件)'
  lines.push(`- 文件: ${relative}${file.dirty ? '（有未保存修改）' : ''}`)
  if (Number.isFinite(caret.line)) {
    lines.push(`- 光标: 第 ${caret.line} 行 第 ${caret.column} 列`)
  }
  if (selection.present) {
    const range = `第 ${selection.startLine} 行 ${selection.startColumn} 列 → `
      + `第 ${selection.endLine} 行 ${selection.endColumn} 列`
    const size = Number.isFinite(selection.chars) ? `${selection.chars} 字符` : '长度未知'
    lines.push(`- 选区: ${range}（${size}${selection.truncated ? '，已截断' : ''}）`)
    if (typeof selection.text === 'string' && selection.text.length > 0) {
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || ''
      lines.push('```' + (FENCE_LANGUAGE[extension] || ''))
      lines.push(selection.text.replace(/\s+$/, ''))
      lines.push('```')
    }
  } else {
    lines.push('- 选区: 无（只有光标）')
  }
  return lines.join('\n')
}

// ── 插件主体 ────────────────────────────────────────────────────────────────

/**
 * 注册 pre-step 钩子：每次新用户消息到来时取一次 IDE 状态，变了才注入。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @returns {Promise<void>}
 */
export async function apply(ctx) {
  const log = (...args) => console.log('[ide-context]', ...args)

  let settings
  try {
    const mod = await ctx.loader.import('@deepseek-ai/schemastery')
    const z = mod && mod.default ? mod.default : mod
    settings = ctx.settings.register(NS, z.object({
      enabled: z.boolean().default(DEFAULTS.enabled),
      includeSelectionText: z.boolean().default(DEFAULTS.includeSelectionText),
      maxSelectionChars: z.number().default(DEFAULTS.maxSelectionChars),
      timeoutMs: z.number().default(DEFAULTS.timeoutMs),
      toolCommand: z.string().default(DEFAULTS.toolCommand),
    }))
  } catch (error) {
    log('settings 注册失败，回退默认配置:', String((error && error.message) || error))
  }

  const readConfig = () => {
    let value = null
    if (settings) {
      try { value = settings.get() } catch {}
    }
    return { ...DEFAULTS, ...(value && typeof value === 'object' ? value : {}) }
  }

  let createUserMessage
  try {
    const llm = await ctx.loader.import('@deepseek-ai/dsh-llm')
    createUserMessage = llm?.createUserMessage ?? llm?.default?.createUserMessage
  } catch (error) {
    log('加载 @deepseek-ai/dsh-llm 失败，插件停用:', String((error && error.message) || error))
    return
  }
  if (typeof createUserMessage !== 'function') {
    log('@deepseek-ai/dsh-llm 未导出 createUserMessage，插件停用')
    return
  }

  /** 每个会话记住：最近处理过的用户消息 seq + 最近注入的 signature。 */
  const sessionState = new Map()

  const stateOf = (sessionId) => {
    const key = String(sessionId)
    let entry = sessionState.get(key)
    if (entry === undefined) {
      entry = { lastUserSeq: null, lastSignature: null }
      sessionState.set(key, entry)
      if (sessionState.size > MAX_TRACKED_SESSIONS) {
        const oldest = sessionState.keys().next().value
        if (oldest !== undefined && oldest !== key) sessionState.delete(oldest)
      }
    }
    return entry
  }

  /**
   * 当前 agent 可见的工具定义（按 agent 作用域，尊重工作区级 restrict）。
   *
   * 这里**故意不**回退到全局视图：全局视图会绕过 dsh-mcp-compat 的「按工作区
   * 门控」，导致没配 Rider MCP 的项目也去调 IDE。取不到就当没有。
   */
  const definitionsFor = (agent) => {
    try {
      const scoped = ctx.tools.definitions(agent)
      return Array.isArray(scoped) ? scoped : []
    } catch {
      return []
    }
  }

  /** 调用 IDE 路由工具，拿到它返回的文本（失败/超时/取消都返回 null）。 */
  const callExecuteTool = async (definition, args, agent, outerSignal, timeoutMs) => {
    const signals = [AbortSignal.timeout(Math.max(1, Math.floor(Number(timeoutMs) || DEFAULTS.timeoutMs)))]
    if (outerSignal !== undefined) signals.push(outerSignal)
    const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]
    // 只借用定义自己的 execute：不进工具执行流水线，因此不会在会话里留下
    // tool/call + tool/result，也不会触发审批弹窗。
    const exec = { callId: 'ide-context', name: definition.name, arguments: args, agent, signal }
    const result = await definition.execute(args, exec)
    if (!result || result.isError === true) return null
    const blocks = Array.isArray(result.content) ? result.content : []
    const textBlock = blocks.find((block) => block && block.type === 'text' && typeof block.text === 'string')
    return textBlock ? textBlock.text : null
  }

  /** 一次用户消息只跑一次：取状态 → 变了才注入。 */
  const injectOnce = async (payload, decision) => {
    if (!decision || decision.kind === 'reject') return decision
    const signal = payload.signal
    if (signal && signal.aborted) return decision

    const agent = payload.agent
    const session = agent && agent.session
    if (!session) return decision

    const config = readConfig()
    if (!config.enabled) return decision

    const cwd = session.header && session.header.cwd
    if (!cwd) return decision

    const latestSeq = latestUserMessageSeq(session, SOURCE_KIND)
    if (latestSeq === null) return decision
    const state = stateOf(session.id)
    if (state.lastUserSeq === latestSeq) return decision
    state.lastUserSeq = latestSeq

    const definition = findExecuteTool(definitionsFor(agent))
    if (!definition) return decision

    const args = buildToolArguments(definition, config, String(cwd))
    const text = await callExecuteTool(definition, args, agent, signal, config.timeoutMs)
    if (!text) return decision

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return decision
    }
    if (!isInjectable(parsed)) return decision
    if (parsed.signature === state.lastSignature) return decision
    state.lastSignature = parsed.signature

    const block = renderContextBlock(parsed)
    const message = createUserMessage({
      content: [{ type: 'text', text: block }],
      source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text: block }] },
    })
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    return { ...decision, messages: [...messages, message] }
  }

  ctx.effect(() => () => sessionState.clear(), 'ide-context.state')

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      return await injectOnce(payload, decision)
    } catch (error) {
      // 注入是旁路能力：任何异常都只降级为「这次不注入」，绝不打断用户这一轮。
      log('注入失败（本轮跳过）:', String((error && error.message) || error))
      return decision
    }
  })

  log('已挂载：用户发消息时按 execute_tool 取 IDE 状态，signature 变化才注入')
}
