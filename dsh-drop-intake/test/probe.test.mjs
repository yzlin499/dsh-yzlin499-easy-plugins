import test from 'node:test'
import assert from 'node:assert/strict'

import { installLocalStorage, loadClient, makeCtx } from './harness.mjs'

const { internals } = loadClient()
const {
  buildReport, summarize, truncate, formatBytes, describeFile, describeEntry, describeTarget,
  installDocumentProbe, DICT, MAX_ITEMS, DEFAULT_MAX_PREVIEW_CHARS,
} = internals

// ── 假 DataTransfer ───────────────────────────────────────────────────────
function fakeFile(name, size, type) {
  return { name, size, type, lastModified: 1_700_000_000_000 }
}

function fakeItem({ kind = 'file', type = '', file = null, entry = null } = {}) {
  return {
    kind,
    type,
    getAsFile: () => file,
    webkitGetAsEntry: () => entry,
  }
}

function fakeTransfer({
  types = [], items = [], files = [], data = {}, effectAllowed = 'all', dropEffect = 'copy',
} = {}) {
  return {
    types,
    items,
    files,
    effectAllowed,
    dropEffect,
    getData(type) {
      return Object.prototype.hasOwnProperty.call(data, type) ? data[type] : ''
    },
  }
}

// ── 纯逻辑 ────────────────────────────────────────────────────────────────
test('truncate 保留短文本、标注长文本的原始长度', () => {
  assert.equal(truncate('abc', 10), 'abc')
  assert.equal(truncate('abcdef', 3), 'abc…（共 6 字符）')
  assert.equal(truncate('', 10), '')
  assert.equal(truncate(undefined, 10), '')
  // max 非法时原样返回，不制造意外截断
  assert.equal(truncate('abcdef', 0), 'abcdef')
  assert.equal(truncate('abcdef', Number.NaN), 'abcdef')
})

test('formatBytes 覆盖 B / KB / MB 与非法输入', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1024), '1 KB')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
  assert.equal(formatBytes(undefined), '—')
})

test('describeFile / describeEntry 只保留可序列化字段', () => {
  assert.deepEqual(describeFile(fakeFile('a.png', 12, 'image/png')), {
    name: 'a.png', size: 12, type: 'image/png', lastModified: 1_700_000_000_000,
  })
  assert.equal(describeFile(null), null)
  assert.equal(describeFile(undefined), null)

  assert.deepEqual(describeEntry({ name: 'dir', isFile: false, isDirectory: true, fullPath: '/dir' }), {
    name: 'dir', isFile: false, isDirectory: true, fullPath: '/dir',
  })
  assert.equal(describeEntry(null), null)
})

test('describeTarget 识别落点是否在输入框内', () => {
  const inComposer = {
    tagName: 'DIV',
    className: 'abc composer',
    closest: (selector) => (selector === '[data-composer-card]' ? { nodeType: 1 } : null),
  }
  assert.deepEqual(describeTarget(inComposer), {
    tag: 'div', className: 'abc composer', inComposer: true,
  })

  const outside = { tagName: 'BODY', className: '', closest: () => null }
  assert.deepEqual(describeTarget(outside), { tag: 'body', className: '', inComposer: false })

  // 没有 tagName 的（文本节点等）返回 null
  assert.equal(describeTarget({}), null)
  assert.equal(describeTarget(null), null)
})

test('buildReport 的 over 阶段只读元信息，不碰 getData', () => {
  const transfer = fakeTransfer({
    types: ['Files', 'text/plain'],
    items: [fakeItem({ kind: 'file', type: 'image/png', file: fakeFile('a.png', 2048, 'image/png') })],
    files: [fakeFile('a.png', 2048, 'image/png')],
    data: { 'text/plain': '不应被读取' },
  })
  const report = buildReport(transfer, { phase: 'over', now: 0, target: { tagName: 'DIV', className: '', closest: () => null } })

  assert.equal(report.phase, 'over')
  assert.deepEqual(report.types, ['Files', 'text/plain'])
  assert.equal(report.files.length, 1)
  assert.equal(report.items.length, 1)
  assert.equal(report.items[0].file.name, 'a.png')
  // 保护模式下 getData 拿不到东西，报告里就该是空的
  assert.deepEqual(report.strings, {})
  assert.equal(report.effectAllowed, 'all')
  assert.equal(report.dropEffect, 'copy')
  assert.equal(report.at, new Date(0).toISOString())
})

