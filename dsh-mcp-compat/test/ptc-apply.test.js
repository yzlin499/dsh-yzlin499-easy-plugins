// apply() 级集成测试：用假 Host + 假 PTC ToolsService 驱动真实插件闭包，
// 验证 PTC 会话下限制层安装 / 提示词隐藏 / 面板数据源都按预期工作。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, pathKey } from '../index.js'

const RUN_CODE = { name: 'run_code', description: 'PTC program entry' }
const DEF = (name, description = name + ' desc') => ({ name, description })

// 假 ToolsService：unscoped 选 native 根（列全局注册项），agent 作用域选 PTC 根（只有 run_code）。
const createHostTools = (registrations) => {
  const regs = new Map(registrations.map((definition) => [definition.name, definition]))
  const deniedByScope = new Map()
  const restrictCalls = []
  return {
    getAll(scope) {
      if (scope === undefined) return [...regs.values()]
      return [RUN_CODE]
    },
    getRegistration(name, scope) {
      if (name === 'run_code' || !regs.has(name)) return undefined
      if (scope !== undefined && deniedByScope.get(scope)?.has(name)) return undefined
      return regs.get(name)
    },
    register(definition) {
      regs.set(definition.name, definition)
      return () => { if (regs.get(definition.name) === definition) regs.delete(definition.name) }
    },
    restrict(scope, filter) {
      const named = [...(filter.allow ?? []), ...(filter.deny ?? [])]
      if (named.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
      const deny = [...(filter.deny ?? [])]
      if (!deniedByScope.has(scope)) deniedByScope.set(scope, new Set())
      for (const name of deny) deniedByScope.get(scope).add(name)
      restrictCalls.push({ scope, deny })
      return () => { for (const name of deny) deniedByScope.get(scope)?.delete(name) }
    },
    redirectTo(agent) { return { restrict: (filter) => this.restrict(agent, filter) } },
    restrictCalls,
    regs,
  }
}

const createHost = (tools, { agents, routes, handlers }) => ({
  tools,
  agents: { list: () => agents },
  sessions: { list: () => [] },
  commands: { register: () => () => {} },
  llm: {},
  loader: { import: async () => ({ default: { name: 'mcp-client', inject: [], Config: {}, apply() {} } }) },
  get(service) {
    if (service === 'workspaceRegistry') {
      return {
        list: () => [{ path: agents[0]._projA }, { path: agents[0]._projB }],
        environments: { mainDirectory: () => undefined },
      }
    }
    if (service === 'mcpManager') {
      return { list: () => [{ name: 'yzl-dashboard', status: { state: 'disabled', toolCount: 0 } }] }
    }
    return undefined
  },
  inject(names, callback) {
    if (names.includes('webServer')) {
      callback({ webServer: { register: (route) => { routes.push(route); return () => {} } } })
    }
  },
  on(event, handler) {
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
    return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1) }
  },
  effect(setup) {
    const dispose = setup()
    this._disposers.push(typeof dispose === 'function' ? dispose : () => {})
    return dispose ?? (() => {})
  },
  plugin() { return { dispose: async () => {} } },
  _disposers: [],
})

