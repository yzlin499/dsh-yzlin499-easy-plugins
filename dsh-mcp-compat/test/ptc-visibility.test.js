// DSH 0.4.1 PTC 根兼容性单测：模拟原生 ToolsService 的根语义。
//   · native 根：getAll(scope) 列出可见注册项；
//   · PTC 根：getAll(agent) 只有 run_code，注册项要经 getRegistration(name, agent) 探测（尊重 restrict）；
//   · restrict({ deny }) 允许 deny 尚未注册的名字，但拒绝保留名 run_code。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractPtcSdkToolNames,
  hiddenToolsForWorkspace,
  isPtcRootListing,
  mergeDeny,
  planAgentRestriction,
  visibleToolDefinitions,
} from '../index.js'

const ROOTS = ['D:\\work\\projA', 'D:\\work\\projB']
const CWD = 'D:\\work\\projA'
const RUN_CODE = { name: 'run_code', description: 'PTC program entry' }
const DEF = (name, description = name + ' desc') => ({ name, description })

// 测试替身：按真实 ToolsService 的语义实现 getAll / getRegistration / restrict。
const createPtcTools = ({ registrations = [], unscopedPtc = false, withGetRegistration = true } = {}) => {
  const regs = new Map(registrations.map((definition) => [definition.name, definition]))
  const deniedByScope = new Map()
  const restrictCalls = []
  const tools = {
    getAll(scope) {
      if (scope === undefined) return unscopedPtc ? [RUN_CODE] : [...regs.values()]
      return [RUN_CODE] // agent 作用域选中 PTC 根：根列表只有 run_code
    },
    restrict(scope, filter) {
      // 模拟 ToolsService.restrict()：scope 必填、filter 非空、拒绝 run_code、deny 可命名未注册工具。
      if (scope === undefined) throw new Error('tools.restrict() requires a scoped context')
      if (!filter || (filter.allow === undefined && filter.deny === undefined)) throw new Error('tools.restrict({}) is a no-op')
      const named = [...(filter.allow ?? []), ...(filter.deny ?? [])]
      if (named.includes('run_code')) {
        throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"; restrict the tools programs call instead')
      }
      const deny = [...(filter.deny ?? [])]
      if (!deniedByScope.has(scope)) deniedByScope.set(scope, new Set())
      for (const name of deny) deniedByScope.get(scope).add(name)
      restrictCalls.push({ scope, deny })
      return () => { for (const name of deny) deniedByScope.get(scope)?.delete(name) }
    },
    denied(scope) { return new Set(deniedByScope.get(scope) ?? []) },
    restrictCalls,
    regs,
  }
  if (withGetRegistration) {
    tools.getRegistration = (name, scope) => {
      if (typeof name !== 'string' || !regs.has(name)) return undefined
      if (name === 'run_code') return undefined
      if (scope !== undefined && deniedByScope.get(scope)?.has(name)) return undefined // 尊重 restrict
      return regs.get(name)
    }
  }
  return tools
}

const names = (definitions) => definitions.map((definition) => definition.name).sort()
const agent = { session: { id: 'session-1', header: { cwd: CWD } } }

test('isPtcRootListing：根列表出现保留名 run_code 即判定为 PTC 根', () => {
  assert.equal(isPtcRootListing([RUN_CODE]), true)
  assert.equal(isPtcRootListing([DEF('read'), RUN_CODE]), true)
  assert.equal(isPtcRootListing([DEF('read'), DEF('mcp__ue__play')]), false)
  assert.equal(isPtcRootListing([]), false)
  assert.equal(isPtcRootListing(null), false)
  assert.equal(isPtcRootListing([{ name: 'run_code_tool' }]), false)
})

