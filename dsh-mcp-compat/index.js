// ═══════════════════════════════════════════════════════════════════════════
// dsh-mcp-compat — Host 半侧（ESM 模块，由 cordis loader 挂载）
//
// 自动读取各主流 Agent 的**项目级** MCP 配置，把每个 MCP 服务器挂载为一个
// dsh-mcp-client 实例（复用官方 MCP SDK：会话、重连、工具注册、命名）。
//
// 支持的配置来源（每个 workspace 根目录；同名时先出现者胜）：
//     .mcp.json             —— Claude Code / Codex / Cursor 约定（mcpServers）
//     opencode.json/.jsonc  —— opencode 约定（mcp 键，command 数组 / url）
//     .cursor/mcp.json      —— Cursor 约定（同 mcpServers）
//     .codex/config.toml    —— Codex 约定（[mcp_servers.<name>]）
//
// 用户级（$HOME 下）的 MCP 配置由官方 Connectors 页承担（插件 → Connectors →
// 添加 MCP 服务器 / 导入 MCP 服务器），本插件不再重复扫描，避免两套挂载抢同一个
// serverName。
//
// 变更时自动重扫：配置文件 fs.watch + 新会话事件（session/created）触发。
// ═══════════════════════════════════════════════════════════════════════════
import { existsSync, readFileSync, readdirSync, watch, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve, delimiter, sep, dirname } from 'node:path'
import { connect as tcpConnect, createServer as createTcpServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'

const execFileP = promisify(execFile)

export const name = 'mcp-compat'
// loader：经 loader 自己的解析拿 dsh-mcp-client（bundle 源目录在项目里，
// 顶层裸 import '@deepseek-ai/dsh-mcp-client' 会按源目录解析失败）
//
// workspaceRegistry 与 webServer 都是**可选**服务：它们只由 dsh-web-app 的组合提供，
// acp / headless / sdk 这类无 UI 的 profile 没有。硬 inject 会让插件在这些 profile 上
// 永远 pending（一个工具都挂不上），所以这里只保留真正必需的 Host 服务；
// workspaceRoots() 取不到注册表时退化成空列表（sync() 改用在线会话 cwd 当项目根），
// 右侧栏 / 工作区门控路由用 ctx.inject 等 webServer 出现后再注册。
export const inject = ['loader', 'tools', 'agents', 'commands', 'sessions', 'llm']

// ACP profile 的 stdout 属于 JSON-RPC 协议（ndjson），任何 console.log 都会被客户端判成
// AcpProtocolParseError，导致 initialize 直接失败。日志一律走 stderr：Web/Desktop 一样能在
// 终端看到，ACP 客户端则只会把它当普通日志。
const log = (...a) => console.error('[mcp-compat]', ...a)
const reportedInvalidCommands = new Set()

// 「发了不管」的异步收口。host 进程里未处理的 promise rejection 是**致命**错误
// （dsh 会直接 `fatal load failure` 并把桌面端整个带崩），而插件里定时重扫、
// 看门狗、手动重连都是 fire-and-forget；所有这些入口统一过这一层，
// 失败只记日志、绝不让它升级成 rejection。
const detach = (label, promise) => {
  Promise.resolve(promise).catch((e) => log(label + '失败（已忽略）:', String((e && e.message) || e)))
}

// ── WSL 宿主机兼容 ──────────────────────────────────────────────────────────
// WSL2 默认是 NAT 网络：WSL 里的 localhost / 127.0.0.1 指向 WSL 自身，连不到
// Windows 宿主机上跑的 MCP 服务（例如 UE 的 MCP、JetBrains IDE 的 MCP）。
// 检测到 WSL 且某 Streamable HTTP 服务器的 loopback 地址连接失败时（看门狗
// 发现工具消失、或手动重连）：
//   1. 首选「同端口透明 TCP 隧道」：在 WSL 里监听与原始 URL 相同的 loopback
//      端口，把字节原样转发到宿主机 IP:端口。客户端仍用原始 URL，Host 头自然
//      是 127.0.0.1 —— 兼容 JetBrains 等「只认本机 Host」的服务；
//   2. 隧道不可用（WSL 端口被占）时退回「URL 改写」：把 host 改写为宿主机 IP。
// WSL1 / 镜像网络下 loopback 本来就能用，因此只在失败后兜底，不影响正常连接。
let _wslChecked = false
let _wslHostIp = null
// WSL 检测：环境变量或 microsoft/WSL 内核标记（仅 Linux 上判真）
function isWsl() {
  if (process.platform !== 'linux') return false
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true
  try {
    const v = readFileSync('/proc/version', 'utf8').toLowerCase()
    if (v.includes('microsoft') || v.includes('wsl')) return true
    if (existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return true
  } catch {}
  return false
}
// 解析 Windows 宿主机 IP（结果缓存）。优先级：
//   1. WSL_HOST_IP 环境变量（用户显式指定，最可靠）
//   2. /etc/resolv.conf 第一个 nameserver（WSL2 默认即宿主机）
//   3. /proc/net/route 默认网关（WSL2 NAT 下的宿主机虚拟网卡地址）
function getWslHostIp() {
  if (_wslChecked) return _wslHostIp
  _wslChecked = true
  if (!isWsl()) return (_wslHostIp = null)
  if (process.env.WSL_HOST_IP) return (_wslHostIp = process.env.WSL_HOST_IP.trim() || null)
  try {
    const resolv = readFileSync('/etc/resolv.conf', 'utf8')
    const m = /^\s*nameserver\s+([0-9a-fA-F:.]+)/m.exec(resolv)
    if (m) return (_wslHostIp = m[1])
  } catch {}
  try {
    const route = readFileSync('/proc/net/route', 'utf8')
    for (const line of route.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/)
      if (parts.length >= 3 && parts[1] === '00000000' && /^[0-9a-fA-F]{8}$/.test(parts[2])) {
        const gw = parts[2]
        // /proc/net/route 是 4 字节小端十六进制，逐字节反转成点分十进制
        return (_wslHostIp = [3, 2, 1, 0].map((i) => parseInt(gw.slice(i * 2, i * 2 + 2), 16)).join('.'))
      }
    }
  } catch {}
  return (_wslHostIp = null)
}
// 若 url 指向 loopback（localhost / 127.0.0.1 / ::1 / 0.0.0.0）且处于 WSL，
// 返回改写为宿主机 IP 的 URL（原样保留端口、路径、查询、哈希）；否则返回 null。
function wslFallbackUrl(input) {
  const hostIp = getWslHostIp()
  if (!hostIp || typeof input !== 'string' || !input) return null
  let u
  try {
    u = new URL(input)
  } catch {
    return null
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '0.0.0.0') return null
  const prefix = `${u.protocol}//`
  if (!input.startsWith(prefix)) return null
  const rest = input.slice(prefix.length)
  const end = rest.search(/[/?#]|$/)
  const suffix = end < 0 ? '' : rest.slice(end)
  const hostPart = host.includes(':') ? `[${hostIp}]` : hostIp
  const authority = hostPart + (u.port ? `:${u.port}` : '')
  return prefix + authority + suffix
}
// 隧道目标：仅当处于 WSL 且 url host 是 loopback 时，返回
// { host: 宿主机IP, port, bindHost: WSL 侧监听地址 }；否则返回 null。
function wslTunnelTarget(input) {
  const hostIp = getWslHostIp()
  if (!hostIp || typeof input !== 'string' || !input) return null
  let u
  try {
    u = new URL(input)
  } catch {
    return null
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '0.0.0.0') return null
  return {
    host: hostIp,
    port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    // [::1] 原始地址只绑 WSL 的 IPv6 回环；localhost 绑双栈回环（IPv4+IPv6 都能接）
    bindHost: host === '::1' ? '::1' : host === 'localhost' ? undefined : '127.0.0.1',
  }
}
// 对目标 URL 做一次短超时 TCP 探测（1.5s），用于区分「服务没开 / 防火墙拦截」
// 与「服务只监听 Windows 本机回环、宿主机网卡上无监听」，给 WSL 兼容失败提示补诊断。
const probeTcp = (url) => new Promise((resolve) => {
  let u
  try {
    u = new URL(url)
  } catch {
    resolve('URL 解析失败')
    return
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  const socket = tcpConnect({ host, port, timeout: 1500 })
  let settled = false
  const done = (msg) => {
    if (settled) return
    settled = true
    socket.destroy()
    resolve(msg)
  }
  socket.once('connect', () => done('TCP 可达'))
  socket.once('timeout', () => done('TCP 超时（可能被防火墙拦截）'))
  socket.once('error', (e) => done(`TCP 连接失败（${e.code || e.message}）`))
})
// 对目标 URL 做一次最小 MCP initialize POST（3s 超时），返回 HTTP 状态 + 响应头片段。
// 用于识别「TCP 通了但 HTTP 层拒绝（如 JetBrains 只认 127.0.0.1 Host → 403）」。
const probeHttp = (url) => new Promise((resolve) => {
  let u
  try {
    u = new URL(url)
  } catch {
    resolve('URL 解析失败')
    return
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dsh-mcp-compat-probe', version: '1' } },
  })
  const lib = u.protocol === 'https:' ? httpsRequest : httpRequest
  const req = lib({
    hostname: host,
    port,
    path: u.pathname + u.search,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'content-length': Buffer.byteLength(body),
      connection: 'close',
    },
    timeout: 3000,
  }, (res) => {
    let data = ''
    res.on('data', (c) => { if (data.length < 120) data += c })
    res.on('end', () => resolve(`HTTP ${res.statusCode}${data ? ' ' + JSON.stringify(data.slice(0, 80)) : ''}`))
  })
  req.on('timeout', () => { req.destroy(); resolve('HTTP 超时') })
  req.on('error', (e) => resolve(`HTTP 失败（${e.code || e.message}）`))
  req.write(body)
  req.end()
})

// ── 宿主机转发自动配置（WSL interop -> Windows netsh/powershell）────────────
// 仅 WSL 下可用：经互操作调用 Windows 侧 netstat/netsh/powershell，为「只监听
// 127.0.0.1」的宿主机服务自动建立端口转发 + 防火墙放行（需一次 UAC 授权）。
const WIN_EXE_CANDIDATES = {
  'powershell.exe': ['powershell.exe', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
  'netsh.exe': ['netsh.exe', '/mnt/c/Windows/System32/netsh.exe'],
  'netstat.exe': ['netstat.exe', '/mnt/c/Windows/System32/netstat.exe'],
}
// 依次尝试候选路径执行 Windows 命令，捕获 stdout/stderr；全部失败返回 ok:false。
const runWin = (file, args, timeoutMs = 15000) => new Promise((resolve) => {
  const candidates = WIN_EXE_CANDIDATES[file] || [file]
  const attempt = (i) => {
    if (i >= candidates.length) {
      resolve({ ok: false, error: `找不到 ${file}（请确认 WSL 互操作已启用）` })
      return
    }
    execFileP(candidates[i], args, { timeout: timeoutMs, windowsHide: true })
      .then(({ stdout, stderr }) => resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') }))
      .catch((e) => {
        if (e && e.code === 'ENOENT') attempt(i + 1)
        else resolve({ ok: false, error: String((e && (e.stderr || e.message)) || e).slice(0, 400), code: e && e.code })
      })
  }
  attempt(0)
})
// 查询某端口在 Windows 侧处于 LISTENING 的监听地址列表（如 ['127.0.0.1:64342','0.0.0.0:8080']）。
const winPortListeners = async (port) => {
  const r = await runWin('netstat.exe', ['-ano', '-p', 'tcp'])
  if (!r.ok) return null
  return r.stdout.split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 4 && /LISTENING/i.test(p[3]) && new RegExp(`:${port}$`).test(p[1]))
    .map((p) => p[1])
}
// 是否已有「同端口 -> 127.0.0.1」的 portproxy 规则（监听地址不限：0.0.0.0 或宿主机网卡 IP）。
const winPortProxyHas = async (port) => {
  const r = await runWin('netsh.exe', ['interface', 'portproxy', 'show', 'all'])
  if (!r.ok) return false
  return r.stdout.split('\n').some((l) => {
    const p = l.trim().split(/\s+/)
    return p.length >= 4 && p[2] === '127.0.0.1' && p[1] === String(port) && p[3] === String(port)
  })
}
// 是否仍存在早期的 0.0.0.0/[::] 监听版本（会占宿主全端口、阻碍同端口服务重启绑定）。
const winPortProxyLegacyHas = async (port) => {
  const r = await runWin('netsh.exe', ['interface', 'portproxy', 'show', 'all'])
  if (!r.ok) return false
  return r.stdout.split('\n').some((l) => {
    const p = l.trim().split(/\s+/)
    return p.length >= 4 && (p[0] === '0.0.0.0' || p[0] === '[::]') && p[1] === String(port) && p[2] === '127.0.0.1' && p[3] === String(port)
  })
}
// 是否已存在对应防火墙放行规则。
const winFirewallHas = async (port) => {
  const name = `wsl-mcp-${port}`
  const r = await runWin('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', `name=${name}`])
  return r.ok && /wsl-mcp-\d+/.test(r.stdout) && r.stdout.includes(name)
}
// 提权执行：外层 powershell 用 Start-Process -Verb RunAs 拉起内层（netsh 命令），
// 会弹出一次 UAC 授权框；用户批准后完成。返回 { ok, error }。
const winElevated = (innerScript) => {
  const innerB64 = Buffer.from(innerScript, 'utf16le').toString('base64')
  const outer = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${innerB64}') -Verb RunAs -Wait -PassThru; exit $p.ExitCode`
  const outerB64 = Buffer.from(outer, 'utf16le').toString('base64')
  return runWin('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', outerB64], 90000)
}
// 端口转发 + 防火墙放行（listenaddress 用宿主机网卡 IP，绝不占 0.0.0.0 /
// 127.0.0.1 —— 否则会让宿主机上同端口的服务（如 UE MCP）重启时抢不到端口）。
const winForwardSetup = (port, subnet, listenIp) => winElevated([
  `netsh interface portproxy add v4tov4 listenaddress=${listenIp} listenport=${port} connectaddress=127.0.0.1 connectport=${port}`,
  `netsh advfirewall firewall add rule name="wsl-mcp-${port}" dir=in action=allow protocol=TCP localport=${port} remoteip=${subnet}`,
].join('\n'))
// 仅补防火墙放行（服务已监听所有网卡时不需要转发，但 WSL 入站可能仍被拦）。
const winFirewallSetup = (port, subnet) => winElevated(
  `netsh advfirewall firewall add rule name="wsl-mcp-${port}" dir=in action=allow protocol=TCP localport=${port} remoteip=${subnet}`,
)
// 由宿主机 IP（如 192.168.160.1）推导 WSL 网段（/24），用于防火墙放行的源地址。
const wslSubnetOf = (hostIp) => (typeof hostIp === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(hostIp) ? hostIp.replace(/\.\d+$/, '.0/24') : '0.0.0.0/0')
// 宿主机某端口的监听状态（netstat 结果缓存 30s）：
//   all  = 0.0.0.0 / [::]（所有网卡）  loop = 127.0.0.1 / [::1]（仅回环）  none = 无监听  null = 查询失败
const hostListenerCache = new Map()
const hostListenerState = async (port) => {
  const cached = hostListenerCache.get(port)
  if (cached && Date.now() - cached.at < 30000) return cached.state
  const listeners = await winPortListeners(port)
  let state = 'none'
  if (Array.isArray(listeners) && listeners.some((l) => l.startsWith('0.0.0.0:') || l.startsWith('[::]:'))) state = 'all'
  else if (Array.isArray(listeners) && listeners.some((l) => l.startsWith('127.0.0.1:') || l.startsWith('[::1]:'))) state = 'loop'
  hostListenerCache.set(port, { state, at: Date.now() })
  return state
}

// ── JSON/JSONC 解析 ──
function stripJsonc(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

// Claude / Codex / Cursor: { "mcpServers": { name: {command,args,env}|{url,headers}|{type,...} } }
function parseMcpJson(text, source) {
  const out = []
  let obj
  try {
    obj = JSON.parse(stripJsonc(text))
  } catch (e) {
    log('JSON 解析失败:', source, e.message)
    return out
  }
  const servers = (obj && obj.mcpServers) || {}
  for (const [name, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') continue
    const type = String(cfg.type || '').toLowerCase()
    // The official dsh-mcp-client supports stdio and Streamable HTTP only.
    // Do not let an older SSE entry shadow a later supported config with the same name.
    if (type === 'sse') {
      log('跳过不支持的 SSE 服务器（可改用 Streamable HTTP 配置）:', name, '—', source)
      continue
    }
    if (cfg.url || type === 'http' || type === 'streamable-http' || type === 'remote') {
      out.push({
        name,
        transport: 'streamable-http',
        url: String(cfg.url),
        headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : undefined,
        source,
      })
    } else if (cfg.command) {
      out.push({
        name,
        transport: 'stdio',
        command: String(cfg.command),
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env: cfg.env && typeof cfg.env === 'object' ? cfg.env : undefined,
        source,
      })
    }
  }
  return out
}

// opencode: { "mcp": { name: {type:'local'|'remote', command:[...], environment:{}, url, headers, enabled} } }
function parseOpencodeJson(text, source) {
  const out = []
  let obj
  try {
    obj = JSON.parse(stripJsonc(text))
  } catch (e) {
    log('opencode JSON 解析失败:', source, e.message)
    return out
  }
  const mcp = (obj && obj.mcp) || {}
  for (const [name, cfg] of Object.entries(mcp)) {
    if (!cfg || typeof cfg !== 'object' || cfg.enabled === false) continue
    if (cfg.url || String(cfg.type || '') === 'remote') {
      out.push({
        name,
        transport: 'streamable-http',
        url: String(cfg.url),
        // remote 服务器的鉴权头同样必须透传，否则远端 401（配置写了不生效）
        headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : undefined,
        source,
      })
    } else if (Array.isArray(cfg.command) && cfg.command.length) {
      const cmd = cfg.command.map(String)
      out.push({
        name,
        transport: 'stdio',
        command: cmd[0],
        args: cmd.slice(1),
        env: cfg.environment && typeof cfg.environment === 'object' ? cfg.environment : undefined,
        source,
      })
    }
  }
  return out
}

// ── 极简 TOML 解析（Codex .codex/config.toml 的 mcp_servers 段）──
function unquote(v) {
  v = v.trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  return v
}
function parseTomlArray(v) {
  const m = /^\[([\s\S]*)\]$/.exec(v.trim())
  if (!m) return []
  return m[1].split(',').map((s) => s.trim()).filter(Boolean).map(unquote)
}
function parseTomlInlineTable(v) {
  const env = {}
  const m = /^\{([\s\S]*)\}$/.exec(v.trim())
  if (!m) return env
  for (const part of m[1].split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const k = unquote(part.slice(0, eq))
    const val = unquote(part.slice(eq + 1))
    if (k) env[k] = val
  }
  return env
}
// 收集一个服务器的 HTTP 头：显式 headers/http_headers 优先，
// bearer_token 兜底补 Authorization（Codex 两种写法等价）。
function codexHeaders(kv) {
  const headers = {}
  if (kv.headers && typeof kv.headers === 'object') {
    for (const [k, v] of Object.entries(kv.headers)) if (k) headers[k] = String(v)
  }
  const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  if (kv.bearerToken && !hasAuth) headers.Authorization = `Bearer ${kv.bearerToken}`
  return Object.keys(headers).length ? headers : undefined
}
function parseCodexToml(text, source) {
  const out = []
  let current = null
  let kv = null
  let section = null
  const flush = () => {
    if (!current || !kv) return
    // Codex 支持 enabled = false 关掉一个服务器；忽略它会把已停用的条目也挂上，
    // 表现为「明明关了还在启动 / 启动就退出刷日志」。
    const disabled = kv.enabled !== undefined && String(kv.enabled).trim().toLowerCase() === 'false'
    if (disabled) log('跳过已禁用的服务器（enabled = false）:', current, '—', source)
    else if (kv.url) out.push({ name: current, transport: 'streamable-http', url: kv.url, headers: codexHeaders(kv), source })
    else if (kv.command) out.push({ name: current, transport: 'stdio', command: kv.command, args: kv.args || [], env: kv.env, source })
    current = null
    kv = null
    section = null
  }
  // 服务器下的子表：末段命中这些名字时归属该服务器（不能 flush）。
  // 否则 [mcp_servers.X.http_headers] 的 Authorization 会被当未知字段丢弃，
  // 表现为「配置写了却连不上（401）」。
  const SUBTABLES = { env: 'env', http_headers: 'headers', headers: 'headers' }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      const name = header[1].trim()
      if (!name.startsWith('mcp_servers.')) {
        flush()
        continue
      }
      const rest = name.slice('mcp_servers.'.length)
      const dot = rest.lastIndexOf('.')
      const leaf = dot < 0 ? '' : rest.slice(dot + 1)
      if (SUBTABLES[leaf]) {
        const serverName = unquote(rest.slice(0, dot))
        if (current !== serverName) {
          flush()
          current = serverName
          kv = {}
        }
        section = SUBTABLES[leaf]
        if (section === 'env') kv.env ||= {}
        else kv.headers ||= {}
      } else if (dot >= 0) {
        // 其它子表（<server>.tools / <server>.tools.<tool>）与服务器定义无关
        flush()
      } else {
        flush()
        current = unquote(rest)
        kv = {}
        section = 'server'
      }
      continue
    }
    if (current === null || !kv || section === null) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const k = unquote(line.slice(0, eq))
    const v = line.slice(eq + 1).trim()
    if (!v) continue
    if (section === 'env') {
      if (k) kv.env[k] = unquote(v)
    } else if (section === 'headers') {
      if (k) kv.headers[k] = unquote(v)
    } else if (k === 'command') kv.command = unquote(v)
    else if (k === 'args') kv.args = parseTomlArray(v)
    else if (k === 'env') kv.env = parseTomlInlineTable(v)
    else if (k === 'headers' || k === 'http_headers') kv.headers = parseTomlInlineTable(v)
    else if (k === 'bearer_token') kv.bearerToken = unquote(v)
    else if (k === 'url') kv.url = unquote(v)
    else if (k === 'enabled') kv.enabled = unquote(v)
  }
  flush()
  return out
}

// ── Windows 裸命令解析（Node spawn(shell:false) 跑不动 npm 的 .cmd shim）──
// npm 全局安装只生成 <name>(无扩展名的 shell 脚本) / <name>.cmd / <name>.ps1，没有 .exe。
// 而官方 dsh-mcp-client 底层的 MCP SDK 以 shell:false spawn：
//   spawn('codegraph')     -> ENOENT（Node 不按 PATHEXT 补 .cmd）
//   spawn('codegraph.cmd') -> EINVAL（Node 禁止直接 spawn .cmd/.bat）
// 于是「Claude Code / Codex / opencode 都能用」的 MCP 在 DSH 里静默挂不上。
// 这里按 Windows 的查找顺序（PATH × PATHEXT）解析：只有最终落到 .cmd/.bat 时
// 才用 cmd /c 包一层；命中 .exe/.com 或显式路径保持原样，避免多余的 cmd.exe 与引号风险。
function windowsCommand(command, args, platform = process.platform, env = process.env) {
  const list = Array.isArray(args) ? args : []
  if (platform !== 'win32' || typeof command !== 'string' || !command) return { command, args: list }
  const isShim = (p) => /\.(cmd|bat)$/i.test(p)
  const wrap = () => ({ command: 'cmd', args: ['/c', command, ...list] })
  // 命令自带 .cmd/.bat（裸名或显式路径）都要包
  if (isShim(command)) return wrap()
  // 显式路径且不是 .cmd/.bat：交给系统按原样执行
  if (/[\\/]/.test(command)) return { command, args: list }
  const exts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const dirs = String(env.PATH || '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, command + ext)
      if (!existsSync(full)) continue
      return isShim(full) ? wrap() : { command, args: list }
    }
  }
  return { command, args: list }
}

