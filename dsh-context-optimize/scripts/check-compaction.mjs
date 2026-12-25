#!/usr/bin/env node
// dsh-context-optimize 的「官方基本压缩契约」哨兵。
//
// 背景：0.4.0-alpha.1 的 BasicCompactionEngine 会严格拒绝未知配置键。
// 单元测试使用 FakeBase，没法发现多传了 compactionRetries 这类回归；本脚本
// 在 Electron 运行时里导入**当前安装的官方类**，用插件真实传给它的配置
// 实例化一次，并核对 retainTail 语义仍然生效。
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
  const ctx = new cordis.Context()
  ctx.logger = { info() {}, warn() {}, error() {} }
  // 构造函数在 auto:true 时会注册监听并异步登记 answeredRoute；提供最小桩即可。
  ctx.sessionProjections = { register: async () => ({ stateOf: () => null }) }
  const engine = new BasicCompactionEngine(ctx, config)
  const resolved = engine.config
  const problems = []
  for (const key of ['thresholdRatio', 'retainTail', 'retainRatio', 'headroomTokens', 'auto']) {
    if (resolved[key] !== config[key]) problems.push(`${key} 未被官方按原值接受：期望 ${String(config[key])}，实际 ${String(resolved[key])}`)
  }
  if (config.retainTail !== true) problems.push('retainTail 必须为 true，否则 retainRatio 在 0.4 中不生效')
  if (problems.length > 0) {
    console.log(`FAIL  ${label}`)
    for (const problem of problems) console.log(`  - ${problem}`)
    process.exit(1)
  }
  console.log(`PASS  ${label}`)
  console.log(`  官方 BasicCompactionEngine 接受插件配置：thresholdRatio=${resolved.thresholdRatio} retainTail=${resolved.retainTail} retainRatio=${resolved.retainRatio} headroomTokens=${resolved.headroomTokens}`)
  process.exit(0)
} catch (error) {
  console.log(`FAIL  ${label}`)
  console.log(`  官方 BasicCompactionEngine 拒绝或无法加载插件配置：${String(error?.message ?? error)}`)
  process.exit(1)
}