test('visibleToolDefinitions：PTC 根 getAll(agent)=[run_code]，改用 getRegistration 探测并尊重 restrict', () => {
  const tools = createPtcTools({
    registrations: [
      DEF('mcp__ue__play'),
      DEF('mcp__rider__build'),
      DEF('mcp__rea__one'),
      DEF('mcp__rea__two'),
      DEF('my_plugin_tool'),
    ],
  })
  // 先断言替身本身具备 0.4.1 PTC 根语义：getAll(agent) 只返回 run_code
  assert.deepEqual(tools.getAll(agent), [RUN_CODE])
  assert.deepEqual(tools.getAll(), tools.regs.size ? [...tools.regs.values()] : [])
  const candidates = ['mcp__ue__play', 'mcp__rider__build', 'mcp__rea__one', 'mcp__rea__two', 'my_plugin_tool', 'run_code', 'never_seen', '', null]

  const before = visibleToolDefinitions(tools, agent, candidates)
  assert.equal(before.ok, true)
  assert.equal(before.ptc, true)
  assert.deepEqual(names(before.definitions), ['mcp__rea__one', 'mcp__rea__two', 'mcp__rider__build', 'mcp__ue__play', 'my_plugin_tool'])
  assert.equal(names(before.definitions).includes('run_code'), false)
  assert.equal(names(before.definitions).includes('never_seen'), false)

  // 装一层 deny：getRegistration 对这两个名字返回 undefined（真实 restrict 语义）
  const dispose = tools.restrict(agent, { deny: ['mcp__rider__build', 'mcp__rea__one'] })
  const after = visibleToolDefinitions(tools, agent, candidates)
  assert.equal(after.ok, true)
  assert.equal(after.ptc, true)
  assert.deepEqual(names(after.definitions), ['mcp__rea__two', 'mcp__ue__play', 'my_plugin_tool'])
  // 服务器可见性判断：整台服务器工具都被挡才隐藏；还有可见工具的不隐藏
  const visibleSet = new Set(names(after.definitions))
  const isHidden = (known) => !known.some((toolName) => visibleSet.has(toolName))
  assert.equal(isHidden(['mcp__rider__build']), true)
  assert.equal(isHidden(['mcp__rea__one', 'mcp__rea__two']), false)
  assert.equal(isHidden(['mcp__ue__play']), false)
  dispose()
  const restored = visibleToolDefinitions(tools, agent, candidates)
  assert.equal(names(restored.definitions).includes('mcp__rider__build'), true)
})

test('visibleToolDefinitions：native 根保持 getAll(agent) 原路径，不调用 getRegistration', () => {
  const nativeList = [DEF('read'), DEF('mcp__ue__play')]
  const nativeTools = {
    getAll(scope) { return scope === undefined ? [DEF('mcp__ue__play')] : nativeList },
    getRegistration() { throw new Error('native 路径不应逐个探测 getRegistration') },
  }
  const visible = visibleToolDefinitions(nativeTools, agent, ['never_seen'])
  assert.equal(visible.ok, true)
  assert.equal(visible.ptc, false)
  assert.deepEqual(names(visible.definitions), ['mcp__ue__play', 'read'])
})

test('visibleToolDefinitions：PTC 根缺少 getRegistration / 根不可用时 ok=false（调用方保守处理）', () => {
  const noProbe = visibleToolDefinitions(createPtcTools({ registrations: [DEF('mcp__ue__play')], withGetRegistration: false }), agent, ['mcp__ue__play'])
  assert.equal(noProbe.ok, false)
  assert.equal(noProbe.ptc, true)
  const broken = { getAll() { throw new Error('cannot get required service "tools" in inactive context') } }
  const unavailable = visibleToolDefinitions(broken, agent, ['mcp__ue__play'])
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.ptc, false)
})

test('mergeDeny：即使 known 里列了 run_code，也永不把保留名交给 restrict', () => {
  assert.deepEqual(mergeDeny(['run_code', 'mcp__a__x'], ['run_code', 'mcp__b__y'], new Set(['run_code', 'mcp__a__x', 'mcp__b__y'])), ['mcp__a__x', 'mcp__b__y'])
  assert.deepEqual(mergeDeny(['run_code'], ['run_code'], new Set(['run_code'])), [])
})

