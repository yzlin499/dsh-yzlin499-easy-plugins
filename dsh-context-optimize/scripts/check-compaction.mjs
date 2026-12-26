#!/usr/bin/env node
// dsh-context-optimize 的「官方基本压缩契约」哨兵。
//
// 背景：0.4.0-alpha.1 的 BasicCompactionEngine 会严格拒绝未知配置键；
// 0.4.0-alpha.2 又把压力阈值公式改成 floor(min(W × thresholdRatio, W − headroomTokens))
// （不再扣请求输出上限），并在没有 summarizationProvider 时要求触发阈值之上留够
// minSummaryTokens 的摘要输出空间。单元测试使用 FakeBase，发现不了这类官方契约漂移；
// 本脚本在 Electron 运行时里导入**当前安装的官方类**，用插件真实传给它的配置：
//   1. 实例化一次并核对 accepted 配置键 / retainTail 语义；
//   2. 在典型窗口上探测压力路径，验证阈值等于 min(W × thresholdRatio, W − headroomTokens)；
//   3. 阈值刚越过时抛出的是压缩路径自身的错误（假 session 缺 surface），而不是
//      「摘要输出空间不足」这类 TargetPressureConfigError —— 即新校验实际通过。
//
// 用法：node scripts/check-compaction.mjs [--dsh-install <DSH_INSTALL_DIR>]
// 退出码：0 = 通过；1 = 失败；2 = 缺少运行环境。

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')

function relaunchUnderElectron() {
  const electron = process.env.DSH_NODE_EXECUTABLE
  if (typeof electron !== 'string' || electron.length === 0 || !existsSync(electron)) return false
  const result = spawnSync(electron, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  process.exit(result.status ?? 1)
}

if (process.versions.electron === undefined || process.versions.electron === null) {
  if (!relaunchUnderElectron()) {
    console.log('SKIP  没有 Electron 运行时（DSH_NODE_EXECUTABLE 未设置），无法读取 app.asar。')
    process.exit(2)
  }
}

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dsh-install') out.install = argv[++index]
    else if (arg.startsWith('--dsh-install=')) out.install = arg.slice('--dsh-install='.length)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

function resolveInstallDir() {
  const explicit = args.install ?? process.env.DSH_INSTALL_DIR
  if (typeof explicit === 'string' && explicit.length > 0) return resolve(explicit)
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.length > 0) {
    return join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh',
      'node_modules', '@deepseek-ai', 'dsh')
  }
  return null
}

const installDir = resolveInstallDir()
if (installDir === null) {
  console.log('SKIP  找不到 DSH 安装目录（没有 DSH_INSTALL_DIR，也没有 LOCALAPPDATA）。')
  process.exit(2)
}

const nodeModulesRoot = resolve(installDir, '..', '..')
const officialRoot = join(nodeModulesRoot, '@deepseek-ai')

