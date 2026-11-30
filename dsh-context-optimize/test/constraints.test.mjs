import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  extractFromMessage,
  looksLikeConstraint,
  mergeLedger,
  normalize,
  overlap,
  rebuildFromEvents,
  renderLedger,
  splitSentences,
  stripInjections,
  subjectTokens,
} from '../lib/constraints.js'

function userMessage(text, source = { kind: 'user' }) {
  return { role: 'user', source, content: [{ type: 'text', text }] }
}

test('切句 + 触发词：只认像约束的句子', () => {
  assert.deepEqual(
    splitSentences('把测试跑一遍。不要动 main 分支！只改 index.js'),
    ['把测试跑一遍。', '不要动 main 分支！', '只改 index.js'],
  )
  assert.equal(looksLikeConstraint('不要动 main 分支'), true)
  assert.equal(looksLikeConstraint('you must not touch main'), true)
  assert.equal(looksLikeConstraint('今天天气不错'), false)
})

test('注入块不算用户原话（技能目录 / 工作区指令不能进账本）', () => {
  const text = '<system-reminder>Instructions from AGENTS.md: 必须使用 pwsh</system-reminder>顺便改一下文档'
  assert.equal(stripInjections(text).includes('AGENTS.md'), false)
  const found = extractFromMessage(userMessage(text), { turn: 1, at: 1 })
  assert.equal(found.length, 0, '注入块里的"必须"不该被当成用户约束')
})

test('source.kind 不是 user 的消息整条跳过', () => {
  const found = extractFromMessage(userMessage('你必须用 bash', { kind: 'agent-instructions' }), { at: 1 })
  assert.deepEqual(found, [])
})

test('抽取：中文/英文约束，带 turn 与时间', () => {
  const zh = extractFromMessage(userMessage('不要动 main 分支，只改 dsh-context-optimize'), { turn: 3, at: 100 })
  assert.equal(zh.length >= 1, true)
  assert.equal(zh[0].turn, 3)
  assert.match(zh[0].id, /^c_[0-9a-f]{6}$/)

  const en = extractFromMessage(userMessage('You must not run migrations. Only touch src/'), { turn: 4, at: 200 })
  assert.equal(en.length, 2)
})

test('合并：同句去重，主题重叠高的旧约束标 superseded?（只标记不删）', () => {
  let ledger = mergeLedger([], [{
    id: 'a', text: '必须用 pwsh 跑测试', at: 1, turn: 1, status: 'active',
  }])
  ledger = mergeLedger(ledger, [{
    id: 'b', text: '必须用 bash 跑测试', at: 2, turn: 5, status: 'active',
  }])
  assert.equal(ledger.length, 2)
  assert.equal(ledger[0].status, 'superseded?')
  assert.equal(ledger[0].supersededBy, 'b')
  assert.equal(ledger[1].status, 'active')

  // 同句重复出现不再新增
  const again = mergeLedger(ledger, [{ id: 'b', text: '必须用 bash 跑测试', at: 3, turn: 6, status: 'active' }])
  assert.equal(again.length, 2)
})

test('主题无关的两条约束互不影响', () => {
  let ledger = mergeLedger([], [{ id: 'a', text: '不要动 main 分支', at: 1, status: 'active' }])
  ledger = mergeLedger(ledger, [{ id: 'b', text: '只用 pwsh，不要 bash', at: 2, status: 'active' }])
  assert.equal(ledger[0].status, 'active')
  assert.equal(ledger[1].status, 'active')
})

test('subjectTokens / overlap 基本行为', () => {
  const a = subjectTokens('必须用 pwsh 跑测试')
  const b = subjectTokens('必须用 bash 跑测试')
  assert.equal(overlap(a, b) >= 0.6, true)
  assert.equal(overlap(a, subjectTokens('不要动 main 分支')) < 0.3, true)
  assert.equal(overlap(new Set(), a), 0)
})

test('渲染：空账本返回空串；有账本时逐字列出并给提示', () => {
  assert.equal(renderLedger([]), '')
  const ledger = mergeLedger([], [
    { id: 'a', text: '不要动 main 分支', at: 1, turn: 2, status: 'active' },
    { id: 'b', text: '只改 dsh-context-optimize', at: 2, turn: 3, status: 'active' },
  ])
  const text = renderLedger(ledger, { locale: 'zh' })
  assert.match(text, /用户约束（逐字保留，永不压缩）/)
  assert.match(text, /- 不要动 main 分支（第 2 轮）/)
  assert.match(text, /- 只改 dsh-context-optimize（第 3 轮）/)
  assert.match(text, /不要改写/)
})

test('渲染：英文 locale 与超量提示', () => {
  const many = Array.from({ length: 12 }, (_, index) => ({
    id: `c${index}`, text: `constraint number ${index} only`, at: index, status: 'active',
  }))
  const text = renderLedger(many, { locale: 'en' })
  assert.match(text, /Standing constraints from the user/)
  assert.match(text, /\(\+\d+ earlier active constraints\)/)
})

test('重建：从事件流回放得出同样的账本', () => {
  const events = [
    { type: 'user/message', time: 1, data: { turn: 1, message: userMessage('不要动 main 分支') } },
    { type: 'assistant/message', time: 2, data: { message: { role: 'assistant', content: [] } } },
    { type: 'user/message', time: 3, data: { turn: 2, message: userMessage('只改一个文件') } },
  ]
  const ledger = rebuildFromEvents(events)
  assert.equal(ledger.length, 2)
  assert.equal(normalize(ledger[0].text), '不要动 main 分支')
})