test('planAgentRestriction：PTC 根下跨工作区隔离 / 禁用 / 默认关 / 工作区启用 / 会话注入按旧语义生效', () => {
  const tools = createPtcTools({
    registrations: [
      DEF('mcp__ue__play'),
      DEF('mcp__rider__build'),
      DEF('mcp__rea__one'),
      DEF('mcp__rea__two'),
      DEF('my_plugin_tool'),
    ],
  })
  const definitions = [...tools.regs.values()]
  const projectTools = [
    { name: 'mcp__ue__play', workspaceRoot: 'D:\\work\\projA' },
    { name: 'mcp__rider__build', workspaceRoot: 'D:\\work\\projB' },
  ]
  // 工作区禁用 ue__play；默认关 rea 整台服务器 + my_plugin_tool；本工作区勾回 rea__two
  const entries = [{ path: 'd:\\work\\proja', disabled: ['mcp__ue__play'], enabled: ['mcp__rea__two'] }]
  const policy = { servers: ['rea'], tools: ['my_plugin_tool'] }
  const hidden = [...hiddenToolsForWorkspace(entries, policy, definitions, CWD, ROOTS)].sort()
  assert.deepEqual(hidden, ['mcp__rea__one', 'mcp__ue__play', 'my_plugin_tool'])
  const candidates = [...tools.regs.keys(), 'run_code', 'stale_tool']

  const plan = planAgentRestriction({
    tools, agent, projectTools, cwd: CWD, workspaceHidden: hidden, injected: undefined, currentDeny: [], candidateNames: candidates,
  })
  assert.equal(plan.visibility.ok, true)
  assert.equal(plan.visibility.ptc, true)
  // 跨工作区(rider) + 本工作区禁用(ue) + 默认关(rea__one / my_plugin_tool) 都在 deny 里，从 getAll(agent) 的 run_code 之外补齐
  assert.deepEqual([...plan.deny].sort(), ['mcp__rea__one', 'mcp__rider__build', 'mcp__ue__play', 'my_plugin_tool'])
  assert.equal(plan.deny.includes('run_code'), false)
  assert.equal(plan.deny.includes('mcp__rea__two'), false) // 本工作区勾回（enabled）
  // deny 能真正装上（fake restrict 会拒绝 run_code；通过了说明没有把根入口传给 restrict）
  assert.equal(tools.restrictCalls.length, 0)
  const dispose = tools.restrict(agent, { deny: plan.deny })
  assert.equal(tools.restrictCalls.length, 1)
  const afterDeny = visibleToolDefinitions(tools, agent, candidates)
  assert.deepEqual(names(afterDeny.definitions), ['mcp__rea__two'])
  dispose()

  // 再次计算（当前限制仍在）：已知名要并上 currentDeny，否则已被挡掉的 mcp__* 会被 mergeDeny 误删
  const dispose2 = tools.restrict(agent, { deny: plan.deny })
  const again = planAgentRestriction({
    tools, agent, projectTools, cwd: CWD, workspaceHidden: hidden, injected: undefined, currentDeny: plan.deny, candidateNames: candidates,
  })
  assert.deepEqual([...again.deny].sort(), [...plan.deny].sort())
  dispose2()

  // 会话临时注入：注入的工具从 deny 里排除
  const dispose3 = tools.restrict(agent, { deny: plan.deny })
  const injected = new Set(['mcp__rea__one', 'mcp__rider__build'])
  const injectedPlan = planAgentRestriction({
    tools, agent, projectTools, cwd: CWD, workspaceHidden: hidden, injected, currentDeny: plan.deny, candidateNames: candidates,
  })
  assert.deepEqual([...injectedPlan.deny].sort(), ['mcp__ue__play', 'my_plugin_tool'])
  dispose3()
})