function versionLabel() {
  try {
    return String(JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8')).version ?? '?')
  } catch {
    return '?'
  }
}

const label = `[dsh-context-optimize] compaction 契约（DSH ${versionLabel()}）`

try {
  const [{ BasicCompactionEngine }, cordis, plugin] = await Promise.all([
    import(pathToFileURL(join(officialRoot, 'dsh-compaction-basic', 'lib', 'index.js')).href),
    import(pathToFileURL(join(officialRoot, 'cordis', 'lib', 'index.js')).href),
    import(pathToFileURL(join(PACKAGE_ROOT, 'compaction.js')).href),
  ])
  if (typeof BasicCompactionEngine !== 'function') {
    throw new Error('官方 @deepseek-ai/dsh-compaction-basic 未导出 BasicCompactionEngine')
  }
  if (typeof cordis.Context !== 'function') {
    throw new Error('官方 @deepseek-ai/cordis 未导出 Context')
  }
  const config = plugin.buildBaseConfig(plugin.DEFAULTS)
  const makeContext = () => {
    const ctx = new cordis.Context()
    ctx.logger = { info() {}, warn() {}, error() {} }
    // 构造函数在 auto:true 时会注册监听并异步登记 answeredRoute；提供最小桩即可。
    ctx.sessionProjections = { register: async () => ({ stateOf: () => null }) }
    return ctx
  }
  const engine = new BasicCompactionEngine(makeContext(), config)
  const resolved = engine.config
  const problems = []
  for (const key of ['thresholdRatio', 'retainTail', 'retainRatio', 'headroomTokens', 'auto']) {
    if (resolved[key] !== config[key]) problems.push(`${key} 未被官方按原值接受：期望 ${String(config[key])}，实际 ${String(resolved[key])}`)
  }
  if (config.retainTail !== true) problems.push('retainTail 必须为 true，否则 retainRatio 在 0.4 中不生效')
  if (!(Number.isFinite(resolved.maxTokens) && resolved.maxTokens > 0)) problems.push('官方解析出的 maxTokens 非正')
  if (!(Number.isFinite(resolved.minSummaryTokens) && resolved.minSummaryTokens > 0 && resolved.minSummaryTokens <= resolved.maxTokens)) {
    problems.push(`官方 minSummaryTokens (${String(resolved.minSummaryTokens)}) 超过 maxTokens (${String(resolved.maxTokens)})`)
  }

  const isConfigError = (error) => {
    const message = String(error?.message ?? error)
    return error?.constructor?.name === 'TargetPressureConfigError'
      || message.includes('BasicCompactionConfig')
      || message.includes('compaction-basic:')
  }
  const probePressure = async ({ contextWindow, outputCap, totalTokens }) => {
    const ctx = makeContext()
    ctx.tokenMeter = { measure: () => ({ totalTokens }) }
    ctx.llm = { resolveModelInfo: async () => ({ context: { contextWindow }, defaultMaxTokens: outputCap }) }
    const probeEngine = new BasicCompactionEngine(ctx, config)
    if (typeof probeEngine.compactStepPressure !== 'function') {
      return { kind: 'unsupported', error: new Error('官方引擎不再暴露 compactStepPressure，无法探测压力阈值') }
    }
    const header = { config: { provider: 'sentinel', model: 'probe', maxTokens: outputCap } }
    const agent = {
      session: { id: 'sentinel', seq: 0, eventAt: () => undefined, requestHeader: () => header },
    }
    try {
      const value = await probeEngine.compactStepPressure(agent, header, new AbortController().signal)
      return value === null ? { kind: 'below' } : { kind: 'reached', value }
    } catch (error) {
      return { kind: 'threw', error }
    }
  }

  // 典型路由窗口：默认 DeepSeek / pi-ai 1M 窗口（256K / 384K 输出上限）、
  // 128K 窗口（64K 输出上限）与 headroomTokens 决定阈值的较小窗口。
  const probes = [
    { contextWindow: 1_048_576, outputCap: 256_000 },
    { contextWindow: 1_048_576, outputCap: 384_000 },
    { contextWindow: 131_072, outputCap: 65_536 },
    { contextWindow: 80_000, outputCap: 16_000 },
  ]
  const report = []
  for (const probe of probes) {
    const expected = Math.floor(Math.min(
      probe.contextWindow * resolved.thresholdRatio,
      probe.contextWindow - resolved.headroomTokens,
    ))
    const below = await probePressure({ ...probe, totalTokens: expected - 1 })
    if (below.kind !== 'below') {
      problems.push(`W=${probe.contextWindow}/O=${probe.outputCap}：阈值 ${expected - 1} 应低于压力阈值却进入压缩路径（${below.kind}${below.error ? ': ' + String(below.error?.message ?? below.error) : ''}）`)
    }
    const at = await probePressure({ ...probe, totalTokens: expected })
    if (at.kind === 'below') {
      problems.push(`W=${probe.contextWindow}/O=${probe.outputCap}：阈值 ${expected} 仍返回 null，压力公式已偏离 min(W × thresholdRatio, W − headroomTokens)`)
    } else if (at.kind === 'unsupported') {
      problems.push(`W=${probe.contextWindow}/O=${probe.outputCap}：${String(at.error?.message ?? at.error)}`)
    } else if (at.kind === 'threw' && isConfigError(at.error)) {
      problems.push(`W=${probe.contextWindow}/O=${probe.outputCap}：阈值 ${expected} 处官方报配置错误：${String(at.error?.message ?? at.error)}`)
    }
    report.push(`W=${probe.contextWindow} O=${probe.outputCap} → threshold=${expected} (below → ${below.kind}, at → ${at.kind})`)
  }
  if (problems.length > 0) {
    console.log(`FAIL  ${label}`)
    for (const problem of problems) console.log(`  - ${problem}`)
    process.exit(1)
  }
  console.log(`PASS  ${label}`)
  console.log(`  官方 BasicCompactionEngine 接受插件配置：thresholdRatio=${resolved.thresholdRatio} retainTail=${resolved.retainTail} retainRatio=${resolved.retainRatio} headroomTokens=${resolved.headroomTokens} maxTokens=${resolved.maxTokens} minSummaryTokens=${resolved.minSummaryTokens}`)
  for (const line of report) console.log(`  ${line}`)
  process.exit(0)
} catch (error) {
  console.log(`FAIL  ${label}`)
  console.log(`  官方 BasicCompactionEngine 契约核对失败：${String(error?.message ?? error)}`)
  process.exit(1)
}
