import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../tools.js'
import { excerpts, pickExcerpts, renderTranscript, spanIdOf } from '../lib/archive.js'
import { configureSpans, createSpanStore } from '../lib/spans.js'
import {
  consumeFoldRequest,
  getSpan,
  listSpans,
  noteFoldLanded,
  recordSpan,
  resetStore,
} from '../lib/store.js'

/** 造一个足够用的假 ctx：工具注册表 + loader + llm。 */
function makeCtx({ stream } = {}) {
  const tools = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { return fn() },
    loader: {
      async import(name) {
        if (name !== '@deepseek-ai/dsh-llm') throw new Error(`unexpected ${name}`)
        return {
          BlockAssembler: class {
            constructor() { this.texts = []; this.finish = { kind: 'stop' } }
            push(chunk) { if (typeof chunk?.text === 'string') this.texts.push(chunk.text) }
            blocks() { return this.texts.map((text) => ({ type: 'text', text })) }
          },
        }
      },
    },
    llm: { stream: stream ?? (async function* () { yield { text: 'ANSWER: 默认\nCONFIDENCE: high\nNEED: (none)' } }) },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
    _services: {},
    _tools: tools,
  }
  ctx._services.tools = ctx.tools
  ctx._services.llm = ctx.llm
  ctx.get = (name) => ctx._services[name]
  ctx.inject = (services, callback) => {
    const scope = { ...ctx, ...Object.fromEntries(services.map((name) => [name, ctx._services[name]])) }
    scope.effect = (fn) => fn()
    callback(scope)
  }
  return ctx
}

/** 宿主传进来的 exec：只认 exec.agent.session.id。 */
function makeExec(sessionId = 'sess-1') {
  return {
    agent: {
      session: {
        id: sessionId,
        requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      },
    },
    signal: { aborted: false },
  }
}

const sampleMessages = [
  { role: 'user', content: [{ type: 'text', text: '把输出方式做成三档' }] },
  { role: 'tool', content: [{ type: 'text', text: 'Error: ERR_MODULE_NOT_FOUND x' }] },
]

test('工具注册表：恰好三个工具，schema 是 object 根', async () => {
  resetStore()
  const ctx = makeCtx()
  await apply(ctx)
  assert.deepEqual([...ctx._tools.keys()].sort(), ['ask_folded', 'expand_folded', 'fold_context'])
  for (const definition of ctx._tools.values()) {
    assert.equal(definition.parameters.type, 'object')
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')
  }
})

test('expand_folded 的 render 必须把原文交给模型（旧版只吐 message）', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_aaaa0000', card: 'c', text: 'AZ-487 是那个错误码', at: 1 })
  const ctx = makeCtx()
  await apply(ctx)
  const tool = ctx._tools.get('expand_folded')
  const value = await tool.execute({ spanId: 'sp_aaaa0000' }, makeExec())
  const blocks = tool.output.render({ spanId: 'sp_aaaa0000' }, value)
  const visible = blocks.map((block) => block.text).join('\n')
  assert.match(visible, /AZ-487/, '模型可见内容里必须包含归档原文')
  assert.match(visible, /归档原文（0–/, '还要带分页位置')
})

test('ask_folded 的 render 把答案交给模型', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_bbbb0000', card: 'c', text: 'Error: EACCES', at: 1 })
  const ctx = makeCtx({ stream: async function* () { yield { text: 'ANSWER: 报的是 EACCES\nCONFIDENCE: high\nNEED: (none)' } } })
  await apply(ctx)
  const tool = ctx._tools.get('ask_folded')
  const value = await tool.execute({ question: '报了什么错' }, makeExec())
  const visible = tool.output.render({}, value).map((block) => block.text).join('\n')
  assert.match(visible, /EACCES/)
})

test('会话归属：拿不到 exec.agent 就明确失败，不用「最近活跃会话」兜底', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_cccc0000', card: 'c', text: 'x', at: 1 })
  const ctx = makeCtx()
  await apply(ctx)
  const fold = await ctx._tools.get('fold_context').execute({}, {})
  assert.equal(fold.ok, false)
  assert.match(fold.message, /exec\.agent/)
  const expand = await ctx._tools.get('expand_folded').execute({}, {})
  assert.equal(expand.ok, false)
  assert.match(expand.message, /exec\.agent/)
  const ask = await ctx._tools.get('ask_folded').execute({ question: 'x' }, {})
  assert.equal(ask.ok, false)
  assert.match(ask.message, /exec\.agent/)
})

