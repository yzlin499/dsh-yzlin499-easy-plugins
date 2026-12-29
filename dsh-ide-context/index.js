// ═══════════════════════════════════════════════════════════════════════════
// dsh-ide-context — Host 半侧（ESM 模块，由 cordis loader 挂载）
//
// 每次用户发消息时，向 IDE 内置 MCP Server 的「路由工具」`execute_tool` 要一次
// 当前编辑器状态；和上次注入的 signature 不同，才把这段上下文追加进本轮请求。
//
// 两道门控（缺一不可）：
//   1. 当前会话工作区的工具注册表里存在当前 agent 可见的 `*__execute_tool`
//      （Rider / IDEA 的 MCP 路由工具）。别的项目没配 MCP → 这个工具不存在 →
//      直接跳过，不产生任何调用。
//
// 发现方式（DSH 0.4.1，兼容 native 与默认的 PTC 会话模式）：
//   - PTC 根下 ctx.tools.getAll(agent) 只返回 run_code 入口，真正的工具是 program
//     bindings，不出现在 getAll 里；所以按候选名调用
//     ctx.tools.getRegistration(name, agent)。它与工具根无关，且尊重 agent 作用域的
//     restrict（dsh-mcp-compat 的工作区门控）。
//   - 候选名 = `execute_tool` + `mcp__<server>__execute_tool`。server 名来自官方
//     mcpManager.list() 与会话工作区里的项目级 MCP 配置（.mcp.json / opencode /
//     .codex 等，即 dsh-mcp-compat 挂载服务器的来源）。配置只用来生成候选名，
//     是否可见完全交给 getRegistration 判定，不绕过门控。
//   2. 那次调用必须成功、返回 ok:true 且带 file/signature（IDE 没开、MCP 断线、
//      没有活动编辑器都算失败）→ 失败就不注入。
//
// 去重：注入内容带 signature —— IDE 侧按「IDE 版本 + 项目 + 文件 + 光标 offset +
// 选区 offset + 脏标记 + 选中文本」算出的短哈希。与上一次注入的相同就不注入。
//
// 注入形态：`agent/pre-step` 里往本轮 messages 追加一条 source.kind='ide-context'、
// form='snapshot' 的 user 消息（与官方 time-context 插件同一套机制），所以它会随本轮
// 请求进入模型、并作为持久快照留在会话历史里。
//
// 配置：<DSH_HOME>/ide-context.json（默认 ~/.dsh/ide-context.json）。**不用**
// `ctx.settings` —— DSH 0.4 的 settings 服务没有 `register`（只有 describe/update/
// replace/mutate），与 dsh-mcp-compat 一样直接落 JSON 文件。
// ═══════════════════════════════════════════════════════════════════════════

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'ide-context'

// agents：拿 agent.session（工作区 cwd）；tools：查当前 agent 可见的工具；
// loader：按需 import 官方模块（bundle 源目录里裸 import 会解析失败）。
export const inject = ['agents', 'tools', 'loader']

const SOURCE_KIND = 'ide-context'

/** 认「IDE 的路由工具」：`execute_tool` 或 MCP 限定名 `mcp__<server>__execute_tool`。 */
const EXECUTE_TOOL_RE = /(^|__)execute_tool$/

/** 注入态 Map 的上限（按 session 去重，防止长跑进程无限增长）。 */
const MAX_TRACKED_SESSIONS = 500

/** dsh-mcp-compat 会扫描的项目级 MCP 配置（只用来提取 server 名作为候选）。 */
const WORKSPACE_MCP_CONFIG_FILES = [
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.cursor/mcp.json',
  '.codex/config.toml',
]

/** 与 dsh-mcp-client 的 serverName 命名约束一致。 */
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

export const DEFAULTS = Object.freeze({
  enabled: true,
  timeoutMs: 3000,
  /** 交给 IDE 路由工具的命令：工具名 + `--参数 值`。 */
  toolCommand: 'ide_get_editor_state',
})

// ── 纯函数区（可单测，不依赖 ctx）───────────────────────────────────────────

/**
 * 把磁盘上的配置归一成合法配置：坏字段逐项回退默认值。
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {typeof DEFAULTS}
 */
export function normalizeConfig(raw) {
  const base = { ...DEFAULTS }
  if (!raw || typeof raw !== 'object') return base
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled
  const timeout = Number(raw.timeoutMs)
  if (Number.isFinite(timeout) && timeout > 0) base.timeoutMs = timeout
  if (typeof raw.toolCommand === 'string' && raw.toolCommand.trim() !== '') {
    base.toolCommand = raw.toolCommand.trim()
  }
  return base
}

/**
 * 路径归一：反斜杠转正斜杠、去尾斜杠、小写。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePath(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * IDE 报的项目路径是否就是当前会话工作区 —— 匹配成功才注入，失败就什么都不发。
 * @param {{project?: {path?: string}}} state - IDE 返回并解析后的 JSON。
 * @param {string} cwd - 当前会话工作区路径。
 * @returns {boolean}
 */
