// 工作区级工具门控（右键菜单 → 面板）的纯函数单测。
// 关注三件事：cwd 归到哪个 workspace 根、条目怎么取、两层 deny 怎么合并。
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildUserMessage, describeSessionTools, describeWorkspaceTools, disabledToolsFor, extractToolNames, filterMcpResourceServersText, hiddenToolsForWorkspace, hideDisabledMcpPromptSections, listServers, mergeDeny, normalizeStore, OFFICIAL_SOURCE, projectScanRoots, renderCallTemplate, renderTemplate, SEED_OFFICIAL_TOOLS, serverOfTool, workspaceKeyOf } from '../index.js'

const ROOTS = ['D:\\work\\projA', 'D:\\work\\projA-sub', 'D:\\work\\projB']

test('workspaceKeyOf：会话在 workspace 子目录里也归到该根', () => {
  assert.equal(workspaceKeyOf('D:\\work\\projA\\src\\deep', ROOTS), 'd:\\work\\proja')
  assert.equal(workspaceKeyOf('d:\\WORK\\PROJA', ROOTS), 'd:\\work\\proja')
})

test('workspaceKeyOf：前缀相同的兄弟目录不算同一工作区', () => {
  assert.equal(workspaceKeyOf('D:\\work\\projA-other', ROOTS), 'd:\\work\\proja-other')
  // 嵌套根取最长匹配
  assert.equal(workspaceKeyOf('D:\\work\\projA-sub\\x', ROOTS), 'd:\\work\\proja-sub')
})

test('workspaceKeyOf：没有根匹配 / 空 cwd', () => {
  assert.equal(workspaceKeyOf('E:\\elsewhere', ROOTS), 'e:\\elsewhere')
  assert.equal(workspaceKeyOf('', ROOTS), '')
  assert.equal(workspaceKeyOf(undefined, ROOTS), '')
})

// 主目录会被 DSH 注册成 workspace（用来开会话），但它的「项目级」配置文件
// （~/.codex/config.toml、~/.config/opencode/opencode.json、~/.mcp.json、~/.cursor/mcp.json）
// 就是用户级配置本身。按项目级扫描会把这些服务器打上 workspaceRoot=home，工具只在主目录
// 下的会话可见、其它工作区全被 deny（xiezuo 就是这样「其它会话拿不到」的）。
test('projectScanRoots：项目级扫描跳过用户主目录', () => {
  const home = 'C:\\Users\\Administrator'
  assert.deepEqual(projectScanRoots([home, 'D:\\work\\projA'], home), ['D:\\work\\projA'])
  // Windows 上路径大小写不敏感
  assert.deepEqual(projectScanRoots(['c:\\users\\administrator'], home), [])
  assert.deepEqual(projectScanRoots([], home), [])
})

// 官方 dsh-mcp-resources 往系统提示词里插的 "MCP resource servers" 段落，
// 以及官方 dsh-mcp-client 的 mcp:<server> instructions 段，不受 tools.restrict 影响。
// 被隐藏（默认关 / 本工作区禁用且未注入）的服务器必须从这些提示词里一起消失。
test('filterMcpResourceServersText：剔除被隐藏的服务器名', () => {
  const text = '## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: ["aireview-mcp","codegraph","rea","yzl-dashboard"].'
  const out = filterMcpResourceServersText(text, (name) => name === 'rea')
  assert.ok(out.includes('as the server argument: ["aireview-mcp","codegraph","yzl-dashboard"].'))
  assert.ok(!out.includes('"rea"'))
  // 没有可隐藏的名字时原样返回（不制造无意义的 prompt 变更）
  assert.equal(filterMcpResourceServersText(text, () => false), text)
})

test('filterMcpResourceServersText：全部隐藏时清空段落；不认识的格式原样返回', () => {
  const text = '## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: ["rea"].'
  assert.equal(filterMcpResourceServersText(text, () => true), '')
  assert.equal(filterMcpResourceServersText('plain text without a server list', () => true), 'plain text without a server list')
  assert.equal(filterMcpResourceServersText('', () => true), '')
})