test('会话隔离：两个会话交错执行时各读各的归档', async () => {
  resetStore()
  recordSpan('sess-a', { id: 'sp_a', card: 'a', text: 'A 的原文', at: 1 })
  recordSpan('sess-b', { id: 'sp_b', card: 'b', text: 'B 的原文', at: 2 })
  const ctx = makeCtx()
  await apply(ctx)
  const expand = ctx._tools.get('expand_folded')
  const a = await expand.execute({ spanId: 'sp_a' }, makeExec('sess-a'))
  assert.equal(a.ok, true)
  assert.match(a.text, /A 的原文/)
  const cross = await expand.execute({ spanId: 'sp_b' }, makeExec('sess-a'))
  assert.equal(cross.ok, false, 'A 会话不能读到 B 的段')
})

test('fold_context 只排队，不立刻改 surface', async () => {
  resetStore()
  const ctx = makeCtx()
  await apply(ctx)
  const result = await ctx._tools.get('fold_context').execute({}, makeExec())
  assert.equal(result.ok, true)
  assert.equal(result.queued, true)
  assert.match(result.message, /真的会折/)
  assert.equal(consumeFoldRequest('sess-1'), true)
  assert.equal(consumeFoldRequest('sess-1'), false, '同一请求只兑现一次')
})

test('ask_folded 没折叠过时说清楚，不编答案', async () => {
  resetStore()
  const ctx = makeCtx()
  await apply(ctx)
  const result = await ctx._tools.get('ask_folded').execute({ question: '当时报了什么错？' }, makeExec())
  assert.equal(result.ok, false)
  assert.match(result.message, /还没有折叠/)
})

test('ask_folded 用归档 + 巡航模型回答，并回传 need', async () => {
  resetStore()
  recordSpan('sess-1', {
    id: 'sp_aaaa1111',
    card: '[sp_aaaa1111] 改三档输出',
    text: 'Error: ERR_MODULE_NOT_FOUND dsh-mcp-compat/client.js',
    tokens: 1000,
    at: 1,
  })
  const ctx = makeCtx({
    stream: async function* () {
      yield { text: 'ANSWER: 报的是 ERR_MODULE_NOT_FOUND\nCONFIDENCE: high\nNEED: 修复方式' }
    },
  })
  await apply(ctx)
  const result = await ctx._tools.get('ask_folded').execute({ spanId: 'sp_aaaa1111', question: 'ERR_MODULE_NOT_FOUND' }, makeExec())
  assert.equal(result.ok, true)
  assert.equal(result.spanId, 'sp_aaaa1111')
  assert.match(result.answer, /ERR_MODULE_NOT_FOUND/)
  assert.equal(result.confidence, 'high')
  assert.equal(result.need, '修复方式')
  assert.match(result.message, /还需要：修复方式/)
})

test('ask_folded 关键词全不命中时如实说明，不假装取到料', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_dddd0000', card: 'c', text: 'a'.repeat(4000), at: 1 })
  const ctx = makeCtx({ stream: async function* () { yield { text: 'ANSWER: 档案里没有\nCONFIDENCE: low\nNEED: (none)' } } })
  await apply(ctx)
  const result = await ctx._tools.get('ask_folded').execute({ question: 'zzz-not-there' }, makeExec())
  assert.equal(result.confidence, 'low')
  assert.match(result.message, /没有出现这个问题里的关键词/)
})

test('ask_folded 空回答标低置信度并要求 ok=false', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_eeee0000', card: 'c', text: 'some text', at: 1 })
  const ctx = makeCtx({ stream: async function* () { yield { text: '' } } })
  await apply(ctx)
  const result = await ctx._tools.get('ask_folded').execute({ question: 'x' }, makeExec())
  assert.equal(result.ok, false)
  assert.equal(result.confidence, 'low')
  assert.match(result.message, /没有给出回答/)
})

test('ask_folded 在模型调用失败时降级为可继续的提示', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_bbbb2222', card: 'c', text: 'some text', at: 2 })
  const ctx = makeCtx({ stream: async function* () { throw new Error('429') } })
  await apply(ctx)
  const result = await ctx._tools.get('ask_folded').execute({ question: 'x' }, makeExec())
  assert.equal(result.ok, false)
  assert.match(result.message, /询问失败.*429/)
  assert.match(result.message, /expand_folded/)  // 失败后指向更重的兜底手段
})

