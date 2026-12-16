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
//
// 配置：<DSH_HOME>/ide-context.json（默认 ~/.dsh/ide-context.json）。**不用**
// `ctx.settings` —— DSH 0.2.x 的 settings 服务没有 `register`（只有 describe/update/
// replace/mutate），与 dsh-win-notify / dsh-mcp-compat 一样直接落 JSON 文件。
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'ide-context'

// agents：拿 agent.session（工作区 cwd）；tools：查当前 agent 可见的工具；
// loader：按需 import 官方模块（bundle 源目录里裸 import 会解析失败）。
export const inject = ['agents', 'tools', 'loader']

const SOURCE_KIND = 'ide-context'

/** 认「IDE 的路由工具」：`execute_tool` 或 MCP 限定名 `mcp__<server>__execute_tool`。 */
const EXECUTE_TOOL_RE = /(^|__)execute_tool$/

/** 注入态 Map 的上限（按 session 去重，防止长跑进程无限增长）。 */
const MAX_TRACKED_SESSIONS = 500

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
   * 当前 agent 可见的工具定义（按 agent 作用域，尊重工作区级 restrict）。
   *
   * 这里**故意不**回退到全局视图：全局视图会绕过 dsh-mcp-compat 的「按工作区
   * 门控」，导致没配 Rider MCP 的项目也去调 IDE。取不到就当没有。
   */
  const definitionsFor = (agent) => {
    try {
      // DSH 0.3.0-rc.1 起 `ctx.tools` 只保留 get / getAll（旧的 definitions 已移除）。
      // getAll(agent) 按 agent 作用域取当前可见的工具定义，语义与旧 definitions(agent) 相同。
      const scoped = ctx.tools.getAll(agent)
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
    if (!config.enabled) return decision
    if (!hasNewUserMessage(payload.messages)) return decision
    const signal = payload.signal
    if (signal && signal.aborted) return decision

    const agent = payload.agent
    const session = agent && agent.session
    if (!session) return decision

    const cwd = session.header && session.header.cwd
    if (!cwd) return decision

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
    // IDE 报的项目必须就是当前会话工作区；对不上就什么都不发
    if (!projectMatches(parsed, String(cwd))) return decision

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
