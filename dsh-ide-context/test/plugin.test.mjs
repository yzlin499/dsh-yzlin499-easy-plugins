import assert from 'node:assert/strict'
import test from 'node:test'

// 依赖注入式的集成测试：不启动 DSH，只验证「钩子 → 门控 → 调用 → 去重 → 注入」这条链路。
import { apply } from '../index.js'

/** 造一个只实现本插件所需成员的假 ctx。 */
function makeCtx(definitions) {
  const handlers = {}
  const effects = []
  const calls = []
  const definition = definitions[0]
  definition.execute = async (args) => {
    calls.push(args)
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          ide: 'JetBrains 2026.2.1',
          project: { name: 'JXHan', path: 'C:/proj' },
          file: { name: 'A.cpp', projectRelativePath: 'Source/A.cpp', dirty: false },
          caret: { line: 7, column: 3 },
          selection: { present: false },
          signature: `sig-${calls.length}`,
        }),
      }],
    }
  }
  const ctx = {
    loader: {
      import: async (name) => {
        if (name === '@deepseek-ai/schemastery') {
          const field = () => ({ default: () => ({}) })
          return { default: { object: () => ({}), boolean: field, number: field, string: field } }
        }
        if (name === '@deepseek-ai/dsh-llm') {
          return { createUserMessage: (input) => ({ ...input, role: 'user', id: 'm1' }) }
        }
        throw new Error(`unexpected import ${name}`)
      },
    },
    settings: {
      register: () => ({ get: () => ({}) }),
    },
    tools: {
      definitions: (agent) => {
        assert.equal(typeof agent, 'object')
        return definitions
      },
    },
    effect: (fn) => { effects.push(fn()) },
    on: (event, handler) => { handlers[event] = handler },
  }
  return { ctx, handlers, effects, calls, definition }
}

function makeSession(cwd = 'C:/proj') {
  const events = [{ type: 'user/message', data: { source: { kind: 'user' } } }]
  return {
    get seq() { return events.length },
    eventAt: (seq) => events[seq],
    header: { cwd },
    id: 'session-test',
    events,
  }
}

const appendUser = (session) => session.events.push({ type: 'user/message', data: { source: { kind: 'user' } } })
const appendOther = (session) => session.events.push({ type: 'assistant/message', data: {} })

const executeToolDefinition = {
  name: 'mcp__rider__execute_tool',
  parameters: { properties: { command: {}, rootFolder: {} } },
}

test('有路由工具 + 状态变化 → 注入一次；同一轮后续 step 不再取；状态没变不注入', async () => {
  const { ctx, handlers, calls } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const session = makeSession()

  const payload = { agent: { session }, signal: new AbortController().signal, turn: 1, step: 1 }
  const decision = { kind: 'accept', messages: [] }

  const first = await step(payload, async () => decision)
  assert.equal(calls.length, 1, '第一条用户消息应触发一次路由调用')
  assert.equal(first.messages.length, 1, '应注入一条上下文')
  assert.match(first.messages[0].content[0].text, /Source\/A\.cpp/)
  assert.equal(first.messages[0].source.kind, 'ide-context')
  assert.equal(first.messages[0].source.form, 'snapshot')

  // 同一轮的后续 step：没有新的用户消息 → 不调用、不注入
  appendOther(session)
  const second = await step({ ...payload, step: 2 }, async () => decision)
  assert.equal(calls.length, 1)
  assert.equal(second.messages.length, 0)

  // 新用户消息，但签名没变 → 调用一次，不注入
  appendUser(session)
  executeToolDefinition.execute = async () => ({
    content: [{ type: 'text', text: JSON.stringify({ ok: true, file: { name: 'A.cpp' }, signature: 'sig-1' }) }],
  })
  const third = await step({ ...payload, turn: 2, step: 1 }, async () => decision)
  assert.equal(third.messages.length, 0, '签名相同不应重复注入')
})

test('当前工作区没有 execute_tool → 完全不调用 IDE', async () => {
  const { ctx, handlers, calls } = makeCtx([{ name: 'search_text' }])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const session = makeSession()
  const out = await step({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))
  assert.equal(calls.length, 0)
  assert.equal(out.messages.length, 0)
})

test('路由调用失败 / 返回非 ok → 不注入', async () => {
  const { ctx, handlers } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const session = makeSession()
  executeToolDefinition.execute = async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] })
  const out = await step({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))
  assert.equal(out.messages.length, 0)

  executeToolDefinition.execute = async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: false }) }] })
  appendUser(session)
  const out2 = await step({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))
  assert.equal(out2.messages.length, 0)
})

test('没有工作区 cwd 或决策为 reject 时直接放过', async () => {
  const { ctx, handlers, calls } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const session = { ...makeSession(), header: {} }
  const out = await step({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))
  assert.equal(calls.length, 0)
  assert.equal(out.messages.length, 0)

  const session2 = makeSession()
  const rejected = await step({ agent: { session: session2 }, signal: new AbortController().signal }, async () => ({ kind: 'reject', reason: 'nope' }))
  assert.equal(calls.length, 0)
  assert.equal(rejected.kind, 'reject')
})