test('hideDisabledMcpPromptSections：资源列表与 mcp:<server> instructions 一起清空', () => {
  const sections = [
    { name: 'mcp-resource-servers', text: 'as the server argument: ["rea","yzl-dashboard"].' },
    { name: 'mcp:rea', text: 'rea server instructions' },
    { name: 'mcp:yzl-dashboard', text: 'yzl server instructions' },
    { name: 'other-section', text: 'keep me' },
  ]
  const changed = hideDisabledMcpPromptSections(sections, (name) => name === 'rea')
  assert.equal(changed, true)
  assert.equal(sections[0].text, 'as the server argument: ["yzl-dashboard"].')
  assert.equal(sections[1].text, '')
  assert.equal(sections[2].text, 'yzl server instructions')
  assert.equal(sections[3].text, 'keep me')
})

test('disabledToolsFor：命中本工作区条目，子目录继承', () => {
  const entries = [
    { path: 'd:\\work\\proja', disabled: ['mcp__ue__play', 'mcp__rider__build'] },
    { path: 'd:\\work\\projb', disabled: ['mcp__other__x'] },
  ]
  assert.deepEqual(
    disabledToolsFor(entries, 'D:\\work\\projA', ROOTS).sort(),
    ['mcp__rider__build', 'mcp__ue__play'],
  )
  assert.deepEqual(disabledToolsFor(entries, 'D:\\work\\projA\\src', ROOTS).sort(), ['mcp__rider__build', 'mcp__ue__play'])
  assert.deepEqual(disabledToolsFor(entries, 'D:\\work\\projB', ROOTS), ['mcp__other__x'])
})

test('disabledToolsFor：无条目 / 无 cwd / 脏数据都退化成空', () => {
  assert.deepEqual(disabledToolsFor([], 'D:\\work\\projA', ROOTS), [])
  assert.deepEqual(disabledToolsFor(undefined, 'D:\\work\\projA', ROOTS), [])
  assert.deepEqual(disabledToolsFor([{ path: 'd:\\work\\proja', disabled: 'oops' }], 'D:\\work\\projA', ROOTS), [])
  assert.deepEqual(disabledToolsFor([{ path: 'd:\\work\\proja', disabled: ['', null, 3] }], 'D:\\work\\projA', ROOTS), [])
})

test('mergeDeny：项目级在前、去重、丢弃注册表里不存在的工具名', () => {
  const known = new Set(['mcp__a__t1', 'mcp__b__t2', 'mcp__stale__gone'])
  const merged = mergeDeny(['mcp__a__t1'], ['mcp__b__t2', 'mcp__a__t1', 'mcp__removed__x'], known)
  assert.deepEqual(merged, ['mcp__a__t1', 'mcp__b__t2'])
})

test('mergeDeny：注册表不可用（known=null）时不做失效过滤', () => {
  assert.deepEqual(mergeDeny(['a'], ['b', 'a'], null), ['a', 'b'])
  assert.deepEqual(mergeDeny(undefined, undefined, new Set()), [])
})

// ── 面板数据源 ────────────────────────────────────────────────────────────
// mounts = 本插件挂载的服务器（只用来判断 项目级/系统挂载、来源、连接状态）；
// 分组本身从 schemas 的 mcp__ 前缀推导，所以系统侧挂载的 rea 也能出现在面板里。
const MOUNTS = [
  { name: 'ue', transport: 'streamable-http', workspaceRoot: 'D:\\work\\projA', source: 'D:\\work\\projA\\.mcp.json' },
  { name: 'rider', transport: 'stdio', workspaceRoot: 'D:\\work\\projB', source: 'D:\\work\\projB\\.mcp.json' },
  { name: 'codegraph', transport: 'stdio', workspaceRoot: undefined, source: '官方挂载（mcp-manager）' },
]
const SCHEMAS = [
  { name: 'mcp__ue__play', description: '播放关卡' },
  { name: 'mcp__ue__compile', description: '编译' },
  { name: 'mcp__rider__build', description: '构建' },
  { name: 'mcp__codegraph__query', description: '查符号' },
  { name: 'mcp__rea__open_binary', description: '系统侧挂载的 REA' },
  { name: 'pwsh', description: 'DSH 内置工具' },
  { name: 'read', description: 'DSH 内置工具' },
]
// 「默认关闭」策略对象：整台服务器 + 单个工具
const OFF_NONE = { servers: [], tools: [] }
const OFF = (servers = [], tools = []) => ({ servers, tools })