test('buildReport 的 drop 阶段读出全部字符串负载并跳过 Files', () => {
  const transfer = fakeTransfer({
    types: ['Files', 'text/plain', 'text/html', 'text/uri-list'],
    items: [],
    files: [],
    data: {
      'text/plain': '来自微信的一段话',
      'text/html': '<meta charset="utf-8"><span>来自微信的一段话</span>',
      'text/uri-list': 'https://example.com/a',
    },
  })
  const report = buildReport(transfer, { phase: 'drop', now: 0 })

  assert.equal(report.phase, 'drop')
  assert.equal(report.strings['text/plain'], '来自微信的一段话')
  assert.equal(report.strings['text/html'], '<meta charset="utf-8"><span>来自微信的一段话</span>')
  assert.equal(report.strings['text/uri-list'], 'https://example.com/a')
  // Files 不是字符串类型，不该出现在 strings 里
  assert.equal(Object.prototype.hasOwnProperty.call(report.strings, 'Files'), false)
})

test('buildReport 对空负载 / null 给出可序列化的空报告', () => {
  for (const transfer of [null, undefined]) {
    const report = buildReport(transfer, { phase: 'drop', now: 0 })
    assert.deepEqual(report.types, [])
    assert.deepEqual(report.items, [])
    assert.deepEqual(report.files, [])
    assert.deepEqual(report.strings, {})
    assert.equal(report.target, null)
    assert.doesNotThrow(() => JSON.stringify(report))
  }
})

test('buildReport 截断超长字符串负载', () => {
  const long = 'x'.repeat(DEFAULT_MAX_PREVIEW_CHARS + 50)
  const report = buildReport(fakeTransfer({
    types: ['text/plain'],
    data: { 'text/plain': long },
  }), { phase: 'drop', now: 0, maxPreviewChars: 10 })

  assert.equal(report.strings['text/plain'], `xxxxxxxxxx…（共 ${long.length} 字符）`)
})

test('buildReport 用 MAX_ITEMS 封顶，防御异常来源', () => {
  const items = Array.from({ length: MAX_ITEMS + 20 }, (_, index) => fakeItem({
    kind: 'string', type: 'text/plain', file: null,
  }))
  const report = buildReport(fakeTransfer({ types: ['text/plain'], items }), { phase: 'over', now: 0 })
  assert.equal(report.items.length, MAX_ITEMS)
  assert.equal(report.items[MAX_ITEMS - 1].index, MAX_ITEMS - 1)
})

test('buildReport 捕获 getAsFile / webkitGetAsEntry 抛错，不中断报告', () => {
  const transfer = fakeTransfer({
    types: ['Files'],
    items: [{
      kind: 'file',
      type: 'image/png',
      getAsFile() { throw new Error('boom-file') },
      webkitGetAsEntry() { throw new Error('boom-entry') },
    }],
  })
  const report = buildReport(transfer, { phase: 'drop', now: 0 })
  assert.equal(report.items.length, 1)
  assert.equal(report.items[0].fileError, 'boom-file')
  assert.equal(report.items[0].entryError, 'boom-entry')
  assert.doesNotThrow(() => JSON.stringify(report))
})

test('summarize 折叠成一行摘要', () => {
  const report = buildReport(fakeTransfer({
    types: ['Files', 'text/plain'],
    files: [fakeFile('a.png', 1, 'image/png'), fakeFile('b.txt', 2, 'text/plain')],
    items: [fakeItem({ kind: 'file', type: 'image/png', file: fakeFile('a.png', 1, 'image/png') })],
  }), { phase: 'drop', now: 0 })
  const line = summarize(report, DICT.zh)
  assert.match(line, /Files \+ text\/plain/u)
  assert.match(line, /2 个文件/u)
  assert.match(line, /1 项/u)
  // 没有类型时给出占位，而不是空串
  assert.equal(summarize(buildReport(null, { now: 0 }), DICT.zh), DICT.zh.noTypes)
})

// ── 监听安装 ──────────────────────────────────────────────────────────────
test('installDocumentProbe 在捕获阶段挂五个监听，disposer 逐个撤掉', () => {
  const handlers = {
    dragenter: () => {},
    dragover: () => {},
    dragleave: () => {},
    drop: () => {},
    dragend: () => {},
  }
  const added = []
  const removed = []
  const document = {
    addEventListener: (type, handler, capture) => added.push({ type, handler, capture }),
    removeEventListener: (type, handler, capture) => removed.push({ type, handler, capture }),
  }

  const dispose = installDocumentProbe(document, handlers)

  assert.equal(added.length, 5)
  assert.deepEqual(added.map((entry) => entry.type).sort(), ['dragend', 'dragenter', 'dragleave', 'dragover', 'drop'])
  // 捕获阶段是关键：必须先于官方冒泡链路拿到原始负载
  assert.ok(added.every((entry) => entry.capture === true))

  dispose()
  assert.equal(removed.length, 5)
  assert.ok(removed.every((entry) => entry.capture === true))
  assert.deepEqual(
    removed.map((entry) => entry.handler),
    added.map((entry) => entry.handler),
  )
})

