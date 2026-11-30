/**
 * `/fold-tree` —— 主动折一次，然后派一个新 agent 去诊断**整棵折叠树**。
 *
 * 为什么要它：折叠的价值全在「卡片还够不够用」这件事上，而这件事没人验。
 * 现有工具（ask / expand）是**按需**取回，模型不知道卡片缺了什么；
 * 这个命令把「全部卡片 + 归档地址 + 约束账本」摊开，交给一个**没有历史包袱**
 * 的新 agent 审一遍——它只看得到卡片，正好模拟「未来的模型」。
 *
 * 顺序固定：先折（让树是最新的），再诊断（否则诊断的是旧树）。
 * 诊断只读：不改代码、不折叠、不写文件。
 */

import { spanStore } from './lib/spans.js'
import { listSpans } from './lib/store.js'

export const name = 'dsh-context-optimize-command'

const MAX_TREE_CHARS = 60_000
const MAX_CARD_CHARS = 2_500
const MAX_COMMAND_TEXT = 8_000

function formatTokens(tokens) {
  if (!Number.isFinite(tokens)) return '?'
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}K`
  return String(tokens)
}

/** 当前上下文的规模（拿不到就写 ?，不编数字）。 */
function describeContext(agent, ctx) {
  const session = agent?.session
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.length : undefined
  let tokens
  try {
    tokens = ctx.get?.('tokenMeter')?.measure?.(session)?.totalTokens
  } catch { /* 没有 meter 就不写 token */ }
  return { seq: session?.seq, nodes, tokens }
}

/**
 * 把折叠树渲染成给诊断 agent 的文本（纯函数，方便测试）。
 * @param {object} input - { sessionId, spans, context, ledger, focus, archiveRoot }
 */
export function renderFoldTree(input) {
  const { sessionId, spans = [], context = {}, ledger = '', focus = '' } = input
  const totalShadowed = spans.reduce((sum, span) => sum + (Number(span.tokens) || 0), 0)
  const totalCards = spans.reduce((sum, span) => sum + Math.ceil(String(span.card ?? '').length / 3), 0)
  const lines = [
    `# 折叠树 · 会话 ${sessionId}`,
    '',
    `- 会话事件数：${context.seq ?? '?'} · 当前 surface 节点：${context.nodes ?? '?'} · 估算上下文：${context.tokens === undefined ? '?' : `${formatTokens(context.tokens)} tok`}`,
    `- 折叠段：${spans.length} · 累计被遮蔽：~${formatTokens(totalShadowed)} tok · 卡片合计：~${formatTokens(totalCards)} tok`,
  ]
  if (focus.length > 0) lines.push(`- 用户关注点：${focus}`)
  lines.push('')
  if (ledger.length > 0) lines.push(ledger, '')

  if (spans.length === 0) {
    lines.push('## 折叠段', '', '（这个会话还没有折过任何一段——树是空的，这本身就是一条诊断结论。）')
    return lines.join('\n')
  }

  lines.push('## 折叠段（由新到旧）', '')
  const newestFirst = [...spans].sort((left, right) => (Number(right.at) || 0) - (Number(left.at) || 0))
  let used = lines.join('\n').length
  let rendered = 0
  for (const span of newestFirst) {
    const range = span.start !== null && span.end !== null ? `seq ${span.start}–${span.end}` : 'seq ?'
    const archive = span.path
      ? `归档 ${span.chars ?? String(span.text ?? '').length} 字${span.truncated === true ? '（已截断）' : ''} · ${span.path}`
      : '归档：仅进程内存'
    const card = String(span.card ?? '').slice(0, MAX_CARD_CHARS)
    const block = [`### ${span.id} · ${range} · 被遮蔽 ~${formatTokens(Number(span.tokens) || 0)} tok · ${archive}`, card, ''].join('\n')
    if (rendered > 0 && used + block.length > MAX_TREE_CHARS) break
    lines.push(block)
    used += block.length
    rendered += 1
  }
  const omitted = newestFirst.length - rendered
  if (omitted > 0) lines.push(`（另有 ${omitted} 段更早的折叠未列出：先按上面这几段判断，需要时再 expand。）`)
  return lines.join('\n')
}

