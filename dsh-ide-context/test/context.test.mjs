import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  DEFAULTS,
  buildToolArguments,
  findExecuteTool,
  hasNewUserMessage,
  isInjectable,
  normalizeConfig,
  normalizePath,
  projectMatches,
  projectParamName,
  renderContextLine,
  routerToolCandidates,
  serverNamesFromConfigText,
  workspaceServerNames,
} from '../index.js'

const userMessage = (kind = 'user') => ({ source: { kind } })

test('normalizeConfig 坏字段逐项回退默认值', () => {
  assert.deepEqual(normalizeConfig(null), { ...DEFAULTS })
  assert.deepEqual(normalizeConfig('nope'), { ...DEFAULTS })
  assert.deepEqual(normalizeConfig({}), { ...DEFAULTS })

  const parsed = normalizeConfig({ enabled: false, timeoutMs: -1, toolCommand: '  ide_get_editor_state  ' })
  assert.equal(parsed.enabled, false)
  assert.equal(parsed.timeoutMs, DEFAULTS.timeoutMs)
  assert.equal(parsed.toolCommand, 'ide_get_editor_state')

  assert.equal(normalizeConfig({ timeoutMs: 1500 }).timeoutMs, 1500)
  assert.equal(normalizeConfig({ toolCommand: '   ' }).toolCommand, DEFAULTS.toolCommand)
})

test('normalizePath / projectMatches 做工作区与 IDE 项目的路径匹配', () => {
  assert.equal(normalizePath('I:\\Jx3YL\\Product\\Client\\YunLiu\\'), 'i:/jx3yl/product/client/yunliu')
  assert.equal(normalizePath('I:/Jx3YL/Product/Client/YunLiu'), 'i:/jx3yl/product/client/yunliu')

  const state = { project: { path: 'I:/Jx3YL/Product/Client/YunLiu' } }
  assert.equal(projectMatches(state, 'I:\\Jx3YL\\Product\\Client\\YunLiu'), true)
  assert.equal(projectMatches(state, 'D:/other'), false)
  assert.equal(projectMatches({}, 'D:/other'), false)
  assert.equal(projectMatches(state, ''), false)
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

test('buildToolArguments 只要位置，不要选中文本', () => {
  const definition = { parameters: { properties: { command: {}, rootFolder: {} } } }
  const args = buildToolArguments(definition, DEFAULTS, 'I:/Jx3YL/Product/Client/YunLiu')
  assert.equal(args.command, 'ide_get_editor_state --includeSelectionText false')
  assert.equal(args.rootFolder, 'I:/Jx3YL/Product/Client/YunLiu')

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

test('renderContextLine 无选区只给光标', () => {
  const line = renderContextLine({
    file: { projectRelativePath: 'Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp' },
    caret: { line: 621, column: 2 },
    selection: { present: false },
  })
  assert.equal(
    line,
    '用户此刻在 IDE 状态:Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp:621:2',
  )
})

test('renderContextLine 有选区给起止行列', () => {
  const line = renderContextLine({
    file: { projectRelativePath: 'Source/Demo.cs' },
    caret: { line: 630, column: 7 },
    selection: { present: true, startLine: 621, startColumn: 2, endLine: 630, endColumn: 7 },
  })
  assert.equal(line, '用户此刻在 IDE 状态:Source/Demo.cs:621:2-630:7')
})

test('renderContextLine 没有文件时返回空串（不注入）', () => {
  assert.equal(renderContextLine({ file: {}, caret: { line: 1, column: 1 } }), '')
  assert.equal(renderContextLine(null), '')
})

test('routerToolCandidates 生成裸名与 MCP 限定名，去重排序并过滤非法 server 名', () => {
  assert.deepEqual(routerToolCandidates([]), ['execute_tool'])
  assert.deepEqual(routerToolCandidates(['riderMcp', 'riderMcp', 'bad name', '', 42]), [
    'execute_tool',
    'mcp__riderMcp__execute_tool',
  ])
  assert.deepEqual(routerToolCandidates(['zeta', 'alpha']), [
    'execute_tool',
    'mcp__alpha__execute_tool',
    'mcp__zeta__execute_tool',
  ])
  assert.deepEqual(routerToolCandidates(null), ['execute_tool'])
})

test('serverNamesFromConfigText 支持 mcpServers / opencode / Codex TOML 与 JSONC', () => {
  assert.deepEqual(
    serverNamesFromConfigText('.mcp.json', '{"mcpServers":{"rider":{"command":"npx"},"idea":{"url":"http://x"}}}'),
    ['rider', 'idea'],
  )
  assert.deepEqual(
    serverNamesFromConfigText('.cursor/mcp.json', '{\n // comment\n "mcpServers": {"cursor-ide": {"command":"x"}}\n}'),
    ['cursor-ide'],
  )
  assert.deepEqual(
    serverNamesFromConfigText('opencode.jsonc', '{"mcp":{"oc":{"type":"local","command":["x"]},"off":{"type":"local","enabled":false}}}'),
    ['oc'],
  )
  assert.deepEqual(
    serverNamesFromConfigText('.codex/config.toml', '[mcp_servers.codexIde]\ncommand = "x"\n[mcp_servers.codexIde.env]\nA = "b"\n[other]\nx=1\n'),
    ['codexIde'],
  )
  assert.deepEqual(serverNamesFromConfigText('.mcp.json', '{bad json'), [])
  assert.deepEqual(serverNamesFromConfigText('.mcp.json', '{"mcpServers":{"bad name":{},"ok":{}}}'), ['ok'])
})

test('workspaceServerNames 从 cwd 及上级目录收集配置里的 server 名（跳过 home）', () => {
  const root = resolve('fake-workspace-root')
  const sub = join(root, 'packages', 'demo')
  const files = {
    [join(sub, 'opencode.json')]: JSON.stringify({ mcp: { subSrv: { command: ['x'] } } }),
    [join(root, '.mcp.json')]: JSON.stringify({ mcpServers: { rootSrv: { command: 'x' } } }),
  }
  const io = {
    existsSync: (path) => Object.hasOwn(files, path),
    readFileSync: (path) => files[path],
    homedir: () => join(root, '..', 'elsewhere-home'),
  }
  assert.deepEqual(workspaceServerNames(sub, io).sort(), ['rootSrv', 'subSrv'])
  // home 本身不作为项目级配置源（与 dsh-mcp-compat 一致）
  assert.deepEqual(workspaceServerNames(sub, { ...io, homedir: () => root }).sort(), ['subSrv'])
  assert.deepEqual(workspaceServerNames('', io), [])
})
