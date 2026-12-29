#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════
// dsh-context-optimize 的「preset 哨兵」——面向 DSH 版本升级
//
// 为什么需要它：
//   本插件的 `cordis.patch.yml` 声明了一个 agent preset，里面**逐行列出**官方
//   官方 `ptc`（智能体）preset 的插件。DSH 把某个包改名 / 删除后，这一行就成了死引用，
//   而失败方式极其安静：
//     · preset 组合直接失败 →「上下文优化」从模式选择器里彻底消失；
//     · 宿主侧 `plugin_manager` 仍报 `context-optimize-host` /
//       `preset-context-optimize` 两行 `fiberPhase: active`；
//     · `dsh --dump-config` 也照样把旧包名原样打出来。
//   0.6.0 及之前就踩过一次：DSH 0.2.3-alpha.2 把 `@deepseek-ai/dsh-tool-office`
//   改名为 `@deepseek-ai/dsh-tool-document`，preset 里还是旧名字，整个模式消失。
//
// 它检查四件事：
//   1. preset 里每个插件 `name` 都能在**当前安装**里找到包目录；
//   2. 官方 `ptc.patch.yml` 的行 id 一个都不少（没有落后于 ptc）；
//   3. 没有 ptc 之外、又没写进 ALLOWED_ONLY_HERE 的多余行；
//   4. 官方 ptc 里配置不动但语义关键的字段（tool-cua.exposedTool）已对齐。
//
// 用法：
//   node scripts/check-preset.mjs
//   node scripts/check-preset.mjs --dsh-install "C:\...\resources\app.asar\dsh"
//
// 注意：DSH Desktop 装在 `app.asar` 里，**普通 node 读不了 asar**。所以本脚本
// 在没有 Electron 运行时的情况下会自己用 `DSH_NODE_EXECUTABLE`（Electron）以
// `ELECTRON_RUN_AS_NODE=1` 重新拉起自己。
// ═══════════════════════════════════════════════════════════════════════════

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const PATCH_FILE = join(PACKAGE_ROOT, 'cordis.patch.yml')

/** 官方 ptc 之外、本 preset 允许存在的行（自己的 Host 行 + 压缩后端替换）。 */
const ALLOWED_ONLY_HERE = new Set(['context-optimize-host', 'context-optimize-compaction'])

/**
 * 本 preset **故意替换**掉的官方行：ptc 的 id → 本 preset 的 id。
 * 这是本插件唯一的结构性差异（压缩后端换成卡片折叠）。
 */
const REPLACED_ROWS = new Map([['compaction-basic', 'context-optimize-compaction']])

/** 本 preset 自己的行（名字不是 @deepseek-ai/* 的官方包，跳过解析）。 */
const SELF_PACKAGE = 'dsh-context-optimize'

// ── 0. 没跑在 Electron 里就先把自己拉起来（asar 只有 Electron 的 fs 读得到）──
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
    console.log('      请用 DSH 安装目录里的 Electron 运行本脚本，')
    console.log('      或把 DSH_NODE_EXECUTABLE 指向 "…/DeepSeek Harness.exe"。')
    process.exit(2)
  }
}

// ── 1. 找 DSH 安装目录 ────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dsh-install') out.install = argv[++index]
    else if (arg.startsWith('--dsh-install=')) out.install = arg.slice('--dsh-install='.length)
    else if (arg === '--help' || arg === '-h') out.help = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help === true) {
  console.log('用法: node scripts/check-preset.mjs [--dsh-install <DSH_INSTALL_DIR>]')
  process.exit(0)
}

/** `@deepseek-ai/dsh` 包目录（DSH_INSTALL_DIR）。 */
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

/** `…/node_modules`：包名相对这里解析。 */
const nodeModulesRoot = resolve(installDir, '..', '..')
const PTC_PRESET = join('@deepseek-ai', 'dsh-web-app', 'presets', 'ptc.patch.yml')

const readIfPresent = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

// ── 2. 极简 YAML 行扫描：只取 `- id:` 后面紧跟的 `name:` / `disabled:` ────
/**
 * 把一份 patch YAML 摊平成 `{ id, name, disabled }` 列表。
 * 只认 entry-list 的形态 `- id: <row>` 换行后跟 `name:`（可再跟 `disabled:`）。
 * 缩进不参与判断：preset 的 `plugins` 是嵌套数组，但每一行条目都是这个形状，
 * 按行顺序配对比引入 YAML 依赖更不容易坏。
 * @param {string} text patch 文件内容
 * @returns {{id: string, name: string, disabled: boolean}[]}
 */
function scanRows(text) {
  const rows = []
  let pendingId = null
  let lastRow = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/u, '').trimEnd()
    if (line.trim().length === 0) continue

    const idMatch = /^\s*-\s+id:\s*(.+)$/u.exec(line)
    if (idMatch !== null) {
      pendingId = unquote(idMatch[1])
      continue
    }
    const nameMatch = /^\s*name:\s*(.+)$/u.exec(line)
    if (nameMatch !== null && pendingId !== null) {
      rows.push({ id: pendingId, name: unquote(nameMatch[1]), disabled: false, exposedTool: null })
      lastRow = rows[rows.length - 1]
      pendingId = null
      continue
    }
    const disabledMatch = /^\s*disabled:\s*(.+)$/u.exec(line)
    if (disabledMatch !== null && rows.length > 0) {
      rows[rows.length - 1].disabled = /^true$/iu.test(unquote(disabledMatch[1]))
    }
    const exposedMatch = /^\s*exposedTool:\s*(.+)$/u.exec(line)
    if (exposedMatch !== null && lastRow !== null) lastRow.exposedTool = unquote(exposedMatch[1])
  }
  return rows
}

