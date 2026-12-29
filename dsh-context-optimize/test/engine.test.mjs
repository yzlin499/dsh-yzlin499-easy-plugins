import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, apply, buildBaseConfig } from '../compaction.js'
import { configureSpans, spanStore } from '../lib/spans.js'
import { getSpan, listSpans, pendingSpan, requestFold, resetStore } from '../lib/store.js'

/**
 * 用假 ctx 把 compaction.js 的接线跑通：确认
 *   1. 它真的去 loader.import 了两个官方包；
 *   2. 它挂载的是一个继承自 basic 的子类；
 *   3. 折叠准入（首折放行 / 之后要够工具步）真的生效；
 *   4. 主动折叠走官方 context-overflow 分支（水位以下也真折）；
 *   5. 巡航成功时卡片带 claim/结论/证据，系统提示词不进卡片；
 *   6. 两段式登记：compaction/end 没 error 才转正。
 * 这不能替代"真机挂载"，但能把接线错误挡在安装之前。
 */

function makeFakeCtx(llmStream) {
  const listeners = new Map()
  const mounted = []
  const calls = []
  const ctx = {
    loader: {
      async import(name) {
        if (name === '@deepseek-ai/dsh-compaction-basic') {
          class FakeBase {
            constructor(innerCtx, config) {
              FakeBase.lastConfig = config
              this.ctx = innerCtx
            }
            async compactIfNeeded(agent, trigger) {
              calls.push(trigger)
              return { shadowedSeqs: [1, 2], shadowedRange: { start: 1, end: 2 }, shadowedTokenCount: 900 }
            }
            async summarize() { return { summary: [{ type: 'text', text: 'base' }] } }
            async compactNow(agent) {
              calls.push('compactNow')
              return { shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 }, shadowedTokenCount: 10 }
            }
          }
          return { BasicCompactionEngine: FakeBase, default: FakeBase }
        }
        if (name === '@deepseek-ai/dsh-llm') {
          class FakeAssembler {
            constructor() { this.texts = []; this.finish = { kind: 'stop' }; this.usage = { totalTokens: 1 } }
            push(chunk) { if (chunk && typeof chunk.text === 'string') this.texts.push(chunk.text) }
            blocks() { return this.texts.map((text) => ({ type: 'text', text })) }
          }
          return { BlockAssembler: FakeAssembler }
        }
        throw new Error(`unexpected import ${name}`)
      },
    },
    llm: { stream: llmStream },
    logger: { info() {}, warn() {} },
    plugin(pluginClass) { mounted.push(pluginClass) },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    get(name) {
      if (name === 'commands') return ctx._commands
      if (name === 'compaction') return ctx._compaction
      if (name === 'subagents') return ctx._subagents
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 4321 }) }
      return undefined
    },
    effect(fn) { return fn() },
    _listeners: listeners,
    _mounted: mounted,
    _calls: calls,
    _commands: undefined,
    _compaction: undefined,
    _subagents: undefined,
  }
  return ctx
}

function fire(ctx, event, ...args) {
  for (const handler of ctx._listeners.get(event) ?? []) handler(...args)
}

const agent = {
  session: {
    id: 'sess-1',
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
    toolHistory: () => [],
  },
}

const session = { id: 'sess-1' }

const regionInput = {
  messages: [
    {
      role: 'system',
      content: [{ type: 'text', text: 'You are a coding agent. Read AGENTS.md and dsh-context-optimize/compaction.js first.' }],
    },
    { role: 'user', content: [{ type: 'text', text: '修好 dsh-mcp-compat 的输出模板' }] },
    { role: 'tool', content: [{ type: 'text', text: 'Error: ERR_MODULE_NOT_FOUND x' }] },
    { role: 'assistant', content: [{ type: 'text', text: '决定改成三档渲染' }] },
  ],
}

test('apply 挂载一个继承自 basic 的子类，并注入官方 Config 之外的默认值', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: 一句话\nOPEN: (none)' } })
  await apply(ctx, { minToolStepsBetweenFolds: 2, persist: false })
  assert.equal(ctx._mounted.length, 1)
  const Engine = ctx._mounted[0]
  assert.equal(typeof Engine, 'function')

  const instance = new Engine(ctx)
  // 高频默认：25% 水位 + 官方保留/余量；auto 打开
  assert.deepEqual(Engine.lastConfig, {
    auto: true,
    thresholdRatio: 0.25,
    retainTail: true,
    retainRatio: 0.16,
    headroomTokens: 65536,
  })
  assert.equal(instance.toolStepsSinceFold.size, 0)
})

test('自动折叠水位与保留策略可配置，并原样传给官方 basic', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, {
    thresholdRatio: 0.2,
    retainRatio: 0.1,
    headroomTokens: 4096,
    minToolStepsBetweenFolds: 1,
    persist: false,
  })
  new (ctx._mounted[0])(ctx)
  assert.deepEqual(ctx._mounted[0].lastConfig, {
    auto: true,
    thresholdRatio: 0.2,
    retainTail: true,
    retainRatio: 0.1,
    headroomTokens: 4096,
  })
})