test('serverOfTool：取 mcp__<服务器>__<工具> 的中间段，非 MCP 返回 null', () => {
  assert.equal(serverOfTool('mcp__rea__open_binary'), 'rea')
  assert.equal(serverOfTool('mcp__aireview-mcp__list_issues'), 'aireview-mcp')
  assert.equal(serverOfTool('read'), null)
  assert.equal(serverOfTool('mcp__broken'), null)
  assert.equal(serverOfTool(undefined), null)
})

test('describeWorkspaceTools：按前缀分组（含系统侧挂载的服务器），其余归「系统工具」', () => {
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, [], OFF_NONE, 'D:\\work\\projA', ROOTS, (name) => name === 'ue')
  assert.equal(out.ok, true)
  assert.equal(out.workspace.key, 'd:\\work\\proja')
  assert.deepEqual(out.servers.map((s) => s.name), ['codegraph', 'rea', 'ue'])
  const ue = out.servers.find((s) => s.name === 'ue')
  assert.equal(ue.level, 'project')
  assert.equal(ue.mounted, true)
  assert.equal(ue.external, false)
  assert.equal(ue.source, 'D:\\work\\projA\\.mcp.json')
  // rea 不在本插件挂载表里：external，工具已注册即视为在线
  const rea = out.servers.find((s) => s.name === 'rea')
  assert.equal(rea.external, true)
  assert.equal(rea.mounted, true)
  assert.deepEqual(rea.tools.map((t) => t.name), ['mcp__rea__open_binary'])
  const codegraph = out.servers.find((s) => s.name === 'codegraph')
  assert.equal(codegraph.level, 'user')
  assert.equal(codegraph.workspaceRoot, null)
  assert.equal(codegraph.mounted, false)
  // 非 MCP 工具全部进「系统工具」组
  assert.deepEqual(out.system.tools.map((t) => t.name), ['pwsh', 'read'])
  assert.equal(out.system.level, 'system')
  assert.equal(out.total, 4 + 2)
})

test('describeWorkspaceTools：禁用状态来自条目，系统工具同样能禁用', () => {
  const entries = [{ path: 'd:\\work\\proja', disabled: ['mcp__ue__play', 'pwsh'] }]
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, entries, OFF_NONE, 'D:\\work\\projA', ROOTS)
  const ue = out.servers.find((s) => s.name === 'ue')
  assert.deepEqual(ue.tools.map((t) => t.name), ['mcp__ue__compile', 'mcp__ue__play'])
  assert.deepEqual(ue.tools.map((t) => t.disabled), [false, true])
  assert.equal(ue.tools[1].description, '播放关卡')
  assert.deepEqual(out.system.tools.map((t) => [t.name, t.disabled]), [['pwsh', true], ['read', false]])
  assert.equal(out.total, 4 + 2)
})

test('describeWorkspaceTools：默认关的服务器整组隐藏，可在本工作区勾回来', () => {
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, [], OFF(['rea']), 'D:\\work\\projA', ROOTS)
  const rea = out.servers.find((s) => s.name === 'rea')
  assert.equal(rea.defaultOff, true)
  assert.equal(rea.tools[0].disabled, true)
  assert.equal(rea.tools[0].defaultOff, true)
  const enabledOut = describeWorkspaceTools(
    SCHEMAS, MOUNTS, [{ path: 'd:\\work\\proja', enabled: ['mcp__rea__open_binary'] }], OFF(['rea']), 'D:\\work\\projA', ROOTS,
  )
  const reaOn = enabledOut.servers.find((s) => s.name === 'rea')
  assert.equal(reaOn.tools[0].disabled, false)
  assert.equal(reaOn.tools[0].enabled, true)
})