test('apply：PTC 会话下限制层 / 提示词隐藏 / 面板数据源一致生效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-compat-ptc-apply-'))
  const projA = join(root, 'projA')
  const projB = join(root, 'projB')
  const home = join(root, 'home')
  mkdirSync(projA); mkdirSync(join(projA, 'sub'))
  mkdirSync(projB); mkdirSync(home)
  writeFileSync(join(projA, '.mcp.json'), JSON.stringify({ mcpServers: { ue: { command: 'node', args: ['ue.js'] } } }))
  writeFileSync(join(projB, '.mcp.json'), JSON.stringify({ mcpServers: { rider: { command: 'node', args: ['rider.js'] } } }))
  writeFileSync(join(home, 'mcp-compat.json'), JSON.stringify({
    scanners: ['claude'],
    defaultOffServers: ['rea', 'yzl-dashboard'],
    defaultOffTools: ['my_plugin_tool'],
    workspaceTools: [{ path: pathKey(projA), disabled: ['mcp__ue__compile'], enabled: ['mcp__rea__two'] }],
  }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const tools = createHostTools([
    DEF('mcp__ue__play'),
    DEF('mcp__ue__compile'),
    DEF('mcp__rider__build'),
    DEF('mcp__rea__one'),
    DEF('mcp__rea__two'),
    DEF('my_plugin_tool'),
  ])
  const agent = {
    session: { id: 'session-1', header: { cwd: join(projA, 'sub') } },
    _projA: projA,
    _projB: projB,
  }
  // 第二个工作区的会话也活着：projB 的项目级服务器（rider）因此会被挂载，靠 per-agent deny 隔离
  const agentB = {
    session: { id: 'session-2', header: { cwd: projB } },
    _projA: projA,
    _projB: projB,
  }
  agent.ctx = { tools: tools.redirectTo(agent) }
  agentB.ctx = { tools: tools.redirectTo(agentB) }
  const routes = []
  const handlers = new Map()
  const ctx = createHost(tools, { agents: [agent, agentB], routes, handlers })
  try {
    await apply(ctx)
    // sync() 是 fire-and-forget：等它挂载（假 client 立即完成）并装上限制层
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.ok(tools.restrictCalls.length >= 1, 'PTC 会话下应当调用 agent.ctx.tools.restrict')
    for (const call of tools.restrictCalls) assert.equal(call.deny.includes('run_code'), false)
    const denyA = tools.restrictCalls.filter((call) => call.scope === agent).at(-1)?.deny ?? []
    const deny = new Set(denyA)
    assert.deepEqual([...deny].sort(), ['mcp__rea__one', 'mcp__rider__build', 'mcp__ue__compile', 'my_plugin_tool'])
    const denyB = tools.restrictCalls.filter((call) => call.scope === agentB).at(-1)?.deny ?? []
    assert.deepEqual([...denyB].sort(), ['mcp__rea__one', 'mcp__rea__two', 'mcp__ue__compile', 'mcp__ue__play', 'my_plugin_tool'])
    // getRegistration 真实语义：被挡的不可见，本工作区 enabled / 正常工具仍可见
    assert.equal(tools.getRegistration('mcp__rider__build', agent), undefined)
    assert.equal(tools.getRegistration('mcp__ue__compile', agent), undefined)
    assert.equal(tools.getRegistration('mcp__rea__one', agent), undefined)
    assert.equal(tools.getRegistration('my_plugin_tool', agent), undefined)
    assert.ok(tools.getRegistration('mcp__ue__play', agent))
    assert.ok(tools.getRegistration('mcp__rea__two', agent))
    assert.ok(tools.getRegistration('mcp_reconnect', agent)) // 本插件注册的全局系统工具照常可见
    assert.equal(tools.getRegistration('run_code', agent), undefined)

    // 系统提示词瀑布流：只隐藏真正不可见的服务器（rider 跨工作区 / yzl-dashboard 默认关且无工具 / rea__one 被挡但 rea__two enabled）
    const assemble = handlers.get('system-prompt/assemble')[0]
    const assembly = {
      sections: [
        { name: 'mcp-resource-servers', text: 'Use read_mcp_resource with one of these names as the server argument: ["rea","rider","ue","yzl-dashboard"].' },
        { name: 'mcp:rea', text: 'rea instructions' },
        { name: 'mcp:rider', text: 'rider instructions' },
        { name: 'mcp:ue', text: 'ue instructions' },
        { name: 'mcp:yzl-dashboard', text: 'dashboard instructions' },
      ],
    }
    const presented = await assemble({}, { agent }, async () => assembly)
    const sectionText = Object.fromEntries(presented.sections.map((section) => [section.name, section.text]))
    assert.ok(sectionText['mcp-resource-servers'].includes('["rea","ue"]'), sectionText['mcp-resource-servers'])
    assert.equal(sectionText['mcp:rider'], '')
    assert.equal(sectionText['mcp:yzl-dashboard'], '')
    assert.equal(sectionText['mcp:rea'], 'rea instructions')
    assert.equal(sectionText['mcp:ue'], 'ue instructions')

    // 面板 / 设置数据源：PTC 根下仍列出 MCP 与插件系统工具，不列 run_code
    const callRoute = async (url) => {
      let body = ''
      const res = { writeHead() {}, end(chunk) { body = chunk } }
      const route = routes.find((candidate) => candidate.path === '/mcp-compat')
      await route.handler({ url, method: 'GET' }, res)
      return JSON.parse(body)
    }
    const panel = await callRoute('/mcp-compat/tools?workspacePath=' + encodeURIComponent(projA))
    assert.equal(panel.ok, true)
    const panelServers = panel.servers.map((server) => server.name).sort()
    assert.deepEqual(panelServers, ['rea', 'ue', 'yzl-dashboard'])
    const ue = panel.servers.find((server) => server.name === 'ue')
    assert.deepEqual(ue.tools.map((tool) => [tool.name, tool.disabled]), [['mcp__ue__compile', true], ['mcp__ue__play', false]])
    const systemNames = panel.system.tools.map((tool) => tool.name).sort()
    assert.ok(systemNames.includes('my_plugin_tool'))
    assert.ok(systemNames.includes('mcp_reconnect'))
    assert.equal(systemNames.includes('run_code'), false)
    assert.equal(panel.system.tools.find((tool) => tool.name === 'my_plugin_tool').disabled, true)
    assert.equal(panel.system.tools.find((tool) => tool.name === 'mcp_reconnect').disabled, false)

    const config = await callRoute('/mcp-compat/config')
    const configSystemNames = config.systemTools.map((tool) => tool.name)
    assert.ok(configSystemNames.includes('my_plugin_tool'))
    assert.ok(configSystemNames.includes('mcp_reconnect'))
    assert.equal(configSystemNames.includes('run_code'), false)
    const configServerNames = config.servers.map((server) => server.name).sort()
    assert.deepEqual(configServerNames, ['rea', 'yzl-dashboard'])
    assert.deepEqual(config.defaultOffTools, ['my_plugin_tool'])
  } finally {
    for (const dispose of ctx._disposers.reverse()) { try { await dispose() } catch {} }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

// 假 ToolsService（native 根）：getAll(agent) 列出该 agent 的可见注册项（restrict 后从列表消失）。
const createNativeHostTools = (registrations) => {
  const regs = new Map(registrations.map((definition) => [definition.name, definition]))
  const deniedByScope = new Map()
  const restrictCalls = []
  return {
    getAll(scope) {
      const entries = [...regs.values()]
      if (scope === undefined) return entries
      const denied = deniedByScope.get(scope)
      return entries.filter((definition) => !denied?.has(definition.name))
    },
    getRegistration(name, scope) {
      if (!regs.has(name) || name === 'run_code') return undefined
      if (scope !== undefined && deniedByScope.get(scope)?.has(name)) return undefined
      return regs.get(name)
    },
    register(definition) {
      regs.set(definition.name, definition)
      return () => { if (regs.get(definition.name) === definition) regs.delete(definition.name) }
    },
    restrict(scope, filter) {
      const named = [...(filter.allow ?? []), ...(filter.deny ?? [])]
      if (named.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
      const deny = [...(filter.deny ?? [])]
      if (!deniedByScope.has(scope)) deniedByScope.set(scope, new Set())
      for (const name of deny) deniedByScope.get(scope).add(name)
      restrictCalls.push({ scope, deny })
      return () => { for (const name of deny) deniedByScope.get(scope)?.delete(name) }
    },
    redirectTo(agent) { return { restrict: (filter) => this.restrict(agent, filter) } },
    restrictCalls,
    regs,
  }
}

test('apply：native（standard）会话旧行为不回归（限制 / 提示词 / 面板）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-compat-native-apply-'))
  const projA = join(root, 'projA')
  const projB = join(root, 'projB')
  const home = join(root, 'home')
  mkdirSync(projA); mkdirSync(join(projA, 'sub')); mkdirSync(projB); mkdirSync(home)
  writeFileSync(join(projA, '.mcp.json'), JSON.stringify({ mcpServers: { ue: { command: 'node', args: ['ue.js'] } } }))
  writeFileSync(join(projB, '.mcp.json'), JSON.stringify({ mcpServers: { rider: { command: 'node', args: ['rider.js'] } } }))
  writeFileSync(join(home, 'mcp-compat.json'), JSON.stringify({
    scanners: ['claude'],
    defaultOffServers: ['rea'],
    defaultOffTools: ['my_plugin_tool'],
    workspaceTools: [{ path: pathKey(projA), disabled: ['mcp__ue__compile'], enabled: ['mcp__rea__two'] }],
  }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const tools = createNativeHostTools([
    DEF('mcp__ue__play'),
    DEF('mcp__ue__compile'),
    DEF('mcp__rider__build'),
    DEF('mcp__rea__one'),
    DEF('mcp__rea__two'),
    DEF('my_plugin_tool'),
  ])
  const agent = { session: { id: 'session-1', header: { cwd: join(projA, 'sub') } }, _projA: projA, _projB: projB }
  const agentB = { session: { id: 'session-2', header: { cwd: projB } }, _projA: projA, _projB: projB }
  agent.ctx = { tools: tools.redirectTo(agent) }
  agentB.ctx = { tools: tools.redirectTo(agentB) }
  const routes = []
  const handlers = new Map()
  const ctx = createHost(tools, { agents: [agent, agentB], routes, handlers })
  try {
    await apply(ctx)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const denyA = new Set(tools.restrictCalls.filter((call) => call.scope === agent).at(-1)?.deny ?? [])
    assert.deepEqual([...denyA].sort(), ['mcp__rea__one', 'mcp__rider__build', 'mcp__ue__compile', 'my_plugin_tool'])
    assert.equal(tools.getRegistration('mcp__rider__build', agent), undefined)
    assert.ok(tools.getRegistration('mcp__ue__play', agent))
    assert.ok(tools.getRegistration('mcp__rea__two', agent))
    const assemble = handlers.get('system-prompt/assemble')[0]
    const assembly = {
      sections: [
        { name: 'mcp-resource-servers', text: 'as the server argument: ["rea","rider","ue"].' },
        { name: 'mcp:rider', text: 'rider instructions' },
        { name: 'mcp:rea', text: 'rea instructions' },
      ],
    }
    const presented = await assemble({}, { agent }, async () => assembly)
    const sectionText = Object.fromEntries(presented.sections.map((section) => [section.name, section.text]))
    assert.ok(sectionText['mcp-resource-servers'].includes('["rea","ue"]'))
    assert.equal(sectionText['mcp:rider'], '')
    assert.equal(sectionText['mcp:rea'], 'rea instructions')

    let body = ''
    const route = routes.find((candidate) => candidate.path === '/mcp-compat')
    await route.handler({ url: '/mcp-compat/tools?workspacePath=' + encodeURIComponent(projA), method: 'GET' }, { writeHead() {}, end(chunk) { body = chunk } })
    const panel = JSON.parse(body)
    assert.equal(panel.ok, true)
    assert.deepEqual(panel.servers.map((server) => server.name).sort(), ['rea', 'ue', 'yzl-dashboard'])
    const systemNames = panel.system.tools.map((tool) => tool.name).sort()
    assert.ok(systemNames.includes('my_plugin_tool'))
    assert.ok(systemNames.includes('mcp_reconnect'))
    assert.equal(systemNames.includes('run_code'), false)
  } finally {
    for (const dispose of ctx._disposers.reverse()) { try { await dispose() } catch {} }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})