export function projectMatches(state, cwd) {
  const projectPath = state?.project?.path
  if (!projectPath || !cwd) return false
  return normalizePath(projectPath) === normalizePath(cwd)
}

/**
 * 本步是否由「新的用户消息」触发：pre-step 的 `messages` 是本步从 inbox 认领的
 * 用户消息；只要里面有一条不是本插件自己注入的，就说明用户刚发了东西。
 * @param {readonly {source?: {kind?: string}}[] | null | undefined} messages
 * @param {string} [ownKind] - 本插件的 source.kind。
 * @returns {boolean}
 */
export function hasNewUserMessage(messages, ownKind = SOURCE_KIND) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  return messages.some((message) => !(message && message.source && message.source.kind === ownKind))
}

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

/** 去掉 JSONC 里的块注释与行首 // 注释（与 dsh-mcp-compat 的容错一致）。 */
function stripJsonc(text) {
  return String(text).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * 从一个项目级 MCP 配置文件的文本里提取 server 名（只为拼候选工具名）。
 * 支持 Claude/Cursor（`mcpServers`）、opencode（`mcp`）、Codex（`[mcp_servers.<name>]`）。
 * @param {string} file - 配置文件名或相对路径。
 * @param {string} text - 文件内容。
 * @returns {string[]}
 */
export function serverNamesFromConfigText(file, text) {
  const names = []
  const add = (name) => {
    if (typeof name !== 'string' || !SERVER_NAME_RE.test(name) || names.includes(name)) return
    names.push(name)
  }
  const fileName = String(file || '').replace(/\\/g, '/')
  if (fileName.endsWith('.toml')) {
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const header = /^\[([^\]]+)\]$/.exec(rawLine.trim())
      if (!header) continue
      const full = header[1].trim()
      if (!full.startsWith('mcp_servers.')) continue
      let rest = full.slice('mcp_servers.'.length)
      const dot = rest.indexOf('.')
      if (dot >= 0) rest = rest.slice(0, dot)
      add(rest.trim().replace(/^["']|["']$/g, ''))
    }
    return names
  }
  let parsed
  try {
    parsed = JSON.parse(stripJsonc(text))
  } catch {
    return names
  }
  const isOpencode = fileName.endsWith('opencode.json') || fileName.endsWith('opencode.jsonc')
  const table = isOpencode ? parsed?.mcp : parsed?.mcpServers
  if (!table || typeof table !== 'object' || Array.isArray(table)) return names
  for (const [name, config] of Object.entries(table)) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue
    if (config.enabled === false) continue
    add(name)
  }
  return names
}

/**
 * 从会话 cwd 及其上级目录的项目级 MCP 配置里提取 server 名。
 * 只作为候选来源：可见性仍由 ctx.tools.getRegistration(name, agent) 判定。
 * @param {string} cwd - 会话工作区路径。
 * @param {{existsSync: Function, readFileSync: Function, homedir: Function}} [io]
 * @returns {string[]}
 */
export function workspaceServerNames(cwd, io = { existsSync, readFileSync, homedir }) {
  const names = new Set()
  if (typeof cwd !== 'string' || cwd.trim() === '') return []
  let dir
  try {
    dir = resolve(cwd)
  } catch {
    return []
  }
  const home = normalizePath(typeof io?.homedir === 'function' ? io.homedir() : '')
  for (let depth = 0; depth < 64; depth++) {
    // 与 dsh-mcp-compat 一致：用户主目录本身不作为项目级配置源扫描。
    if (normalizePath(dir) !== home) {
      for (const file of WORKSPACE_MCP_CONFIG_FILES) {
        const path = join(dir, ...file.split('/'))
        try {
          if (!io.existsSync(path)) continue
          for (const name of serverNamesFromConfigText(file, io.readFileSync(path, 'utf8'))) names.add(name)
        } catch {}
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return [...names]
}

/**
 * 路由工具的候选名：裸名 + 每个 MCP server 命名空间下的 execute_tool。
 * @param {Iterable<string>} [serverNames]
 * @returns {string[]}
 */
export function routerToolCandidates(serverNames) {
  const servers = new Set()
  for (const name of serverNames || []) {
    if (typeof name === 'string' && SERVER_NAME_RE.test(name)) servers.add(name)
  }
  return ['execute_tool', ...[...servers].sort().map((name) => `mcp__${name}__execute_tool`)]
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
 * 拼交给路由工具的调用参数。只要「文件 + 光标/选区」，不要选中文本。
 * @param {{parameters?: object}} definition - 路由工具定义（用于发现项目路径参数名）。
 * @param {{toolCommand: string}} config
 * @param {string} cwd - 当前会话工作区路径。
 * @returns {Record<string, unknown>}
 */
export function buildToolArguments(definition, config, cwd) {
  const command = `${config.toolCommand} --includeSelectionText false`
  const pathKey = projectParamName(definition)
  return pathKey ? { command, [pathKey]: cwd } : { command }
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
 * 渲染注入文本：一行，够用就行。
 *
 *   无选区：用户此刻在 IDE 状态:Source/A.cpp:621:2
 *   有选区：用户此刻在 IDE 状态:Source/A.cpp:608:10-617:1
 *
 * @param {{
 *   file?: {path?: string, projectRelativePath?: string, name?: string},
 *   caret?: {line?: number, column?: number},
 *   selection?: {present?: boolean, startLine?: number, startColumn?: number, endLine?: number, endColumn?: number},
 * }} state
 * @returns {string}
 */
export function renderContextLine(state) {
  const file = state?.file || {}
  const caret = state?.caret || {}
  const selection = state?.selection || {}
  const relative = file.projectRelativePath || file.path || file.name || ''
  if (!relative) return ''
  const position = selection.present
    ? `${selection.startLine}:${selection.startColumn}-${selection.endLine}:${selection.endColumn}`
    : `${caret.line}:${caret.column}`
  return `用户此刻在 IDE 状态:${relative}:${position}`
}

/** 配置文件路径：<DSH_HOME>/ide-context.json。 */
export function configFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ide-context.json')
}

// ── 插件主体 ────────────────────────────────────────────────────────────────

/**
 * 注册 pre-step 钩子：每次新用户消息到来时取一次 IDE 状态，变了才注入。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @returns {Promise<void>}
 */
export async function apply(ctx) {
  const log = (...args) => console.log('[ide-context]', ...args)

  let config = { ...DEFAULTS }
  try {
    config = normalizeConfig(JSON.parse(readFileSync(configFile(), 'utf8')))
    log('配置:', configFile())
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log('读取配置失败，使用默认值:', String((error && error.message) || error))
    }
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

  /** 每个会话记住最近注入的 signature（去重）。 */
  const sessionState = new Map()

  const stateOf = (sessionId) => {
    const key = String(sessionId)
    let entry = sessionState.get(key)
    if (entry === undefined) {
      entry = { lastSignature: null }
      sessionState.set(key, entry)
      if (sessionState.size > MAX_TRACKED_SESSIONS) {
        const oldest = sessionState.keys().next().value
        if (oldest !== undefined && oldest !== key) sessionState.delete(oldest)
      }
    }
    return entry
  }

  /**
   * 按候选名找当前 agent 可见的路由工具定义。
   *
   * DSH 0.4.1 的 PTC 根下 `ctx.tools.getAll(agent)` 只返回 `run_code`，真正的工具是
   * program bindings；`ctx.tools.getRegistration(name, agent)` 与工具根无关（native /
   * PTC 都解析同一份注册表），且尊重 dsh-mcp-compat 的 restrict：不可见/不存在的名字
   * 返回 undefined。配置扫描只生成候选名，不参与可见性判定（不绕过工作区门控）。
   */
  const discoverRouterTool = (agent, cwd) => {
    const serverNames = new Set()
    try {
      const manager = ctx.get?.('mcpManager')
      if (manager && typeof manager.list === 'function') {
        for (const server of manager.list()) {
          if (server && typeof server.name === 'string') serverNames.add(server.name)
        }
      }
    } catch {}
    for (const name of workspaceServerNames(String(cwd))) serverNames.add(name)
    for (const candidate of routerToolCandidates(serverNames)) {
      let definition
      try {
        definition = ctx.tools.getRegistration(candidate, agent)
      } catch {
        definition = undefined
      }
      const router = findExecuteTool(definition ? [definition] : [])
      if (router && router.name === candidate && typeof definition.execute === 'function') return definition
    }
    return null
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
    if (!config.enabled) return decision
    if (!hasNewUserMessage(payload.messages)) return decision
    const signal = payload.signal
    if (signal && signal.aborted) return decision

    const agent = payload.agent
    const session = agent && agent.session
    if (!session) return decision

    const cwd = session.header && session.header.cwd
    if (!cwd) return decision

    const cwdText = String(cwd)
    const definition = discoverRouterTool(agent, cwdText)
    if (!definition) return decision

    const args = buildToolArguments(definition, config, cwdText)
    const text = await callExecuteTool(definition, args, agent, signal, config.timeoutMs)
    if (!text) return decision

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return decision
    }
    if (!isInjectable(parsed)) return decision
    // IDE 报的项目必须就是当前会话工作区；对不上就什么都不发
    if (!projectMatches(parsed, cwdText)) return decision

    const state = stateOf(session.id)
    if (parsed.signature === state.lastSignature) return decision

    const line = renderContextLine(parsed)
    if (!line) return decision
    state.lastSignature = parsed.signature

    const message = createUserMessage({
      content: [{ type: 'text', text: line }],
      source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text: line }] },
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