test('expand_folded 分页取原文，超界时告知继续 offset', async () => {
  resetStore()
  recordSpan('sess-1', { id: 'sp_cccc3333', card: 'c', text: 'a'.repeat(100), at: 3 })
  const ctx = makeCtx()
  await apply(ctx)
  const first = await ctx._tools.get('expand_folded').execute({ spanId: 'sp_cccc3333', limit: 40 }, makeExec())
  assert.equal(first.ok, true)
  assert.equal(first.text.length, 40)
  assert.equal(first.total, 100)
  assert.equal(first.truncated, true)
  assert.match(first.message, /offset=40/)

  const second = await ctx._tools.get('expand_folded').execute({ spanId: 'sp_cccc3333', offset: 40, limit: 40 }, makeExec())
  assert.equal(second.text.length, 40)
  const last = await ctx._tools.get('expand_folded').execute({ spanId: 'sp_cccc3333', offset: 80, limit: 40 }, makeExec())
  assert.equal(last.truncated, false)
})

test('expand_folded 内存丢了就回落磁盘', async () => {
  resetStore()
  const root = await mkdtemp(join(tmpdir(), 'dco-tools-'))
  configureSpans(createSpanStore({ root }))
  try {
    const saved = await createSpanStore({ root }).save('sess-1', { id: 'sp_disk0001', at: 1 }, '磁盘上的原文 AZ-999')
    assert.equal(saved.ok, true)
    assert.equal(getSpan('sess-1', 'sp_disk0001'), undefined, '内存里确实没有')

    const ctx = makeCtx()
    await apply(ctx)
    const result = await ctx._tools.get('expand_folded').execute({ spanId: 'sp_disk0001' }, makeExec())
    assert.equal(result.ok, true)
    assert.match(result.text, /AZ-999/)
    // 读回后水合进内存，下一次不用再读盘
    assert.notEqual(getSpan('sess-1', 'sp_disk0001'), undefined)
  } finally {
    configureSpans(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('store：按会话隔离，超出上限丢最旧', () => {
  resetStore()
  recordSpan('s1', { id: 'a', text: 'x', at: 1 })
  recordSpan('s2', { id: 'b', text: 'y', at: 2 })
  assert.equal(getSpan('s1', 'b'), undefined)
  assert.equal(getSpan('s1', 'a').text, 'x')
  for (let index = 0; index < 40; index += 1) recordSpan('s3', { id: `sp_${index}`, text: 'z', at: index })
  const spans = listSpans('s3')
  assert.equal(spans.length, 32)
  assert.equal(spans[0].id, 'sp_8')
})

test('store：归档文本超长时截断并标记', () => {
  resetStore()
  recordSpan('s1', { id: 'big', text: 'a'.repeat(400_050), at: 1 })
  const span = getSpan('s1', 'big')
  assert.equal(span.truncated, true)
  assert.ok(span.text.length < 400_100)
  assert.match(span.text, /归档截断/)
})

test('archive：转录带角色标签，pickExcerpts 按关键词取窗口', () => {
  const text = renderTranscript(sampleMessages)
  assert.match(text, /<user>[\s\S]*<\/user>/)
  assert.match(text, /<tool>[\s\S]*ERR_MODULE_NOT_FOUND/)
  const picked = pickExcerpts(text, 'ERR_MODULE_NOT_FOUND', { window: 40, max: 2 })
  assert.equal(picked.matched, true)
  assert.match(picked.hits[0], /ERR_MODULE_NOT_FOUND/)
  // 关键词不存在时明确 matched:false，并给首尾摘要（旧版假装取到料）
  const miss = pickExcerpts(text, 'zzz-not-there', { window: 30 })
  assert.equal(miss.matched, false)
  assert.ok(miss.hits.length >= 1)
  assert.deepEqual(pickExcerpts('', 'x').hits, [])
  // 兼容旧调用
  assert.equal(excerpts(text, 'ERR_MODULE_NOT_FOUND', { window: 40 }).length, 1)
})

test('archive：spanId 稳定且带 sp_ 前缀', () => {
  const a = spanIdOf(sampleMessages, { sessionId: 's1' })
  const b = spanIdOf(sampleMessages, { sessionId: 's1' })
  const c = spanIdOf(sampleMessages, { sessionId: 's2' })
  assert.match(a, /^sp_[0-9a-f]{8}$/)
  assert.equal(a, b, '同一会话的同一段内容必须得到同一个 id')
  assert.notEqual(a, c, '不同会话不共用 id')
})

test('fold_context 防抖：刚折过就拒绝，并说清为什么', async () => {
  resetStore()
  const ctx = makeCtx()
  await apply(ctx)
  const fold = ctx._tools.get('fold_context')

  assert.equal((await fold.execute({}, makeExec())).queued, true, '首折应放行')

  // 模拟压缩后端刚落地一次折叠
  noteFoldLanded('sess-1')
  const second = await fold.execute({}, makeExec())
  assert.equal(second.ok, false)
  assert.equal(second.queued, false)
  assert.match(second.message, /30 秒内/)
})