test('describeWorkspaceTools：单个工具也能设默认关（设置页的系统工具维度）', () => {
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, [], OFF([], ['pwsh', 'mcp__ue__compile']), 'D:\\work\\projA', ROOTS)
  const pwsh = out.system.tools.find((t) => t.name === 'pwsh')
  assert.equal(pwsh.defaultOff, true)
  assert.equal(pwsh.disabled, true)
  assert.equal(out.system.tools.find((t) => t.name === 'read').disabled, false)
  // MCP 工具也能按单个工具设默认关（不一定非得整台服务器）
  const compile = out.servers.find((s) => s.name === 'ue').tools.find((t) => t.name === 'mcp__ue__compile')
  assert.equal(compile.defaultOff, true)
  assert.equal(compile.disabled, true)
  // 本工作区勾回单个工具
  const back = describeWorkspaceTools(
    SCHEMAS, MOUNTS, [{ path: 'd:\\work\\proja', enabled: ['pwsh'] }], OFF([], ['pwsh']), 'D:\\work\\projA', ROOTS,
  )
  assert.equal(back.system.tools.find((t) => t.name === 'pwsh').disabled, false)
})

test('describeWorkspaceTools：子目录会话命中同一工作区，别的项目级服务器不出现', () => {
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, [], OFF_NONE, 'D:\\work\\projA\\src\\deep', ROOTS)
  assert.deepEqual(out.servers.map((s) => s.name), ['codegraph', 'rea', 'ue'])
  assert.equal(out.workspace.key, 'd:\\work\\proja')
})

test('describeWorkspaceTools：没有工具时 servers 为空、系统组为 null', () => {
  const out = describeWorkspaceTools([], MOUNTS, [], OFF_NONE, 'D:\\work\\projA', ROOTS)
  assert.deepEqual(out.servers, [])
  assert.equal(out.system, null)
  assert.equal(out.total, 0)
})

test('listServers：设置卡片的数据源（含系统侧挂载的服务器与默认关标记）', () => {
  const out = listServers(SCHEMAS, MOUNTS, OFF(['rea']), (name) => name === 'ue')
  // 设置卡片只列用户级服务器：本插件按 workspace 挂载的项目级服务器（rider / ue）不在这里，
  // 它们由「右键工作区 → MCP 工具…」按工作区管理。
  assert.deepEqual(out.map((server) => server.name), ['codegraph', 'rea'])
  const rea = out.find((server) => server.name === 'rea')
  assert.equal(rea.external, true)
  assert.equal(rea.defaultOff, true)
  assert.equal(rea.tools, 1)
  assert.equal(out.some((server) => server.level === 'project'), false)
  // 非 MCP 工具不进服务器列表
  assert.equal(out.some((server) => server.name === 'read'), false)
})

// 官方 mcp-manager（Connectors 页 / profile 行）挂载的用户级服务器不在本插件的挂载表里，
// 但面板必须把它们算进来：已注册工具的按 schema 分组，停用 / 未连接的也要列出来。
const OFFICIALS = [
  { name: 'rea', state: 'connected', toolCount: 1 },
  { name: 'yzl-dashboard', state: 'disabled', toolCount: 0 },
]

test('listServers：把官方 mcp-manager 挂载的用户级服务器算进来', () => {
  const out = listServers(SCHEMAS, MOUNTS, OFF_NONE, (name) => name === 'ue', OFFICIALS)
  const rea = out.find((server) => server.name === 'rea')
  assert.equal(rea.level, 'user')
  assert.equal(rea.source, OFFICIAL_SOURCE)
  assert.equal(rea.mounted, true)
  const dashboard = out.find((server) => server.name === 'yzl-dashboard')
  assert.equal(dashboard.level, 'user')
  assert.equal(dashboard.source, OFFICIAL_SOURCE)
  assert.equal(dashboard.mounted, false)
  assert.equal(dashboard.tools, 0)
})

