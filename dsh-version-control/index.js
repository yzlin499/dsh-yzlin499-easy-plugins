import * as svn from './svn.js'
import * as git from './git.js'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-version-control'
// 0.4.0-alpha.1 起官方不再提供 webRuntime（trustedHosts 移到 webStartup）；
// settings 仅用于旧版配置迁移（新版只有 describe/update/replace/mutate，没有 register），
// 所以两者都不作为硬依赖，由函数内部按需探测。
export const inject = ['webServer', 'sessions']

const API_PREFIX = '/version-control/api'
const CONFIG_PREFIX = '/version-control/config'
const MAX_BODY_BYTES = 1024 * 1024
const NS = 'dsh-version-control'

/**
 * 当前 Host 的 trustedHosts：0.4 起读 webStartup，旧版回退 webRuntime。
 * 两者都缺失/异常时返回空数组（仅 loopback 受信，保持安全的默认行为）。
 * @param {object} ctx - Host 插件上下文。
 * @returns {string[]} trusted host authorities。
 */
export function trustedHostsOf(ctx) {
  for (const name of ['webStartup', 'webRuntime']) {
    try {
      const service = ctx.get?.(name)
      if (Array.isArray(service?.trustedHosts)) return service.trustedHosts
    } catch {
      // 服务不存在或不可读时尝试下一个。
    }
  }
  return []
}

/** `<DSH_HOME>/version-control.json`（默认 `~/.dsh/version-control.json`）。 */
function configFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'version-control.json')
}

/** 读取独立持久化的配置；文件不存在/损坏时回退默认值。 */
export function readPersistedConfig() {
  try {
    const raw = JSON.parse(readFileSync(configFile(), 'utf8'))
    return { svnExecutable: typeof raw?.svnExecutable === 'string' ? raw.svnExecutable.trim() : '' }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.log('[dsh-version-control] 读取配置失败，使用默认值:', String(error?.message ?? error))
    }
    return { svnExecutable: '' }
  }
}

/** 原子写入独立配置文件（tmp + rename）；失败时抛出由调用方决定如何提示。 */
export function writePersistedConfig(config) {
  const file = configFile()
  const svnExecutable = typeof config?.svnExecutable === 'string' ? config.svnExecutable.trim() : ''
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, svnExecutable }, null, 2), 'utf8')
  renameSync(tmp, file)
}

