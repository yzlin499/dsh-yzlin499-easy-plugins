// dsh-ime-compat：影子草稿纯逻辑 + 原型包装/卸载还原 + apply 注入面。
// 不依赖浏览器、React 或真实 DSH。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.resolve(here, '..', 'client.js'), 'utf8')
const registrations = []
new Function('window', source)({
  __ModuleLoader__: { load: (value) => { registrations.push(value) } },
})
assert.equal(registrations.length, 1, 'client.js 必须向 __ModuleLoader__ 注册一次')
const registration = registrations[0]
assert.equal(registration.id, 'dsh-ime-compat', '模块 id 必须等于包名')
const plugin = registration.factory((specifier) => {
  throw new Error(`unexpected runtime require: ${specifier}`)
})
const { shadowSlashDraft, patchInputTriggers } = plugin.__internals
const plain = { tier: 'plain' }
const shadow = (draft, caret = draft.length, guard = plain) => shadowSlashDraft(draft, caret, guard)

test('注册形状：inject 为空，apply 函数存在', () => {
  assert.deepEqual(plugin.inject, [])
  assert.equal(typeof plugin.apply, 'function')
})

test('行首的「、」：等价于 /，只改触发符且长度不变', () => {
  assert.equal(shadow('、'), '/')
  assert.equal(shadow('、mo'), '/mo')
  assert.equal(shadow('、model'), '/model')
  assert.equal(shadow('、mo', 1), '/mo', '光标紧跟在「、」后也应触发')
})

test('空白与标点之后：与原生 / 同位置触发', () => {
  assert.equal(shadow('hello 、'), 'hello /')
  assert.equal(shadow('line1\n、'), 'line1\n/')
  assert.equal(shadow('  、'), '  /')
  assert.equal(shadow('你好，、'), '你好，/')
  assert.equal(shadow('done.、'), 'done./')
})

test('文字字符之后：不触发（与原生 / 一致），草稿原样保留', () => {
  assert.equal(shadow('你好、'), '你好、')
  assert.equal(shadow('abc、'), 'abc、')
  assert.equal(shadow('1、'), '1、')
  assert.equal(shadow('_、'), '_、')
  assert.equal(shadow('abc、def', 4), 'abc、def', '文字后的「、」即使恰在光标前也不触发')
})

test('只改作为触发符的那一个「、」，其余字符与查询原样', () => {
  assert.equal(shadow('、a、'), '/a、')
  assert.equal(shadow('、、'), '、/', '后一个「、」位于标点之后，作为触发符')
  assert.equal(shadow('、 x'), '、 x', '空白截断当前 token，前面的「、」不触发')
  assert.equal(shadow('、abc', 2), '/abc', '光标在 token 中间时只替换触发字符')
})

test('真实 / 与 URL carve-out 保持原生行为', () => {
  assert.equal(shadow('/mo'), '/mo')
  assert.equal(shadow('hello /mo'), 'hello /mo')
  assert.equal(shadow('、/'), '、/', '真实 / 已能触发时不改写')
  assert.equal(shadow('、//'), '、//', '真实 / 优先，原样放行')
  assert.equal(shadow('https:/、'), 'https:/、', ':/ 的 URL carve-out 与原生一致')
  assert.equal(shadow('https://example.com/'), 'https://example.com/', 'URL 里的 / 不受影响')
})

test('@ 引用优先且不被改写', () => {
  assert.equal(shadow('@file、'), '@file、', '@ 引用进行中保持原样')
  assert.equal(shadow('hi @"my file、'), 'hi @"my file、', '引号形式 @ 引用进行中保持原样')
  assert.equal(shadow('a@b、'), 'a@b、', '邮箱形态不该触发命令')
})

test('claimed / frozen 阶段不影子化', () => {
  assert.equal(shadow('、mo', 3, { tier: 'claimed' }), '、mo')
  assert.equal(shadow('、mo', 3, { tier: 'frozen' }), '、mo')
})

test('非法或越界输入原样返回、不抛异常', () => {
  assert.equal(shadowSlashDraft(null, 1, plain), null)
  assert.equal(shadowSlashDraft(undefined, 1, plain), undefined)
  assert.equal(shadow('、', 0), '、')
  assert.equal(shadow('、', 5), '、')
  assert.equal(shadow('、', Number.NaN), '、')
  assert.equal(shadow('、', 1.5), '、')
  assert.equal(shadow('', 0), '')
})

test('影子长度恒等于真实草稿', () => {
  for (const draft of ['、', '、mo', 'hello 、mo', '你好，、模型', '你好、', '、a、', '、、']) {
    assert.equal(shadow(draft).length, draft.length, draft)
  }
})

test('原型包装：track 收到影子草稿，卸载后完全还原', () => {
  class FakeController {
    constructor() { this.calls = [] }
    track(draft, caret, guard, draftRev) { this.calls.push({ draft, caret, guard, draftRev }) }
  }
  class FakeService {
    constructor() { this.controller = new FakeController() }
    sessionOf(actx) { this.actx = actx; return this.controller }
  }
  const service = new FakeService()
  const originalSessionOf = FakeService.prototype.sessionOf
  const originalTrack = FakeController.prototype.track
  const uninstall = patchInputTriggers(service)
  assert.notEqual(FakeService.prototype.sessionOf, originalSessionOf, 'sessionOf 应被包装')

  const controller = service.sessionOf('scope-a')
  assert.equal(service.actx, 'scope-a')
  controller.track('、mo', 3, plain, 7)
  assert.deepEqual(controller.calls.at(-1), { draft: '/mo', caret: 3, guard: plain, draftRev: 7 })

  controller.track('你好、', 3, plain, 8)
  assert.equal(controller.calls.at(-1).draft, '你好、', '不触发位置原样传给原生')

  uninstall()
  assert.equal(FakeService.prototype.sessionOf, originalSessionOf)
  assert.equal(FakeController.prototype.track, originalTrack)
  controller.track('、', 1, plain, 9)
  assert.equal(controller.calls.at(-1).draft, '、', '卸载后恢复原生行为')
})

test('服务形状不匹配时安全空操作', () => {
  assert.doesNotThrow(() => patchInputTriggers(null)())
  assert.doesNotThrow(() => patchInputTriggers({})())
  assert.doesNotThrow(() => patchInputTriggers({ sessionOf: () => null })())
})

test('apply：只注入 inputTriggers，effect 安装并在清理时卸载', () => {
  class FakeController {
    constructor() { this.drafts = [] }
    track(draft) { this.drafts.push(draft) }
  }
  class FakeService {
    constructor() { this.controller = new FakeController() }
    sessionOf() { return this.controller }
  }
  const service = new FakeService()
  const disposers = []
  const scope = {
    get: (name) => name === 'inputTriggers' ? service : undefined,
    effect: (fn) => {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
  let requested = null
  plugin.apply({
    inject(services, callback) {
      requested = [...services]
      callback(scope)
    },
  })
  assert.deepEqual(requested, ['inputTriggers'])
  assert.equal(disposers.length, 1)
  const controller = service.sessionOf({})
  controller.track('、', 1, plain, 1)
  assert.equal(controller.drafts.at(-1), '/')
  disposers[0]()
  const again = service.sessionOf({})
  again.track('、', 1, plain, 2)
  assert.equal(again.drafts.at(-1), '、')
})