test('describeWorkspaceTools：官方用户级服务器即使没有工具也出现在工作区面板里', () => {
  const out = describeWorkspaceTools(SCHEMAS, MOUNTS, [], OFF_NONE, 'D:\\work\\projA', ROOTS, () => false, OFFICIALS)
  const rea = out.servers.find((server) => server.name === 'rea')
  assert.equal(rea.level, 'user')
  assert.equal(rea.source, OFFICIAL_SOURCE)
  const dashboard = out.servers.find((server) => server.name === 'yzl-dashboard')
  assert.ok(dashboard, '官方用户级服务器应出现在面板里')
  assert.deepEqual(dashboard.tools, [])
  assert.equal(dashboard.mounted, false)
})

test('hiddenToolsForWorkspace：显式禁用 ∪ 默认关 − 显式启用', () => {
  const entries = [{ path: 'd:\\work\\proja', disabled: ['read'], enabled: ['mcp__rea__open_binary', 'read'] }]
  const hidden = hiddenToolsForWorkspace(entries, OFF(['rea']), SCHEMAS, 'D:\\work\\projA', ROOTS)
  // 默认关的 rea 工具被勾回来 → 可见
  assert.equal(hidden.has('mcp__rea__open_binary'), false)
  // read 不是「默认关」的工具：enabled 记录不生效，显式禁用仍然生效
  assert.equal(hidden.has('read'), true)
  // 没有条目时只隐藏「默认关」的服务器
  const only = hiddenToolsForWorkspace([], OFF(['rea']), SCHEMAS, 'D:\\work\\projA', ROOTS)
  assert.deepEqual([...only], ['mcp__rea__open_binary'])
  assert.deepEqual([...hiddenToolsForWorkspace([], OFF_NONE, SCHEMAS, 'D:\\work\\projA', ROOTS)], [])
  // 单个工具级默认关（设置页里的系统工具）
  const single = hiddenToolsForWorkspace([], OFF([], ['pwsh']), SCHEMAS, 'D:\\work\\projA', ROOTS)
  assert.deepEqual([...single], ['pwsh'])
  // 服务器取消「默认关」后，残留的 enabled 不会把显式禁用的工具又放出来
  const stale = hiddenToolsForWorkspace(
    [{ path: 'd:\\work\\proja', disabled: ['mcp__rea__open_binary'], enabled: ['mcp__rea__open_binary'] }],
    OFF_NONE, SCHEMAS, 'D:\\work\\projA', ROOTS,
  )
  assert.equal(stale.has('mcp__rea__open_binary'), true)
})


// ── 右侧栏「MCP 管理」面板数据源 ──────────────────────────────────────────
const PANEL_SCHEMAS = [
  { name: 'mcp__ue__play', description: '播放', parameters: { type: 'object', properties: { level: { type: 'string' } } } },
  { name: 'mcp__ue__stop', description: '停止', parameters: { type: 'object', properties: {} } },
  { name: 'mcp__rider__build', description: '构建', parameters: { type: 'object', properties: {} } },
  { name: 'mcp__rea__open_binary', description: '打开二进制', parameters: { type: 'object', properties: {} } },
  { name: 'read', description: '内置工具' },
]

test('describeSessionTools：只列本工作区被挡住的工具（含参数 schema），可见工具不出现', () => {
  const deny = new Set(['mcp__ue__play', 'mcp__rider__build'])
  const out = describeSessionTools(MOUNTS, PANEL_SCHEMAS, deny, new Set(), 'D:\\work\\projA', (name) => name === 'ue')
  // 跨工作区隔离：rider 属于 projB，在 projA 的会话里整块不出现
  assert.deepEqual(out.map((server) => server.name), ['ue'])
  const ue = out.find((server) => server.name === 'ue')
  assert.equal(ue.level, 'project')
  assert.equal(ue.mounted, true)
  assert.equal(ue.total, 2) // 该服务器一共 2 个工具（play/stop）
  assert.deepEqual(ue.tools.map((tool) => tool.name), ['mcp__ue__play'])
  assert.deepEqual(ue.tools[0].parameters, { type: 'object', properties: { level: { type: 'string' } } })
  assert.equal(ue.tools[0].injected, false)
  // 内置工具永远不进 MCP 面板
  assert.equal(out.some((server) => server.tools.some((tool) => tool.name === 'read')), false)
})

