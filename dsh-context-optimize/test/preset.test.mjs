/**
 * `cordis.patch.yml` 的结构自检（不需要 DSH 安装，`npm test` 就能跑）。
 *
 * 为什么要有这一份：
 *   preset 里逐行列出官方 `ptc`（智能体）的插件，任何一行写错都会让「上下文优化」
 *   模式**静默消失**（宿主侧 plugin_manager 仍报 active）。这里锁的是不需要
 *   安装也能查的那部分：行 id 唯一、两条自己的行在、压缩后端顶替了官方的
 *   compaction-basic、以及那次真实事故（dsh-tool-office 改名）。
 *
 * 「插件名能不能解析」需要读 app.asar，交给 `npm run check:preset`
 * （scripts/check-preset.mjs，会自己用 Electron 重新拉起）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PATCH = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')

/** `- id: X` 换行跟 `name: Y`（可选再跟 `disabled:`）的极简扫描。 */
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

const rows = scanRows(PATCH)
const ids = rows.map((row) => row.id)

test('preset 至少声明了 Host 行与 preset 行', () => {
  assert.ok(ids.includes('context-optimize-host'), '缺少 Host 行 context-optimize-host')
  assert.ok(ids.includes('preset-context-optimize'), '缺少 preset 行 preset-context-optimize')
})

test('preset 行 id 唯一（重复 id 会让组合报错）', () => {
  const seen = new Set()
  const duplicates = []
  for (const id of ids) {
    if (seen.has(id)) duplicates.push(id)
    seen.add(id)
  }
  assert.deepEqual(duplicates, [], `重复的行 id：${duplicates.join(', ')}`)
})

test('压缩后端顶替官方 compaction-basic，且只顶替这一处', () => {
  assert.ok(ids.includes('context-optimize-compaction'), '缺少卡片折叠压缩后端 context-optimize-compaction')
  assert.ok(!ids.includes('compaction-basic'), '不应再挂官方 compaction-basic（会被两个后端同时接管）')
})

test('继承官方 ptc：tool-registry-ptc 在、tool-registry-native 不在', () => {
  const names = new Map(rows.map((row) => [row.id, row.name]))
  assert.equal(names.get('tool-registry-ptc'), '@deepseek-ai/dsh-tool-registry-ptc')
  assert.equal(names.has('tool-registry-native'), false, 'ptc 基座不应再挂 native 工具根')
})

test('PTC 的电脑操作入口：tool-cua 用 exposedTool: cua（不是 cua_run_code）', () => {
  const cua = rows.find((row) => row.id === 'tool-cua')
  assert.ok(cua, '缺少 tool-cua 行')
  assert.equal(cua.name, '@deepseek-ai/dsh-tool-cua')
  assert.equal(cua.exposedTool, 'cua')
})

test('profileContext 条件行在静态 preset 中启用', () => {
  const byId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(byId.get('tool-plugin-manager')?.disabled, false)
  assert.equal(byId.get('tool-plugin-market')?.disabled, false)
})

test('fold-mode 提示词按 PTC（run_code + tools.* + inspect）编写', () => {
  const prompt = readFileSync(join(ROOT, 'prompts', 'fold-mode.md'), 'utf8')
  assert.match(prompt, /run_code/)
  assert.match(prompt, /tools\.fold_context\(\{\}\)/)
  assert.match(prompt, /tools\.ask_folded\(/)
  assert.match(prompt, /tools\.expand_folded\(/)
  assert.match(prompt, /inspect\(/)
})

test('工具清单跟上官方改名：tool-document 在、tool-office 不在', () => {
  // DSH 0.2.3-alpha.2 把 dsh-tool-office 改名为 dsh-tool-document；写回旧名字
  // 会让 preset 组合失败、整个模式消失（0.6.0 及之前的真实事故）。
  const names = new Map(rows.map((row) => [row.id, row.name]))
  assert.equal(names.get('tool-document'), '@deepseek-ai/dsh-tool-document')
  assert.equal(names.has('tool-office'), false, 'preset 仍在引用已删除的 @deepseek-ai/dsh-tool-office')
})

test('每个插件名都写全（@deepseek-ai/* 或本插件自己的子路径）', () => {
  for (const row of rows) {
    if (row.name === 'cordis:group') continue
    assert.ok(
      row.name.startsWith('@deepseek-ai/') || row.name === 'dsh-context-optimize' || row.name.startsWith('dsh-context-optimize/'),
      `行 "${row.id}" 的 name 不是合法包名：${row.name}`,
    )
  }
})
