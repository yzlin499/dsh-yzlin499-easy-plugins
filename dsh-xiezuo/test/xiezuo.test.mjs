import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CdpError, apply, buildChatsExpression, buildMessagesExpression, evaluate, normalizeMessages,
  parseDevTips, pickTarget,
} from '../index.js'

// ── parseDevTips ─────────────────────────────────────────────────────────
test('parseDevTips 解析真实调试串', () => {
  // 实测自 WPS 协作的 .__dev_tips__
  const raw = 'cid:3903448852 s:1796090361259224099 m:3903448852 c:112198098 t:1796090361259 p:187 v:0 uid:-748580 topicId:'
  assert.deepEqual(parseDevTips(raw), {
    cid: '3903448852',
    s: '1796090361259224099',
    m: '3903448852',
    c: '112198098',
    t: '1796090361259',
    p: '187',
    v: '0',
    uid: '-748580',
    topicId: '',
  })
})

test('parseDevTips 容忍空值 / 非字符串 / 无冒号 token', () => {
  assert.deepEqual(parseDevTips(''), {})
  assert.deepEqual(parseDevTips(undefined), {})
  assert.deepEqual(parseDevTips(null), {})
  assert.deepEqual(parseDevTips(42), {})
  // 无冒号的 token 直接忽略，不制造空键
  assert.deepEqual(parseDevTips('a:1 garbage b:2'), { a: '1', b: '2' })
  // 冒号在开头（键为空）也忽略
  assert.deepEqual(parseDevTips(':x a:1'), { a: '1' })
  // 值里再有冒号时只切第一个
  assert.deepEqual(parseDevTips('url:https://a/b'), { url: 'https://a/b' })
})

// ── pickTarget ───────────────────────────────────────────────────────────
const TARGETS = [
  { type: 'page', title: 'WPS协作', url: 'file:///x/index.html#/messages', webSocketDebuggerUrl: 'ws://1/messages' },
  { type: 'page', title: 'WPS协作', url: 'file:///x/viewer.html', webSocketDebuggerUrl: 'ws://1/viewer' },
  { type: 'page', title: '小程序', url: 'file:///x/mini-app.html', webSocketDebuggerUrl: 'ws://1/mini' },
  { type: 'browser', title: '', url: '', webSocketDebuggerUrl: 'ws://1/browser' },
]

test('pickTarget 默认挑 #/messages 页面', () => {
  assert.equal(pickTarget(TARGETS).webSocketDebuggerUrl, 'ws://1/messages')
})

test('pickTarget 优先用 hint 匹配 url，再匹配标题', () => {
  assert.equal(pickTarget(TARGETS, 'viewer').webSocketDebuggerUrl, 'ws://1/viewer')
  assert.equal(pickTarget(TARGETS, '小程序').webSocketDebuggerUrl, 'ws://1/mini')
  // hint 没命中时回落到默认
  assert.equal(pickTarget(TARGETS, '不存在的片段').webSocketDebuggerUrl, 'ws://1/messages')
})

test('pickTarget 没有 #/messages 时回落到 index.html，再回落到第一个 page', () => {
  const noMessages = [
    { type: 'page', title: 'A', url: 'file:///x/other.html', webSocketDebuggerUrl: 'ws://1/other' },
    { type: 'page', title: 'B', url: 'file:///x/index.html', webSocketDebuggerUrl: 'ws://1/index' },
  ]
  assert.equal(pickTarget(noMessages).webSocketDebuggerUrl, 'ws://1/index')

  const onlyOther = [{ type: 'page', title: 'A', url: 'file:///x/other.html', webSocketDebuggerUrl: 'ws://1/other' }]
  assert.equal(pickTarget(onlyOther).webSocketDebuggerUrl, 'ws://1/other')
})

test('pickTarget 过滤掉没有 webSocketDebuggerUrl 的条目', () => {
  const dirty = [
    { type: 'page', title: '坏', url: 'file:///x/index.html' },
    { type: 'page', title: '空', url: 'file:///x/index.html', webSocketDebuggerUrl: '' },
    null,
    'nope',
    { type: 'page', title: '好', url: 'file:///x/index.html', webSocketDebuggerUrl: 'ws://1/good' },
  ]
  assert.equal(pickTarget(dirty).webSocketDebuggerUrl, 'ws://1/good')
})

test('pickTarget 对空输入返回 undefined', () => {
  assert.equal(pickTarget([]), undefined)
  assert.equal(pickTarget(undefined), undefined)
  assert.equal(pickTarget(null), undefined)
  assert.equal(pickTarget('not-an-array'), undefined)
})

// ── normalizeMessages ────────────────────────────────────────────────────
test('normalizeMessages 补默认值并保留字段', () => {
  const [message] = normalizeMessages([{
    cid: 'c1', chatId: '112198098', ts: 1796090361259, time: '昨天 22:33', sender: '刘柱彬', senderUid: '100003042890', text: '内容',
  }])
  assert.deepEqual(message, {
    cid: 'c1', chatId: '112198098', ts: 1796090361259, time: '昨天 22:33',
    sender: '刘柱彬', senderUid: '100003042890', text: '内容',
  })
})

test('normalizeMessages 对缺失 / 错误类型字段给安全默认值', () => {
  const [message] = normalizeMessages([{ cid: 1, ts: Number.NaN, text: null, sender: {} }])
  assert.deepEqual(message, {
    cid: '', chatId: '', ts: null, time: '', sender: '', senderUid: '', text: '',
  })
})