test('describeSessionTools：系统侧挂载的 MCP 服务器（rea）同样分组，可注入 / 手动调用', () => {
  const out = describeSessionTools(MOUNTS, PANEL_SCHEMAS, new Set(['mcp__rea__open_binary']), new Set(), 'D:\\work\\projA')
  const rea = out.find((server) => server.name === 'rea')
  assert.ok(rea, '默认关掉的 rea 应该出现在会话面板里')
  assert.equal(rea.external, true)
  assert.equal(rea.level, 'user')
  assert.deepEqual(rea.tools.map((tool) => tool.name), ['mcp__rea__open_binary'])
})

test('describeSessionTools：跨工作区的项目级服务器不出现（别处被挡 ≠ 可注入）', () => {
  // rider 是 projB 的项目级服务器，在 projA 的会话里既不可见、也不该出现在面板
  const deny = new Set(['mcp__rider__build'])
  const out = describeSessionTools(MOUNTS, PANEL_SCHEMAS, deny, new Set(), 'D:\\work\\projA')
  assert.deepEqual(out, [])
  // 换成 projB 的会话才看得到它
  const inB = describeSessionTools(MOUNTS, PANEL_SCHEMAS, deny, new Set(), 'D:\\work\\projB\\src')
  assert.deepEqual(inB.map((server) => server.name), ['rider'])
})

test('describeSessionTools：临时注入的工具仍然列出来（标记 injected）', () => {
  const deny = new Set(['mcp__ue__play'])
  const out = describeSessionTools(MOUNTS, PANEL_SCHEMAS, deny, new Set(['mcp__ue__play']), 'D:\\work\\projA')
  const ue = out.find((server) => server.name === 'ue')
  assert.deepEqual(ue.tools.map((tool) => tool.name), ['mcp__ue__play'])
  assert.equal(ue.tools[0].injected, true)
})

test('describeSessionTools：没有隐藏工具的服务器整块不出现', () => {
  const out = describeSessionTools(MOUNTS, PANEL_SCHEMAS, new Set(['mcp__ue__play']), new Set(), 'D:\\work\\projA')
  assert.deepEqual(out.map((server) => server.name), ['ue'])
  assert.deepEqual(describeSessionTools(MOUNTS, PANEL_SCHEMAS, new Set(), new Set(), 'D:\\work\\projA'), [])
})


test('renderCallTemplate：替换 {server}/{tool}/{args}/{result}，缺省用默认模板', () => {
  const text = renderCallTemplate('{server}|{tool}|{args}|{result}', {
    server: 'ue', tool: 'play', args: '{"a":1}', result: 'ok',
  })
  assert.equal(text, 'ue|play|{"a":1}|ok')
  // 对象参数自动序列化；缺省模板包含服务器与工具名
  const fallback = renderCallTemplate(undefined, { server: 'ue', tool: 'play', args: { a: 1 }, result: 'ok' })
  assert.match(fallback, /【MCP 手动调用】ue \/ play/)
  assert.match(fallback, /"a": 1/)
  assert.match(fallback, /ok$/)
})


// ── 持久化存储：磁盘内容归一 ──────────────────────────────────────────────
test('normalizeStore：坏字段逐项回退，好字段原样保留', () => {
  const defaults = normalizeStore(undefined)
  assert.deepEqual(defaults.scanners, ['claude', 'cursor', 'opencode', 'codex'])
  assert.deepEqual(defaults.workspaceTools, [])
  assert.equal(defaults.wslCompat, true)
  assert.match(defaults.callTemplate, /\{result\}/)

  const merged = normalizeStore({
    scanners: ['claude', 'bogus'],
    wslCompat: false,
    forwardedPorts: [{ port: 8000, listen: '192.168.1.1' }, { bad: true }],
    workspaceTools: [
      { path: 'd:\\work\\proja', disabled: ['mcp__ue__play', '', 3] },
      { path: 42 },
      'junk',
    ],
    callTemplate: '  ',
  })
  assert.deepEqual(merged.scanners, ['claude'])
  assert.equal(merged.wslCompat, false)
  assert.deepEqual(merged.forwardedPorts, [{ port: 8000, listen: '192.168.1.1' }])
  assert.deepEqual(merged.workspaceTools, [{ path: 'd:\\work\\proja', disabled: ['mcp__ue__play'], enabled: [] }])
  // 空白模板回退默认
  assert.match(merged.callTemplate, /\{args\}/)
})

