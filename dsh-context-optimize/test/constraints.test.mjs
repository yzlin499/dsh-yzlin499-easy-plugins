import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MIN_RENDERED,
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

test('改口：三次重申后生效的是最新一次（旧版按全文去重，最终生效的是第二次）', () => {
  // 审核文档里的复现：必须用 pwsh → 必须用 bash → 必须用 pwsh
  let ledger = []
  ledger = mergeLedger(ledger, [{ id: 'a', text: '必须用 pwsh 跑测试', at: 1, turn: 1 }])
  ledger = mergeLedger(ledger, [{ id: 'b', text: '必须用 bash 跑测试', at: 2, turn: 2 }])
  ledger = mergeLedger(ledger, [{ id: 'c', text: '必须用 pwsh 跑测试', at: 3, turn: 3 }])
  assert.equal(ledger.length, 2, '同一句话不重复入账')
  const newest = [...ledger].sort((left, right) => right.at - left.at)[0]
  assert.equal(newest.text, '必须用 pwsh 跑测试', '最新一次重申必须成为最新生效的一条')
  assert.equal(newest.turn, 3)
  assert.equal(newest.repeat, 2)

  // 渲染时最新的排在最前面
  const text = renderLedger(ledger)
  const lines = text.split('\n').filter((line) => line.startsWith('- '))
  assert.match(lines[0], /pwsh/)
})

test('合并：主题相近但不自动作废（相似 ≠ 否定）', () => {
  let ledger = mergeLedger([], [{ id: 'a', text: '必须用 pwsh 跑测试', at: 1, turn: 1 }])
  ledger = mergeLedger(ledger, [{ id: 'b', text: '必须用 bash 跑测试', at: 2, turn: 5 }])
  assert.equal(ledger.length, 2)
  assert.ok(ledger.every((entry) => entry.status === undefined || entry.status === 'active'))
  // 两条都还在，渲染时互相标注「主题相近」
  const text = renderLedger(ledger)
  assert.match(text, /主题相近/)
  assert.match(text, /pwsh/)
  assert.match(text, /bash/)
})

test('主题无关的两条约束互不影响', () => {
  let ledger = mergeLedger([], [{ id: 'a', text: '不要动 main 分支', at: 1 }])
  ledger = mergeLedger(ledger, [{ id: 'b', text: '只用 pwsh，不要 bash', at: 2 }])
  assert.equal(ledger.length, 2)
  assert.ok(!renderLedger(ledger).includes('主题相近'))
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
    { id: 'a', text: '不要动 main 分支', at: 1, turn: 2 },
    { id: 'b', text: '只改 dsh-context-optimize', at: 2, turn: 3 },
  ])
  const text = renderLedger(ledger, { locale: 'zh' })
  assert.match(text, /用户约束（逐字保留，永不压缩；最新的在前）/)
  assert.match(text, /- 只改 dsh-context-optimize（第 3 轮）/)
  assert.match(text, /- 不要动 main 分支（第 2 轮）/)
  assert.match(text, /不要改写/)
})

test('渲染：超量时先保最新几条，更早的只报数量与轮次', () => {
  const many = Array.from({ length: 40 }, (_, index) => ({
    id: `c${index}`, text: `第 ${index} 条约束：不要动目录 ${index}`, at: index, turn: index,
  }))
  const text = renderLedger(many, { maxChars: 600 })
  const listed = text.split('\n').filter((line) => line.startsWith('- 第')).length
  assert.ok(listed >= MIN_RENDERED, `至少保留 ${MIN_RENDERED} 条，实际 ${listed}`)
  assert.ok(listed < many.length)
  assert.match(text, /另有 \d+ 条更早的约束/)
  assert.match(text, /- 第 39 条约束/, '最新的一条必须在')
})

test('渲染：英文 locale', () => {
  const many = Array.from({ length: 12 }, (_, index) => ({
    id: `c${index}`, text: `constraint number ${index} only`, at: index,
  }))
  const text = renderLedger(many, { locale: 'en', maxChars: 200 })
  assert.match(text, /Standing constraints from the user/)
  assert.match(text, /older constraints/)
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