test('planAgentRestriction：native 根沿用旧口径（known 只认 agent 可见定义 + 当前 deny）', () => {
  const nativeRegs = [DEF('mcp__ue__play'), DEF('mcp__rider__build'), DEF('mcp__rea__one'), DEF('my_plugin_tool')]
  const nativeTools = {
    getAll(scope) { return scope === undefined ? nativeRegs : nativeRegs },
    getRegistration(name) { return nativeRegs.find((definition) => definition.name === name) },
  }
  const projectTools = [
    { name: 'mcp__ue__play', workspaceRoot: 'D:\\work\\projA' },
    { name: 'mcp__rider__build', workspaceRoot: 'D:\\work\\projB' },
  ]
  const plan = planAgentRestriction({
    tools: nativeTools,
    agent,
    projectTools,
    cwd: CWD,
    workspaceHidden: ['mcp__rea__one', 'my_plugin_tool', 'ghost_tool'],
    injected: undefined,
    currentDeny: [],
    candidateNames: ['ghost_tool', 'mcp__rider__build'],
  })
  assert.equal(plan.visibility.ok, true)
  assert.equal(plan.visibility.ptc, false)
  // native 下 known 不含候选中未对 agent 可见的 ghost_tool，保留旧行为：它会被过滤掉
  assert.deepEqual([...plan.deny].sort(), ['mcp__rea__one', 'mcp__rider__build', 'my_plugin_tool'])
  assert.equal(plan.deny.includes('ghost_tool'), false)
})

test('planAgentRestriction：PTC 根下候选目录为空时不因 known 过滤丢掉 deny；无 getRegistration 时也不丢', () => {
  const tools = createPtcTools({ registrations: [DEF('mcp__rider__build'), DEF('mcp__rea__one')], unscopedPtc: true })
  const projectTools = [{ name: 'mcp__rider__build', workspaceRoot: 'D:\\work\\projB' }]
  const emptyKnown = planAgentRestriction({
    tools, agent, projectTools, cwd: CWD, workspaceHidden: ['mcp__rea__one'], injected: undefined, currentDeny: [], candidateNames: [],
  })
  assert.equal(emptyKnown.visibility.ptc, true)
  assert.deepEqual([...emptyKnown.deny].sort(), ['mcp__rea__one', 'mcp__rider__build'])

  const noProbe = createPtcTools({ registrations: [DEF('mcp__rider__build')], withGetRegistration: false })
  const noProbePlan = planAgentRestriction({
    tools: noProbe, agent, projectTools, cwd: CWD, workspaceHidden: ['mcp__rea__one'], injected: undefined, currentDeny: [], candidateNames: ['mcp__rider__build'],
  })
  assert.equal(noProbePlan.visibility.ok, false)
  assert.deepEqual([...noProbePlan.deny].sort(), ['mcp__rea__one', 'mcp__rider__build'])
  assert.equal(noProbePlan.deny.includes('run_code'), false)
})

test('extractPtcSdkToolNames：从 tools:sdk 段抽取绑定名，只当候选不做可见性结论', () => {
  const sdk = [
    '## Writing code for run_code',
    '',
    'Program-only SDK bindings:',
    '',
    'Available `run_code` tool `mcp__ue__play`:',
    '',
    'Play a level.',
    '```ts',
    'tools.mcp__ue__play: (args: Record<string, never>) => Promise<string>',
    '```',
    '',
    'Available `run_code` tool `my_plugin_tool`:',
    'Available `run_code` tool `run_code`:',
    'Some description mentioning Available `run_code` tool `fake_tool`: not a heading',
    '  Available `run_code` tool `mcp__rea__one`:  ',
  ].join('\n')
  assert.deepEqual(extractPtcSdkToolNames(sdk), ['mcp__ue__play', 'my_plugin_tool', 'mcp__rea__one'])
  assert.deepEqual(extractPtcSdkToolNames('plain text without sdk'), [])
  assert.deepEqual(extractPtcSdkToolNames(''), [])
})