test('normalizeStore：默认关服务器 / 系统工具与工作区 enabled（勾回来）名单', () => {
  const merged = normalizeStore({
    defaultOffServers: ['rea', 'rea', '', 3],
    defaultOffTools: ['web_search', 'web_search', '', null],
    workspaceTools: [{ path: 'd:\\work\\proja', enabled: ['pwsh', 1, ''] }],
  })
  assert.deepEqual(merged.defaultOffServers, ['rea'])
  assert.deepEqual(merged.defaultOffTools, ['web_search'])
  // enabled 独立成条：disabled 空也要保留（否则勾回来的工具会丢）
  assert.deepEqual(merged.workspaceTools, [{ path: 'd:\\work\\proja', disabled: [], enabled: ['pwsh'] }])
  assert.deepEqual(normalizeStore(undefined).defaultOffServers, [])
  assert.deepEqual(normalizeStore(undefined).defaultOffTools, [])
})

test('normalizeStore：空 scanners / 非对象输入回退默认', () => {
  assert.deepEqual(normalizeStore({ scanners: [] }).scanners, ['claude', 'cursor', 'opencode', 'codex'])
  assert.deepEqual(normalizeStore(null).workspaceTools, [])
  assert.deepEqual(normalizeStore('nope').workspaceTools, [])
})

test('normalizeStore：会话级注入只保留 mcp__* 且去重、限长', () => {
  const merged = normalizeStore({
    sessionTools: [
      { sessionId: 'session-a', tools: ['mcp__rider__x', 'mcp__rider__x', 'pwsh', ''] },
      { sessionId: '', tools: ['mcp__x__y'] },
      { sessionId: 'session-b' },
      'junk',
    ],
  })
  assert.deepEqual(merged.sessionTools, [{ sessionId: 'session-a', tools: ['mcp__rider__x'] }])
  assert.deepEqual(normalizeStore(undefined).sessionTools, [])
  // 空工具集不落盘
  assert.deepEqual(normalizeStore({ sessionTools: [{ sessionId: 'session-c', tools: [] }] }).sessionTools, [])
})

test('buildUserMessage：id/role/source/content 齐全（恢复校验的硬要求）', () => {
  const message = buildUserMessage('【MCP 手动调用】ue / play')
  assert.match(message.id, /^msg_[0-9a-f-]{36}$/)
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.deepEqual(message.content, [{ type: 'text', text: '【MCP 手动调用】ue / play' }])
  // 每次生成不同 id（不能用固定值）
  assert.notEqual(buildUserMessage('x').id, buildUserMessage('x').id)
})


test('normalizeStore：快捷卡片与上次参数缓存做形状校验', () => {
  const merged = normalizeStore({
    shortcuts: [
      {
        id: 'sc-1',
        key: 'i:\\proj',
        name: '待处理 issue',
        tool: 'mcp__aireview-mcp__list_issues',
        fixed: { project_id: 'jxqyxh' },
        dynamic: [{ name: 'page', type: 'number', integer: true, min: 1, max: 20 }, { name: 'status', type: 'enum', options: ['pending', 1] }],
      },
      { id: '', name: 'x', tool: 'mcp__a__b', dynamic: [] }, // 缺 id
      { id: 'sc-2', name: 'bad tool', tool: 'pwsh', dynamic: [{ name: 'p', type: 'number' }] }, // 非 mcp__
    ],
    lastArgs: {
      'mcp__aireview-mcp__list_issues': { page: 2 },
      pwsh: { command: 'x' }, // 非 mcp__ 丢弃
      'mcp__a__b': 'not-an-object',
    },
  })
  assert.equal(merged.shortcuts.length, 1)
  const card = merged.shortcuts[0]
  assert.equal(card.name, '待处理 issue')
  assert.equal(card.dynamic[0].integer, true)
  assert.equal(card.dynamic[0].min, 1)
  assert.deepEqual(card.dynamic[1].options, ['pending', '1'])
  assert.deepEqual(merged.lastArgs, { 'mcp__aireview-mcp__list_issues': { page: 2 } })
  assert.deepEqual(normalizeStore(undefined).shortcuts, [])
  assert.deepEqual(normalizeStore(undefined).lastArgs, {})
})

