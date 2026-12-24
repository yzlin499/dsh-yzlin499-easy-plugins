/**
 * Host 半侧：折叠账本 + 侧边栏「上下文大纲」的只读接口。
 *
 * 为什么放在这里而不是压缩后端里：压缩后端挂在 `context-optimize` 模式的
 * 隔离 realm 里，只在那个模式的会话中存在；而侧边栏那一页对所有会话可见。
 * 把「记账 + 接口」放 Host，其它模式（甚至标准模式）折过的东西也读得到。
 *
 * 数据来源只有一处：会话日志里的 `compaction/summary` 事件（官方事件词汇，
 * 由任何压缩后端写出）。这里不读正文、不估算 token，只搬事件里已有的数字。
 */

export const name = 'dsh-context-optimize-host'

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { archiveRoot } from './lib/archive.js'

const ENDPOINT = '/context-optimize/outline'
const MAX_ENTRIES = 50
const DEFAULT_MIN_TOOL_STEPS = 3
const DEFAULT_THRESHOLD_RATIO = 0.25
const DEFAULT_RETAIN_RATIO = 0.16

function safeId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_.-]/gu, '_').slice(0, 120)
}

/** 进程重启后先从磁盘归档索引恢复「折过哪些段」，等新事件到来再继续追加。 */
function readDiskEntries(sessionId) {
  try {
    const root = archiveRoot(process.env, process.env.USERPROFILE ?? process.env.HOME ?? '')
    const file = join(root, safeId(sessionId), 'index.json')
    if (!existsSync(file)) return []
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.slice(-MAX_ENTRIES).map((entry) => ({
      tokens: Number(entry?.tokens) || 0,
      nodes: Number(entry?.nodes) || 0,
      start: entry?.start ?? null,
      end: entry?.end ?? null,
      at: Number(entry?.at) || 0,
      trigger: typeof entry?.trigger === 'string' ? entry.trigger : null,
    }))
  } catch {
    return []
  }
}

/** 这个会话跑在哪个模式（agent preset）上。
 *
 *  必须走 `ctx.get(...)` 取服务：本插件没有声明 inject，`ctx.agents` 这种属性访问
 *  是 undefined（曾经因此静默落到下面那个「会话头文件」兜底，而头文件是**建会话那一刻**
 *  的快照——中途切模式不会改写它，于是界面上明明切到了「上下文优化」，这里却报 standard）。
 */
const presetCache = new Map()
const PRESET_TTL_MS = 30_000

function presetFromServices(ctx, sessionId) {
  try {
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(sessionId)
    if (agent === undefined || agent === null) return null
    const presets = ctx.get?.('agentPresets')
    const preset = presets?.presetForSession?.(agent.session)
    return typeof preset === 'string' && preset.length > 0 ? preset : null
  } catch {
    return null
  }
}

/** 兜底：会话头文件里的 `agentPreset`（**建会话时**的值，切过模式就不准了）。 */
function presetFromDisk(sessionId) {
  const hit = presetCache.get(sessionId)
  if (hit !== undefined && Date.now() - hit.at < PRESET_TTL_MS) return hit.preset
  try {
    const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    const sessionsRoot = join(home, 'sessions')
    let preset = null
    for (const project of readdirSync(sessionsRoot)) {
      const file = join(sessionsRoot, project, sessionId, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      const header = zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n')[0]
      const parsed = JSON.parse(header)
      preset = typeof parsed.agentPreset === 'string' ? parsed.agentPreset : null
      break
    }
    presetCache.set(sessionId, { preset, at: Date.now() })
    return preset
  } catch {
    return null
  }
}

function presetOf(ctx, sessionId) {
  const fromServices = presetFromServices(ctx, sessionId)
  if (fromServices !== null) return { preset: fromServices, source: 'services' }
  const fromDisk = presetFromDisk(sessionId)
  if (fromDisk !== null) return { preset: fromDisk, source: 'disk' }
  return { preset: null, source: 'none' }
}

export function apply(ctx) {
  /** sessionId → [{ tokens, nodes, start, end, at }] */
  const history = new Map()

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'compaction/summary') return
    const sessionId = session?.id
    if (sessionId === undefined || sessionId === null) return
    const entries = history.get(sessionId) ?? []
    const runtime = globalThis.__dcoRuntime?.sessions?.[String(sessionId)]
    const trigger = event.data?.sourceCommandId
      ? 'manual'
      : (runtime?.activeTrigger ?? runtime?.lastTrigger ?? 'pressure')
    entries.push({
      tokens: Number(event.data?.shadowedTokenCount) || 0,
      nodes: Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs.length : 0,
      start: event.data?.shadowedRange?.start ?? null,
      end: event.data?.shadowedRange?.end ?? null,
      at: Number(event.time) || Date.now(),
      trigger,
    })
    history.set(sessionId, entries.slice(-MAX_ENTRIES))
  })

  // webServer 可能在 apply 时还没就绪：用 ctx.inject 等它出现，别拿一次 ctx.get 赌。
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      ctx.logger?.warn?.('[context-optimize] webServer 不可用，上下文大纲接口未注册')
      return
    }

    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: '/context-optimize',
      handler: (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          if (url.pathname !== ENDPOINT) {
            res.statusCode = 404
            res.end()
            return
          }
          const sessionId = url.searchParams.get('session') ?? ''
          let entries = history.get(sessionId) ?? []
          if (entries.length === 0) {
            const fromDisk = readDiskEntries(sessionId)
            if (fromDisk.length > 0) {
              history.set(sessionId, fromDisk)
              entries = fromDisk
            }
          }
          const runtime = globalThis.__dcoRuntime?.sessions?.[sessionId] ?? null
          const resolved = presetOf(ctx, sessionId)
          const body = {
            sessionId,
            folded: entries.length,
            tokens: entries.reduce((sum, entry) => sum + entry.tokens, 0),
            nodes: entries.reduce((sum, entry) => sum + entry.nodes, 0),
            entries,
            thresholdRatio: runtime?.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO,
            retainRatio: runtime?.retainRatio ?? DEFAULT_RETAIN_RATIO,
            minToolSteps: runtime?.minToolSteps ?? DEFAULT_MIN_TOOL_STEPS,
            stepsSinceFold: runtime?.stepsSinceFold ?? 0,
            // 客户端拿它判断「这一页该不该显示大纲」：只有上下文优化模式才有意义。
            preset: resolved.preset,
            // 诊断：preset 是从服务拿的、还是从会话头文件兜底拿的。
            presetSource: resolved.source,
            // 诊断：本进程里三个工具注册过几次（0 = 注册没跑到）
            toolsRegistered: globalThis.__dcoToolsRegistered ?? 0,
            toolsStages: globalThis.__dcoToolsStages ?? [],
            // 诊断：折叠提示词（prompts/fold-mode.md）是否注册成功
            prompt: globalThis.__dcoPrompt ?? null,
            ledger: globalThis.__dcoLedger ?? null,
            services: {
              agents: typeof ctx.get?.('agents') === 'object',
              agentPresets: typeof ctx.get?.('agentPresets') === 'object',
            },
          }
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(body))
        } catch (error) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        }
      },
    }))
  })
}