test('normalizeMessages 按 cid 去重（同一条消息可能同时出现在主列表和回复预览里）', () => {
  const messages = normalizeMessages([
    { cid: 'a', text: '第一条' },
    { cid: 'a', text: '第一条' },
    { cid: 'b', text: '第二条' },
  ])
  assert.equal(messages.length, 2)
  assert.deepEqual(messages.map((m) => m.cid), ['a', 'b'])
})

test('normalizeMessages 无 cid 时按 时间戳+正文前缀 去重', () => {
  const messages = normalizeMessages([
    { cid: '', ts: 1, text: '同样的内容' },
    { cid: '', ts: 1, text: '同样的内容' },
    { cid: '', ts: 2, text: '不同的内容' },
  ])
  assert.equal(messages.length, 2)
})

test('normalizeMessages 只留最后 limit 条，并封顶 MAX_LIMIT', () => {
  const raw = Array.from({ length: 10 }, (_, index) => ({ cid: `c${index}`, text: `第 ${index} 条` }))
  assert.deepEqual(normalizeMessages(raw, { limit: 3 }).map((m) => m.cid), ['c7', 'c8', 'c9'])

  const many = Array.from({ length: 900 }, (_, index) => ({ cid: `c${index}`, text: '' }))
  assert.equal(normalizeMessages(many, { limit: 10_000 }).length, 500)
})

test('normalizeMessages 对非数组输入返回空数组', () => {
  assert.deepEqual(normalizeMessages(undefined), [])
  assert.deepEqual(normalizeMessages(null), [])
  assert.deepEqual(normalizeMessages('nope'), [])
})

// ── 页面表达式 ───────────────────────────────────────────────────────────
test('buildMessagesExpression 注入的 parseDevTips 与 Node 侧同一份实现', () => {
  const expression = buildMessagesExpression()
  // 函数体必须真的被内联进去，否则页面里会 ReferenceError
  assert.match(expression, /function parseDevTips\(text\)/u)
  assert.match(expression, /\.message-item/u)
  assert.match(expression, /\.display-name/u)
  assert.match(expression, /\.message-time-split/u)
  assert.match(expression, /\.__dev_tips__/u)
  assert.match(expression, /\.message-body-content/u)
  // 是自执行表达式，且 return 字符串
  assert.match(expression, /^\(function \(\) \{/u)
  assert.match(expression, /return JSON\.stringify\(out\)/u)
})

test('buildChatsExpression 抓左侧会话列表', () => {
  const expression = buildChatsExpression()
  assert.match(expression, /\.recent-chat-item/u)
  assert.match(expression, /\.chat-name-text/u)
  assert.match(expression, /return JSON\.stringify\(out\)/u)
})

// ── 插件挂载 ─────────────────────────────────────────────────────────────
function makeCtx() {
  const tools = []
  const effects = []
  return {
    tools,
    effects,
    get(name) {
      return name === 'tools' ? { register: (definition) => { tools.push(definition); return () => {} } } : undefined
    },
    effect(run, label) {
      const disposer = run()
      effects.push({ run, label, disposer })
      return () => { if (typeof disposer === 'function') disposer() }
    },
  }
}

test('apply 注册三个只读工具', () => {
  const ctx = makeCtx()
  apply(ctx)
  assert.deepEqual(ctx.tools.map((tool) => tool.name).sort(), ['xiezuo_chats', 'xiezuo_messages', 'xiezuo_status'])
  for (const tool of ctx.tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0)
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.parameters.type, 'object')
    // 只读：参数里不该出现任何写操作
    assert.deepEqual(Object.keys(tool.parameters.properties ?? {}), tool.name === 'xiezuo_messages' ? ['limit', 'targetHint'] : [])
  }
})

test('apply 在 tools 服务缺失时静默跳过', () => {
  const ctx = { get: () => undefined, effect: () => { throw new Error('不该走到这里') } }
  assert.doesNotThrow(() => apply(ctx))
})

test('output.render 把结果渲染成 JSON 文本块', () => {
  const ctx = makeCtx()
  apply(ctx)
  const tool = ctx.tools.find((entry) => entry.name === 'xiezuo_status')
  const blocks = tool.output.render({}, { ok: true, port: 9333 })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /"port": 9333/u)
})

// ── CDP 失败路径 ─────────────────────────────────────────────────────────
test('evaluate 在端口不可达时抛 CdpError 且提示启动参数', async () => {
  // 1 号端口基本不可能有服务监听
  await assert.rejects(
    () => evaluate(1, '1 + 1', { timeoutMs: 2000 }),
    (error) => {
      assert.ok(error instanceof CdpError)
      assert.match(error.message, /连不上 WPS 协作的调试端口 1/u)
      assert.match(error.message, /--remote-debugging-port=1/u)
      return true
    },
  )
})

test('xiezuo_status 在端口不可达时返回 reachable:false 而不是抛错', async () => {
  const previous = process.env.DSH_XIEZUO_CDP_PORT
  process.env.DSH_XIEZUO_CDP_PORT = '1'
  try {
    const ctx = makeCtx()
    apply(ctx)
    const tool = ctx.tools.find((entry) => entry.name === 'xiezuo_status')
    const result = await tool.execute({})
    assert.equal(result.ok, false)
    assert.equal(result.reachable, false)
    assert.equal(result.port, 1)
    assert.match(result.error, /连不上/u)
  } finally {
    if (previous === undefined) delete process.env.DSH_XIEZUO_CDP_PORT
    else process.env.DSH_XIEZUO_CDP_PORT = previous
  }
})