test('renderTemplate：变量 / 循环 / 条件 / 深层字段 / 兜底', () => {
  const data = {
    projectId: 'jxqyxh',
    result: {
      items: [
        { issue_id: 'a', severity: 'high', notes: null },
        { issue_id: 'b', severity: 'low', notes: '看这里' },
      ],
      total: 2,
    },
  }
  const tpl = '项目 {{projectId}}（{{result.total}} 条）\n{{#each result.items}}- {{@index}} {{issue_id}}/{{severity}}{{#if notes}} 备注:{{notes}}{{/if}}\n{{/each}}{{^if result.items}}（无）{{/if}}'
  const out = renderTemplate(tpl, data)
  assert.match(out, /项目 jxqyxh（2 条）/)
  assert.match(out, /- 0 a\/high/)
  assert.match(out, /- 1 b\/low 备注:看这里/)
  // 空数组走兜底
  assert.equal(renderTemplate('{{#each list}}x{{/each}}{{^if list}}（无）{{/if}}', { list: [] }), '（无）')
  // 缺字段 → 空串，不抛错
  assert.equal(renderTemplate('[{{a.b.c}}]', {}), '[]')
  // else 分支
  assert.equal(renderTemplate('{{#if ok}}Y{{else}}N{{/if}}', { ok: false }), 'N')
  // 注释被丢弃
  assert.equal(renderTemplate('a{{! 忽略我 }}b', {}), 'ab')
  // 对象值按 JSON 缩进输出
  assert.match(renderTemplate('{{obj}}', { obj: { a: 1 } }), /"a": 1/)
})


// ── DSH 官方工具识别：从官方包源码里抽工具名 ──────────────────────────────
test('extractToolNames：defineTool / tools.register 的字面量名字', () => {
  const src = `
    ctx.tools.register(defineTool({ name: "read", description: "Read a file", parameters: {} }))
    ctx.tools.register({ name: 'mcp_reconnect', description: '手动重连', parameters: {} })
  `
  assert.deepEqual([...extractToolNames(src)].sort(), ['mcp_reconnect', 'read'])
})

test('extractToolNames：常量间接写法（name: EXIT_PLAN_MODE）', () => {
  const src = `
    const EXIT_PLAN_MODE = "exit_plan_mode"
    function apply(ctx) { ctx.tools.register(defineTool({ name: EXIT_PLAN_MODE, description: "x" })) }
  `
  assert.deepEqual([...extractToolNames(src)], ['exit_plan_mode'])
})

test('extractToolNames：配置驱动的名字（toolName 的 Config 默认值）', () => {
  const src = `
    const Config = z.object({ toolName: z.string().default("workflow") })
    function apply(ctx) { ctx.tools.register(defineTool({ name: toolName, description: "x" })) }
  `
  assert.deepEqual([...extractToolNames(src)], ['workflow'])
})

test('extractToolNames：普通对象的 name 不应被当成工具名', () => {
  const src = `
    const section = { name: "plan-review", description: "a prompt section" }
    ctx.systemPrompt.section(section)
  `
  assert.deepEqual([...extractToolNames(src)], [])
})

test('SEED_OFFICIAL_TOOLS：只含 DSH 自带工具（不含本插件自己的工具）', () => {
  assert.ok(SEED_OFFICIAL_TOOLS.includes('read'))
  assert.ok(SEED_OFFICIAL_TOOLS.includes('subagent'))
  assert.ok(SEED_OFFICIAL_TOOLS.includes('exit_plan_mode'))
  assert.ok(!SEED_OFFICIAL_TOOLS.includes('mcp_reconnect'))
})