// ── 项目级 MCP 工具的作用域（纯函数，导出供单测）──
// 路径归一：Windows 上大小写不敏感
const pathKey = (value) => {
  const raw = String(value ?? '').trim()
  if (!raw) return '' // 空/未知路径不能退化成 resolve('')（= 进程 cwd），否则会误判成"同属于某工作区"
  const normalized = resolve(raw)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}
// 会话 cwd 是否属于某个 workspace 根目录（根目录本身或它下面的子目录）。
// 会话经常从 workspace 的子目录打开；只比相等的话，项目级服务器自己的工具
// 反倒会被当成"别的 workspace 的"禁掉。
const cwdInWorkspace = (cwd, root) => {
  const a = pathKey(cwd)
  const b = pathKey(root)
  if (!a || !b) return false
  if (a === b) return true
  return a.startsWith(b.endsWith(sep) ? b : b + sep)
}
// 某个 agent 应当被禁掉的项目级工具名
const denyListFor = (tools, cwd) => {
  if (!tools || !tools.length) return []
  return tools.filter((tool) => !cwdInWorkspace(cwd, tool.workspaceRoot)).map((tool) => tool.name)
}
// ── 工作区级「按工具禁用」（工作区右键菜单 → 工具面板写入）──
// 面板保存的条目形如 { path: <workspace 根的 pathKey>, disabled: [工具名...] }。
// 语义与项目级作用域不同：这是**用户偏好**（我不希望这个工作区出现某些工具），
// 不来自配置文件，因此落在 profile settings 里，不需要往用户项目目录写东西。

// 会话 cwd 归到包含它的 workspace 根（最长匹配）；没有根匹配时退回 cwd 本身，
// 这样「工作区没注册进 registry 但会话就在那个目录」也能命中自己保存的规则。
const workspaceKeyOf = (cwd, roots) => {
  const exact = pathKey(cwd)
  if (!exact) return ''
  let best = ''
  for (const root of roots || []) {
    if (!cwdInWorkspace(cwd, root)) continue
    const key = pathKey(root)
    if (key.length > best.length) best = key
  }
  return best || exact
}
// 某个工作区被禁用的工具名（面板保存的条目）。
const disabledToolsFor = (entries, cwd, roots) => {
  const key = workspaceKeyOf(cwd, roots)
  if (!key) return []
  const hit = (entries || []).find((entry) => entry && pathKey(entry.path) === key)
  if (!hit || !Array.isArray(hit.disabled)) return []
  return hit.disabled.filter((name) => typeof name === 'string' && name !== '')
}
// ── 工具注册目录 / 可见性（DSH 0.4.1 的 native 根与 PTC 根通用）──────────────
// 0.4.1 起会话可选 PTC 根（run_code）：PTC 根的 getAll(scope) 只返回 run_code 入口，
// 注册的工具（MCP / 插件系统工具）不再出现在根列表里，必须用与根无关的
// ctx.tools.getRegistration(name, scope) 逐个判断可见性（它同样尊重 tools.restrict）。
// native 根仍由 getAll(scope) 列出可见工具定义，保持原路径。
const RUN_CODE_NAME = 'run_code'
const isRealToolName = (name) => typeof name === 'string' && name !== '' && name !== RUN_CODE_NAME
// run_code 是保留名（native 注册同名工具会直接失败），根列表里出现它就说明当前 scope 选中了 PTC 根。
const isPtcRootListing = (definitions) => Array.isArray(definitions)
  && definitions.some((definition) => definition && definition.name === RUN_CODE_NAME)
// 读取某个 scope（agent；省略 = unscoped）的当前可见工具定义：
//   · native 根：getAll(scope) 就是可见注册项（与旧实现一致）；
//   · PTC 根：getAll(scope) 只有 run_code，改用 getRegistration(name, scope) 逐个探测候选名。
// 返回 { ok, ptc, definitions }；ok=false 表示读不到根（服务未就绪 / 已卸载 / 旧版无 getRegistration）。
const visibleToolDefinitions = (tools, scope, candidateNames) => {
  if (!tools || typeof tools.getAll !== 'function') return { ok: false, ptc: false, definitions: [] }
  let list
  try { list = tools.getAll(scope) } catch { return { ok: false, ptc: false, definitions: [] } }
  if (list === null || list === undefined) return { ok: false, ptc: false, definitions: [] }
  if (!isPtcRootListing(list)) {
    return { ok: true, ptc: false, definitions: (list || []).filter((definition) => definition && isRealToolName(definition.name)) }
  }
  // PTC 根：工具服务若没有 getRegistration 就无法判断可见性，交给调用方保守处理。
  if (typeof tools.getRegistration !== 'function') return { ok: false, ptc: true, definitions: [] }
  const out = []
  const seen = new Set()
  for (const name of candidateNames || []) {
    if (!isRealToolName(name) || seen.has(name)) continue
    seen.add(name)
    let definition
    try { definition = tools.getRegistration(name, scope) } catch { definition = undefined }
    if (definition) out.push(definition)
  }
  return { ok: true, ptc: true, definitions: out }
}
// 从 PTC 系统提示词的 tools:sdk 段里抽绑定名。只当候选名（真正可见性仍由 getRegistration 决定），
// 用来补齐「只在 preset 作用域注册、unscoped 目录看不到」的插件系统工具。
const extractPtcSdkToolNames = (text) => {
  const out = []
  if (typeof text !== 'string' || !text.includes(RUN_CODE_NAME)) return out
  const seen = new Set()
  for (const line of text.split(/\r?\n/)) {
    const m = /^Available `run_code` tool `([^`]+)`:$/.exec(line.trim())
    if (!m) continue
    const name = m[1].trim()
    if (!isRealToolName(name) || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}
// 合并 deny 名单：去重、丢弃保留名 run_code（tools.restrict() 会直接抛错）以及注册表里已不存在的名字。
// known 为 null 时不做失效过滤（旧行为）；PTC 根下调用方必须把候选目录并入 known，不能只拿 getAll(agent) 当已知工具。
const mergeDeny = (projectDeny, workspaceDeny, known) => {
  const out = []
  const seen = new Set()
  for (const name of [...(projectDeny || []), ...(workspaceDeny || [])]) {
    if (!isRealToolName(name) || seen.has(name)) continue
    if (known && !known.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}
// 计算某 agent 应安装的 deny（restrictAgent 的纯逻辑部分，便于单测）：
// · visibility/definitions：native 根直接来自 getAll(agent)；PTC 根用 getRegistration 探测候选名。
// · known：native 根只认可见定义名 + 当前已生效的 deny 名（旧行为）；PTC 根下 getAll(agent) 只有
//   run_code，不能拿它当「全部已知工具」——必须并入调用方维护的候选目录，否则 mcp__* 会被 mergeDeny 丢掉。
// · 返回的 deny 永不含 run_code；会话临时注入的工具从 deny 里排除。
const planAgentRestriction = ({ tools, agent, projectTools, cwd, workspaceHidden, injected, currentDeny, candidateNames }) => {
  const visibility = visibleToolDefinitions(tools, agent, candidateNames)
  const definitions = visibility.ok ? visibility.definitions : null
  let known = null
  if (visibility.ok) {
    known = new Set()
    for (const definition of definitions || []) {
      if (definition && isRealToolName(definition.name)) known.add(definition.name)
    }
    if (visibility.ptc) {
      for (const name of candidateNames || []) if (isRealToolName(name)) known.add(name)
    }
    // 已经生效过的 deny 名再加回来：装上限制后 getRegistration 就查不到它们了
    for (const name of currentDeny || []) if (isRealToolName(name)) known.add(name)
    // PTC 下 deny 可接受任意名字（仅 run_code 被拒）；候选目录为空时不要因为过滤而丢弃全部 deny。
    if (visibility.ptc && known.size === 0) known = null
  }
  const deny = mergeDeny(denyListFor(projectTools, cwd), [...(workspaceHidden || [])], known)
    .filter((name) => !(injected !== undefined && injected.has(name)))
  return { visibility, definitions, known, deny }
}

// ── 隐藏服务器的提示词清理 ──
// 官方 dsh-mcp-resources 会往系统提示词里插一段 "MCP resource servers"（列出当前
// scope 里所有已注册的 MCP 资源服务器名），官方 dsh-mcp-client 还会给每个服务器插
// 一段 "mcp:<server>" 的 instructions。这些提示词不受 tools.restrict 影响：
// 即使把一个服务器的工具全部隐藏了，它的名字仍会留在提示词里。
// 下面的纯函数在 system-prompt/assemble 瀑布流里把「当前 agent 看不到任何该服务器工具」
// 的服务器名从资源列表里剔除，并把它的 instructions 段清空；工具本身仍保持挂载，
// 面板里启用 / 注入后即可重新出现。
const filterMcpResourceServersText = (text, isHidden) => {
  if (typeof text !== 'string' || text === '') return text
  const m = /([\s\S]*?as the server argument:\s*)(\[[^\n]*\])(\.?)\s*$/.exec(text)
  if (!m) return text
  let names
  try { names = JSON.parse(m[2]) } catch { return text }
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) return text
  const kept = names.filter((name) => !isHidden(name))
  if (kept.length === names.length) return text
  if (kept.length === 0) return ''
  return m[1] + JSON.stringify(kept) + m[3]
}
const hideDisabledMcpPromptSections = (sections, isHidden) => {
  let changed = false
  for (const section of sections || []) {
    if (!section || typeof section.name !== 'string') continue
    if (section.name === 'mcp-resource-servers') {
      const next = filterMcpResourceServersText(section.text, isHidden)
      if (next !== section.text) { section.text = next; changed = true }
    } else if (section.name.startsWith('mcp:') && typeof section.text === 'string') {
      const server = section.name.slice('mcp:'.length)
      if (server && section.text !== '' && isHidden(server)) { section.text = ''; changed = true }
    }
  }
  return changed
}

// ── 工具名 → 服务器名（`mcp__<服务器>__<工具>`）──
// 非 MCP 工具（DSH 内置 / 其它插件注册的）不属于任何服务器，面板统一归到「系统工具」组。
// 只按前缀切分，不依赖「这个服务器是不是本插件挂的」——rea 这类由系统侧挂载的 MCP
// 服务器同样能被识别、被关掉。
const MCP_PREFIX = 'mcp__'
const serverOfTool = (name) => {
  if (typeof name !== 'string' || !name.startsWith(MCP_PREFIX)) return null
  const cut = name.indexOf('__', MCP_PREFIX.length)
  if (cut <= MCP_PREFIX.length) return null
  return name.slice(MCP_PREFIX.length, cut)
}
// 面板里「系统工具」组的稳定 id（不是真实服务器名，不会和 MCP 服务器撞名）。
const SYSTEM_GROUP = '__system__'
// 官方 mcp-manager（Connectors 页 / profile 行）挂载的服务器在面板里的来源标记。
// 它们不在本插件的挂载表里，但同样以 `mcp__<名>__` 出现，必须一起管理。
const OFFICIAL_SOURCE = '官方 Connectors'

// ── DSH 自带（官方）工具名单 ───────────────────────────────────────────────
// 「能关掉的系统工具」只应该有**插件追加**的；DSH 安装自带的内置工具一律默认给、不列出来。
// 工具注册表本身没有 owner 字段（ToolDefinition 只有 name/description/parameters/output/
// execute…），所以换一条路：扫**安装目录**里 `@deepseek-ai/*` 各包发出的主模块，把
// `defineTool({ name: … })` / `ctx.tools.register({ name: … })` 里的工具名抓出来。
//   · 名字可能来自常量（`name: EXIT_PLAN_MODE`）：解析同文件的 `const` 字面量；
//   · 名字可能来自配置默认值（`name: toolName` + `toolName: z.string().default('subagent')`）：
//     解析该默认值；
//   · 官方 preset 里配置驱动的名字（`toolName: subagent_fork`）另从 presets/*.yaml 补。
// 只读、无副作用；扫不到时退回种子名单（种子为空 = 不隐藏任何工具，退化成旧行为）。
// 种子是 DSH 0.3.0-rc.1 的实际扫描结果，只当兜底；扫描成功时以扫描结果为准。
// 注意 DSH 0.2.3-alpha.2 把 office_* 改名为 document_*（dsh-tool-document）。
const SEED_OFFICIAL_TOOLS = [
  'apply_patch', 'ask_user_question', 'bash', 'cordis_inspect_list', 'cordis_inspect_query',
  'create_goal', 'create_worktree', 'document_convert', 'document_recalculate', 'document_render',
  'edit', 'exit_plan_mode', 'get_goal', 'glob', 'grep',
  'interrupt_agent', 'job_kill', 'job_list', 'job_output', 'list_agents', 'list_mcp_resource_templates',
  'list_mcp_resources', 'list_subagent_models', 'load_workspace_dependencies',
  'plugin_manager', 'plugin_market', 'present', 'propose_action',
  'pwsh', 'ralph', 'read', 'read_image', 'read_mcp_resource', 'schedule_create', 'schedule_edit',
  'schedule_list', 'schedule_view', 'send_message', 'session_event_read', 'session_event_search',
  'session_event_trace', 'session_search', 'session_trace', 'skill', 'str_replace_editor', 'subagent',
  'subagent_fork', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'terminal_close', 'terminal_list', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_signal',
  'todo_write', 'update_goal', 'user_terminal_list', 'user_terminal_read', 'wait_agent', 'web_fetch',
  'web_search', 'workflow', 'working_directory', 'write',
]

// 从一个模块源码里抽它可能注册的工具名（纯函数，便于单测）。
const extractToolNames = (source) => {
  const names = new Set()
  if (typeof source !== 'string' || source === '') return names
  // `const NAME = "literal"`：`name: NAME` 这种常量间接写法
  const consts = new Map()
  for (const m of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([A-Za-z0-9_.-]+)["']/g)) consts.set(m[1], m[2])
  // `toolName: z.string().default("subagent")`：配置驱动的工具名
  const defaults = new Map()
  for (const m of source.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*z\s*\.\s*string\s*\(\s*\)\s*\.\s*default\s*\(\s*["']([A-Za-z0-9_.-]+)["']\s*\)/g)) defaults.set(m[1], m[2])
  for (const m of source.matchAll(/defineTool\s*\(|\btools\s*\.\s*register\s*\(/g)) {
    // 工具名通常在定义对象开头 400 字符内出现（参数 schema 在后面）
    const window = source.slice(m.index, m.index + 400)
    const literal = /\bname\s*:\s*(["'])([A-Za-z0-9_.-]+)\1/.exec(window)
    if (literal) {
      names.add(literal[2])
      continue
    }
    const identifier = /\bname\s*:\s*([A-Za-z_$][\w$]*)\b/.exec(window)
    if (identifier) {
      const value = consts.get(identifier[1]) || defaults.get(identifier[1])
      if (value) names.add(value)
    }
  }
  return names
}

// 从「@deepseek-ai 包目录」扫出官方包注册的工具名。rootHint 是最可靠的候选
// （Host 侧 `profileContext.installAnchor` 指向运行中的 DSH 包），env 兜底。
const scanOfficialToolNames = (rootHint = '') => {
  const out = new Set()
  const add = (source) => {
    for (const name of extractToolNames(source)) out.add(name)
  }
  const candidates = []
  if (typeof rootHint === 'string' && rootHint !== '') candidates.push(rootHint)
  const envAnchor = process.env.DSH_INSTALL_DIR
  if (envAnchor) candidates.push(dirname(envAnchor))
  let root = ''
  for (const candidate of candidates) {
    try {
      const names = readdirSync(candidate)
      if (names.some((name) => name.startsWith('dsh-'))) {
        root = candidate
        break
      }
    } catch {}
  }
  if (root === '') return out
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !entry.name.startsWith('dsh-')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = join(root, entry.name)
    let main = 'lib/index.js'
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (typeof pkg.main === 'string' && pkg.main !== '') main = pkg.main
    } catch {}
    try { add(readFileSync(join(dir, main), 'utf8')) } catch {}
    // 少数包把工具放在独立子模块里（plugin-manager / plugin-market 的 lib/types/tools.js）
    try { add(readFileSync(join(dir, 'lib', 'types', 'tools.js'), 'utf8')) } catch {}
  }
  // 官方 preset 里配置驱动的工具名（同一个包可以按 config 发出不同名字的工具）
  for (const preset of ['standard', 'ptc', 'minimal', 'cordis']) {
    try {
      const source = readFileSync(join(root, 'dsh-web-app', 'presets', preset + '.patch.yml'), 'utf8')
      for (const m of source.matchAll(/toolName:\s*['"]?([A-Za-z0-9_.-]+)/g)) out.add(m[1])
    } catch {}
  }
  return out
}

// 某个工作区被**显式启用**的工具名。语义：默认关闭的服务器（store.defaultOffServers）
// 里，用户在这个工作区勾回来的工具——它们是「默认关」的例外名单。
const enabledToolsFor = (entries, cwd, roots) => {
  const key = workspaceKeyOf(cwd, roots)
  if (!key) return []
  const hit = (entries || []).find((entry) => entry && pathKey(entry.path) === key)
  if (!hit || !Array.isArray(hit.enabled)) return []
  return hit.enabled.filter((name) => typeof name === 'string' && name !== '')
}

// 「默认关闭」策略：两个维度——整台 MCP 服务器（servers）与单个工具（tools）。
// 单个工具维度主要给系统工具（内置 / 其它插件）用，MCP 服务器一般整台关更省事。
// 两者都只是「默认」：工作区条目里的 enabled 可以把它们勾回来。
const DEFAULT_OFF = () => ({ servers: [], tools: [] })

// 「默认关闭」涉及的**全部工具名**（按当前 schema 集合展开；服务器 / 工具离线时它的名字
// 自然不在集合里，但存储里的名字不删，等它重新出现继续生效）。
const defaultOffToolNames = (schemas, policy) => {
  const out = new Set()
  const servers = new Set((policy && policy.servers ? policy.servers : []).filter((name) => typeof name === 'string' && name !== ''))
  const tools = new Set((policy && policy.tools ? policy.tools : []).filter((name) => typeof name === 'string' && name !== ''))
  if (!servers.size && !tools.size) return out
  for (const schema of schemas || []) {
    const name = schema && schema.name
    if (typeof name !== 'string' || name === '') continue
    if (tools.has(name)) {
      out.add(name)
      continue
    }
    const server = serverOfTool(name)
    if (server && servers.has(server)) out.add(name)
  }
  return out
}

// 工作区生效的「对模型不可见」集：
//   显式禁用（workspaceTools[].disabled）∪ 默认关闭（服务器整台 / 单个工具）
//   再减去显式启用（workspaceTools[].enabled）。
// 注意 enabled 只对「当前仍是默认关」的工具生效：服务器 / 工具一旦取消「默认关」，
// 残留的 enabled 记录不应把用户后来显式禁用的工具又放出来。
const hiddenToolsForWorkspace = (entries, policy, schemas, cwd, roots) => {
  const hidden = new Set(disabledToolsFor(entries, cwd, roots))
  const offTools = defaultOffToolNames(schemas, policy)
  for (const name of offTools) hidden.add(name)
  for (const name of enabledToolsFor(entries, cwd, roots)) {
    if (offTools.has(name)) hidden.delete(name)
  }
  return hidden
}

// 用户级 MCP 服务器（含官方 mcp-manager 挂载、本插件没挂的那些）——设置卡片
// 「默认关闭的服务器」的数据源。先按当前工具集前缀推导（能拿到工具数），再把官方管理器
// 里**当前没有已注册工具**的服务器补进来（停用 / 未连接 / 冷启动时也要能勾选默认关）。
// 项目级服务器（本插件按 workspace 挂载的）不进设置卡片：它们只属于某个工作区，
// 由「右键工作区 → MCP 工具…」按工作区管理。
const listServers = (schemas, mounts, policy, isMounted = () => false, officials = []) => {
  const off = new Set((policy && policy.servers ? policy.servers : []).filter((name) => typeof name === 'string' && name !== ''))
  const mountOf = (name) => (mounts || []).find((mount) => mount && mount.name === name) || null
  const officialOf = (name) => (officials || []).find((official) => official && official.name === name) || null
  const groups = new Map()
  for (const schema of schemas || []) {
    const server = serverOfTool(schema && schema.name)
    if (!server) continue
    let group = groups.get(server)
    if (!group) {
      const mount = mountOf(server)
      // 项目级服务器（按 workspace 挂载的）不在全局设置卡片里列出。
      if (mount && mount.workspaceRoot) continue
      const official = mount ? null : officialOf(server)
      group = {
        name: server,
        level: mount && mount.workspaceRoot ? 'project' : 'user',
        workspaceRoot: mount ? mount.workspaceRoot || null : null,
        source: mount ? mount.source || '' : official ? OFFICIAL_SOURCE : '',
        mounted: mount ? isMounted(server) === true : official ? official.state === 'connected' : true,
        external: mount === null,
        defaultOff: off.has(server),
        tools: 0,
      }
      groups.set(server, group)
    }
    group.tools++
  }
  for (const official of officials || []) {
    const name = official && typeof official.name === 'string' ? official.name : ''
    if (!name || groups.has(name)) continue
    groups.set(name, {
      name,
      level: 'user',
      workspaceRoot: null,
      source: OFFICIAL_SOURCE,
      mounted: official.state === 'connected',
      external: true,
      defaultOff: off.has(name),
      tools: typeof official.toolCount === 'number' ? official.toolCount : 0,
    })
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// 列出某工作区「可管理的工具」——工作区面板（右键工作区 →「MCP 工具…」）的数据源。
// 纯函数，便于单测。分组口径：
//   · `mcp__<服务器>__<工具>` 归到该服务器（**不管这个服务器是不是本插件挂的**：
//     rea / riderMcp 这类由系统侧挂载的 MCP 服务器一样出现在面板里、一样能关）；
//   · 其余工具（DSH 内置 read/write/pwsh… 与其它插件注册的工具）归到「系统工具」组。
//   schemas      工具定义（全局 ∪ agent 可见集的并集）
//   mounts       本插件当前挂载的服务器（只用于 项目级/用户级、来源、连接状态标记）
//   entries      工作区设置条目（disabled / enabled）
//   isMounted    该服务器当前是否已连接（只影响展示标记）
//   officials    官方 mcp-manager 的服务器列表（停用 / 未连接时也要列出来，方便预先把工具关掉）
const describeWorkspaceTools = (schemas, mounts, entries, policy, workspacePath, roots, isMounted = () => false, officials = []) => {
  const hidden = hiddenToolsForWorkspace(entries, policy, schemas, workspacePath, roots)
  const enabled = new Set(enabledToolsFor(entries, workspacePath, roots))
  const offServers = new Set((policy && policy.servers ? policy.servers : []).filter((name) => typeof name === 'string' && name !== ''))
  const offTools = defaultOffToolNames(schemas, policy)
  const mountOf = (name) => (mounts || []).find((mount) => mount && mount.name === name) || null
  const officialOf = (name) => (officials || []).find((official) => official && official.name === name) || null
  const projection = (schema) => ({
    name: schema.name,
    description: String(schema.description || ''),
    disabled: hidden.has(schema.name),
    // 该工具在「默认关」服务器之外被显式勾回来（客户端算 enabled 名单时要用）
    enabled: enabled.has(schema.name),
    // 单个工具级的「默认关」（设置卡片里勾的），客户端按它决定「勾选 = 本工作区启用」
    defaultOff: offTools.has(schema.name),
  })
  const groups = new Map()
  const system = []
  for (const schema of schemas || []) {
    if (!schema || typeof schema.name !== 'string') continue
    const server = serverOfTool(schema.name)
    if (!server) {
      system.push(projection(schema))
      continue
    }
    const mount = mountOf(server)
    // 跨工作区隔离：别的 workspace 的项目级服务器整块不出现（按旧口径保持一致）
    if (mount && mount.workspaceRoot && !cwdInWorkspace(workspacePath, mount.workspaceRoot)) continue
    let group = groups.get(server)
    if (!group) {
      const official = mount ? null : officialOf(server)
      group = {
        name: server,
        level: mount && mount.workspaceRoot ? 'project' : 'user',
        workspaceRoot: mount ? mount.workspaceRoot || null : null,
        source: mount ? mount.source || '' : official ? OFFICIAL_SOURCE : '',
        // 外部挂载（不在本插件挂载表里）：有官方状态就按状态，否则只要工具已注册就视为在线
        mounted: mount ? isMounted(server) === true : official ? official.state === 'connected' : true,
        external: mount === null,
        defaultOff: offServers.has(server),
        tools: [],
      }
      groups.set(server, group)
    }
    group.tools.push(projection(schema))
  }
  // 官方管理器里有、但当前没有已注册工具的服务器：同样列出来（「未连接」标记），
  // 这样停用 / 失败的服务器也能在工作区面板里预先关掉。
  for (const official of officials || []) {
    const name = official && typeof official.name === 'string' ? official.name : ''
    if (!name || groups.has(name)) continue
    groups.set(name, {
      name,
      level: 'user',
      workspaceRoot: null,
      source: OFFICIAL_SOURCE,
      mounted: official.state === 'connected',
      external: true,
      defaultOff: offServers.has(name),
      tools: [],
    })
  }
  const servers = [...groups.values()]
  for (const server of servers) server.tools.sort((a, b) => a.name.localeCompare(b.name))
  servers.sort((a, b) => a.name.localeCompare(b.name))
  system.sort((a, b) => a.name.localeCompare(b.name))
  return {
    ok: true,
    workspace: { path: workspacePath, key: workspaceKeyOf(workspacePath, roots) },
    servers,
    // 没有系统工具时返回 null（避免客户端渲染一个空组）
    system: system.length
      ? {
        name: SYSTEM_GROUP,
        level: 'system',
        workspaceRoot: null,
        source: '',
        mounted: true,
        external: true,
        defaultOff: false,
        tools: system,
      }
      : null,
    total: servers.reduce((n, server) => n + server.tools.length, 0) + system.length,
  }
}

// 列出「当前会话被挡住的工具」——MCP 管理面板的数据源（纯函数，便于单测）。
// 只返回至少有一个工具被挡（或已被临时注入）的服务器，即用户要的「大类」。
//   mounts    本插件当前挂载的服务器（只用于 项目级/系统挂载、来源、连接状态标记）
//   schemas   工具定义（name / description / parameters）
//   deny      该会话当前生效的 deny 集（项目级作用域 + 工作区禁用 + 默认关）
//   injected  该会话临时注入（= 从 deny 里排除）的工具名
//   cwd       会话工作目录：**别的工作区的项目级服务器整块不出现**——它们本来就该
//             属于那个项目，既不该被注入，也不该在面板里出现（否则就是跨工作区串味）。
// 分组同样按 `mcp__<服务器>__` 前缀从 schemas 推导：系统侧挂载的 MCP 服务器（如 rea）
// 被默认关掉后，工具照样出现在这里，可以「注入」到当前会话。
const describeSessionTools = (mounts, schemas, deny, injected, cwd, isMounted = () => false) => {
  const mountOf = (name) => (mounts || []).find((mount) => mount && mount.name === name) || null
  const groups = new Map()
  for (const schema of schemas || []) {
    if (!schema || typeof schema.name !== 'string') continue
    const server = serverOfTool(schema.name)
    // 会话面板只处理 MCP 工具：系统工具没有「服务器 / 调用模板」这一层概念，
    // 它们的开关在工作区面板里管理。
    if (!server) continue
    const mount = mountOf(server)
    // 跨工作区隔离：项目级服务器只在 cwd 属于其根时才算「本工作区的大类」
    if (mount && mount.workspaceRoot && !cwdInWorkspace(cwd, mount.workspaceRoot)) continue
    let group = groups.get(server)
    if (!group) {
      group = {
        name: server,
        level: mount && mount.workspaceRoot ? 'project' : 'user',
        workspaceRoot: mount ? mount.workspaceRoot || null : null,
        source: mount ? mount.source || '' : '',
        mounted: mount ? isMounted(server) === true : true,
        external: mount === null,
        total: 0,
        tools: [],
      }
      groups.set(server, group)
    }
    group.total++
    if (deny.has(schema.name) || injected.has(schema.name)) {
      group.tools.push({
        name: schema.name,
        description: String(schema.description || ''),
        // 参数 schema 原样带给面板，用来生成调用表单的骨架
        parameters: schema.parameters === undefined ? null : schema.parameters,
        injected: injected.has(schema.name),
      })
    }
  }
  const list = [...groups.values()].filter((group) => group.tools.length > 0)
  for (const group of list) group.tools.sort((a, b) => a.name.localeCompare(b.name))
  list.sort((a, b) => a.name.localeCompare(b.name))
  return list
}

// 手动调用的结果模板（纯函数，便于单测）。占位符：{server} / {tool} / {args} / {result}。
const DEFAULT_CALL_TEMPLATE = '【MCP 手动调用】{server} / {tool}\n\n**参数**\n```json\n{args}\n```\n\n**结果**\n{result}'
const renderCallTemplate = (template, { server, tool, args, result }) => String(template || DEFAULT_CALL_TEMPLATE)
  .replaceAll('{server}', String(server ?? ''))
  .replaceAll('{tool}', String(tool ?? ''))
  .replaceAll('{args}', typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2))
  .replaceAll('{result}', String(result ?? ''))

// ── 极简 Mustache 模板（输出模板用）──
// 支持：{{path}} / {{{path}}} / {{#each path}}…{{else}}…{{/each}} /
//       {{#if path}}…{{else}}…{{/if}} / {{^if path}}…{{/if}} / {{! 注释 }}
// 不引入三方库：模板来自模型生成，必须是纯数据驱动的（绝不能 eval）。
const TEMPLATE_TOKEN = /\{\{\{?\s*([#^/]?)([^}]*?)\s*\}?\}\}/g

const templateLookup = (data, path) => {
  const key = String(path || '').trim()
  if (key === '' || key === 'this') return data
  // {{.field}} / {{.}} —— Mustache 的「当前项」
  if (key.startsWith('.')) {
    const rest = key.slice(1)
    if (rest === '') return data
    return templateLookup(data !== null && typeof data === 'object' && '.' in data ? data['.'] : data, rest)
  }
  let current = data
  for (const part of key.split('.')) {
    if (current === null || current === undefined) return undefined
    current = current[part]
  }
  return current
}

const templateTruthy = (value) => {
  if (Array.isArray(value)) return value.length > 0
  if (value === null || value === undefined || value === false || value === '' || value === 0) return false
  return true
}

const templateText = (value) => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value)
}

/** 解析 {{#each path}} / {{#if path}} / {{#path}} 的块头。 */
const splitTemplateBlock = (raw, inverted) => {
  const text = String(raw).trim()
  const each = text.match(/^each\s+(.+)$/)
  if (each) return { name: each[1].trim(), mode: 'each', inverted }
  const cond = text.match(/^if\s+(.+)$/)
  if (cond) return { name: cond[1].trim(), mode: 'if', inverted }
  return { name: text, mode: 'each', inverted }
}