test('官方 basic 配置：不再携带已移除的 compactionRetries，且显式保留原始尾部', () => {
  assert.equal(Object.hasOwn(DEFAULTS, 'compactionRetries'), false)
  const config = buildBaseConfig(DEFAULTS)
  assert.equal(Object.hasOwn(config, 'compactionRetries'), false)
  assert.equal(config.retainTail, true)
  assert.equal(config.retainRatio, 0.16)
  assert.equal(config.thresholdRatio, 0.25)
  assert.equal(config.headroomTokens, 65536)
})

test('运行期状态发布给 Host：阈值、步数闸门与最近触发来源', async () => {
  resetStore()
  delete globalThis.__dcoRuntime
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, { persist: false })
  const engine = new (ctx._mounted[0])(ctx)
  await engine.compactIfNeeded(agent, 'pressure', { aborted: false })
  const state = globalThis.__dcoRuntime.sessions['sess-1']
  assert.equal(state.thresholdRatio, 0.25)
  assert.equal(state.retainRatio, 0.16)
  assert.equal(state.minToolSteps, 3)
  assert.equal(state.stepsSinceFold, 0)
  assert.equal(state.lastTrigger, 'pressure')
  assert.equal(state.activeTrigger, null)

  requestFold('sess-1')
  await engine.compactIfNeeded(agent, 'pressure', { aborted: false })
  assert.equal(globalThis.__dcoRuntime.sessions['sess-1'].lastTrigger, 'manual')
})

test('折叠准入：首折放行；之后不足工具步则拒绝；够了再放行', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, { minToolStepsBetweenFolds: 3, persist: false })
  const Engine = ctx._mounted[0]
  const engine = new Engine(ctx)
  const signal = { aborted: false }

  const first = await engine.compactIfNeeded(agent, 'pressure', signal)
  assert.notEqual(first, null)
  // 首折走的是原触发（pressure），不是 overflow
  assert.equal(ctx._calls.at(-1), 'pressure')

  assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null)

  fire(ctx, 'session/event', session, { type: 'tool/call' })
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null)

  fire(ctx, 'session/event', session, { type: 'tool/call' })
  fire(ctx, 'session/event', session, { type: 'tool/call' })
  assert.notEqual(await engine.compactIfNeeded(agent, 'pressure', signal), null)

  // 溢出恢复不受闸门限制
  assert.notEqual(await engine.compactIfNeeded(agent, 'context-overflow', signal), null)
})

test('主动折叠：fold_context 排队后走官方 context-overflow 分支（水位以下也真折）', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, { minToolStepsBetweenFolds: 999, persist: false })
  const engine = new (ctx._mounted[0])(ctx)
  const signal = { aborted: false }

  // 先折一次，把「首折放行」用掉
  await engine.compactIfNeeded(agent, 'pressure', signal)
  // 闸门现在要求 999 个工具步：普通压力路径应当直接返回 null
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null)

  // 主 agent 主动请求：必须真的兑现
  requestFold('sess-1')
  const result = await engine.compactIfNeeded(agent, 'pressure', signal)
  assert.notEqual(result, null)
  assert.equal(ctx._calls.at(-1), 'context-overflow')
})

test('PTC 程序内的工具调用（tool/ptc-dispatch-start）也计入工具步闸门', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, { minToolStepsBetweenFolds: 2, persist: false })
  const engine = new (ctx._mounted[0])(ctx)
  const signal = { aborted: false }

  // 首折放行，用掉后闸门要求 2 个工具步
  assert.notEqual(await engine.compactIfNeeded(agent, 'pressure', signal), null)
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null)

  // PTC 下外层 run_code 产生 tool/call，程序内 tools.* 调用产生 ptc-dispatch-start
  fire(ctx, 'session/event', session, { type: 'tool/ptc-dispatch-start' })
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null)
  fire(ctx, 'session/event', session, { type: 'tool/ptc-dispatch-start' })
  assert.notEqual(await engine.compactIfNeeded(agent, 'pressure', signal), null)
})