function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return trimmed.slice(1, -1)
  }
  return trimmed
}

/** 包名（可带子路径）在安装目录里是否有目录；返回 null 表示解析到了。 */
function missingReason(name) {
  const segments = name.split('/')
  const packageName = name.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
  const dir = join(nodeModulesRoot, ...packageName.split('/'))
  if (!existsSync(join(dir, 'package.json'))) return `未找到包 ${packageName}（${dir}）`
  return null
}

// ── 3. 跑检查 ────────────────────────────────────────────────────────────
const patchText = readIfPresent(PATCH_FILE)
if (patchText === null) {
  console.log(`FAIL  读不到 ${PATCH_FILE}`)
  process.exit(1)
}

const ptcPath = join(nodeModulesRoot, PTC_PRESET)
const ptcText = readIfPresent(ptcPath)
const rows = scanRows(patchText)
const ptcRows = ptcText === null ? [] : scanRows(ptcText)
const problems = []

// 3a. 每个插件名都要能解析（本插件自己的行除外）
for (const row of rows) {
  if (row.name === 'cordis:group') continue
  if (row.name === SELF_PACKAGE || row.name.startsWith(`${SELF_PACKAGE}/`)) continue
  const reason = missingReason(row.name)
  if (reason !== null) problems.push(`preset 行 "${row.id}" 引用的包不存在：${row.name} —— ${reason}`)
}

if (ptcText === null) {
  problems.push(`读不到官方 ptc preset：${ptcPath}`)
} else {
  // 3b. 官方 ptc 的行 id 一个都不能少（故意替换掉的行算「在」）
  const here = new Set(rows.map((row) => row.id))
  for (const row of ptcRows) {
    if (row.id === 'preset-ptc') continue
    if (REPLACED_ROWS.has(row.id)) {
      const replacement = REPLACED_ROWS.get(row.id)
      if (!here.has(replacement)) problems.push(`替换行缺失：ptc 的 "${row.id}" 应由 "${replacement}" 顶替，但后者不在 preset 里`)
      continue
    }
    if (!here.has(row.id)) problems.push(`落后于 ptc：缺少行 "${row.id}"（${row.name}）`)
  }
  // 3c. 不能出现 ptc 里没有、也没注明的行
  const official = new Set(ptcRows.map((row) => row.id))
  const replacements = new Set(REPLACED_ROWS.values())
  for (const row of rows) {
    if (official.has(row.id) || ALLOWED_ONLY_HERE.has(row.id) || replacements.has(row.id)) continue
    if (row.id === 'preset-context-optimize') continue
    problems.push(`preset 有 ptc 之外的行 "${row.id}"（${row.name}）；确属故意请加进 ALLOWED_ONLY_HERE`)
  }
  // 3d. 配置级同步：ptc 的 tool-cua 用 exposedTool: cua（run_code 里调用 tools.cua），
  // 绝不能沿用传统模式的 cua_run_code；静态 preset 也不能把 profileContext 条件行
  // 永久关掉（Web/Desktop 官方 ptc 会启用它们）。
  const hereById = new Map(rows.map((row) => [row.id, row]))
  const officialCua = ptcRows.find((row) => row.id === 'tool-cua')
  const hereCua = hereById.get('tool-cua')
  if (officialCua?.exposedTool !== null && officialCua?.exposedTool !== undefined) {
    if (hereCua?.exposedTool !== officialCua.exposedTool) {
      problems.push(`tool-cua 配置落后于 ptc：exposedTool 应为 ${officialCua.exposedTool}，实际是 ${hereCua?.exposedTool ?? '(缺失)'}`)
    }
  }
  for (const id of ['tool-plugin-manager', 'tool-plugin-market']) {
    if (hereById.get(id)?.disabled === true) {
      problems.push(`"${id}" 不应固定 disabled: true：官方 ptc 按 profileContext 条件启用`)
    }
  }
}

// ── 4. 报告 ──────────────────────────────────────────────────────────────
console.log(`[dsh-context-optimize] preset 对照（DSH ${versionLabel()}）`)
console.log(`  preset 行数 ${rows.length} / ptc 行数 ${ptcRows.length}`)

if (problems.length === 0) {
  console.log('PASS  preset 可组合：插件名全部可解析，行 id 与 tool-cua 配置均未落后于 ptc。')
  process.exit(0)
}
for (const problem of problems) console.log(`FAIL  ${problem}`)
process.exit(1)

function versionLabel() {
  const manifest = readIfPresent(join(installDir, 'package.json'))
  if (manifest === null) return '?'
  try {
    return String(JSON.parse(manifest).version ?? '?')
  } catch {
    return '?'
  }
}