/** 把模板字符串渲染成文本；语法错误时抛出（调用方负责回退到默认模板）。 */
const renderTemplate = (template, data) => {
  const tokens = []
  let last = 0
  TEMPLATE_TOKEN.lastIndex = 0
  let match
  while ((match = TEMPLATE_TOKEN.exec(String(template)))) {
    if (match.index > last) tokens.push({ kind: 'text', value: String(template).slice(last, match.index) })
    const sigil = match[1]
    const name = match[2].trim()
    if (name === 'else') tokens.push({ kind: 'else' })
    else if (sigil === '#') tokens.push({ kind: 'open', ...splitTemplateBlock(name, false) })
    else if (sigil === '^') tokens.push({ kind: 'open', ...splitTemplateBlock(name, true) })
    else if (sigil === '/') tokens.push({ kind: 'close' })
    else if (sigil === '' && name.startsWith('!')) tokens.push({ kind: 'comment' })
    else tokens.push({ kind: 'var', name })
    last = match.index + match[0].length
  }
  if (last < String(template).length) tokens.push({ kind: 'text', value: String(template).slice(last) })

  const root = { kind: 'root', children: [], otherwise: [] }
  const stack = [root]
  for (const token of tokens) {
    const top = stack[stack.length - 1]
    if (token.kind === 'open') {
      const section = {
        kind: 'section',
        name: token.name,
        mode: token.mode || 'each',
        inverted: token.inverted === true,
        children: [],
        otherwise: [],
      }
      top.children.push(section)
      stack.push(section)
    } else if (token.kind === 'else') {
      if (top.kind === 'section') top.onElse = true
    } else if (token.kind === 'close') {
      if (stack.length > 1) stack.pop()
    } else if (token.kind === 'comment') {
      continue
    } else {
      const target = top.kind === 'section' && top.onElse ? top.otherwise : top.children
      target.push(token)
    }
  }

  const renderNodes = (nodes, context) => {
    let out = ''
    for (const node of nodes) {
      if (node.kind === 'text') { out += node.value; continue }
      if (node.kind === 'var') { out += templateText(templateLookup(context, node.name)); continue }
      const value = templateLookup(context, node.name)
      const truthy = templateTruthy(value)
      if (node.mode === 'if') {
        // {{^if x}} = 取反分支
        const take = node.inverted ? !truthy : truthy
        out += renderNodes(take ? node.children : node.otherwise, take && value !== null && typeof value === 'object' ? value : context)
        continue
      }
      if (node.inverted) {
        if (!truthy) out += renderNodes(node.children, context)
        continue
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          const child = item !== null && typeof item === 'object' && !Array.isArray(item)
            ? { ...item, '@index': index, '@first': index === 0, '@last': index === value.length - 1 }
            : { '.': item, '@index': index, '@first': index === 0, '@last': index === value.length - 1 }
          out += renderNodes(node.children, child)
        })
        if (value.length === 0) out += renderNodes(node.otherwise, context)
        continue
      }
      if (truthy) out += renderNodes(node.children, value !== null && typeof value === 'object' ? value : context)
      else out += renderNodes(node.otherwise, context)
    }
    return out
  }

  return renderNodes(root.children, data)
}


// 构造一条合法的 user 消息（会话日志的恢复校验要求 id 非空字符串、role/source/content 齐全）。
// 历史 bug：手动调用直接 append `{ role, content, source }` 而漏了 id，DSH 重启恢复会话时
// adoptSessionEvent → assertMessageEventShape 抛「lacks an identified message」，
// 整条会话因此读不出来（用户看到的就是「会话毁了」）。
const buildUserMessage = (text) => ({
  id: `msg_${randomUUID()}`,
  role: 'user',
  content: [{ type: 'text', text: String(text ?? '') }],
  source: { kind: 'user' },
})