/** 诊断 agent 的指令：只诊断，不改。 */
export function auditPrompt(tree, focus) {
  return [
    '你是「折叠树诊断」代理。下面是一个 DSH 会话（上下文优化模式）里全部的折叠段与卡片。',
    '这个会话每隔一段就把更早的对话折成一页卡片，卡片取代原文留在上下文里；原文可以在归档里按 sp_ id 取回。',
    '',
    '任务：判断这棵折叠树是否还足以让后续模型继续工作。**只诊断**：不改代码、不折叠、不写文件、不重跑原任务。',
    '',
    '逐项检查：',
    '1. 每张卡片的「做了什么 / 结论」是否与它自己的「证据」「错误」一致（有没有把猜测写成结论）。',
    '2. 哪些事实只存在于归档、而卡片没有给出地址（缺 sp_ id 或没有取回段）。',
    '3. 「死路」是否被误标成可重试；「未闭合」是否其实已经闭合。',
    '4. 后出现的卡片是否在重复更早的卡片（重复折叠 = 白花钱）；更早的卡片里有没有被后续改口推翻的结论。',
    '5. 用户约束之间有没有冲突，最新的一条是否真的压得住。',
    focus.length > 0 ? `6. 用户关注点：${focus}` : '6. （用户没有指定关注点）',
    '',
    '输出（中文 Markdown，直接给结论，不要复述输入）：',
    '## 结论（一句话：这棵树现在能用 / 勉强能用 / 不能用）',
    '## 逐条问题（段 id · 问题 · 依据 · 建议动作：改卡 / 补证据 / expand / 忽略）',
    '## 最可能坑到后续模型的一处',
    '## 建议的下一步（最多 3 条）',
    '',
    '----',
    '',
    tree,
  ].join('\n')
}

function archiveLabel(store) {
  return store?.root ?? '（未启用磁盘归档）'
}

/**
 * 注册 `/fold-tree [关注点]`。
 * @param {object} ctx - 压缩分组里的 ctx
 * @param {object} options - { ledger: { renderFor }, locale, providerName }
 */
export async function registerFoldTreeCommand(ctx, options = {}) {
  const providerName = String(options.providerName ?? 'spawn')
  const stage = (globalThis.__dcoCommand ??= { loaded: false, reason: null })

  const handler = async (invocation) => {
    const agent = invocation?.agent
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { kind: 'error', text: '拿不到当前会话，/fold-tree 没有可诊断的对象。' }
    }
    const focus = String(invocation.rawInput ?? '').trim()
    const notes = []

    // 1) 主动折一次：走官方 compactNow（安全选区 + 事务），失败只说清原因。
    const compaction = ctx.get?.('compaction')
    if (compaction !== undefined && typeof compaction.compactNow === 'function') {
      try {
        const result = await compaction.compactNow(agent, invocation.signal, invocation.commandId)
        notes.push(result === null
          ? '主动折叠：这次没有可折的安全区间（历史还不够多，或上一段刚折过）。'
          : `主动折叠：已折 ${result.shadowedSeqs?.length ?? 0} 个历史节点（~${result.shadowedTokenCount ?? 0} tok）。`)
      } catch (error) {
        notes.push(`主动折叠没做成：${String(error?.message ?? error)}（诊断继续）。`)
      }
    } else {
      notes.push('主动折叠：本模式没有可用的压缩后端，只做诊断。')
    }

    // 2) 摊开整棵树。
    const store = spanStore()
    const spans = listSpans(sessionId)
    const tree = renderFoldTree({
      sessionId,
      spans,
      context: describeContext(agent, ctx),
      ledger: options.ledger?.renderFor?.(sessionId) ?? '',
      focus,
    })

    // 3) 派生新 agent 诊断（结果按 delivery: 'parent' 回到当前会话）。
    const subagents = ctx.get?.('subagents')
    if (subagents === undefined || typeof subagents.startActivation !== 'function') {
      return {
        kind: 'success',
        text: `${notes.join('\n')}\n\n没有可用的 subagent 服务，下面是折叠树本身（共 ${spans.length} 段，归档目录 ${archiveLabel(store)}）：\n\n${tree.slice(0, MAX_COMMAND_TEXT)}`,
      }
    }
    try {
      const started = await subagents.startActivation({
        provider: providerName,
        label: '折叠树诊断',
        prompt: [{ type: 'text', text: auditPrompt(tree, focus) }],
        parent: agent,
        ...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
        delivery: 'parent',
      })
      return {
        kind: 'success',
        text: `${notes.join('\n')}\n已派生子 agent「${started?.name ?? '?'}」诊断折叠树（${spans.length} 段，归档目录 ${archiveLabel(store)}）；诊断结论稍后回到本会话。`,
      }
    } catch (error) {
      return {
        kind: 'error',
        text: `${notes.join('\n')}\n派生诊断 agent 失败：${String(error?.message ?? error)}`,
      }
    }
  }

  // 用 inject 等 commands 服务出现：apply 时它可能还没注册好（与 webServer 同一类坑）。
  ctx.inject(['commands'], (scope) => {
    const commands = scope.commands
    if (!commands || typeof commands.register !== 'function') {
      stage.reason = 'commands 服务不可见'
      ctx.logger?.warn?.('[context-optimize] commands 服务不可见，/fold-tree 未注册')
      return
    }
    ctx.effect(() => commands.register({
      name: 'fold-tree',
      description: '主动折叠一段，并派生一个新 agent 诊断整棵折叠树',
      input: { hint: '关注点（可空），例如：有没有重复折叠' },
      handler,
    }))
    stage.loaded = true
    ctx.logger?.info?.('[context-optimize] /fold-tree 已注册')
  })
}

export const __internals = { renderFoldTree, auditPrompt, describeContext }
