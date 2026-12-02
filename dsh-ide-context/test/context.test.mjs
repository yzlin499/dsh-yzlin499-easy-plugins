import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULTS,
  buildToolArguments,
  findExecuteTool,
  hasNewUserMessage,
  isInjectable,
  normalizeConfig,
  projectParamName,
  renderContextBlock,
} from '../index.js'

const userMessage = (kind = 'user') => ({ source: { kind } })

test('normalizeConfig 坏字段逐项回退默认值', () => {
  assert.deepEqual(normalizeConfig(null), { ...DEFAULTS })
  assert.deepEqual(normalizeConfig('nope'), { ...DEFAULTS })
  assert.deepEqual(normalizeConfig({}), { ...DEFAULTS })

  const parsed = normalizeConfig({
    enabled: false,
    includeSelectionText: 'yes',
    maxSelectionChars: 512,
    timeoutMs: -1,
    toolCommand: '  ide_get_editor_state  ',
  })
  assert.equal(parsed.enabled, false)
  assert.equal(parsed.includeSelectionText, DEFAULTS.includeSelectionText)
  assert.equal(parsed.maxSelectionChars, 512)
  assert.equal(parsed.timeoutMs, DEFAULTS.timeoutMs)
  assert.equal(parsed.toolCommand, 'ide_get_editor_state')

  assert.equal(normalizeConfig({ toolCommand: '   ' }).toolCommand, DEFAULTS.toolCommand)
})

test('hasNewUserMessage 只认非本插件注入的消息', () => {
  assert.equal(hasNewUserMessage([userMessage()]), true)
  assert.equal(hasNewUserMessage([userMessage('ide-context')]), false)
  assert.equal(hasNewUserMessage([userMessage('ide-context'), userMessage()]), true)
  assert.equal(hasNewUserMessage([]), false)
  assert.equal(hasNewUserMessage(null), false)
  assert.equal(hasNewUserMessage(undefined), false)
  // 没有 source 的消息按「用户消息」对待（保守：宁可多判断一次）
  assert.equal(hasNewUserMessage([{}]), true)
})

test('findExecuteTool 认路由工具（裸名与 MCP 限定名）', () => {
  assert.equal(findExecuteTool([{ name: 'search_text' }, { name: 'execute_tool' }])?.name, 'execute_tool')
  assert.equal(
    findExecuteTool([{ name: 'search_text' }, { name: 'mcp__riderMcp__execute_tool' }])?.name,
    'mcp__riderMcp__execute_tool',
  )
  assert.equal(findExecuteTool([{ name: 'execute_tool_extra' }]), null)
  assert.equal(findExecuteTool([{ name: 'my_execute_tool' }]), null)
  assert.equal(findExecuteTool([]), null)
  assert.equal(findExecuteTool(null), null)
})

test('projectParamName 从 schema 里找出项目路径参数（Rider 是 rootFolder）', () => {
  assert.equal(
    projectParamName({ parameters: { properties: { command: {}, rootFolder: {} } } }),
    'rootFolder',
  )
  assert.equal(
    projectParamName({ parameters: { properties: { command: {}, projectPath: {} } } }),
    'projectPath',
  )
  assert.equal(projectParamName({ parameters: { properties: { command: {} } } }), null)
  assert.equal(projectParamName({}), null)
  assert.equal(projectParamName(undefined), null)
})

test('buildToolArguments 拼出路由命令并带上项目路径', () => {
  const definition = { parameters: { properties: { command: {}, rootFolder: {} } } }
  const args = buildToolArguments(
    definition,
    { ...DEFAULTS, includeSelectionText: true, maxSelectionChars: 2000.7 },
    'I:/Jx3YL/Product/Client/YunLiu',
  )
  assert.equal(
    args.command,
    'ide_get_editor_state --includeSelectionText true --maxSelectionChars 2000',
  )
  assert.equal(args.rootFolder, 'I:/Jx3YL/Product/Client/YunLiu')

  const noText = buildToolArguments(
    definition,
    { ...DEFAULTS, includeSelectionText: false, maxSelectionChars: -5 },
    'C:/p',
  )
  assert.match(noText.command, /--includeSelectionText false/)
  assert.match(noText.command, /--maxSelectionChars 0$/)

  // 没有额外参数时只发命令，不硬塞 rootFolder
  const bare = buildToolArguments({ parameters: { properties: { command: {} } } }, DEFAULTS, 'C:/p')
  assert.deepEqual(Object.keys(bare), ['command'])
})

test('isInjectable 只在调用成功且有文件与签名时成立', () => {
  const ok = { ok: true, file: { name: 'a.cpp' }, signature: 'abc' }
  assert.equal(isInjectable(ok), true)
  assert.equal(isInjectable({ ...ok, ok: false }), false)
  assert.equal(isInjectable({ ...ok, file: null }), false)
  assert.equal(isInjectable({ ...ok, signature: '' }), false)
  assert.equal(isInjectable({ ...ok, signature: 42 }), false)
  assert.equal(isInjectable(null), false)
  assert.equal(isInjectable('nope'), false)
})

test('renderContextBlock 渲染项目/文件/光标/选区与代码块', () => {
  const block = renderContextBlock({
    project: { name: 'JXHan', path: 'I:/Jx3YL/Product/Client/YunLiu' },
    file: {
      path: 'I:/Jx3YL/Product/Client/YunLiu/Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp',
      projectRelativePath: 'Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp',
      name: 'BeHitFeedbackComponent.cpp',
      dirty: true,
    },
    caret: { line: 621, column: 2 },
    selection: {
      present: true,
      startLine: 608, startColumn: 10, endLine: 617, endColumn: 1,
      chars: 261, truncated: true, text: 'int x = 1;\n',
    },
  })

  assert.match(block, /\[IDE 上下文\]/)
  assert.match(block, /项目: JXHan — I:\/Jx3YL\/Product\/Client\/YunLiu/)
  assert.match(block, /文件: Source\/JXHan\/Private\/Components\/BeHitFeedbackComponent\.cpp（有未保存修改）/)
  assert.match(block, /光标: 第 621 行 第 2 列/)
  assert.match(block, /选区: 第 608 行 10 列 → 第 617 行 1 列（261 字符，已截断）/)
  assert.match(block, /```cpp\nint x = 1;\n```/)
})

test('renderContextBlock 无选区时只写光标', () => {
  const block = renderContextBlock({
    project: { name: 'P', path: 'C:/p' },
    file: { name: 'Program.cs', projectRelativePath: 'Program.cs', dirty: false },
    caret: { line: 3, column: 1 },
    selection: { present: false },
  })
  assert.match(block, /选区: 无（只有光标）/)
  assert.doesNotMatch(block, /```/)
  assert.doesNotMatch(block, /未保存修改/)
})