test('installDocumentProbe 跳过缺失的 handler', () => {
  const added = []
  const document = {
    addEventListener: (type) => added.push(type),
    removeEventListener: () => {},
  }
  const dispose = installDocumentProbe(document, { drop: () => {} })
  assert.deepEqual(added, ['drop'])
  dispose()
})

// ── 挂载 / 卸载 ───────────────────────────────────────────────────────────
test('apply 挂上小胶囊与面板，dispose 全部撤掉', () => {
  installLocalStorage()
  const { exports, document } = loadClient()
  const ctx = makeCtx()

  exports.apply(ctx)

  // 胶囊 + 面板都进了 body
  assert.equal(document.body.children.length, 2)
  const chip = document.body.children.find((node) => node.dataset.role === 'chip')
  const panel = document.body.children.find((node) => node.dataset.role === 'panel')
  assert.ok(chip, '应该有布防胶囊')
  assert.ok(panel, '应该有探针面板')
  // 默认未布防、面板收起
  assert.equal(chip.dataset.armed, 'false')
  assert.equal(panel.style.display, 'none')

  // 五个 document 级捕获监听
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop', 'dragend']) {
    assert.equal(document.captureCount(type), 1, `${type} 应该挂一个捕获监听`)
  }

  // 样式只注入一次
  assert.equal(document.styleTags.length, 1)

  ctx.effects[0].disposer()

  assert.equal(document.body.children.length, 0, '卸载后 body 应该清空')
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop', 'dragend']) {
    assert.equal(document.captureCount(type), 0, `${type} 监听应该被撤掉`)
  }
})

test('点胶囊布防：状态落盘，面板可展开', () => {
  const storage = installLocalStorage()
  const { exports, document } = loadClient()
  const ctx = makeCtx()
  exports.apply(ctx)

  const chip = document.body.children.find((node) => node.dataset.role === 'chip')
  chip.dispatch('click')

  assert.equal(chip.dataset.armed, 'true')
  assert.equal(JSON.parse(storage.getItem('dsh-drop-intake:v1')).armed, true)

  // 再点一次撤防
  chip.dispatch('click')
  assert.equal(chip.dataset.armed, 'false')
  assert.equal(JSON.parse(storage.getItem('dsh-drop-intake:v1')).armed, false)

  ctx.effects[0].disposer()
})

test('布防后 drop 事件把报告渲染进面板', () => {
  installLocalStorage()
  const { exports, document } = loadClient()
  const ctx = makeCtx()
  exports.apply(ctx)

  const chip = document.body.children.find((node) => node.dataset.role === 'chip')
  const panel = document.body.children.find((node) => node.dataset.role === 'panel')
  chip.dispatch('click') // 布防

  const transfer = fakeTransfer({
    types: ['text/plain', 'text/html'],
    data: { 'text/plain': '来自飞书的聊天记录', 'text/html': '<b>来自飞书的聊天记录</b>' },
  })
  let prevented = 0
  document.documentListeners.get('drop')[0].handler({
    dataTransfer: transfer,
    target: { tagName: 'DIV', className: 'composer', closest: () => null },
    preventDefault: () => { prevented += 1 },
    clientX: 100,
    clientY: 100,
  })

  assert.equal(prevented, 1, '布防时应该拦截浏览器默认行为')
  assert.equal(panel.style.display, 'flex', '面板应该展开')
  const text = panel.allText()
  assert.match(text, /来自飞书的聊天记录/u)
  assert.match(text, /text\/html/u)

  ctx.effects[0].disposer()
})

test('未布防时 drop 事件完全不干预', () => {
  installLocalStorage()
  const { exports, document } = loadClient()
  const ctx = makeCtx()
  exports.apply(ctx)

  let prevented = 0
  document.documentListeners.get('drop')[0].handler({
    dataTransfer: fakeTransfer({ types: ['text/plain'], data: { 'text/plain': 'x' } }),
    target: { tagName: 'DIV', className: '', closest: () => null },
    preventDefault: () => { prevented += 1 },
    clientX: 1,
    clientY: 1,
  })

  assert.equal(prevented, 0, '未布防时不该 preventDefault')
  const panel = document.body.children.find((node) => node.dataset.role === 'panel')
  assert.equal(panel.style.display, 'none')

  ctx.effects[0].disposer()
})