// 只保留「当前活动 workspace 的项目级」服务器。
// 为什么要在挂载阶段就过滤，而不只靠后面的 per-agent deny：
// 服务器一旦挂上就是**全局**的——它会出现在 MCP 服务器/资源列表里（每个会话都看得到），
// 只是工具被 deny 掉。于是「YunLiu 的项目级 riderMcp」会显示在 YZLWork 的会话里，
// 看起来就像项目级 MCP 串到别的项目了。另外把不相关项目的 stdio 服务器也一起
// spawn 出来纯属浪费进程。所以不在活动工作区的项目级服务器**根本不该挂载**。
//
// 工作区目录解析：
//   · DSH 0.4.0-alpha.1 起 workspace 存储域升到 v3，Workspace.path 被移除；主目录改为
//     `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`。
//   · 旧版 DSH（<=0.3.x）仍只有 `workspace.path`，保留为回退。
const workspaceRootOf = (registry, workspace) => {
  if (!workspace || typeof workspace !== 'object') return ''
  const environments = registry && typeof registry === 'object' ? registry.environments : undefined
  const defaultEnvironmentId = workspace.defaultEnvironmentId
  if (defaultEnvironmentId !== undefined && defaultEnvironmentId !== null
    && environments && typeof environments.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(defaultEnvironmentId)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // 环境记录缺失或注册表不可读时走旧字段/空值，绝不把 undefined 当成目录。
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

const filterServersForWorkspaces = (servers, activeRootKeys) => {
  const active = new Set(activeRootKeys || [])
  return (servers || []).filter((s) => !s.workspaceRoot || active.has(pathKey(s.workspaceRoot)))
}
// 由若干会话 cwd 反推"活动 workspace 根目录"（每个 cwd 归到包含它的最长匹配根）
const activeRootKeysFor = (roots, cwds) => {
  const keys = new Set()
  for (const cwd of cwds || []) {
    if (!cwd) continue
    let best = null
    for (const root of roots || []) {
      if (!cwdInWorkspace(cwd, root)) continue
      if (!best || pathKey(root).length > pathKey(best).length) best = root
    }
    if (best) keys.add(pathKey(best))
  }
  return keys
}

// 可扫描的配置源体系：每个 family 对应一类 Agent 的约定，可在设置里按需开启
const ALL_FAMILIES = ['claude', 'cursor', 'opencode', 'codex']
const FAMILY_LABELS = {
  claude: 'Claude（.mcp.json）',
  cursor: 'Cursor（.cursor/mcp.json）',
  opencode: 'opencode（opencode.json / opencode.jsonc）',
  codex: 'Codex（.codex/config.toml）',
}
// ── 配置来源清单 ──
const PROJECT_FILES = [
  { file: '.mcp.json', parse: parseMcpJson, family: 'claude' },
  { file: 'opencode.json', parse: parseOpencodeJson, family: 'opencode' },
  { file: 'opencode.jsonc', parse: parseOpencodeJson, family: 'opencode' },
  { file: '.cursor/mcp.json', parse: parseMcpJson, family: 'cursor' },
  { file: '.codex/config.toml', parse: parseCodexToml, family: 'codex' },
]

// 测试钩子：node 脚本可直接 import 本模块做解析验证
export { parseMcpJson, parseOpencodeJson, parseCodexToml, collectServers, projectScanRoots, windowsCommand, pathKey, cwdInWorkspace, denyListFor, workspaceKeyOf, disabledToolsFor, mergeDeny, isPtcRootListing, visibleToolDefinitions, extractPtcSdkToolNames, planAgentRestriction, RUN_CODE_NAME, filterMcpResourceServersText, hideDisabledMcpPromptSections, serverOfTool, enabledToolsFor, DEFAULT_OFF, defaultOffToolNames, hiddenToolsForWorkspace, listServers, SYSTEM_GROUP, OFFICIAL_SOURCE, SEED_OFFICIAL_TOOLS, extractToolNames, scanOfficialToolNames, describeWorkspaceTools, describeSessionTools, renderCallTemplate, renderTemplate, normalizeStore, buildUserMessage, filterServersForWorkspaces, activeRootKeysFor, workspaceRootOf, PROJECT_FILES, isWsl, getWslHostIp, wslFallbackUrl, wslTunnelTarget, wslSubnetOf, winPortListeners, winPortProxyHas, winPortProxyLegacyHas, winFirewallHas, hostListenerState }

// 支持按启用的 family（配置源体系）过滤。enabled 为空/未传时 = 全部开启（保持原行为）。
// 只扫项目级（workspace 根目录）配置：用户级配置已交给官方 Connectors 页
// （添加 MCP 服务器 / 导入 MCP 服务器），本插件不再重复扫描。
// 用户主目录虽然也会被 DSH 注册成 workspace（用来开会话），但它的「项目级」配置文件
// （~/.codex/config.toml、~/.config/opencode/opencode.json、~/.mcp.json、~/.cursor/mcp.json）
// 就是用户级配置本身，因此从项目级扫描里整体排除。
const projectScanRoots = (roots, home = homedir()) => {
  const homeKey = pathKey(home)
  return (roots || []).filter((root) => pathKey(root) !== homeKey)
}

function collectServers(workspacePaths, enabled) {
  const enabledSet = !enabled ? null : new Set(enabled)
  const byName = new Map()
  const found = []
  const add = (server) => {
    if (server.transport === 'stdio' && isAbsolute(server.command) && !existsSync(server.command)) {
      const key = `${server.name}\0${server.command}\0${server.source}`
      if (!reportedInvalidCommands.has(key)) {
        reportedInvalidCommands.add(key)
        log('跳过命令路径不存在的服务器:', server.name, '—', server.command, '<-', server.source)
      }
      return
    }
    const prev = byName.get(server.name)
    if (prev) {
      // 同名只挂一次：官方 dsh-mcp-client 的 serverName 在注册作用域内必须唯一。
      log('忽略重复服务器名（保留先出现的）:', server.name, '—', prev.source, '已占用', server.source, '被跳过')
      return
    }
    byName.set(server.name, server)
    found.push(server)
  }
  const readAll = (root) => {
    for (const { file, parse, family } of PROJECT_FILES) {
      if (enabledSet && !enabledSet.has(family)) continue
      const p = join(root, file)
      if (!existsSync(p)) continue
      try {
        for (const s of parse(readFileSync(p, 'utf8'), p)) {
          add({
            ...s,
            ...(s.transport === 'stdio' ? { cwd: root } : {}),
            workspaceRoot: root,
          })
        }
      } catch (e) {
        log('解析失败:', p, String((e && e.message) || e))
      }
    }
  }
  for (const root of workspacePaths) readAll(root)
  return found
}

// ═══════════════════════════════════════════════════════════════════════════
// 插件自己的持久化存储（DSH home 下的 mcp-compat.json）
//
// 为什么不用 `ctx.settings`：DSH 0.2.x 的 settings 服务只提供
// describe / update / replace / mutate（**没有 register**），插件要持久化必须导出
// schemastery `Config` 且字段标 `.volatile()`。那套只对「profile 里可编辑的条目」
// 生效，而我们要存的是运行时状态（工作区工具禁用集、宿主机转发规则跟踪），
// 不属于 profile 配置。所以直接落一个 JSON 文件：不依赖任何服务生命周期，
// 卸载/重装插件也不会丢，也不会被 pnpm 重装 profile 冲掉。
// ═══════════════════════════════════════════════════════════════════════════
const STORE_DEFAULTS = () => ({
  scanners: [...ALL_FAMILIES],
  wslCompat: true,
  wslAutoForward: true,
  forwardedPorts: [],
  workspaceTools: [],
  // 默认关闭的 MCP 服务器名（全局）：勾上后它的全部工具在所有工作区默认对模型不可见，
  // 需要时在工作区面板里勾回来（落 workspaceTools[].enabled），或在 MCP 管理面板里
  // 临时注入 / 手动调用。rea 这类一次注册上百个工具的服务器靠它省 token。
  defaultOffServers: [],
  // 默认关闭的单个工具名（全局）：主要给系统工具（DSH 内置 read/pwsh/web_search 等，
  // 以及其它插件注册的工具）用——它们没有「服务器」这一层。工作区面板里同样能勾回来。
  defaultOffTools: [],
  // 会话级临时注入：sessionId -> 工具名。**必须持久化**——否则 DSH 重启后
  // 注入没了，而这些会话的历史里已经有对应工具的调用/结果，模型继续时会发现
  // 工具突然消失（表现为「会话毁了」）。
  sessionTools: [],
  // 快捷卡片：{ id, key(工作区), name, tool, fixed:{参数:值}, dynamic:[{name,type,integer,min,max,step,default}] }
  shortcuts: [],
  // 上次调用参数缓存：toolName -> { 参数: 值 }，表单 / 卡片默认回填
  lastArgs: {},
  // 上次结果原文：toolName -> 结果文本（「AI 生成输出模板」的样本）
  lastResults: {},
  callTemplate: '【MCP 手动调用】{server} / {tool}\n\n**参数**\n```json\n{args}\n```\n\n**结果**\n{result}',
})
// 把磁盘上的任意内容归一成合法 store（纯函数，便于单测；坏字段逐项回退默认值）。
const normalizeStore = (raw) => {
  const base = STORE_DEFAULTS()
  if (!raw || typeof raw !== 'object') return base
  if (Array.isArray(raw.scanners)) {
    const valid = raw.scanners.filter((name) => ALL_FAMILIES.includes(String(name)))
    if (valid.length) base.scanners = valid
  }
  if (typeof raw.wslCompat === 'boolean') base.wslCompat = raw.wslCompat
  if (typeof raw.wslAutoForward === 'boolean') base.wslAutoForward = raw.wslAutoForward
  if (Array.isArray(raw.forwardedPorts)) {
    base.forwardedPorts = raw.forwardedPorts.filter((entry) => entry && typeof entry.port === 'number')
  }
  if (Array.isArray(raw.workspaceTools)) {
    base.workspaceTools = raw.workspaceTools
      .filter((entry) => entry && typeof entry.path === 'string')
      .map((entry) => ({
        path: entry.path,
        disabled: (Array.isArray(entry.disabled) ? entry.disabled : []).filter((name) => typeof name === 'string' && name !== ''),
        // 「默认关」服务器的例外名单（本工作区显式勾回来的工具）
        enabled: (Array.isArray(entry.enabled) ? entry.enabled : []).filter((name) => typeof name === 'string' && name !== ''),
      }))
      .filter((entry) => entry.disabled.length > 0 || entry.enabled.length > 0)
  }
  if (Array.isArray(raw.defaultOffServers)) {
    // 服务器名不做「当前是否存在」的过滤：服务器离线时配置要留着，重新连上继续生效。
    base.defaultOffServers = [...new Set(
      raw.defaultOffServers.filter((name) => typeof name === 'string' && name !== ''),
    )].slice(0, 200)
  }
  if (Array.isArray(raw.defaultOffTools)) {
    // 工具名同理：工具暂时不在注册表里也保留（预设切换 / 会话重启后会再出现）。
    base.defaultOffTools = [...new Set(
      raw.defaultOffTools.filter((name) => typeof name === 'string' && name !== ''),
    )].slice(0, 400)
  }
  // 会话级注入：只保留形状合法的条目，最多 200 个会话（防止无限增长）
  if (Array.isArray(raw.sessionTools)) {
    base.sessionTools = raw.sessionTools
      .filter((entry) => entry && typeof entry.sessionId === 'string' && entry.sessionId !== '' && Array.isArray(entry.tools))
      .map((entry) => ({
        sessionId: entry.sessionId,
        tools: [...new Set(entry.tools.filter((name) => typeof name === 'string' && name.startsWith('mcp__')))],
      }))
      .filter((entry) => entry.tools.length > 0)
      .slice(-200)
  }
  // 快捷卡片：字段非法整体丢弃（宁可少一张卡，也不要半张坏卡）。
  if (Array.isArray(raw.shortcuts)) {
    const types = new Set(['number', 'string', 'boolean', 'enum', 'array', 'object'])
    base.shortcuts = raw.shortcuts
      .filter((entry) => entry && typeof entry === 'object'
        && typeof entry.id === 'string' && entry.id !== ''
        && typeof entry.tool === 'string' && entry.tool.startsWith('mcp__')
        && typeof entry.name === 'string' && entry.name !== '')
      .map((entry) => ({
        id: entry.id,
        key: typeof entry.key === 'string' ? entry.key : '',
        name: String(entry.name).slice(0, 80),
        tool: entry.tool,
        fixed: entry.fixed && typeof entry.fixed === 'object' && !Array.isArray(entry.fixed) ? entry.fixed : {},
        template: typeof entry.template === 'string' && entry.template.trim() !== '' ? entry.template.slice(0, 20000) : '',
        // 输出方式：auto = JSON 走模板、非 JSON 只发结果；template = 总是模板；result = 只发结果
        mode: ['auto', 'template', 'result'].includes(entry.mode) ? entry.mode : 'auto',
        dynamic: (Array.isArray(entry.dynamic) ? entry.dynamic : [])
          .filter((param) => param && typeof param.name === 'string' && param.name !== '' && types.has(param.type))
          .map((param) => ({
            name: param.name,
            type: param.type,
            integer: param.type === 'number' ? param.integer === true : undefined,
            min: param.type === 'number' && Number.isFinite(param.min) ? param.min : undefined,
            max: param.type === 'number' && Number.isFinite(param.max) ? param.max : undefined,
            step: param.type === 'number' && Number.isFinite(param.step) && param.step > 0 ? param.step : undefined,
            options: param.type === 'enum' && Array.isArray(param.options) ? param.options.map((option) => String(option)) : undefined,
            default: param.default === undefined ? undefined : String(param.default),
          })),
      }))
      .filter((entry) => entry.dynamic.length > 0 || Object.keys(entry.fixed).length > 0)
      .slice(-100)
  }
  // 上次调用参数：只留对象形状，最多 200 个工具
  if (raw.lastArgs && typeof raw.lastArgs === 'object' && !Array.isArray(raw.lastArgs)) {
    const entries = Object.entries(raw.lastArgs)
      .filter(([name, value]) => typeof name === 'string' && name.startsWith('mcp__') && value && typeof value === 'object' && !Array.isArray(value))
      .slice(-200)
    base.lastArgs = Object.fromEntries(entries)
  }
  // 上次结果原文：只留 mcp__* 工具的字符串，单条截断 200000 字符
  if (raw.lastResults && typeof raw.lastResults === 'object' && !Array.isArray(raw.lastResults)) {
    base.lastResults = Object.fromEntries(
      Object.entries(raw.lastResults)
        .filter(([name, value]) => typeof name === 'string' && name.startsWith('mcp__') && typeof value === 'string')
        .map(([name, value]) => [name, value.slice(0, 200000)])
        .slice(-200),
    )
  }
  if (typeof raw.callTemplate === 'string' && raw.callTemplate.trim() !== '') base.callTemplate = raw.callTemplate
  return base
}

export async function apply(ctx) {
  // ── 持久化设置（自己的 JSON 文件；读写都在 Host 侧）──
  const storeFile = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'mcp-compat.json')
  let store = STORE_DEFAULTS()
  // 写盘日志：面板保存失败时，浏览器只拿得到一句 error；真正的异常先落这份日志，
  // 方便事后直接读（<DSH_HOME>/mcp-compat.log）。
  const logStore = (...parts) => {
    try {
      const file = storeFile().replace(/\.json$/, '.log')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `[${new Date().toISOString()}] ${parts.map((p) => String(p)).join(' ')}\n`, { encoding: 'utf8', flag: 'a' })
    } catch {}
  }
  const persist = () => {
    try {
      const file = storeFile()
      const tmp = file + '.tmp'
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, JSON.stringify({ version: 1, ...store }, null, 2), 'utf8')
      renameSync(tmp, file)
    } catch (e) {
      log('保存设置失败:', String((e && e.message) || e))
      logStore('persist-failed', String((e && e.code) || ''), String((e && e.message) || e))
    }
  }
  try {
    store = normalizeStore(JSON.parse(readFileSync(storeFile(), 'utf8')))
    log('设置存储:', storeFile())
  } catch (e) {
    if (e && e.code !== 'ENOENT') log('读取设置失败，使用默认值:', String((e && e.message) || e))
  }

  // 当前启用的扫描 family（设置里勾选；空 = 全部）
  const readScanners = () => (store.scanners.length ? [...store.scanners] : [...ALL_FAMILIES])
  // WSL 兼容开关：wslCompat 是否启用隧道/改写兜底；wslAutoForward 是否在宿主机
  // 端口不可达时自动配置 portproxy + 防火墙（触发一次 Windows UAC 授权）。
  const readWslCfg = () => ({ compat: store.wslCompat !== false, autoForward: store.wslAutoForward !== false })
  // 插件自建的宿主机转发规则跟踪（仅释放自己创建的，不碰用户手动加的）。
  const readTrackedPorts = () => store.forwardedPorts
  const setTrackedPorts = (list) => {
    store.forwardedPorts = list
    persist()
  }
  // ── 工作区级工具门控（面板读写）──
  const readWorkspaceTools = () => store.workspaceTools
  const writeWorkspaceTools = async (list) => {
    store.workspaceTools = list
    persist()
  }
  // 设置页保存（扫描源 / WSL 开关）
  const updateStore = (patch) => {
    if (Array.isArray(patch.scanners)) store.scanners = patch.scanners.filter((name) => ALL_FAMILIES.includes(String(name)))
    if (typeof patch.wslCompat === 'boolean') store.wslCompat = patch.wslCompat
    if (typeof patch.wslAutoForward === 'boolean') store.wslAutoForward = patch.wslAutoForward
    if (Array.isArray(patch.defaultOffServers)) {
      store.defaultOffServers = [...new Set(
        patch.defaultOffServers.filter((name) => typeof name === 'string' && name !== ''),
      )].slice(0, 200)
    }
    if (Array.isArray(patch.defaultOffTools)) {
      store.defaultOffTools = [...new Set(
        patch.defaultOffTools.filter((name) => typeof name === 'string' && name !== ''),
      )].slice(0, 400)
    }
    persist()
  }
  // 已注册的 workspace 根目录（restrictAgent 每条路径都要用；失败了就退化成 cwd 本身）
  // workspaceRegistry 只在带 Web UI 的组合里存在（acp / headless 没有）；没有时返回空列表，
  // sync() 会退化成用在线会话 cwd 当项目根（不做工作区门控，全部工具全给）。
  const workspaceRoots = () => {
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry) return []
    try {
      return registry.list()
        .map((w) => workspaceRootOf(registry, w))
        .filter((root) => root !== '')
    } catch {
      return []
    }
  }
  // 当前「默认关闭」策略（整台服务器 + 单个工具），限制层 / 面板共用同一份口径
  const defaultOffPolicy = () => ({
    servers: [...(store.defaultOffServers || [])],
    tools: [...(store.defaultOffTools || [])],
  })
  // DSH 自带（官方）工具名：从安装目录扫出来（首次使用时扫描并缓存）。
  // 官方工具不在面板里出现、也不能被默认关 / 禁用——它们一律默认给。
  // 安装目录优先取 Host 的 `profileContext.installAnchor`（运行中 DSH 的 package.json），
  // env 里的 DSH_INSTALL_DIR 只作兜底（它主要由 shell 工具注入，Host 进程未必有）。
  const officialRootHint = () => {
    try {
      const profile = ctx.get?.('profileContext')
      const anchor = profile && typeof profile.installAnchor === 'string' ? profile.installAnchor : ''
      if (anchor === '') return ''
      const dir = anchor.endsWith('package.json') ? dirname(anchor) : anchor
      return dirname(dir) // 从 DSH 包目录上跳到 @deepseek-ai
    } catch {
      return ''
    }
  }
  let officialToolsCache = null
  const officialToolNames = () => {
    if (officialToolsCache) return officialToolsCache
    const scanned = scanOfficialToolNames(officialRootHint())
    officialToolsCache = scanned.size ? scanned : new Set(SEED_OFFICIAL_TOOLS)
    log('工具来源：DSH 内置工具', officialToolsCache.size, '个；面板只列插件追加的工具')
    return officialToolsCache
  }
  // 官方 mcp-manager 挂载的用户级（profile 行）MCP 服务器。面板必须把它们算进来：
  // 它们不在本插件的挂载表里，但工具同样以 `mcp__<名>__` 出现；停用 / 未连接时也要能
  // 在设置卡片里勾「默认关」，所以这里读管理器自己的服务器列表（含状态与工具数）。
  const officialServers = () => {
    try {
      const manager = ctx.get?.('mcpManager')
      if (!manager || typeof manager.list !== 'function') return []
      return manager.list()
        .map((server) => ({
          name: server && typeof server.name === 'string' ? server.name : '',
          state: server && server.status && typeof server.status.state === 'string' ? server.status.state : 'unknown',
          toolCount: server && server.status && typeof server.status.toolCount === 'number' ? server.status.toolCount : 0,
        }))
        .filter((server) => server.name !== '')
    } catch {
      return []
    }
  }
  // 本次运行期间见过的真实工具定义（name -> { name, description }）。PTC 根下 getAll(scope)
  // 只返回 run_code，这个目录用来记住 MCP / 插件系统工具名，供 getRegistration 探测与面板使用。
  const seenToolDefinitions = new Map()
  const rememberToolDefinitions = (definitions) => {
    for (const definition of definitions || []) {
      const name = definition && definition.name
      if (!isRealToolName(name)) continue
      const description = String((definition && definition.description) || '')
      const prev = seenToolDefinitions.get(name)
      if (!prev || (prev.description === '' && description !== '')) seenToolDefinitions.set(name, { name, description })
    }
  }
  // 面板只列「插件追加」的工具：MCP 工具照旧，非 MCP 的官方工具全部过滤掉；run_code 是 PTC 根入口，永不列出。
  const panelVisibleSchemas = (schemas) => {
    const official = officialToolNames()
    return (schemas || []).filter((schema) => {
      if (!schema || !isRealToolName(schema.name)) return false
      return serverOfTool(schema.name) !== null || !official.has(schema.name)
    })
  }
  // 当前注册表里的工具 schema 列表（unscoped 根）。插件 ctx 已经 inactive（被禁用 / 重载 / 卸载
  // 的窗口里）时，`ctx.tools` 会直接抛出
  //   cannot get required service "tools" in inactive context
  // 而这条路径常常跑在定时重扫（sync）或看门狗里，没人兜住就是未处理的 rejection。
  // 统一在这里兜成 null，调用方据此跳过本轮（projectTools 保持不变，等活着的
  // sync 再重算），不要把状态清空。
  // DSH 0.4.1 起 unscoped 根通常是 native 根，getAll() 直接列出全局注册项；
  // 若 unscoped 根本身是 PTC 根（getAll() 只有 run_code），退回本次运行已见目录。
  const currentSchemas = () => {
    try {
      const list = ctx.tools.getAll()
      if (isPtcRootListing(list)) {
        if (seenToolDefinitions.size === 0) return null
        return [...seenToolDefinitions.values()]
      }
      const definitions = (list || []).filter((definition) => definition && isRealToolName(definition.name))
      rememberToolDefinitions(definitions)
      return definitions
    } catch {
      return null
    }
  }
  // 展开「默认关 / 工作区禁用 / 隐藏服务器判断」用的工具目录：全局注册表 ∪ 本次运行已见目录。
  // PTC 根的会话下 preset 作用域注册的插件工具不出现在 unscoped 列表里，靠已见目录补齐。
  const toolCatalog = () => {
    const global = currentSchemas()
    if (!global) return null
    const out = [...global]
    const have = new Set(global.map((schema) => schema && schema.name))
    for (const definition of seenToolDefinitions.values()) {
      if (!have.has(definition.name)) out.push(definition)
    }
    return out
  }
  // 本工作区生效的「对模型不可见」工具集：显式禁用 ∪ 默认关闭 − 显式启用。
  // 官方内置工具一律不放进来（旧配置里残留的官方工具名也忽略）。
  const workspaceHiddenFor = (cwd) => {
    const hidden = hiddenToolsForWorkspace(
      readWorkspaceTools(),
      defaultOffPolicy(),
      toolCatalog() || [],
      cwd,
      workspaceRoots(),
    )
    for (const name of officialToolNames()) hidden.delete(name)
    return hidden
  }
  // 手动调用的注入模板
  const callTemplate = () => (store.callTemplate && store.callTemplate.trim() !== '' ? store.callTemplate : STORE_DEFAULTS().callTemplate)
  // 宿主机转发跟踪（Windows / WSL）
  const trackForward = (port, listen, proxy, firewall) => {
    const list = readTrackedPorts().filter((t) => t.port !== port)
    list.push({ port, listen: listen || '0.0.0.0', proxy: !!proxy, firewall: !!firewall })
    setTrackedPorts(list)
    log('WSL 兼容：转发规则已纳入自动释放跟踪:', port, '(' + (listen || '0.0.0.0') + '，转发:' + (proxy ? '是' : '否') + '，防火墙:' + (firewall ? '是' : '否') + ')')
  }
  // 释放插件自建的全部转发：提权批量删除 portproxy + 防火墙规则（一次 UAC）。
  // 按“规则是否还在”复查结果，只保留仍存在的条目。
  const releaseForwarding = async () => {
    const list = readTrackedPorts()
    if (!list.length) return { ok: true, released: [], remaining: [] }
    const lines = []
    for (const t of list) {
      if (t.proxy && t.listen) lines.push(`netsh interface portproxy delete v4tov4 listenaddress=${t.listen} listenport=${t.port}`)
      if (t.firewall) lines.push(`netsh advfirewall firewall delete rule name="wsl-mcp-${t.port}"`)
    }
    if (!lines.length) return { ok: true, released: [], remaining: list }
    log('WSL 兼容：释放宿主机转发（请在弹出的 UAC 窗口点“是”）:', list.map((t) => t.port).join(', '))
    const r = await winElevated(lines.join('\n'))
    const remaining = []
    for (const t of list) {
      const proxyAlive = t.proxy ? await winPortProxyHas(t.port) : false
      const fwAlive = t.firewall ? await winFirewallHas(t.port) : false
      if (proxyAlive || fwAlive) remaining.push(t)
    }
    setTrackedPorts(remaining)
    const released = list.filter((t) => !remaining.includes(t)).map((t) => t.port)
    if (released.length) log('WSL 兼容：已释放宿主机转发:', released.join(', '))
    if (remaining.length) log('WSL 兼容：以下转发仍存在（可能未批准 UAC）:', remaining.map((t) => t.port).join(', '), String(r.error || ''))
    return { ok: !remaining.length, released, remaining: remaining.map((t) => t.port), error: r.ok ? undefined : r.error }
  }
  // 启动时对账：跟踪条目里已被手动删除的规则从跟踪中移除。
  const reconcileTrackedPorts = async () => {
    const list = readTrackedPorts()
    if (!list.length) return
    const kept = []
    for (const t of list) {
      const proxyAlive = t.proxy ? await winPortProxyHas(t.port) : false
      const fwAlive = t.firewall ? await winFirewallHas(t.port) : false
      if (proxyAlive || fwAlive) kept.push(t)
    }
    if (kept.length !== list.length) setTrackedPorts(kept)
  }

  // 与官方 mcp-manager 同名而跳过的项目级服务器：同名只记一次日志，别每轮重扫都刷。
  let shadowedNamesLogged = ''
  let mcpClientPlugin = null
  const ensureClient = async () => {
    if (mcpClientPlugin) return mcpClientPlugin
    const mod = await ctx.loader.import('@deepseek-ai/dsh-mcp-client')
    const p = mod && mod.default ? mod.default : mod
    mcpClientPlugin = { name: p.name, inject: p.inject, Config: p.Config, apply: p.apply }
    return mcpClientPlugin
  }
  let fibers = []
  // fiberByName：按服务器名索引 fiber，用于「只重连 down 的那部分」时精准定位并单独 dispose
  const fiberByName = new Map()
  // fiberSig：每个已挂载服务器的配置签名。重扫时签名没变就沿用现有连接——
  // 否则每次重扫（新会话 / 配置文件变化）都要把所有 MCP 连接拆了重建：
  // 重建窗口里所有 mcp__* 工具都不在注册表，正在跑的会话就「取不到」；
  // 反复启停 stdio 子进程还会在 Windows 上留下一堆孤儿进程。
  const fiberSig = new Map()
  // 客户端配置签名：只有真正影响连接形态的字段参与比较
  const signatureOf = (server, mode) => JSON.stringify([
    server.transport,
    server.url || '',
    server.command || '',
    server.args || [],
    server.env || null,
    server.cwd || '',
    server.workspaceRoot || '',
    server.headers || null,
    mode || '',
  ])
  let watchers = []
  let projectTools = []
  let generation = 0
  let timer = null
  // ── 重连支持 ──
  // currentServers：最近一次 sync 挂载的服务器清单（供看门狗/手动重连引用）
  let currentServers = []
  // activeWorkspaceCwd：最近一次会话/Agent 所在的工作区目录。没有在线 agent 时
  // （冷启动恢复会话）靠它确定「当前活动工作区」，从而补挂该工作区的项目级服务器。
  let activeWorkspaceCwd = null
  // syncing：sync 正在执行时置位，看门狗据此跳过，避免与在途重扫互相踩踏
  let syncing = false
  // healthTimer：自动重连看门狗定时器
  let healthTimer = null
  const HEALTH_CHECK_INTERVAL_MS = 15000
  // 连续自动重连失败达到该次数后停止自动重试（不再刷日志、不再发起），
  // 等用户启动服务后手动 /mcp-reconnect 或调用 mcp_reconnect 工具拉起。
  const MAX_AUTO_RECONNECT_ATTEMPTS = 10
  // hostState：按服务器名记录看门狗状态（downSince 首次离线时间、presentCount 连续在线轮数、
  // attempts 已退避重连次数、lastAttempt 上次真正发起重连的时间戳）。
  // 用于对离线服务器做指数退避 + 只在状态跃迁/真正重连时打印日志，避免 UE 未开启时无限刷屏。
  const hostState = new Map()
  // ── WSL 兼容状态 ──
  // wslTunnels：WSL 侧同端口透明 TCP 隧道（key: bindHost|port -> net.Server），
  // 把客户端对原始 loopback URL 的连接转发到宿主机 IP:端口，Host 头保持 127.0.0.1，
  // 兼容 JetBrains 等只认本机 Host 的服务。
  const wslTunnels = new Map()
  const wslTunnelErrors = new Set()
  // wslActive/wslMode：正在使用 WSL 兼容连接的服务器名及其模式（tunnel | rewrite）。
  // 只有发生过失败（看门狗/手动重连）才会加入；加入后持续沿用，避免每次全量
  // sync 重建后又退回失败的 loopback、再等下一轮看门狗翻一次。
  const wslActive = new Set()
  const wslMode = new Map()
  // 在 WSL 里起一条 原始loopback端口 -> 宿主机同端口 的字节透传隧道（按端口复用）。
  const ensureTunnel = (url) => new Promise((resolve) => {
    const t = wslTunnelTarget(url)
    if (!t) { resolve(false); return }
    const key = `${t.bindHost || '0.0.0.0'}|${t.port}`
    if (wslTunnels.has(key)) { resolve(true); return }
    const server = createTcpServer((cli) => {
      const up = tcpConnect(t.port, t.host, () => { cli.pipe(up); up.pipe(cli) })
      up.on('error', () => { try { cli.destroy() } catch {} })
      cli.on('error', () => { try { up.destroy() } catch {} })
    })
    const onError = (e) => {
      const code = e && e.code
      if (code === 'EADDRINUSE' && !wslTunnelErrors.has(key)) {
        wslTunnelErrors.add(key)
        log('WSL 兼容：WSL 本机端口被占用，无法启用隧道，退回地址改写:', String(t.bindHost || '回环'), t.port)
      } else if (code !== 'EADDRINUSE') {
        log('WSL 兼容：隧道启动失败:', String(t.bindHost || '回环'), t.port, String((e && e.message) || e))
      }
      resolve(false)
    }
    server.once('error', onError)
    server.listen(t.port, t.bindHost, () => {
      server.removeListener('error', onError)
      server.on('error', () => {})
      wslTunnels.set(key, server)
      log('WSL 兼容：启动同端口透明隧道', String(t.bindHost || '回环'), t.port, '->', t.host + ':' + t.port, '（保持原始 Host 头）')
      resolve(true)
    })
  })
  // 关闭不再被任何已配置服务器使用的隧道（全量 sync 时调用），并清理失效状态。
  // 只有处于 tunnel 模式的服务器才保留隧道（rewrite 模式直连宿主机 IP，
  // 不应占用 WSL 端口、更不该引 wslrelay 去堵宿主机回环端口）。
  const pruneTunnels = (servers) => {
    const needed = new Set()
    for (const s of servers) {
      if (s.transport !== 'streamable-http') continue
      if (wslMode.get(s.name) !== 'tunnel') continue
      const t = wslTunnelTarget(s.url)
      if (t) needed.add(`${t.bindHost || '0.0.0.0'}|${t.port}`)
    }
    for (const [key, srv] of wslTunnels) {
      if (!needed.has(key)) {
        try { srv.close() } catch {}
        wslTunnels.delete(key)
      }
    }
    const names = new Set(servers.map((s) => s.name))
    for (const name of [...wslActive]) if (!names.has(name)) wslActive.delete(name)
    for (const name of [...wslMode.keys()]) if (!names.has(name)) wslMode.delete(name)
  }
  const closeTunnels = () => {
    for (const srv of wslTunnels.values()) { try { srv.close() } catch {} }
    wslTunnels.clear()
    wslActive.clear()
    wslMode.clear()
  }

  // ── 宿主机转发自动配置（UAC 类尝试每端口一次防骚扰；瞬时状态可重试）──
  const forwardAttempted = new Set()
  const forwardWarned = new Set()
  // 为某端口确保宿主机侧可达：
  //   all-interfaces 服务已监听 0.0.0.0 —— 无需转发；
  //   already          已有 portproxy + 防火墙规则；
  //   done             本次自动配置成功（UAC 授权后）；
  //   failed           配置失败（未批准 UAC / 无管理员 / 命令失败）；
  //   skipped          本进程已尝试过该端口（done/failed 等稳定结论）；
  //   no-listener      瞬时状态：服务未运行/未绑定——不粘滞，后续会重试（如 UE 稍后启动）。
  const ensureHostForward = async (port) => {
    if (!isWsl()) return { status: 'not-wsl' }
    if (forwardAttempted.has(port)) return { status: 'skipped' }
    forwardAttempted.add(port)
    const hostIp = getWslHostIp()
    const subnet = wslSubnetOf(hostIp)
    // 1) 规则已齐（portproxy + 防火墙）——无需处理；注意 netstat 里的 0.0.0.0
    //    监听可能正是 portproxy 自身，所以先查规则再分析监听。
    const proxyHas = await winPortProxyHas(port)
    const fwHas = await winFirewallHas(port)
    if (proxyHas && fwHas) {
      // 提示：若是早期用 0.0.0.0 监听的旧转发（正是“堵住宿主服务重启抢端口”的元凶，
      // 如 UE MCP），建议删除后让插件重建为只绑网卡 IP 的规则并纳入自动释放。
      if (!forwardWarned.has(port)) {
        forwardWarned.add(port)
        const legacy = await winPortProxyLegacyHas(port)
        if (legacy) {
          log('WSL 兼容：发现 0.0.0.0 监听的旧转发（listenport', port, '），可能阻碍宿主服务重启时绑定端口。建议删除后交插件重建：netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=' + port, '（管理员）')
        }
      }
      return { status: 'already' }
    }
    // 2) 无转发规则时判断是否真的需要
    const listeners = await winPortListeners(port)
    if (Array.isArray(listeners) && listeners.some((l) => l.startsWith('0.0.0.0:') || l.startsWith('[::]:'))) {
      // 服务已监听所有网卡：不需要转发；但 WSL 入站仍可能被防火墙拦，缺规则就补一条
      if (!fwHas) {
        log('WSL 兼容：服务监听所有网卡，补充防火墙放行（请批准 UAC）:', port)
        const r = await winFirewallSetup(port, subnet)
        if (await winFirewallHas(port)) trackForward(port, hostIp, false, true)
        else log('WSL 兼容：防火墙放行失败:', port, String((r && r.error) || '未知'))
      }
      return { status: 'all-interfaces' }
    }
    if (Array.isArray(listeners) && listeners.length === 0) {
      // 瞬时状态（如 UE 稍后启动才绑定端口）：不粘滞，下次检查会重新判定
      forwardAttempted.delete(port)
      log('WSL 兼容：宿主机', port, '无监听（服务未运行或未绑回环）:', '暂不转发，稍后自动重试')
      return { status: 'no-listener' }
    }
    // 3) 只剩回环监听：自动建立转发——listenaddress 只绑宿主机网卡 IP
    //    （192.168.160.1），不占 0.0.0.0 / 127.0.0.1，宿主机服务重启仍能拿到端口
    log('WSL 兼容：自动配置宿主机端口转发（仅', hostIp || '(未知)', '监听） + 防火墙放行（请批准 UAC）:', port)
    const r = await winForwardSetup(port, subnet, hostIp)
    if (r.ok) {
      log('WSL 兼容：宿主机转发配置完成:', hostIp + ':' + port, '→ 127.0.0.1:' + port, '（源限', subnet + '）')
      trackForward(port, hostIp, true, true)
      return { status: 'done' }
    }
    // 4) 可能规则已存在导致报错，重查确认
    const proxyAfter = await winPortProxyHas(port)
    const fwAfter = await winFirewallHas(port)
    if (proxyAfter && fwAfter) return { status: 'already' }
    const err = String(r.error || '')
    log('WSL 兼容：自动配置宿主机转发失败:', port, err || r.code || '未知错误')
    return { status: 'failed', error: err }
  }
  // 对一批 streamable-http 服务器名做转发配置（手动按钮 / 看门狗复用）。
  const ensureForwardForServers = async (names) => {
    const ports = new Set()
    for (const name of names || []) {
      const s = currentServers.find((x) => x.name === name)
      if (!s || s.transport !== 'streamable-http' || !s.url) continue
      try {
        const u = new URL(s.url)
        ports.add(Number(u.port) || (u.protocol === 'https:' ? 443 : 80))
      } catch {}
    }
    const results = []
    for (const p of ports) results.push({ port: p, ...(await ensureHostForward(p)) })
    return results
  }

  // pathKey / cwdInWorkspace / denyListFor 是模块级纯函数（见文件上方），便于单测。
  // 每个 agent 上**当前生效**的那一层限制（agent -> { key, dispose }）。
  // 关键：重扫时不再「先全撤、后重加」——那个窗口里任何正在跑的会话都能看到
  // 别的 workspace 的项目级工具（就是"串"）；而重扫中途 return / 被新一代
  // 重扫打断时，限制会一直空着，直到下一次重扫成功为止。
  // 现在只做增量 diff：deny 集合没变的 agent 完全不动，变了才「先加新的、
  // 再撤旧的」，任何时刻都不存在无限制窗口。
  const restrictionsByAgent = new Map()
  // 会话级「临时注入」：sessionId -> Set(工具名)。
  // 语义 = 从该会话的 deny 里排除这些工具（面板里"注入未启用的工具"）。
  // **持久化到 store.sessionTools**：DSH 重启后自动恢复。临时注入如果只存内存，
  // 重启会让已有会话历史里的工具调用突然失效（模型「记得」用过却调不到），
  // 用户视角就是「会话毁了」。条目上限见 normalizeStore。
  const sessionInjections = new Map(
    (store.sessionTools || []).map((entry) => [entry.sessionId, new Set(entry.tools)]),
  )
  const persistSessionInjections = () => {
    store.sessionTools = [...sessionInjections.entries()]
      .map(([sessionId, tools]) => ({ sessionId, tools: [...tools] }))
      .filter((entry) => entry.tools.length > 0)
      .slice(-200)
    persist()
  }
  const releaseRestriction = (agent) => {
    const cur = restrictionsByAgent.get(agent)
    if (!cur) return
    restrictionsByAgent.delete(agent)
    try { cur.dispose() } catch {}
  }
  const clearRestrictions = () => {
    for (const agent of [...restrictionsByAgent.keys()]) releaseRestriction(agent)
  }
  // 面板要能列出「已经被挡住的系统工具」：tools.restrict 生效后，这些名字就从
  // ctx.tools.getAll(agent) 里消失了（MCP 工具不受影响——它们是全局注册，全局视图里
  // 一直在；内置 / 其它插件的工具是预设作用域注册，只在 agent 视角可见）。
  // 所以在每次上限制层**之前**把 agent 当前可见的系统工具（名字 + 说明）记进并集缓存，
  // 工作区面板再从缓存里补回这些名字，否则关掉之后就没法在面板里勾回来了。
  const knownSystemTools = new Map()
  const rememberSystemTools = (definitions) => {
    const official = officialToolNames()
    for (const definition of definitions || []) {
      const name = definition && definition.name
      if (!isRealToolName(name) || serverOfTool(name)) continue
      if (official.has(name)) continue // 官方内置工具 / PTC 根入口 run_code 不进面板缓存
      if (knownSystemTools.has(name)) continue
      knownSystemTools.set(name, { name, description: String((definition && definition.description) || '') })
    }
  }
  // PTC 根下 getAll(agent) 只有 run_code：用它探测可见性 / 收集已知名时，候选名来自
  // 已见目录 + 持久化名单（默认关 / 工作区禁用启用 / 会话注入）+ 面板缓存。
  const candidateToolNames = () => {
    // 顺手拉一遍 unscoped 全局目录（native 根时可直接列出），保证候选里包含刚注册的全局工具。
    currentSchemas()
    const names = new Set(seenToolDefinitions.keys())
    for (const name of store.defaultOffTools || []) if (isRealToolName(name)) names.add(name)
    for (const entry of readWorkspaceTools() || []) {
      for (const name of [...(entry.disabled || []), ...(entry.enabled || [])]) if (isRealToolName(name)) names.add(name)
    }
    for (const entry of store.sessionTools || []) {
      for (const name of entry.tools || []) if (isRealToolName(name)) names.add(name)
    }
    for (const name of knownSystemTools.keys()) if (isRealToolName(name)) names.add(name)
    return [...names]
  }
  // 装一层限制。restrict() 会校验名字：个别名字失效（工具被卸载 / 预设变了）时裁掉
  // 再重试一次，而不是整层限制都装不上——那会让跨工作区隔离直接失效。
  // 保留名 run_code 永不传给 restrict()（PTC 根会直接抛错）。
  const installRestriction = (agent, deny) => {
    const safeDeny = (deny || []).filter((name) => isRealToolName(name))
    if (!safeDeny.length) return null
    try {
      return { deny: safeDeny, dispose: agent.ctx.tools.restrict({ deny: safeDeny }) }
    } catch (e) {
      const message = String((e && e.message) || e)
      const bad = safeDeny.filter((name) => message.includes(`"${name}"`))
      if (!bad.length) throw e
      const kept = safeDeny.filter((name) => !bad.includes(name))
      log('限制里含失效工具名，已跳过:', bad.join(', '))
      if (!kept.length) return null
      return { deny: kept, dispose: agent.ctx.tools.restrict({ deny: kept }) }
    }
  }
  const restrictAgent = (agent) => {
    if (!agent) return
    // 无 workspaceRegistry 的 profile（acp / headless 这类无 UI 组合）没有工作区概念：
    // 不做任何作用域限制，全部 MCP 工具对每个会话开放（用户明确要的简单行为）。
    if (!ctx.get?.('workspaceRegistry')) {
      releaseRestriction(agent)
      return
    }
    const schemas = toolCatalog()
    if (!schemas) return // 服务不可用：这一轮同步不了限制，留待下一个活的 sync
    // 三层 deny 合并：
    //   1) 项目级 MCP 作用域（别的 workspace 的工具）；
    //   2) 本工作区不希望出现的工具（显式禁用 ∪ 默认关的服务器，扣掉显式启用）——
    //      现在包含系统工具（内置 / 其它插件），不再只是 mcp__*；
    //   3) 再减去「本会话临时注入」的工具：注入 = 只在当前会话把它从 deny 里拿掉。
    // PTC 根下的已知名 / 可见性由 planAgentRestriction 处理（getRegistration 探测 + 候选目录）。
    const cwd = agent.session && agent.session.header && agent.session.header.cwd
    const sessionId = agent.session && agent.session.id
    const injected = sessionId ? sessionInjections.get(sessionId) : undefined
    const cur = restrictionsByAgent.get(agent)
    const plan = planAgentRestriction({
      tools: ctx.tools,
      agent,
      projectTools,
      cwd,
      workspaceHidden: [...workspaceHiddenFor(cwd)],
      injected,
      currentDeny: cur ? cur.key.split('\0') : [],
      candidateNames: candidateToolNames(),
    })
    const definitions = plan.definitions
    rememberToolDefinitions(definitions)
    rememberSystemTools(definitions)
    const deny = plan.deny
    if (!deny.length) {
      releaseRestriction(agent)
      return
    }
    const key = deny.join('\0')
    if (cur && cur.key === key) return // 已经一致，什么都不做（避免无谓的撤销窗口）
    try {
      // 先挂上新的限制，成功后再撤旧的：两步之间是「两层限制叠加」，只会更严，
      // 不会短暂放宽。restrict() 抛错（例如工具名已失效）时旧的限制仍在。
      const installed = installRestriction(agent, deny)
      if (!installed) {
        releaseRestriction(agent)
        return
      }
      if (cur) {
        restrictionsByAgent.delete(agent)
        try { cur.dispose() } catch {}
      }
      restrictionsByAgent.set(agent, { key: installed.deny.join('\0'), dispose: installed.dispose })
    } catch (e) {
      log('工具作用域限制失败:', String((e && e.message) || e))
    }
  }
  // 由当前挂载的服务器清单重算「哪些工具属于项目级」，再把限制同步到每个 agent。
  const refreshRestrictions = (servers) => {
    // 无 workspaceRegistry 的 profile（acp / headless）：没有工作区概念，
    // 「全部工具全给」——不建任何 deny 层，也不受桌面端保存的工作区禁用条目影响。
    if (!ctx.get?.('workspaceRegistry')) {
      projectTools = []
      clearRestrictions()
      return
    }
    const schemas = toolCatalog()
    if (!schemas) return // 服务不可用：这一轮同步不了限制，留待下一个活的 sync
    const next = []
    for (const server of servers || []) {
      if (!server.workspaceRoot) continue
      const prefix = `mcp__${server.name}__`
      for (const schema of schemas) {
        if (schema && typeof schema.name === 'string' && schema.name.startsWith(prefix)) next.push({ name: schema.name, workspaceRoot: server.workspaceRoot })
      }
    }
    projectTools = next
    lastProjectToolKey = restrictionKeyOf(servers)
    let agents = []
    try { agents = ctx.agents.list() } catch {}
    // 已经销毁的 agent 从表里清掉（其限制随 agent 上下文一起消失）
    for (const agent of [...restrictionsByAgent.keys()]) {
      if (!agents.includes(agent)) releaseRestriction(agent)
    }
    for (const agent of agents) restrictAgent(agent)
    // 注意：**不要**按「当前存活 agent」清理 sessionInjections——冷启动时还没有
    // agent，会立刻把刚恢复的注入又删掉，等于没持久化。陈旧条目无害（只有
    // sessionId 命中时才会用到），数量由 normalizeStore 的上限兜住。
  }
  // 影响「每个 agent 的限制层」的工具名集合签名：项目级工具 + 默认关服务器的工具。
  // 看门狗每轮调用；只有集合真的变了才会重算，开销可忽略。
  // （工作区面板保存 / 默认关开关变化走 refreshRestrictions 直接重算，不依赖这里。）
  let lastProjectToolKey = ''
  const restrictionKeyOf = (servers) => {
    const schemas = toolCatalog() || []
    const parts = []
    for (const server of servers || []) {
      if (!server.workspaceRoot) continue
      const prefix = `mcp__${server.name}__`
      for (const schema of schemas) if (schema && typeof schema.name === 'string' && schema.name.startsWith(prefix)) parts.push(schema.name)
    }
    // 默认关的服务器 / 工具重连后补注册了新工具，也要触发一次重装，否则新工具会漏出上下文
    for (const name of defaultOffToolNames(schemas, defaultOffPolicy())) parts.push(name)
    return parts.sort().join('\0')
  }
  const syncRestrictionsIfChanged = (servers) => {
    const key = restrictionKeyOf(servers)
    if (key === lastProjectToolKey) return
    lastProjectToolKey = key
    refreshRestrictions(servers)
  }

  const disposeAll = async () => {
    const list = fibers
    fibers = []
    fiberByName.clear()
    fiberSig.clear()
    for (const f of list) {
      try {
        if (f && typeof f.dispose === 'function') await f.dispose()
      } catch {}
    }
  }
  const closeWatchers = () => {
    for (const w of watchers) {
      try { w.close() } catch {}
    }
    watchers = []
  }

  // 只 dispose 指定名字的服务器，其它健康服务器不受影响。
  const disposeServers = async (names) => {
    const removed = []
    for (const name of names) {
      const f = fiberByName.get(name)
      if (f) {
        removed.push(f)
        fiberByName.delete(name)
        fiberSig.delete(name)
      }
    }
    if (removed.length) fibers = fibers.filter((f) => !removed.includes(f))
    for (const f of removed) {
      try {
        if (f && typeof f.dispose === 'function') await f.dispose()
      } catch {}
    }
  }

  // ── 精准重连 ──
  // 只重建传入名字的服务器（针对看门狗发现 down 的那部分），不惊动其它健康挂载。
  // 配置本身的变更仍走全量 sync()（fs.watch / session/created / mcp_reconnect）。
  // mode = 'tunnel'  启动同端口透明隧道，挂载原始 loopback URL（Host 头保持本机）；
  // mode = 'rewrite' 把 streamable-http 的 loopback URL 改写为宿主机 IP。
  // 日志里展示挂载目标：URL 或「命令 + 参数」（Windows 包装后的 cmd /c 也能看出来）
  const mountLabel = (cfg) => cfg.url || [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ')

  const rebuildCfg = (s, mode) => {
    if (s.transport === 'streamable-http') {
      let url = s.url
      if (mode === 'rewrite') {
        const fb = wslFallbackUrl(url)
        if (fb) url = fb
      }
      return { serverName: s.name, transport: s.transport, url, headers: s.headers }
    }
    const { command, args } = windowsCommand(s.command, s.args)
    return { serverName: s.name, transport: s.transport, command, args, env: s.env, cwd: s.cwd }
  }
  // 为一次重连决定 WSL 兼容模式（仅在确认当前连不上时启用，避免惊动健康连接）：
  // 一律先「地址改写」直连宿主机 IP（不占 WSL 端口、不引 wslrelay，宿主机服务
  // 重启仍能拿到自己的端口）；若探测到服务只认本机 Host（HTTP 403，如 JetBrains），
  // 看门狗会自动升级为同端口透明隧道。
  const pickWslMode = async (s) => {
    if (s.transport !== 'streamable-http') return null
    if (!wslFallbackUrl(s.url)) return null
    detach('预热宿主机监听', hostListenerState(Number(new URL(s.url).port) || 80)) // 预热缓存（供诊断/转发决策）
    return 'rewrite'
  }
  const reconnectServers = async (names) => {
    if (syncing) {
      scheduleSync()
      return
    }
    const targetSet = new Set(names)
    const targets = currentServers.filter((s) => targetSet.has(s.name))
    if (!targets.length) return
    syncing = true
    const gen = ++generation
    try {
      await disposeServers(targetSet)
      let client
      try {
        client = await ensureClient()
      } catch (e) {
        log('无法加载 dsh-mcp-client:', String((e && e.message) || e))
        return
      }
      const mounted = []
      for (const s of targets) {
        if (gen !== generation) return
        try {
          // 已启用兼容模式的沿用（URL 不再适用 loopback 兼容则视为未启用）；
          // 尚未启用的只有确认当前确实连不上（工具消失 / 手动重连目标）才启用——即「连接失败才兜底」。
          // wslCompat 关闭时整体不使用隧道/改写。
          let mode = null
          if (readWslCfg().compat) {
            mode = wslMode.get(s.name)
            if (mode === 'tunnel' && !wslTunnelTarget(s.url)) mode = null
            else if (mode === 'rewrite' && !wslFallbackUrl(s.url)) mode = null
            if (!mode) {
              const present = serversPresent(s)
              if (!present || wslActive.has(s.name)) mode = await pickWslMode(s)
            }
          }
          if (mode && !wslActive.has(s.name)) {
            wslActive.add(s.name)
            log('WSL 兼容：连接 localhost 失败，启用', mode === 'tunnel' ? '同端口隧道（保留原始 Host 头）' : '宿主机 IP 改写', ':', s.name, s.url)
          }
          if (mode) wslMode.set(s.name, mode)
          const cfg = rebuildCfg(s, mode)
          const f = ctx.plugin(client, cfg)
          fibers.push(f)
          fiberByName.set(s.name, f)
          fiberSig.set(s.name, signatureOf(s, mode))
          mounted.push(f)
          log('重连', s.name, s.transport, mountLabel(cfg), s.cwd ? `cwd=${s.cwd}` : '', '<-', s.source)
        } catch (e) {
          log('挂载失败:', s.name, String((e && e.message) || e))
        }
      }
      await Promise.allSettled(mounted.map((f) => Promise.resolve(f)))
      if (gen !== generation) return
      refreshRestrictions(currentServers)
    } catch (e) {
      log('重连 MCP 服务器失败（已忽略，等看门狗下一轮）:', String((e && e.message) || e))
    } finally {
      syncing = false
    }
  }

  // 重扫配置并挂载。默认是**增量**的：配置签名没变的服务器沿用现有连接，
  // 只重建新增 / 删除 / 改过配置的那些。force=true 才是全量重建（手动
  // mcp_reconnect、/mcp-reconnect）。全量重建会让所有 mcp__* 工具先被注销
  // 再重新注册，重建窗口内的会话就「取不到」任何 MCP 工具。
  const sync = async (force = false) => {
    if (syncing) {
      scheduleSync()
      return
    }
    syncing = true
    const gen = ++generation
    try {
      // 注意：这里**不能**先 clearRestrictions() / projectTools = []。
      // 清空后一旦中途 return（新一代重扫打断、client 加载失败…），限制会一直
      // 空着——所有 workspace 的项目级工具对任何会话都可见（就是"串"），
      // 而且要等下一次重扫成功才恢复。限制改为在结尾按 diff 更新。
      if (force) await disposeAll()
      closeWatchers()

      let roots = []
      try {
        const registry = ctx.get?.('workspaceRegistry')
        // 无 Web UI 的 profile（acp / headless）没有 workspaceRegistry：把在线会话的
        // cwd 直接当作项目根来扫配置，项目级 MCP 也能挂上（不做门控，全部工具全给）。
        // 有注册表时统一走 workspaceRoots()：0.4 起目录在默认环境里，不再读 Workspace.path。
        roots = registry
          ? workspaceRoots()
          : liveSessionCwds()
      } catch (e) {
        log('workspaceRegistry 不可用:', String((e && e.message) || e))
      }
      // 主目录是「用户级配置」的位置（官方 Connectors 页负责），不能当项目根扫描。
      const scanRoots = projectScanRoots(roots)
      const scanners = readScanners()
      // 只有「当前活动 workspace 的项目级」服务器会被挂载。
      // 非活动工作区的项目级服务器不挂载 → 它不会出现在别的项目的会话里
      // （服务器列表 / 资源列表都是全局可见的，只 deny 工具不够）。
      // 另外跳过与官方 mcp-manager 同名（全局挂载优先）的条目：同一个 serverName 不能挂两次。
      const officialNames = new Set(officialServers().map((server) => server.name))
      const shadowed = []
      const all = collectServers(scanRoots, scanners).filter((server) => {
        if (!officialNames.has(server.name)) return true
        shadowed.push(server.name)
        return false
      })
      const shadowedSignature = [...new Set(shadowed)].sort().join(', ')
      if (shadowedSignature && shadowedSignature !== shadowedNamesLogged) {
        shadowedNamesLogged = shadowedSignature
        log('跳过与官方 mcp-manager 同名的项目级服务器（官方全局挂载优先）:', shadowedSignature)
      }
      const activeRoots = activeWorkspaceRoots(roots)
      const servers = filterServersForWorkspaces(all, activeRoots)
      if (servers.length !== all.length) {
        const skipped = all.filter((s) => !servers.includes(s)).map((s) => s.name)
        log('跳过不属于当前活动工作区的项目级服务器:', skipped.join(', '), '（活动工作区:', [...activeRoots].join(', ') || '(无)', '）')
      }
      log('发现', servers.length, '个 MCP 服务器:', servers.map((s) => s.name).join(', ') || '(无)', '（扫描源:', scanners.join('+') || '(未启用)', '）')
      // 清理不再被使用的隧道、失效的兼容状态（保留仍配置的服务器所用隧道）；
      // wslCompat 关闭时全部关闭并复位。
      if (readWslCfg().compat) pruneTunnels(servers)
      else closeTunnels()

      let client
      try {
        client = await ensureClient()
      } catch (e) {
        log('无法加载 dsh-mcp-client:', String((e && e.message) || e))
        return
      }

      // 第一遍：定出每个服务器的最终挂载形态（WSL 模式要先等隧道就绪）与签名。
      const plan = []
      for (const s of servers) {
        if (gen !== generation) return
        // 已启用 WSL 兼容的服务器，重建时保持同样模式（隧道优先，避免退回
        // 失败的 loopback 再等下一轮看门狗翻一次）；URL 不再适用则取消兼容模式。
        let mode = wslMode.get(s.name)
        if (mode === 'tunnel' && !wslTunnelTarget(s.url)) mode = null
        else if (mode === 'rewrite' && !wslFallbackUrl(s.url)) mode = null
        if (mode === 'tunnel') {
          const ok = await ensureTunnel(s.url)
          if (!ok) mode = 'rewrite'
        }
        if (!mode && wslActive.has(s.name)) wslActive.delete(s.name)
        else if (mode) wslMode.set(s.name, mode)
        plan.push({ server: s, mode, cfg: rebuildCfg(s, mode), sig: signatureOf(s, mode) })
      }
      // 第二遍：撤下「配置已删除」或「配置变了」的连接；配置没动的保持不动。
      const planned = new Map(plan.map((p) => [p.server.name, p]))
      const rebuild = []
      for (const name of [...fiberByName.keys()]) {
        const p = planned.get(name)
        if (!p || fiberSig.get(name) !== p.sig) rebuild.push(name)
      }
      if (rebuild.length) {
        await disposeServers(rebuild)
        log('重建 MCP 服务器（配置新增/变更/移除）:', rebuild.join(', '))
      }
      // 第三遍：挂载还没有活连接的服务器。
      const mounted = []
      for (const p of plan) {
        if (gen !== generation) return
        if (fiberByName.has(p.server.name)) continue // 连接健康且配置未变，沿用
        try {
          const f = ctx.plugin(client, p.cfg)
          fibers.push(f)
          fiberByName.set(p.server.name, f)
          fiberSig.set(p.server.name, p.sig)
          mounted.push(f)
          log('挂载', p.server.name, p.server.transport, mountLabel(p.cfg), p.server.cwd ? `cwd=${p.server.cwd}` : '', '<-', p.server.source)
        } catch (e) {
          log('挂载失败:', p.server.name, String((e && e.message) || e))
        }
      }

      // Wait for initial tool synchronization before deriving per-agent visibility.
      await Promise.allSettled(mounted.map((fiber) => Promise.resolve(fiber)))
      if (gen !== generation) return
      refreshRestrictions(servers)
      currentServers = servers
      // 重扫 = 全新连接机会：复位看门狗失败计数（之后最多再自动试 10 次）
      resetWatchdog(servers.map((s) => s.name))

      // 监听已存在的候选配置文件（编译后自动重扫）；只监听当前启用的 family
      const enabledSet = new Set(scanners)
      const candidateFiles = PROJECT_FILES.filter((f) => enabledSet.has(f.family)).map((f) => f.file)
      for (const root of scanRoots) {
        for (const rel of candidateFiles) {
          const p = join(root, rel)
          if (!existsSync(p)) continue
          try {
            const w = watch(p, { persistent: false }, () => scheduleSync())
            watchers.push(w)
          } catch {}
        }
      }
    } catch (e) {
      // 兜底：重扫是异步任务，抛出去就是未处理的 rejection = host 崩溃。
      log('重扫 MCP 配置失败（已忽略，等下一轮）:', String((e && e.message) || e))
    } finally {
      syncing = false
    }
  }

  const scheduleSync = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void sync()
    }, 500)
  }

  // 记录会话/Agent 的工作区：活动工作区集合变化时重扫（挂载 / 卸下项目级服务器）。
  // 项目级 stdio 服务器的 cwd 由 collectServers 固定为各自的 workspace 根，
  // 不随会话 cwd 变化，所以这里只需要触发重扫，不需要先撤下连接。
  const noteWorkspaceCwd = (cwd) => {
    const next = cwd ? String(cwd) : ''
    if (!next || next === activeWorkspaceCwd) return
    activeWorkspaceCwd = next
    scheduleSync()
  }
  // 无 workspaceRegistry 时（acp / headless）的项目根：在线会话的 cwd 集合。
  // 用 cwd 本身当根，collectServers 就能扫到该项目目录下的 .mcp.json / opencode.json 等。
  const liveSessionCwds = () => {
    const set = new Set()
    try {
      for (const session of ctx.sessions.list()) {
        const cwd = session && session.header && session.header.cwd
        if (typeof cwd === 'string' && cwd !== '') set.add(cwd)
      }
    } catch {}
    return [...set]
  }
  // 当前「活动」workspace 的根目录集合：有在线 agent 的工作区 + 最近一次会话所在
  // 工作区（按最长匹配归到某个注册过的根）。只有这些工作区的项目级服务器会被挂载，
  // 其它项目的项目级服务器既不挂载也不注册，因此不会出现在本项目的会话里。
  const activeWorkspaceRoots = (roots) => {
    const cwds = []
    try {
      for (const agent of ctx.agents.list()) {
        cwds.push(agent && agent.session && agent.session.header && agent.session.header.cwd)
      }
    } catch {}
    cwds.push(activeWorkspaceCwd)
    return activeRootKeysFor(roots, cwds)
  }

  // ── 自动重连看门狗 ──
  // 官方 dsh-mcp-client 有自带重连，但在连续失败超过 maxAttempts 后会「放弃」：
  // 注销该服务器的工具并停止（日志 giving up after N consecutive failed …）。
  // 这种「放弃」终态正是 UE 反复开关后连不上的根因。看门狗定期检查每个已挂载
  // 服务器的工具是否仍在注册表里；若消失（说明官方已放弃），就用一次完整 sync()
  // （dispose 全部 + 重新挂载）强制重建连接，实现「UE 回来就能自动接上」。
  const serversPresent = (server) => {
    const prefix = `mcp__${server.name}__`
    const schemas = toolCatalog()
    // 读不到注册表（正在停用 / 卸载）时当作「工具还在」：不要误判成掉线，
    // 否则会在卸载窗口里触发全量重扫，白白把崩溃窗口放大。
    if (!schemas) return true
    return schemas.some((s) => s && typeof s.name === 'string' && s.name.startsWith(prefix))
  }
  // 对曾经在线、后来工具消失的服务器做指数退避重连，而不是每 15s 无脑全量重扫。
  // 这样 UE 临时关闭时日志不会一直刷，UE 一旦恢复就通知并复位计时。
  const backoffFor = (attempts) => Math.min(15000 << Math.min(attempts, 8), 10 * 60 * 1000)

  const checkHealth = () => {
    if (syncing) return
    if (!currentServers.length) return
    const names = new Set(currentServers.map((s) => s.name))
    // 清理已不在挂载清单里的残留状态
    for (const k of [...hostState.keys()]) if (!names.has(k)) hostState.delete(k)
    const now = Date.now()
    const toReconnect = []
    for (const server of currentServers) {
      const st = hostState.get(server.name) || { downSince: null, presentCount: 0, attempts: 0, lastAttempt: 0 }
      const present = serversPresent(server)
      if (present) {
        // 连续两轮都观察到工具存在，才判定「恢复」，避免重连窗口内的抖动误报
        st.presentCount++
        if (st.downSince !== null && st.presentCount >= 2) {
          log('MCP 服务器已恢复:', server.name)
          st.downSince = null
          st.presentCount = 0
          st.attempts = 0
          st.gaveUpLogged = false
          st.hintShown = false
          st.lastAttempt = now
        }
      } else {
        st.presentCount = 0
        // 已启用 WSL 兼容仍连不上：一次性给出 TCP + HTTP 探测结果与原因方向，
        // 避免「第 N 次退避重连」无限刷屏后用户仍不知道为什么。
        if (wslActive.has(server.name) && !st.hintShown) {
          st.hintShown = true
          const target = server.transport === 'streamable-http' ? wslFallbackUrl(server.url) || server.url : ''
          detach('WSL 诊断', (async () => {
            if (!target) {
              log('仍连不上（非 HTTP 服务器）:', server.name)
              return
            }
            // 自动配置宿主机转发（若开启）：先确保宿主机端口可达，再探测诊断
            let fwd = null
            if (readWslCfg().compat && readWslCfg().autoForward) {
              const port = Number(new URL(target).port) || (String(target).startsWith('https:') ? 443 : 80)
              const r = await ensureHostForward(port)
              if (r && r.status === 'done') {
                log('WSL 兼容：宿主机转发已就绪，触发重连:', server.name)
                detach('WSL 兼容重连', reconnectServers([server.name]))
              }
              fwd = r && r.status
            }
            const [probe, http] = await Promise.all([probeTcp(target), probeHttp(target)])
            // 服务只认本机 Host（403）：改写直连无效，升级为同端口透明隧道并重连，
            // 不再输出误导性的“仍连不上”。
            const is403 = typeof http === 'string' && http.startsWith('HTTP 403')
            if (is403 && readWslCfg().compat && wslMode.get(server.name) !== 'tunnel') {
              log('WSL 兼容：宿主机服务只认本机 Host（HTTP 403），升级为同端口透明隧道并重连:', server.name, server.url)
              wslMode.set(server.name, 'tunnel')
              if (!wslActive.has(server.name)) wslActive.add(server.name)
              if (await ensureTunnel(server.url)) {
                detach('WSL 兼容重连', reconnectServers([server.name]))
                return
              }
            }
            log('WSL 兼容：仍连不上', server.name, server.url, '（TCP:', probe, '；握手:', http, fwd ? `；转发: ${fwd}` : '', '）。若 TCP 不可达：确认宿主机端口转发已生效（可点设置卡片“立即配置宿主机转发”）且服务在运行；若 HTTP 403：服务只认本机 Host（如 JetBrains），已自动升级隧道；若握手超时：服务未响应 MCP 握手，多半是服务未启动或还在启动中。详见 README「WSL 宿主兼容」。')
          })())
        }
        // 周期性地重试宿主机转发（no-listener 是瞬时状态，服务稍后启动就会补上；
        // done/failed 等结论由 forwardAttempted 防重，开销极低）
        if (readWslCfg().compat && readWslCfg().autoForward && wslActive.has(server.name)) {
          const tUrl = server.transport === 'streamable-http' ? wslFallbackUrl(server.url) || server.url : ''
          if (tUrl) {
            try {
              const fwdPort = Number(new URL(tUrl).port) || (tUrl.startsWith('https:') ? 443 : 80)
              detach('宿主机转发', ensureHostForward(fwdPort).then((r) => {
                if (r && r.status === 'done') {
                  log('WSL 兼容：宿主机转发已就绪，触发重连:', server.name)
                  detach('WSL 兼容重连', reconnectServers([server.name]))
                }
              }))
            } catch {}
          }
        }
        if (st.downSince === null) {
          // 首次发现离线：立即重连一次并记录时间，之后进入退避节奏
          st.downSince = now
          st.attempts = 0
          st.lastAttempt = now
          log('检测到 MCP 服务器工具已消失，进入自动重连:', server.name)
          toReconnect.push(server.name)
        } else if (now - st.lastAttempt >= backoffFor(st.attempts) && now - st.downSince > 5000) {
          const attempts = st.attempts + 1
          st.lastAttempt = now
          if (attempts > MAX_AUTO_RECONNECT_ATTEMPTS) {
            // 超过上限：停止自动重连、不再刷日志，等待用户手动拉起
            if (!st.gaveUpLogged) {
              st.gaveUpLogged = true
              log(`已停止自动重连（连续超过 ${MAX_AUTO_RECONNECT_ATTEMPTS} 次失败）:`, server.name, '— 请启动服务后手动运行 /mcp-reconnect 或调用 mcp_reconnect 工具拉起')
            }
          } else {
            st.attempts = attempts
            log(`MCP 服务器仍离线，第 ${attempts} 次退避重连:`, server.name)
            toReconnect.push(server.name)
          }
        }
      }
      hostState.set(server.name, st)
    }
    // 项目级工具集可能在这一轮里变了（服务器重连后补注册工具）：名字集合变了
    // 就补一次限制同步，否则新出现的工具会绕过作用域限制（跨工作区可调用）。
    syncRestrictionsIfChanged(currentServers)
    // 只重连 down 的那部分（按名字精准重建），健康服务器不受影响
    if (toReconnect.length) detach('看门狗重连', reconnectServers(toReconnect))
  }
  const startHealthCheck = () => {
    if (healthTimer) return
    // 看门狗跑在 setInterval 里：这里同步抛错就是未捕获异常（同样致命），
    // 所以再用一层 try/catch 兜住非 promise 路径的意外。
    healthTimer = setInterval(() => {
      try {
        checkHealth()
      } catch (e) {
        log('看门狗检查失败（已忽略）:', String((e && e.message) || e))
      }
    }, HEALTH_CHECK_INTERVAL_MS)
    healthTimer.unref()
  }
  const stopHealthCheck = () => {
    if (healthTimer) {
      clearInterval(healthTimer)
      healthTimer = null
    }
  }
  // 手动重连（工具/命令）或全量 sync 后，复位看门狗的失败计数与“已放弃”标记，
  // 让下一次自动重连从新的一轮开始（最多再试 MAX_AUTO_RECONNECT_ATTEMPTS 次）。
  const resetWatchdog = (names) => {
    for (const name of names) {
      const st = hostState.get(name)
      if (st) {
        st.attempts = 0
        st.gaveUpLogged = false
        st.hintShown = false
        st.downSince = null
        st.presentCount = 0
      }
    }
  }

  // 某个 MCP 服务器对这个 agent 是否「完全不可见」：它所有已注册的 mcp__<name>__*
  // 工具都被限制层挡掉（默认关 / 本工作区禁用 / 跨工作区别的项目的服务器）。
  // system-prompt/assemble 用它把服务器名从 MCP resource servers 提示词里过滤掉。
  // 工具本身仍保持挂载：面板里启用 / 注入后，下一次组装的提示词会自动恢复这个名字。
  const isMcpServerHiddenForAgent = (agent, name) => {
    if (!name || typeof name !== 'string') return false
    const prefix = `mcp__${name}__`
    const all = toolCatalog() || []
    const known = []
    for (const schema of all) {
      if (schema && typeof schema.name === 'string' && schema.name.startsWith(prefix)) known.push(schema.name)
    }
    if (known.length > 0) {
      // PTC 根下 getAll(agent) 只有 run_code，不能拿它当可见集；用与根无关的 getRegistration 探测。
      const visible = visibleToolDefinitions(ctx.tools, agent, candidateToolNames())
      if (!visible.ok) return false // 服务不可用 / 没有 root：保守不隐藏
      if (!visible.ptc && !visible.definitions.length) return false // native 根空列表：同样保守
      const visibleSet = new Set(visible.definitions.map((definition) => definition && definition.name).filter((n) => typeof n === 'string'))
      return !known.some((toolName) => visibleSet.has(toolName))
    }
    // 没有任何已注册工具（资源型或离线）：只当它被「默认关闭」且本工作区没有显式启用、
    // 本会话也没有注入该服务器的工具时隐藏名字。
    if (!(store.defaultOffServers || []).includes(name)) return false
    const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
    const enabled = enabledToolsFor(readWorkspaceTools(), cwd, workspaceRoots())
    if (enabled.some((toolName) => toolName.startsWith(prefix))) return false
    const sessionId = agent && agent.session && agent.session.id
    const injected = sessionId ? sessionInjections.get(sessionId) : undefined
    if (injected && [...injected].some((toolName) => toolName.startsWith(prefix))) return false
    return true
  }

  ctx.effect(() => {
    void sync()
    detach('端口转发对账', reconcileTrackedPorts())
    startHealthCheck()
    // 手动重连工具：强制重新读取配置并重建所有（或指定）MCP 服务器连接。
    // 官方客户端放弃重连后，这是从「giving up」终态恢复的标准入口。
    try {
      ctx.tools.register({
        name: 'mcp_reconnect',
        description: '手动重连 MCP 服务器。当 MCP 服务器（例如 UE 的 MCP）被关闭后再打开，官方客户端的自动重连可能已放弃（工具被注销），调用本工具会强制重新读取配置并重建连接。参数 serverName 省略时重连全部已配置服务器。',
        // 注意：ctx.tools.register 的 parameters 必须是「object 根」的 JSON Schema
        // （type: 'object' + properties），而不是 defineTool 的裸属性映射 DSL——
        // 后者没有顶层 type，会触发 harness 的 "schema must be a JSON Schema of
        // 'type: "object"'" 校验失败。
        parameters: {
          type: 'object',
          properties: {
            serverName: {
              type: 'string',
              description: '要重连的 MCP 服务器名；省略则重连全部已配置服务器。'
            }
          }
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['ok', 'message'],
            properties: {
              ok: { type: 'boolean' },
              message: { type: 'string' },
              reconnected: { type: 'array', items: { type: 'string' } }
            }
          },
          render: (_args, value) => [{ type: 'text', text: value.message }]
        },
        timeoutMs: 90000,
        async execute(args) {
          const target = typeof args?.serverName === 'string' ? args.serverName.trim() : ''
          if (target) {
            // 指定了 serverName：只精准重连该服务器
            const exists = currentServers.some((s) => s.name === target)
            if (!exists) return { ok: false, message: `未找到已配置的 MCP 服务器「${target}」。当前已配置: ${currentServers.map((s) => s.name).join(', ') || '(无)'}`, reconnected: [] }
            await reconnectServers([target])
            resetWatchdog([target])
            const restored = currentServers.filter((s) => s.name === target && serversPresent(s)).map((s) => s.name)
            return { ok: true, message: `已重连 MCP 服务器「${target}」。`, reconnected: restored }
          }
          // 未指定：全量重建（重读配置，并把所有连接强制重建一遍）
          await sync(true)
          const reconnected = currentServers.map((s) => s.name)
          return { ok: true, message: `已重连全部 MCP 服务器。当前已挂载: ${reconnected.join(', ') || '(无)'}`, reconnected }
        }
      })
    } catch (e) {
      log('注册 mcp_reconnect 工具失败:', String((e && e.message) || e))
    }
    // ── 对话框 slash 命令：/mcp-reconnect [服务器名] ──
    // 直接执行、结果直接显示，不经过模型。用法：
    //   /mcp-reconnect            重连全部（重读配置）
    //   /mcp-reconnect unreal     只精准重连指定服务器
    let offReconnectCommand = () => {}
    try {
      offReconnectCommand = ctx.commands.register({
        name: 'mcp-reconnect',
        description: '手动重连 MCP 服务器（如 UE 的 MCP 被关闭后重新打开）。传服务器名则只重连该服务器，省略则重连全部。',
        input: { hint: 'MCP 服务器名（可省略）' },
        async handler(invocation) {
          const target = String(invocation.rawInput || '').trim()
          try {
            if (target) {
              const exists = currentServers.some((s) => s.name === target)
              if (!exists) {
                return { kind: 'error', text: `未找到已配置的 MCP 服务器「${target}」。已配置: ${currentServers.map((s) => s.name).join(', ') || '(无)'}` }
              }
              await reconnectServers([target])
              resetWatchdog([target])
              return { kind: 'success', text: `已重连 MCP 服务器「${target}」。` }
            }
            await sync(true)
            const mounted = currentServers.map((s) => s.name).join(', ') || '(无)'
            return { kind: 'success', text: `已重连全部 MCP 服务器。当前已挂载: ${mounted}` }
          } catch (e) {
            return { kind: 'error', text: `重连失败: ${String((e && e.message) || e)}` }
          }
        },
      })
    } catch (e) {
      log('注册 /mcp-reconnect 命令失败:', String((e && e.message) || e))
    }
    // 会话/Agent 出现时记录其工作区：活动工作区集合变化 → 重扫（挂载 / 卸下项目级服务器）。
    const offSession = ctx.on('session/created', (session) => {
      noteWorkspaceCwd(session && session.header && session.header.cwd)
      scheduleSync()
    }, { global: true })
    const offAgent = ctx.on('agent/created', ({ agent }) => {
      noteWorkspaceCwd(agent && agent.session && agent.session.header && agent.session.header.cwd)
      restrictAgent(agent)
    }, { global: true })
    // 系统提示词瀑布流：在其它监听器改完之后，把当前 agent 完全看不到工具的 MCP
    // 服务器从官方 dsh-mcp-resources 的「MCP resource servers」列表里剔除，并清空
    // 它自己的 instructions 段（mcp:<server>）。这是「默认关 / 本工作区禁用 = 上下文
    // 里完全不出现」的一环：tools.restrict 只管工具，管不到这些提示词。
    const offAssemble = ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembly = await next()
      let learnedToolNames = false
      try {
        if (assembly && Array.isArray(assembly.sections)) {
          // PTC 根会渲染 tools:sdk 段（列当前步骤可见的绑定名）。只拿名字补候选目录，
          // 可见性仍由 getRegistration 判定；native 根没有这个段，不受影响。
          for (const section of assembly.sections) {
            if (section && section.name === 'tools:sdk' && typeof section.text === 'string') {
              const names = extractPtcSdkToolNames(section.text)
              for (const name of names) if (!seenToolDefinitions.has(name)) learnedToolNames = true
              if (names.length) rememberToolDefinitions(names.map((name) => ({ name, description: '' })))
            }
          }
        }
        const agent = context && (context.agent || context.scope)
        if (learnedToolNames && agent && typeof agent === 'object' && agent.session && agent.ctx && agent.ctx.tools) {
          // 新发现的工具名（通常是 preset 作用域里的插件工具）可能要套默认关 / 工作区禁用：
          // 等本次组装结束后再重算该 agent 的限制层，不在瀑布流里改注册表。
          queueMicrotask(() => { try { restrictAgent(agent) } catch (e) { log('重算工具作用域限制失败（已忽略）:', String((e && e.message) || e)) } })
        }
        if (!agent || typeof agent !== 'object' || !assembly || !Array.isArray(assembly.sections)) return assembly
        hideDisabledMcpPromptSections(assembly.sections, (name) => isMcpServerHiddenForAgent(agent, name))
      } catch (e) {
        log('过滤隐藏 MCP 服务器的提示词失败（已忽略）:', String((e && e.message) || e))
      }
      return assembly
    }, { prepend: true })
    return () => {
      offSession()
      offAgent()
      offAssemble()
      try { offReconnectCommand() } catch {}
      clearRestrictions()
      sessionInjections.clear()
      projectTools = []
      closeWatchers()
      stopHealthCheck()
      closeTunnels()
      // 释放插件自建的宿主机转发（尽力而为；进程被强杀时无法执行，可手动删）
      detach('释放宿主机转发', releaseForwarding())
      if (timer) clearTimeout(timer)
      detach('卸载清理', disposeAll())
    }
  })

  // ── 设置卡片数据路由（Client 设置卡片读写扫描源配置）──
  const sendJson = (res, obj, status = 200) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => { data += c })
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
  // ── 工作区工具门控：列出「当前工作区可管理的工具」并保存禁用集 ──
  // 面板（工作区右键 → MCP 工具）用这两个接口；纯逻辑在 describeWorkspaceTools 里，便于单测。
  // 数据源 = 全局工具集（所有 mcp__* 服务器，含系统侧挂载的）+ 该工作区活跃 agent 的
  // 可见集（补上内置工具与预设作用域里的工具）。
  // 某 agent 当前可见的工具定义：native 根直接列出；PTC 根下 getAll(agent) 只有 run_code，
  // 改为按候选目录逐个 getRegistration 探测（run_code / 被 restrict 挡掉的工具都不会出现）。
  const agentSchemasOf = (agent) => {
    const visible = visibleToolDefinitions(ctx.tools, agent, candidateToolNames())
    if (!visible.ok) return []
    rememberToolDefinitions(visible.definitions)
    return visible.definitions
  }
  const mergeSchemaList = (list) => {
    const out = []
    const seen = new Set()
    for (const schema of list || []) {
      if (!schema || typeof schema.name !== 'string' || seen.has(schema.name)) continue
      seen.add(schema.name)
      out.push(schema)
    }
    return out
  }
  // 所有活跃 agent 的可见工具（设置卡片的系统工具清单用）
  const allAgentSchemas = () => {
    let agents = []
    try { agents = ctx.agents.list() } catch {}
    return mergeSchemaList(agents.flatMap(agentSchemasOf))
  }
  // 设置卡片「默认关闭的系统工具」的数据源：非 `mcp__` 的工具（DSH 内置 / 其它插件）。
  // 再补上插件记住的、目前已被限制层挡掉的那些（否则关掉之后就没法在设置里取消）。
  const systemToolCatalog = () => {
    const out = new Map()
    const official = officialToolNames()
    for (const schema of allAgentSchemas()) {
      const name = schema && schema.name
      if (!isRealToolName(name) || serverOfTool(name)) continue
      if (official.has(name)) continue // DSH 自带工具不列出来（一律默认给）
      out.set(name, String(schema.description || ''))
    }
    for (const tool of knownSystemTools.values()) {
      if (!isRealToolName(tool.name) || out.has(tool.name) || official.has(tool.name)) continue
      out.set(tool.name, tool.description)
    }
    const off = new Set(store.defaultOffTools || [])
    return [...out.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, description]) => ({ name, description, defaultOff: off.has(name) }))
  }
  // 该工作区的工具集：优先本工作区的活跃 agent（预设可能不同，取并集）；一个都没有时
  // 退回任意活跃 agent——否则没开会话的工作区就列不出内置工具。
  const workspaceSchemasFor = (workspacePath) => {
    let agents = []
    try { agents = ctx.agents.list() } catch {}
    const cwdOf = (agent) => agent && agent.session && agent.session.header && agent.session.header.cwd
    const inside = agents.filter((agent) => {
      const cwd = cwdOf(agent)
      return typeof cwd === 'string' && cwd !== '' && cwdInWorkspace(cwd, workspacePath)
    })
    const pool = inside.length ? inside : agents
    return mergeSchemaList(pool.flatMap(agentSchemasOf))
  }
  const describeFor = (workspacePath) => {
    // 全局集（所有 mcp__* 工具）+ 该工作区 agent 的可见集（含内置 / 预设工具）
    // + 曾经见过、但已被限制层挡掉的系统工具（否则关掉之后面板里就勾不回来了）。
    const schemas = panelVisibleSchemas(mergeSchemaList([
      ...(toolCatalog() || []),
      ...workspaceSchemasFor(workspacePath),
      ...[...knownSystemTools.values()],
    ]))
    const entries = readWorkspaceTools()
    const key = workspaceKeyOf(workspacePath, workspaceRoots())
    const entry = entries.find((candidate) => candidate && pathKey(candidate.path) === key)
    const result = describeWorkspaceTools(
      schemas,
      currentServers,
      entries,
      defaultOffPolicy(),
      workspacePath,
      workspaceRoots(),
      (name) => fiberByName.has(name),
      officialServers(),
    )
    // 面板上直接显示「存到哪」，保存成功/失败都能一眼确认
    return {
      ...result,
      // 原始名单：客户端保存时据此推导新的 disabled / enabled（离线服务器的条目不会丢）
      stored: {
        disabled: entry ? [...entry.disabled] : [],
        enabled: entry ? [...entry.enabled] : [],
      },
      systemAvailable: result.system !== null,
      defaultOffServers: [...store.defaultOffServers],
      store: { path: storeFile() },
    }
  }
  // 会话级临时注入面板的数据源：该会话 agent 的 cwd 决定工作区，deny 减去注入集。
  const describeForSession = (sessionId) => {
    let agent = null
    try {
      agent = ctx.agents.list().find((candidate) => candidate && candidate.session && candidate.session.id === sessionId) || null
    } catch {}
    const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
    const schemas = mergeSchemaList([...(toolCatalog() || []), ...(agent ? agentSchemasOf(agent) : [])])
    const injected = sessionInjections.get(sessionId) || new Set()
    const deny = new Set(
      cwd === undefined || cwd === null
        ? []
        : [...denyListFor(projectTools, cwd), ...workspaceHiddenFor(cwd)],
    )
    const servers = describeSessionTools(currentServers, schemas, deny, injected, cwd, (name) => fiberByName.has(name))
    const key = cwd ? workspaceKeyOf(cwd, workspaceRoots()) : ''
    return {
      ok: true,
      session: { sessionId, cwd: cwd || null, live: agent !== null },
      servers,
      // 快捷卡片只属于创建它的工作区（别的项目的卡片不该出现在这个会话里）
      shortcuts: (store.shortcuts || []).filter((shortcut) => (shortcut.key || '') === key),
      lastArgs: store.lastArgs || {},
      totalHidden: servers.reduce((n, server) => n + server.tools.filter((tool) => !tool.injected).length, 0),
      totalInjected: servers.reduce((n, server) => n + server.tools.filter((tool) => tool.injected).length, 0),
    }
  }
  // 该会话当前被挡住的工具名（手动调用只允许这些：已经可见的不需要面板绕路）
  const hiddenToolsForSession = (sessionId) => {
    let agent = null
    try {
      agent = ctx.agents.list().find((candidate) => candidate && candidate.session && candidate.session.id === sessionId) || null
    } catch {}
    const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
    const deny = new Set(cwd ? [...denyListFor(projectTools, cwd), ...workspaceHiddenFor(cwd)] : [])
    const injected = sessionInjections.get(sessionId) || new Set()
    return new Set([...deny].filter((name) => !injected.has(name)))
  }
  // 把工具结果的 ContentBlock[] 拼成给模型看的文本
  const contentToText = (content) => {
    const parts = []
    for (const block of content || []) {
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block.type === 'image') parts.push(`[image${block.mediaType ? ' ' + block.mediaType : ''}]`)
      else if (block.type === 'file') parts.push(`[file${block.name ? ' ' + block.name : ''}]`)
      else parts.push(JSON.stringify(block))
    }
    return parts.join('\n')
  }
  // 手动调用一个 MCP 工具，**只返回预览**（不写会话）——由用户确认后再 commit。
  // 工具本身从不进入上下文：这正是「永远不可见、由我发起调用」那一档的用法。
  const invokeTool = async (sessionId, toolName, rawArgs, template, mode) => {
    if (!toolName.startsWith('mcp__')) return { ok: false, error: '只支持调用 MCP 工具（mcp__*）' }
    let session
    try { session = ctx.sessions.get(sessionId) } catch {}
    if (!session) return { ok: false, error: '会话不存在或已关闭' }
    if (!hiddenToolsForSession(sessionId).has(toolName)) {
      return { ok: false, error: '该工具当前在工作区可见，无需手动调用' }
    }
    let args = {}
    const text = String(rawArgs === undefined || rawArgs === null ? '' : rawArgs).trim()
    if (text !== '') {
      try {
        args = JSON.parse(text)
      } catch (e) {
        return { ok: false, error: '参数不是合法 JSON: ' + String((e && e.message) || e) }
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: '参数必须是 JSON 对象' }
      }
    }
    let outcome
    try {
      // 不带 agent：独立服务调用，绕开 per-agent 的 restrict——否则被挡的工具根本执行不了
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `mcp-panel-${Date.now().toString(36)}`, name: toolName, arguments: JSON.stringify(args) }],
        signal: AbortSignal.timeout(120000),
      })
      outcome = batch && Array.isArray(batch.results) && batch.results[0] ? batch.results[0].result : undefined
    } catch (e) {
      return { ok: false, error: '调用失败: ' + String((e && e.message) || e) }
    }
    if (!outcome) return { ok: false, error: '调用没有返回结果' }
    const [, serverName = '', ...rest] = toolName.split('__')
    const resultText = contentToText(outcome.content) || (outcome.isError ? '(无输出)' : '(空结果)')
    // 结果原文缓存：给「AI 生成输出模板」当样本（截断避免 store 膨胀）
    try {
      store.lastResults = { ...(store.lastResults || {}), [toolName]: resultText.slice(0, 200000) }
      persist()
    } catch {}
    const fallback = () => renderCallTemplate(callTemplate(), {
      server: serverName,
      tool: rest.join('__'),
      args: JSON.stringify(args, null, 2),
      result: resultText,
    })
    let rendered = fallback()
    let parsed = null
    try { parsed = JSON.parse(resultText) } catch {}
    const structured = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    const outputMode = ['auto', 'template', 'result'].includes(mode) ? mode : 'auto'
    // result 模式：只发结果原文（非 JSON 结果最实用，不带参数噪声）
    if (outputMode === 'result') {
      rendered = resultText
    } else if (typeof template === 'string' && template.trim() !== '') {
      // auto：非结构化结果直接发原文——模板只对 JSON 有意义
      if (outputMode === 'auto' && !structured) {
        rendered = resultText
      } else {
        const data = structured
          ? { ...parsed, server: serverName, tool: rest.join('__') }
          : { text: resultText, server: serverName, tool: rest.join('__') }
        try { rendered = renderTemplate(template, data) } catch { rendered = fallback() }
      }
    }
    // 预览 = 将要写进会话的原文，避免「看到的和发出去的不一样」
    // 顺手缓存这次参数：下次表单 / 快捷卡片默认回填上次的值
    try {
      store.lastArgs = { ...(store.lastArgs || {}), [toolName]: args }
      const keys = Object.keys(store.lastArgs)
      if (keys.length > 200) {
        store.lastArgs = Object.fromEntries(keys.slice(-200).map((name) => [name, store.lastArgs[name]]))
      }
      persist()
    } catch {}
    return { ok: true, isError: outcome.isError === true, preview: rendered, tool: toolName }
  }
  // 用户确认后，把预览文本作为一条 user 消息**交给 agent**（inbox next-turn + 唤醒驱动）。
  const commitText = (sessionId, text) => {
    const body = String(text ?? '')
    if (body.trim() === '') return { ok: false, error: '内容为空' }
    if (body.length > 200000) return { ok: false, error: '内容过长（上限 200000 字符）' }
    let agent = null
    try {
      agent = ctx.agents.list().find((candidate) => candidate && candidate.session && candidate.session.id === sessionId) || null
    } catch {}
    if (!agent) return { ok: false, error: '会话未激活（找不到 agent）：请先切到该会话再发送' }
    try {
      // 走 agent 的 followup：进 inbox(next-turn) 并唤醒驱动，等价于「用户发了一条消息」。
      // **不要**直接 session.append —— 那样会留一条不在队列、且没有 id 的假 user 消息，
      // DSH 恢复会话时会拒绝整条会话（这就是上一版「会话毁了」的根因）。
      if (typeof agent.followup === 'function') agent.followup(buildUserMessage(body))
      else if (agent.inbox && typeof agent.inbox.splice === 'function') {
        agent.inbox.splice('next-turn', Infinity, 0, [buildUserMessage(body)])
      } else {
        return { ok: false, error: '当前 DSH 版本不支持 inbox 注入' }
      }
    } catch (e) {
      return { ok: false, error: '结果写入会话失败: ' + String((e && e.message) || e) }
    }
    return { ok: true }
  }
  // webServer 只在带 Web UI 的组合里存在（acp / headless 没有）。用 ctx.inject 等它出现
  // 再注册路由；没有就什么都不注册，扫描与挂载 MCP 的部分照常工作。
  ctx.inject(['webServer'], (scope) => {
  scope.webServer.register({
    kind: 'prefix',
    path: '/mcp-compat',
    handler: async (req, res) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        if (url.pathname === '/mcp-compat/config' && req.method === 'GET') {
          const wslCfg = readWslCfg()
          sendJson(res, {
            scanners: readScanners(),
            all: ALL_FAMILIES,
            labels: FAMILY_LABELS,
            // 「默认关闭」：服务器（按工具集前缀推导，含系统侧挂载、本插件没挂的）
            // + 系统工具（非 mcp__ 的单个工具）
            servers: listServers(toolCatalog() || [], currentServers, defaultOffPolicy(), (name) => fiberByName.has(name), officialServers()),
            systemTools: systemToolCatalog(),
            defaultOffServers: [...store.defaultOffServers],
            defaultOffTools: [...store.defaultOffTools],
            wsl: {
              detected: isWsl(),
              hostIp: getWslHostIp() || undefined,
              mode: Array.from(wslMode.entries()).map(([name, m]) => `${name}:${m}`),
              active: Array.from(wslActive),
              compat: wslCfg.compat,
              autoForward: wslCfg.autoForward,
            },
          })
          return
        }
        if (url.pathname === '/mcp-compat/config' && req.method === 'POST') {
          const a = await readBody(req)
          const patch = {}
          if (Array.isArray(a.scanners)) {
            const next = a.scanners.filter((s) => ALL_FAMILIES.includes(String(s)))
            patch.scanners = next.length || a.scanners.length === 0 ? next : a.scanners
          }
          if (typeof a.wslCompat === 'boolean') patch.wslCompat = a.wslCompat
          if (typeof a.wslAutoForward === 'boolean') patch.wslAutoForward = a.wslAutoForward
          if (Array.isArray(a.defaultOffServers)) patch.defaultOffServers = a.defaultOffServers
          if (Array.isArray(a.defaultOffTools)) patch.defaultOffTools = a.defaultOffTools
          if (!Object.keys(patch).length) {
            sendJson(res, { ok: false, error: '缺少有效字段（scanners / wslCompat / wslAutoForward / defaultOffServers / defaultOffTools）' }, 400)
            return
          }
          try {
            updateStore(patch)
            log('配置 ->', JSON.stringify({ ...patch, scanners: patch.scanners || readScanners() }))
            // 「默认关闭」变化立即套到所有 agent 的限制层，不用重连、不用等下一轮 sync
            if (patch.defaultOffServers || patch.defaultOffTools) refreshRestrictions(currentServers)
            // 立即按新配置重建挂载（WSL 兼容开关变化会启用/关闭隧道与改写）
            void sync()
            sendJson(res, {
              ok: true,
              scanners: readScanners(),
              defaultOffServers: [...store.defaultOffServers],
              defaultOffTools: [...store.defaultOffTools],
              servers: listServers(toolCatalog() || [], currentServers, defaultOffPolicy(), (name) => fiberByName.has(name), officialServers()),
              systemTools: systemToolCatalog(),
              wsl: { compat: readWslCfg().compat, autoForward: readWslCfg().autoForward },
            })
          } catch (e) {
            log('配置保存失败:', String((e && e.message) || e))
            sendJson(res, { ok: false, error: '保存失败: ' + String((e && e.message) || e) }, 500)
          }
          return
        }
        if (url.pathname === '/mcp-compat/tools' && req.method === 'GET') {
          // 工作区面板：列出该工作区可管理的工具（MCP 服务器分组 + 系统工具组）及当前禁用状态
          const workspacePath = String(url.searchParams.get('workspacePath') || '').trim()
          if (!workspacePath) {
            sendJson(res, { ok: false, error: '缺少 workspacePath' }, 400)
            return
          }
          sendJson(res, describeFor(workspacePath))
          return
        }
        if (url.pathname === '/mcp-compat/tools' && req.method === 'POST') {
          // 工作区面板：保存该工作区的禁用工具集（立即同步到所有 agent 的限制层）
          try {
            const a = await readBody(req)
            const workspacePath = String(a.workspacePath || '').trim()
            if (!workspacePath) {
              sendJson(res, { ok: false, error: '缺少 workspacePath' }, 400)
              return
            }
            const key = workspaceKeyOf(workspacePath, workspaceRoots())
            // 两个名单都是「原始状态」，不再限定 mcp__*：
            //   disabled —— 本工作区显式关掉的工具（含 DSH 内置 / 其它插件的工具）
            //   enabled  —— 「默认关」服务器里被本工作区显式勾回来的工具
            const entries = readWorkspaceTools()
            const existing = entries.find((entry) => pathKey(entry.path) === key)
            const isToolName = (name) => typeof name === 'string' && name !== ''
            const disabled = Array.isArray(a.disabled)
              ? [...new Set(a.disabled.filter(isToolName))]
              : (existing ? existing.disabled : [])
            const enabled = Array.isArray(a.enabled)
              ? [...new Set(a.enabled.filter(isToolName))]
              : (existing ? existing.enabled : [])
            const list = entries.filter((entry) => pathKey(entry.path) !== key)
            // 空集合不落盘：恢复「全部启用」的工作区不在存储里留垃圾条目
            if (disabled.length || enabled.length) list.push({ path: key, disabled, enabled })
            await writeWorkspaceTools(list)
            // 同一份状态驱动可见集与执行拒绝，改完立即生效（无需重启/重连）
            refreshRestrictions(currentServers)
            log('工作区工具门控已更新:', key, `禁用 ${disabled.length} 个工具，默认关服务器勾回 ${enabled.length} 个`)
            logStore('save', key, `disabled=${disabled.length} enabled=${enabled.length}`)
            sendJson(res, describeFor(workspacePath))
          } catch (e) {
            logStore('save-failed', String((e && e.stack) || e))
            throw e
          }
          return
        }
        if (url.pathname === '/mcp-compat/panel' && req.method === 'GET') {
          // MCP 管理面板：列出该会话当前被挡住的工具（按服务器分组，带参数 schema）
          const sessionId = String(url.searchParams.get('sessionId') || '').trim()
          if (!sessionId) {
            sendJson(res, { ok: false, error: '缺少 sessionId' }, 400)
            return
          }
          sendJson(res, describeForSession(sessionId))
          return
        }
        if (url.pathname === '/mcp-compat/panel/inject' && req.method === 'POST') {
          // 临时注入：把选中的工具从该会话的 deny 里拿掉（纯内存，重启/会话结束即失效）
          const a = await readBody(req)
          const sessionId = String(a.sessionId || '').trim()
          if (!sessionId) {
            sendJson(res, { ok: false, error: '缺少 sessionId' }, 400)
            return
          }
          const tools = [...new Set(
            (Array.isArray(a.tools) ? a.tools : [])
              .filter((name) => typeof name === 'string' && name.startsWith('mcp__')),
          )]
          if (tools.length) sessionInjections.set(sessionId, new Set(tools))
          else sessionInjections.delete(sessionId)
          persistSessionInjections() // 重启后恢复，避免会话历史里的工具突然失效
          refreshRestrictions(currentServers)
          log('会话临时注入已更新:', sessionId, `注入 ${tools.length} 个工具`)
          sendJson(res, describeForSession(sessionId))
          return
        }
        if (url.pathname === '/mcp-compat/shortcuts' && req.method === 'POST') {
          // 快捷卡片：保存 / 删除（按工作区隔离，卡片只出现在创建它的工作区会话里）
          const a = await readBody(req)
          const sessionId = String(a.sessionId || '').trim()
          if (!sessionId) {
            sendJson(res, { ok: false, error: '缺少 sessionId' }, 400)
            return
          }
          let agent = null
          try {
            agent = ctx.agents.list().find((candidate) => candidate && candidate.session && candidate.session.id === sessionId) || null
          } catch {}
          const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
          const key = cwd ? workspaceKeyOf(cwd, workspaceRoots()) : ''
          const op = String(a.op || 'list')
          if (op === 'delete') {
            const id = String(a.id || '').trim()
            store.shortcuts = (store.shortcuts || []).filter((shortcut) => shortcut.id !== id)
            persist()
            sendJson(res, describeForSession(sessionId))
            return
          }
          if (op === 'save') {
            const input = a.shortcut && typeof a.shortcut === 'object' ? a.shortcut : {}
            const tool = String(input.tool || '').trim()
            const name = String(input.name || '').trim().slice(0, 80)
            if (!tool.startsWith('mcp__')) {
              sendJson(res, { ok: false, error: '只支持 MCP 工具（mcp__*）' }, 400)
              return
            }
            if (!name) {
              sendJson(res, { ok: false, error: '卡片名称不能为空' }, 400)
              return
            }
            const dynamic = (Array.isArray(input.dynamic) ? input.dynamic : [])
              .filter((param) => param && typeof param.name === 'string' && param.name !== '')
              .map((param) => {
                const type = ['number', 'string', 'boolean', 'enum', 'array', 'object'].includes(param.type) ? param.type : 'string'
                const numeric = type === 'number'
                return {
                  name: param.name,
                  type,
                  integer: numeric ? param.integer === true : undefined,
                  min: numeric && Number.isFinite(param.min) ? param.min : undefined,
                  max: numeric && Number.isFinite(param.max) ? param.max : undefined,
                  step: numeric && Number.isFinite(param.step) && param.step > 0 ? param.step : undefined,
                  options: type === 'enum' && Array.isArray(param.options) ? param.options.map((option) => String(option)) : undefined,
                  default: param.default === undefined || param.default === null ? undefined : String(param.default),
                }
              })
            const fixed = input.fixed && typeof input.fixed === 'object' && !Array.isArray(input.fixed) ? input.fixed : {}
            // 无参数的工具也允许建卡（直接执行即可，不强制固定/动态参数）
            const id = String(input.id || '').trim() || `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
            const next = {
              id,
              key,
              name,
              tool,
              fixed,
              dynamic,
              template: typeof input.template === 'string' ? input.template.slice(0, 20000) : '',
              // 输出方式：auto = JSON 走模板、非 JSON 只发结果；template = 总是模板；result = 只发结果
              mode: ['auto', 'template', 'result'].includes(input.mode) ? input.mode : 'auto',
            }
            // 同 id 覆盖；同工作区同名视为更新，避免卡片重复堆叠
            store.shortcuts = [
              ...(store.shortcuts || []).filter((shortcut) => shortcut.id !== id && !(shortcut.key === key && shortcut.name === name)),
              next,
            ].slice(-100)
            persist()
            log('快捷卡片已保存:', name, '->', tool)
            sendJson(res, describeForSession(sessionId))
            return
          }
          sendJson(res, describeForSession(sessionId))
          return
        }
        if (url.pathname === '/mcp-compat/panel/template' && req.method === 'POST') {
          // 「AI 生成输出模板」：拿该工具最近一次结果当样本，让当前会话的模型写一个
          // Mustache 模板（模板会含循环 / 条件 / 深层字段，手写太痛）。
          const a = await readBody(req)
          const sessionId = String(a.sessionId || '').trim()
          const toolName = String(a.tool || '').trim()
          if (!sessionId || !toolName) {
            sendJson(res, { ok: false, error: '缺少 sessionId / tool' }, 400)
            return
          }
          const sample = String(a.sample || (store.lastResults && store.lastResults[toolName]) || '')
          if (sample.trim() === '') {
            sendJson(res, { ok: false, error: '还没有该工具的调用结果：先「执行」一次，让结果落库再生成模板' }, 400)
            return
          }
          let agent = null
          try {
            agent = ctx.agents.list().find((candidate) => candidate && candidate.session && candidate.session.id === sessionId) || null
          } catch {}
          let selection = null
          try {
            selection = agent && typeof agent.modelSelection === 'function' ? agent.modelSelection() : null
          } catch {}
          const provider = selection && selection.provider
          const model = selection && selection.model
          if (!provider || !model) {
            sendJson(res, { ok: false, error: '拿不到当前会话的模型路由（agent 未激活？）' }, 400)
            return
          }
          const system = [
            '你是一个 Mustache 模板生成器。',
            '输入是一个 MCP 工具最近一次调用的 JSON 结果，请输出一个**只含模板本身**的中文 Mustache 模板（不要解释、不要代码围栏）。',
            '语法约束（必须严格遵守，只支持这些）：',
            '- 变量：{{path.to.field}}（点号取深层字段；数组用 {{#each path}}…{{/each}}）',
            '- 循环：{{#each items}} … {{/each}}，循环内用 {{.}} 表示当前项，{{@index}} 表示下标（从 0 开始）',
            '- 条件：{{#if field}} … {{else}} … {{/if}}；取反：{{^if field}} … {{/if}}',
            '- 注释：{{! … }}',
            '- 不要使用 <script>、不要输出 HTML 标签、不要 eval 类表达式',
            '输出要求：面向人阅读的紧凑文本；保留关键字段（id、标题、状态、时间、负责人等），省略冗长的代码/描述字段；',
            '列表用 「- 」开头，字段之间用换行分隔；空数组/空值要有可读的兜底（例如「（无）」）。',
          ].join('\n')
          const prompt = `工具名：${toolName}\n\n最近一次调用结果（JSON 文本）：\n\n\`\`\`json\n${sample.slice(0, 30000)}\n\`\`\`\n\n请输出 Mustache 模板。`
          let text = ''
          try {
            const stream = ctx.llm.stream({
              provider,
              model,
              system,
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
              maxTokens: 4000,
              purpose: 'mcp-template',
            })
            for await (const chunk of stream) {
              if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
              if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
                sendJson(res, { ok: false, error: '模型生成失败: ' + String((chunk.reason.error && chunk.reason.error.message) || chunk.reason.error) }, 502)
                return
              }
            }
          } catch (e) {
            sendJson(res, { ok: false, error: '生成失败: ' + String((e && e.message) || e) }, 500)
            return
          }
          const fenced = text.match(/```(?:handlebars|mustache|hbs|text)?\s*([\s\S]*?)```/i)
          const template = String(fenced ? fenced[1] : text).trim()
          if (template === '') {
            sendJson(res, { ok: false, error: '模型没有返回模板' }, 502)
            return
          }
          log('已生成输出模板:', toolName, `${template.length} 字符`)
          sendJson(res, { ok: true, template })
          return
        }
        if (url.pathname === '/mcp-compat/panel/call' && req.method === 'POST') {
          // 手动调用：执行该工具，把结果按模板作为一条 user 消息写进当前会话
          const a = await readBody(req)
          const sessionId = String(a.sessionId || '').trim()
          const name = String(a.name || '').trim()
          if (!sessionId || !name) {
            sendJson(res, { ok: false, error: '缺少 sessionId / name' }, 400)
            return
          }
          sendJson(res, await invokeTool(sessionId, name, a.args, a.template, a.mode))
          return
        }
        if (url.pathname === '/mcp-compat/panel/commit' && req.method === 'POST') {
          // 用户确认后：把预览文本作为一条 user 消息写进当前会话（不再触发模型，下一步才可见）
          const a = await readBody(req)
          const sessionId = String(a.sessionId || '').trim()
          if (!sessionId) {
            sendJson(res, { ok: false, error: '缺少 sessionId' }, 400)
            return
          }
          sendJson(res, commitText(sessionId, a.text))
          return
        }
        if (url.pathname === '/mcp-compat/debug' && req.method === 'GET') {
          // 隔离自查：每个会话实际能看到的 mcp__* 工具 / 当前 deny / 已挂载服务器。
          // 排查「别的项目的工具串进来」时直接看这里，不用猜。
          let agents = []
          try { agents = ctx.agents.list() } catch {}
          const info = agents.map((agent) => {
            const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
            // PTC 根下 getAll(agent) 只有 run_code：用与根无关的可见性探测列真实 mcp__* 工具。
            const visible = visibleToolDefinitions(ctx.tools, agent, candidateToolNames())
            const scoped = visible.ok
              ? visible.definitions.map((definition) => definition && definition.name).filter((name) => typeof name === 'string')
              : []
            const restriction = restrictionsByAgent.get(agent)
            return {
              sessionId: agent && agent.session && agent.session.id,
              cwd: cwd || null,
              root: visible.ptc ? 'ptc' : 'native',
              toolsAvailable: visible.ok,
              mcpTools: scoped.filter((name) => name.startsWith('mcp__')),
              deny: restriction ? restriction.key.split('\0').filter(Boolean) : [],
            }
          })
          sendJson(res, {
            projectTools: projectTools.map((tool) => ({ name: tool.name, workspaceRoot: tool.workspaceRoot })),
            mounted: currentServers.map((server) => ({ name: server.name, workspaceRoot: server.workspaceRoot || null })),
            agents: info,
          })
          return
        }
        if (url.pathname === '/mcp-compat/wsl-forward' && req.method === 'POST') {
          // 手动按钮：对当前全部已配置的 loopback 服务器端口立即配置宿主机转发
          const results = await ensureForwardForServers(currentServers.map((s) => s.name))
          sendJson(res, { ok: true, results })
          return
        }
        if (url.pathname === '/mcp-compat/wsl-release' && req.method === 'POST') {
          // 手动按钮：释放插件自建的宿主机转发（portproxy + 防火墙，一次 UAC）
          const rel = await releaseForwarding()
          sendJson(res, { ok: rel.ok, released: rel.released, remaining: rel.remaining, error: rel.error })
          return
        }
        sendJson(res, { ok: false, error: 'not-found' }, 404)
      } catch (e) {
        log('config 路由异常:', String((e && e.message) || e))
        sendJson(res, { ok: false, error: String((e && e.message) || e) }, 500)
      }
    },
    })
  })
}