test('summarize 产出卡片：结论/证据内联，系统提示词不进卡片，登记先挂起', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () {
    yield { text: 'CLAIM: 把输出模板修好了\nCONCLUDE:\n- 模板只能 AI 生成\nOPEN:\n- Windows 路径没验' }
  })
  await apply(ctx, { persist: false })
  const engine = new (ctx._mounted[0])(ctx)

  const result = await engine.summarize(regionInput, agent, undefined)
  assert.equal(result.llmStreamCall, true)
  const text = result.summary[0].text
  assert.ok(text.includes('把输出模板修好了'), '缺少巡航 claim')
  assert.ok(text.includes('## 结论\n- 模板只能 AI 生成'), '缺少结论段（旧版解析后丢弃）')
  assert.ok(text.includes('## 原始请求'), '缺少原始请求段')
  assert.ok(text.includes('## 证据（逐字）'), '缺少逐字证据段')
  assert.ok(text.includes('ERR_MODULE_NOT_FOUND'), '缺少错误抽取')
  assert.ok(text.includes('## 未闭合\n- Windows 路径没验'), '缺少未闭合项')
  assert.ok(text.includes('## 取回'), '缺少取回段')
  assert.match(text, /sp_[0-9a-f]{8}/, '卡片身份行应是 span id')
  assert.ok(!text.includes('AGENTS.md'), '系统提示词里的路径不该进卡片')
  assert.ok(!text.includes('You are a coding agent'), '系统提示词不该进归档')

  // 两段式：只在 pending，工具还读不到
  assert.notEqual(pendingSpan('sess-1'), undefined)
  assert.equal(getSpan('sess-1'), undefined)

  // 宿主提交成功 → 转正，并回填真实区间
  fire(ctx, 'session/event', session, { type: 'compaction/summary', data: { shadowedRange: { start: 5, end: 9 }, shadowedTokenCount: 900, shadowedSeqs: [5, 6, 7, 8, 9] } })
  fire(ctx, 'session/event', session, { type: 'compaction/end', data: { compactionId: 'c1' } })
  const landed = getSpan('sess-1')
  assert.ok(landed !== undefined)
  assert.equal(landed.start, 5)
  assert.equal(landed.end, 9)
  assert.equal(landed.tokens, 900)
  assert.equal(landed.trigger, 'pressure')
  assert.equal(pendingSpan('sess-1'), undefined)
})

test('宿主拒稿（compaction/end 带 error）时账本不显示已折叠', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: x' } })
  await apply(ctx, { persist: false })
  const engine = new (ctx._mounted[0])(ctx)

  await engine.summarize(regionInput, agent, undefined)
  assert.notEqual(pendingSpan('sess-1'), undefined)
  fire(ctx, 'session/event', session, { type: 'compaction/summary', data: { shadowedRange: { start: 1, end: 2 }, shadowedTokenCount: 100, shadowedSeqs: [1, 2] } })
  fire(ctx, 'session/event', session, { type: 'compaction/end', data: { error: { name: 'SurfaceChangedError' } } })
  assert.equal(pendingSpan('sess-1'), undefined)
  assert.deepEqual(listSpans('sess-1'), [])
})

test('summarize 在巡航失败时降级为确定性卡片，不抛错', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { throw new Error('模型 429') })
  await apply(ctx, { persist: false })
  const engine = new (ctx._mounted[0])(ctx)

  const result = await engine.summarize(regionInput, agent, undefined)
  const text = result.summary[0].text
  assert.ok(text.includes('（未标注）'), '降级卡片应标注未取得 claim')
  assert.ok(text.includes('dsh-mcp-compat') || text.includes('ERR_MODULE_NOT_FOUND'))
})

test('summarize 在没有路由时给出清晰错误', async () => {
  resetStore()
  const ctx = makeFakeCtx(async function* () { yield { text: '' } })
  await apply(ctx, { persist: false })
  const engine = new (ctx._mounted[0])(ctx)
  const bareAgent = { session: { id: 'x', requestHeader: () => undefined, toolHistory: () => [] } }
  await assert.rejects(() => engine.summarize(regionInput, bareAgent, undefined), /没有可用的巡航路由/)
})

test('归档落盘：同一 span id 重启后仍能读回（清空内存也一样）', async () => {
  resetStore()
  const root = await mkdtemp(join(tmpdir(), 'dco-spans-'))
  try {
    const ctx = makeFakeCtx(async function* () { yield { text: 'CLAIM: 落盘\nCONCLUDE:\n- A' } })
    await apply(ctx, { spansRoot: root })
    const engine = new (ctx._mounted[0])(ctx)
    const result = await engine.summarize(regionInput, agent, undefined)
    const id = result.summary[0].text.match(/sp_[0-9a-f]{8}/)[0]

    const dirs = await readdir(join(root, 'sess-1'))
    assert.ok(dirs.includes('index.json'))
    assert.ok(dirs.includes(`${id}.txt`))

    // 模拟重启：清空内存，只剩磁盘
    resetStore()
    const loaded = await spanStore().load('sess-1', id)
    assert.ok(loaded !== undefined)
    assert.match(loaded.text, /ERR_MODULE_NOT_FOUND/)
    assert.ok(!loaded.text.includes('You are a coding agent'), '归档不应包含系统提示词')
    assert.match(loaded.card, /## 取回/, '索引里要留下卡片，诊断命令要用')
  } finally {
    configureSpans(null)
    await rm(root, { recursive: true, force: true })
  }
})