class ApiError extends Error {
  constructor(message, code = 'bad-request', status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

function header(headers, name) {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

function parseAuthority(authority) {
  try { return new URL(`http://${authority}`) } catch { return undefined }
}

function isLoopback(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function trustedRequest(req, trustedHosts) {
  const host = header(req.headers, 'host')
  if (!host) return false
  const hostUrl = parseAuthority(host)
  if (!hostUrl) return false
  const trusted = isLoopback(hostUrl.hostname) || trustedHosts.some((entry) => {
    const parsed = parseAuthority(entry)
    if (!parsed) return false
    return parsed.port ? parsed.host === hostUrl.host : parsed.hostname === hostUrl.hostname
  })
  if (!trusted || header(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(req.headers, 'origin')
  if (!origin) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}

async function readJson(req) {
  let total = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new ApiError('Request body is too large', 'bad-request', 413)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try { return JSON.parse(text) } catch { throw new ApiError('Request body is not valid JSON') }
}

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function writeError(res, error) {
  if (error instanceof ApiError || error instanceof svn.SvnCommandError || error instanceof git.GitCommandError) {
    writeJson(res, error.status ?? 400, { ok: false, error: { code: error.code ?? 'bad-request', message: error.message } })
    return
  }
  console.error('[dsh-version-control] API error:', error)
  writeJson(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
}

function requireString(record, key) {
  const value = record?.[key]
  if (typeof value !== 'string' || value.trim() === '') throw new ApiError(`Invalid "${key}"`)
  return value
}

function optionalString(record, key) {
  const value = record?.[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new ApiError(`Invalid "${key}"`)
  return value
}

function sessionCwd(ctx, payload) {
  const sessionId = requireString(payload, 'sessionId')
  const session = ctx.sessions.get(sessionId)
  const cwd = session?.header?.cwd
  if (typeof cwd !== 'string' || cwd === '') throw new ApiError('Session has no working directory', 'session-unavailable', 404)
  return cwd
}

function requireConfirm(payload, action) {
  if (payload?.confirm !== true) throw new ApiError(`${action} requires confirm: true`, 'confirm-required', 400)
}

function requirePaths(payload) {
  if (!Array.isArray(payload?.paths)) throw new ApiError('Invalid "paths"')
  return payload.paths
}

async function detectProvider(cwd, options) {
  const gitInfo = await git.info(cwd, options)
  if (gitInfo.isWorkingCopy) return 'git'
  try {
    const svnInfo = await svn.workingCopyInfo(cwd, options)
    return svnInfo.isWorkingCopy ? 'svn' : 'git'
  } catch (error) {
    if (error instanceof svn.SvnCommandError && error.code === 'svn-unavailable') return 'git'
    throw error
  }
}

function selectedProvider(payload) {
  const value = payload?.provider
  return value === 'svn' || value === 'git' ? value : undefined
}

function optionsFor(runtime, readConfig) {
  return { signal: runtime.signal, svnExecutable: readConfig().svnExecutable }
}

function buildApi(ctx, runtime, readConfig) {
  const serialMutation = async (cwd, provider, work) => {
    const info = provider === 'git'
      ? await git.info(cwd, { signal: runtime.signal })
      : await svn.workingCopyInfo(cwd, optionsFor(runtime, readConfig))
    const root = provider === 'git' ? info.root : info.wcRoot
    if (!info.isWorkingCopy || !root) {
      const ErrorType = provider === 'git' ? git.GitCommandError : svn.SvnCommandError
      throw new ErrorType(`The session workspace is not a ${provider.toUpperCase()} working copy`, 'not-working-copy', '', 400)
    }
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    const previous = runtime.locks.get(key) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(work)
    runtime.locks.set(key, current)
    try {
      return await current
    } finally {
      if (runtime.locks.get(key) === current) runtime.locks.delete(key)
    }
  }
  const resolve = async (payload) => {
    const cwd = sessionCwd(ctx, payload)
    return { cwd, provider: selectedProvider(payload) ?? await detectProvider(cwd, optionsFor(runtime, readConfig)) }
  }
  return {
    status: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      const result = provider === 'git'
        ? await git.status(cwd, { signal: runtime.signal })
        : await svn.status(cwd, { showUpdates: payload?.showUpdates === true, ...optionsFor(runtime, readConfig) })
      return { provider, ...result }
    },
    diff: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      return provider === 'git'
        ? git.diff(cwd, { path: optionalString(payload, 'path'), revision: optionalString(payload, 'revision'), signal: runtime.signal })
        : svn.diff(cwd, { path: optionalString(payload, 'path'), revision: optionalString(payload, 'revision'), ...optionsFor(runtime, readConfig) })
    },
    log: async (payload) => {
      const rawLimit = payload?.limit
      if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) throw new ApiError('Invalid "limit"')
      const { cwd, provider } = await resolve(payload)
      return provider === 'git'
        ? git.log(cwd, { limit: rawLimit, signal: runtime.signal })
        : svn.log(cwd, { limit: rawLimit, startRevision: optionalString(payload, 'startRevision'), ...optionsFor(runtime, readConfig) })
    },
    add: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      requireConfirm(payload, `${provider.toUpperCase()} add`)
      return serialMutation(cwd, provider, () => provider === 'git'
        ? git.add(cwd, requirePaths(payload), { signal: runtime.signal })
        : svn.add(cwd, requirePaths(payload), optionsFor(runtime, readConfig)))
    },
    revert: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      requireConfirm(payload, `${provider.toUpperCase()} revert`)
      return serialMutation(cwd, provider, () => provider === 'git'
        ? git.revert(cwd, requirePaths(payload), { signal: runtime.signal })
        : svn.revert(cwd, requirePaths(payload), optionsFor(runtime, readConfig)))
    },
    commit: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      requireConfirm(payload, `${provider.toUpperCase()} commit`)
      return serialMutation(cwd, provider, () => provider === 'git'
        ? git.commit(cwd, requireString(payload, 'message'), { signal: runtime.signal })
        : svn.commit(cwd, requireString(payload, 'message'), optionsFor(runtime, readConfig)))
    },
    update: async (payload) => {
      const { cwd, provider } = await resolve(payload)
      requireConfirm(payload, `${provider.toUpperCase()} update`)
      return serialMutation(cwd, provider, () => provider === 'git'
        ? git.update(cwd, { signal: runtime.signal })
        : svn.update(cwd, optionsFor(runtime, readConfig)))
    },
    push: async (payload) => {
      const { cwd, provider } = await resolve({ ...payload, provider: 'git' })
      if (provider !== 'git') throw new ApiError('Push is only available for Git', 'unsupported', 400)
      requireConfirm(payload, 'GIT push')
      return serialMutation(cwd, provider, () => git.push(cwd, { signal: runtime.signal }))
    },
  }
}

export async function apply(ctx) {
  const controller = new AbortController()
  const runtime = { signal: controller.signal, locks: new Map() }
  ctx.effect(() => () => controller.abort(), 'dsh-version-control: cancel active version-control commands')

  // ── 持久化设置：<DSH_HOME>/version-control.json（svnExecutable 留空 = 自动检测）──
  // DSH 0.4 的 settings 服务只提供 describe/update/replace/mutate，没有旧版 register()。
  // 与 dsh-win-notify / dsh-mcp-compat 一样自己原子落 JSON；旧版 settings 里若已有非空
  // svnExecutable，且还没有独立配置文件，则启动时一次性迁移过来。
  const memConfig = readPersistedConfig()
  const readConfig = () => ({ ...memConfig })
  const migrateLegacySettings = async () => {
    try {
      const settings = ctx.get?.('settings')
      if (typeof settings?.register !== 'function' || existsSync(configFile())) return
      const loader = ctx.get?.('loader')
      if (typeof loader?.import !== 'function') return
      const mod = await loader.import('@deepseek-ai/schemastery')
      const z = mod && mod.default ? mod.default : mod
      const legacyScope = settings.register(NS, z.object({ svnExecutable: z.string().default('') }))
      const legacyValue = legacyScope?.get?.()
      const legacyPath = typeof legacyValue?.svnExecutable === 'string' ? legacyValue.svnExecutable.trim() : ''
      if (legacyPath === '') return
      writePersistedConfig({ svnExecutable: legacyPath })
      memConfig.svnExecutable = legacyPath
      console.log('[dsh-version-control] 已把旧 settings 中的 svnExecutable 迁移到', configFile())
    } catch (error) {
      console.log('[dsh-version-control] 旧 settings 迁移失败（忽略，继续用独立配置）:', String((error && error.message) || error))
    }
  }

  const methods = buildApi(ctx, runtime, readConfig)

  const configHandler = async (req, res) => {
    if (!trustedRequest(req, trustedHostsOf(ctx))) {
      writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'Forbidden' } })
      return
    }
    try {
      const cfg = readConfig()
      if (req.method === 'GET') {
        const detected = await svn.resolveSvnExecutable(cfg.svnExecutable)
        writeJson(res, 200, {
          ok: true,
          svnExecutable: cfg.svnExecutable,
          detected: detected || null,
          backend: detected ? (/\.exe$/i.test(detected) ? 'windows' : 'linux') : null,
          platform: process.platform,
        })
        return
      }
      if (req.method !== 'POST') throw new ApiError('Method not allowed', 'method-error', 405)
      const contentType = header(req.headers, 'content-type') ?? ''
      if (!contentType.toLowerCase().startsWith('application/json')) {
        throw new ApiError('Unsupported media type', 'method-error', 415)
      }
      const body = await readJson(req)
      const next = typeof body?.svnExecutable === 'string' ? body.svnExecutable.trim() : ''
      if (next.length > 260 || /[\u0000-\u001f\u007f]/.test(next)) {
        throw new ApiError('Invalid "svnExecutable"')
      }
      try {
        writePersistedConfig({ svnExecutable: next })
        memConfig.svnExecutable = next
      } catch (error) {
        console.log('[dsh-version-control] config 保存失败:', String((error && error.message) || error))
        throw new ApiError('Failed to save configuration', 'config-error', 500)
      }
      svn.resetSvnExecutableResolution()
      const detected = await svn.resolveSvnExecutable(next)
      console.log('[dsh-version-control] svnExecutable ->', next || '(auto)', 'detected:', detected || '(none)')
      writeJson(res, 200, {
        ok: true,
        svnExecutable: next,
        detected: detected || null,
        backend: detected ? (/\.exe$/i.test(detected) ? 'windows' : 'linux') : null,
        platform: process.platform,
      })
    } catch (error) {
      writeError(res, error)
    }
  }

  ctx.effect(() => {
    const disposers = []
    const registerApi = {
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        if (!trustedRequest(req, trustedHostsOf(ctx))) {
          writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'Forbidden' } })
          return
        }
        try {
          if (req.method !== 'POST') throw new ApiError('Method not allowed', 'method-error', 405)
          const contentType = header(req.headers, 'content-type') ?? ''
          if (!contentType.toLowerCase().startsWith('application/json')) {
            throw new ApiError('Unsupported media type', 'method-error', 415)
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const method = pathname.startsWith(`${API_PREFIX}/`) ? pathname.slice(`${API_PREFIX}/`.length) : ''
          if (!method || method.includes('/') || typeof methods[method] !== 'function') {
            throw new ApiError('Unknown SVN API method', 'not-found', 404)
          }
          const payload = await readJson(req)
          const value = await methods[method](payload)
          writeJson(res, 200, { ok: true, value })
        } catch (error) {
          writeError(res, error)
        }
      },
    }
    disposers.push(ctx.webServer.register(registerApi))
    disposers.push(ctx.webServer.register({ kind: 'prefix', path: CONFIG_PREFIX, handler: configHandler }))
    return () => { for (const off of disposers) { try { off?.() } catch {} } }
  }, 'dsh-version-control: /version-control/api and /version-control/config routes')

  void migrateLegacySettings()
}
