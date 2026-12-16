import assert from 'node:assert/strict'
import test from 'node:test'

// 依赖注入式的集成测试：不启动 DSH，只验证「钩子 → 门控 → 调用 → 去重 → 注入」这条链路。
import { apply } from '../index.js'

const CWD = 'I:/Jx3YL/Product/Client/YunLiu'

/** 造一个只实现本插件所需成员的假 ctx。 */
function makeCtx(definitions) {
  const handlers = {}
  const effects = []
  const calls = []
  const scopedAgents = []
  const definition = definitions[0]
  definition.execute = async (args) => {
    calls.push(args)
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          ide: 'JetBrains 2026.2.1',
          project: { name: 'JXHan', path: CWD },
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
        if (name === '@deepseek-ai/dsh-llm') {
          return { createUserMessage: (input) => ({ ...input, role: 'user', id: 'm1' }) }
        }
        throw new Error(`unexpected import ${name}`)
      },
    },
    tools: {
      // DSH 0.3.0 起 `ctx.tools` 只有 get / getAll，这里故意只提供 getAll，
      // 防止插件再退回已移除的 `definitions(agent)`。
      getAll: (agent) => {
        assert.equal(typeof agent, 'object')
        scopedAgents.push(agent)
        return definitions
      },
    },
    effect: (fn) => { effects.push(fn()) },
    on: (event, handler) => { handlers[event] = handler },
  }
  return { ctx, handlers, effects, calls, definition, scopedAgents }
}

const makeSession = (cwd = CWD) => ({ header: { cwd }, id: 'session-test' })

const userStep = (session, extra = {}) => ({
  agent: { session },
  signal: new AbortController().signal,
  messages: [{ source: { kind: 'user' } }],
  ...extra,
})

const laterStep = (session, extra = {}) => ({
  agent: { session },
  signal: new AbortController().signal,
  messages: [],
  ...extra,
})

const accept = async () => ({ kind: 'accept', messages: [] })

const executeToolDefinition = {
  name: 'mcp__riderMcp__execute_tool',
  parameters: { properties: { command: {}, rootFolder: {} } },
}

test('有路由工具 + 用户消息 + 状态变化 → 注入一行；后续 step 不再取；签名没变不注入', async () => {
  const { ctx, handlers, calls, scopedAgents } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const session = makeSession()
  const payload = userStep(session)

  const first = await step(payload, accept)
  assert.deepEqual(scopedAgents, [payload.agent], '工具可见性应按当前 agent 作用域查询')
  assert.equal(calls.length, 1, '第一条用户消息应触发一次路由调用')
  assert.equal(first.messages.length, 1, '应注入一条上下文')
  assert.equal(first.messages[0].content[0].text, '用户此刻在 IDE 状态:Source/A.cpp:7:3')
  assert.equal(first.messages[0].source.kind, 'ide-context')
  assert.equal(first.messages[0].source.form, 'snapshot')

  // 同一轮的后续 step：本步没有认领新用户消息 → 不调用、不注入
  const second = await step(laterStep(session, { step: 2 }), accept)
  assert.equal(calls.length, 1)
  assert.equal(second.messages.length, 0)

  // 新用户消息，但签名没变 → 调用一次，不注入
  executeToolDefinition.execute = async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true, project: { path: CWD }, file: { name: 'A.cpp' }, signature: 'sig-1',
      }),
    }],
  })
  const third = await step(userStep(session, { turn: 2, step: 1 }), accept)
  assert.equal(third.messages.length, 0, '签名相同不应重复注入')
})

test('当前工作区没有 execute_tool → 完全不调用 IDE', async () => {
  const { ctx, handlers, calls } = makeCtx([{ name: 'search_text' }])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  const out = await step(userStep(makeSession()), accept)
  assert.equal(calls.length, 0)
  assert.equal(out.messages.length, 0)
})

test('IDE 报的项目与会话工作区对不上 → 不注入', async () => {
  const { ctx, handlers } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']
  executeToolDefinition.execute = async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        project: { path: 'D:/somewhere/else' },
        file: { name: 'A.cpp', projectRelativePath: 'Source/A.cpp' },
        caret: { line: 1, column: 1 },
        selection: { present: false },
        signature: 'sig-x',
      }),
    }],
  })
  const out = await step(userStep(makeSession()), accept)
  assert.equal(out.messages.length, 0)
})

test('路由调用失败 / 返回非 ok → 不注入', async () => {
  const { ctx, handlers } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']

  executeToolDefinition.execute = async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] })
  const out = await step(userStep(makeSession()), accept)
  assert.equal(out.messages.length, 0)

  executeToolDefinition.execute = async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: false }) }] })
  const out2 = await step(userStep(makeSession()), accept)
  assert.equal(out2.messages.length, 0)
})

test('没有工作区 cwd、没有用户消息、决策 reject 时都直接放过', async () => {
  const { ctx, handlers, calls } = makeCtx([executeToolDefinition])
  await apply(ctx)
  const step = handlers['agent/pre-step']

  const noCwd = await step(userStep({ header: {}, id: 's1' }), accept)
  assert.equal(calls.length, 0)
  assert.equal(noCwd.messages.length, 0)

  const noUser = await step(laterStep(makeSession()), accept)
  assert.equal(calls.length, 0)
  assert.equal(noUser.messages.length, 0)

  const rejected = await step(userStep(makeSession()), async () => ({ kind: 'reject', reason: 'nope' }))
  assert.equal(calls.length, 0)
  assert.equal(rejected.kind, 'reject')
})
