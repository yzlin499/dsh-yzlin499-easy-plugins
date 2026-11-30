import { test } from 'node:test'
import assert from 'node:assert/strict'

import { auditPrompt, registerFoldTreeCommand, renderFoldTree } from '../commands.js'
import { recordSpan, resetStore } from '../lib/store.js'

/** 假 ctx：commands / compaction / subagents 三个服务都按需出现。 */
function makeCtx(options = {}) {
  const order = []
  const registered = []
  const started = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { return fn() },
    get(name) {
      if (name === 'commands') return options.noCommands === true ? undefined : {
        register(definition) { registered.push(definition); return () => {} },
      }
      if (name === 'compaction') return options.noCompaction === true ? undefined : {
        async compactNow() {
          order.push('fold')
          if (options.foldThrows === true) throw new Error('agent 不空闲')
          return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 900 }
        },
      }
      if (name === 'subagents') return options.noSubagents === true ? undefined : {
        async startActivation(spec) {
          order.push('spawn')
          started.push(spec)
          return { name: 'agent-1' }
        },
      }
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 12_345 }) }
      return undefined
    },
    inject(services, callback) {
      const scope = { ...ctx, ...Object.fromEntries(services.map((service) => [service, ctx.get(service)])) }
      scope.effect = (fn) => fn()
      callback(scope)
    },
    _registered: registered,
    _started: started,
    _order: order,
  }
  return ctx
}

function makeInvocation(rawInput = '') {
  return {
    agent: { session: { id: 'sess-1', seq: 42, surface: { nodes: [{}, {}, {}] } } },
    rawInput,
    signal: { aborted: false },
    commandId: 'cmd-1',
  }
}

const span = {
  id: 'sp_1a2b3c4d',
  start: 3,
  end: 18,
  tokens: 1200,
  at: 100,
  card: '[sp_1a2b3c4d] 改三档输出\n## 做了什么\n把输出模板修好了',
  text: 'x'.repeat(5000),
  path: 'C:/Users/x/.dsh/storages/context-optimize/spans/sess-1/sp_1a2b3c4d.txt',
  truncated: false,
}

test('注册 /fold-tree：名字、描述、输入提示都在', async () => {
  const ctx = makeCtx()
  await registerFoldTreeCommand(ctx, {})
  assert.equal(ctx._registered.length, 1)
  const [definition] = ctx._registered
  assert.equal(definition.name, 'fold-tree')
  assert.match(definition.description, /诊断整棵折叠树/)
  assert.match(definition.input.hint, /关注点/)
  assert.equal(typeof definition.handler, 'function')
})

test('命令执行顺序：先主动折叠，再摊开树，最后派生子 agent', async () => {
  resetStore()
  recordSpan('sess-1', {
    id: 'sp_1a2b3c4d', start: 3, end: 18, tokens: 1200, at: 100,
    card: '[sp_1a2b3c4d] 改三档输出', text: 'x'.repeat(5000), path: 'C:/spans/sess-1/sp_1a2b3c4d.txt',
  })
  const ctx = makeCtx()
  await registerFoldTreeCommand(ctx, {})
  const result = await ctx._registered[0].handler(makeInvocation('有没有重复折叠'))
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已折 3 个历史节点/)
  assert.match(result.text, /已派生子 agent「agent-1」/)
  assert.deepEqual(ctx._order, ['fold', 'spawn'])

  const [spec] = ctx._started
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.parent.session.id, 'sess-1')
  const prompt = spec.prompt[0].text
  assert.match(prompt, /折叠树诊断/)
  assert.match(prompt, /只诊断/)
  assert.match(prompt, /sp_1a2b3c4d/, '诊断 agent 要看到折叠段')
  assert.match(prompt, /有没有重复折叠/, '关注点要进提示词')
  resetStore()
})

test('没有 subagent 服务时仍然给出折叠树，不报错', async () => {
  const ctx = makeCtx({ noSubagents: true })
  await registerFoldTreeCommand(ctx, {})
  const result = await ctx._registered[0].handler(makeInvocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /没有可用的 subagent 服务/)
})

test('主动折叠失败不影响诊断（如实写原因）', async () => {
  const ctx = makeCtx({ foldThrows: true })
  await registerFoldTreeCommand(ctx, {})
  const result = await ctx._registered[0].handler(makeInvocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /主动折叠没做成.*agent 不空闲/)
})

test('拿不到会话时明确失败', async () => {
  const ctx = makeCtx()
  await registerFoldTreeCommand(ctx, {})
  const result = await ctx._registered[0].handler({ agent: {}, rawInput: '' })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /拿不到当前会话/)
})

test('commands 服务不可见时只告警，不抛错', async () => {
  const ctx = makeCtx({ noCommands: true })
  await registerFoldTreeCommand(ctx, {})
  assert.equal(ctx._registered.length, 0)
})

test('renderFoldTree：概况 + 约束 + 每段卡片 + 归档地址', () => {
  const tree = renderFoldTree({
    sessionId: 'sess-1',
    spans: [span],
    context: { seq: 42, nodes: 3, tokens: 12_345 },
    ledger: '## 用户约束（逐字保留，永不压缩）\n- 不要动 main 分支（第 2 轮）',
    focus: '',
  })
  assert.match(tree, /# 折叠树 · 会话 sess-1/)
  assert.match(tree, /折叠段：1 · 累计被遮蔽：~1\.2K tok/)
  assert.match(tree, /## 用户约束/)
  assert.match(tree, /### sp_1a2b3c4d · seq 3–18/)
  assert.match(tree, /归档 5000 字/)
  assert.match(tree, /把输出模板修好了/)
})

test('renderFoldTree：空树本身就是一条结论', () => {
  const tree = renderFoldTree({ sessionId: 'sess-1', spans: [], context: {} })
  assert.match(tree, /还没有折过任何一段/)
})

test('renderFoldTree：段数太多时截断并说明省略了多少段', () => {
  const many = Array.from({ length: 60 }, (_, index) => ({
    ...span,
    id: `sp_${String(index).padStart(8, '0')}`,
    at: index,
    card: `[卡片 ${index}]\n${'长内容'.repeat(400)}`,
  }))
  const tree = renderFoldTree({ sessionId: 'sess-1', spans: many, context: {} })
  assert.ok(tree.length <= 70_000, `树太长：${tree.length}`)
  assert.match(tree, /另有 \d+ 段更早的折叠未列出/)
})

test('auditPrompt：检查项与输出格式固定，关注点可空', () => {
  const prompt = auditPrompt('# 折叠树', '')
  for (const marker of ['只诊断', '## 结论', '## 逐条问题', '## 最可能坑到后续模型的一处', '## 建议的下一步']) {
    assert.ok(prompt.includes(marker), `缺少 ${marker}`)
  }
  assert.ok(prompt.includes('（用户没有指定关注点）'))
  assert.ok(auditPrompt('# 折叠树', '重复折叠').includes('重复折叠'))
})
