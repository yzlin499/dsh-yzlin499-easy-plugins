/**
 * 主 agent 的三个工具：fold_context / ask_folded / expand_folded。
 *
 * 设计口径（见 Docs/context-optimize/设计-分层折叠与巡航.md）：
 *   · ask 优先：便宜、不占窗口；expand 是最后手段；fold 由 agent 自己决定。
 *   · fold 在工具里**不能立刻改 surface**（工具执行中没有合法窗口），所以它只排队，
 *     下一步由压缩后端兑现——而且兑现走官方 `context-overflow` 分支，
 *     即使用户上下文还在水位以下也真的会折一段（旧版回执承诺了、实际什么都没发生）。
 *   · expand 本版返回归档原文到工具结果；「就地还原（replace 卡片节点）」要单独
 *     验证 Session 的追加/替换 API，排在 v0.3。
 *
 * 三条审核结论直接写进实现：
 *   1. `output.render()` 是模型能看到的**全部**内容（宿主契约原文：
 *      "Pure projection from validated arguments and value to Native/model content"）。
 *      旧版只吐 message，于是 expand 取回的原文模型根本看不到。
 *   2. 会话归属必须用 `exec.agent.session.id`；拿不到就明确失败，绝不「最近活跃会话」。
 *   3. 内存里没有就回落磁盘（lib/spans.js）；磁盘也没有才是「没有这段折叠」。
 */

import { MAX_ARCHIVE_CHARS, pickExcerpts } from './lib/archive.js'
import { spanStore } from './lib/spans.js'
import { foldedWithin, getSpan, listSpans, recordSpan, requestFold } from './lib/store.js'

export const name = 'dsh-context-optimize-tools'
export const inject = ['tools', 'llm']

const ASK_INSTRUCTION = [
  'You answer questions about an EARLIER span of this conversation that has been folded into a card.',
  'You get the card and one or more archived excerpts. Answer only from them.',
  '',
  'Output exactly three lines:',
  'ANSWER: <one or two sentences>',
  'CONFIDENCE: high | low',
  'NEED: <a short keyword to fetch more material, or (none)>',
  '',
  'Rules: quote exact strings (paths, commands, error codes) when they matter.',
  'If the material does not contain the answer, say so plainly and set CONFIDENCE: low.',
].join('\n')

function parseAnswer(text) {
  const source = String(text ?? '')
  const grab = (label) => {
    const match = source.match(new RegExp(`${label}\\s*:\\s*([^\\n]*)`, 'i'))
    return match ? match[1].trim() : ''
  }
  const need = grab('NEED')
  const answer = grab('ANSWER') || source.trim().slice(0, 800)
  return {
    answer,
    // 空回答不能算高置信度（旧版把「模型什么都没说」标成 high）
    confidence: answer.length === 0 || /low/i.test(grab('CONFIDENCE')) ? 'low' : 'high',
    need: need.length === 0 || /^\(?none\)?$/i.test(need) ? null : need,
  }
}

/**
 * 调用方会话：只认宿主传进来的 `exec.agent`。
 * 旧版用 `ctx.agents.currentInitiator()`——而本插件没有声明 `inject`，
 * 那个属性恒为 undefined，于是 100% 走「最近活跃会话」兜底，会读错归档。
 */
function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : ''
}

const NO_SESSION = '拿不到调用方会话（exec.agent 缺失），为避免读错归档，这次调用被拒绝。'

/** 内存优先，回落磁盘；两边都没有才是真的没有。 */
async function resolveSpan(sessionId, spanId) {
  const cached = getSpan(sessionId, spanId)
  if (cached !== undefined) return cached
  const disk = spanStore()
  if (disk === null) return undefined
  const loaded = await disk.load(sessionId, spanId)
  if (loaded === undefined || loaded.text.length === 0) return undefined
  return recordSpan(sessionId, loaded)
}

/** 渲染给模型的内容：必须包含正文，否则取回等于没做。 */
function renderWithPayload(_args, value) {
  const message = String(value?.message ?? '')
  const payload = typeof value?.text === 'string' && value.text.length > 0
    ? value.text
    : typeof value?.answer === 'string' ? value.answer : ''
  if (payload.length === 0) {
    return [{ type: 'text', text: message.length > 0 ? message : JSON.stringify(value) }]
  }
  // ask 的 message 里已经带了答案：别再贴一遍。
  if (message.includes(payload)) return [{ type: 'text', text: message }]
  return [{ type: 'text', text: `${message}\n\n${payload}` }]
}

export async function apply(ctx) {
  return registerTools(ctx)
}

/**
 * 在调用方已经拿到 ctx 的场合直接注册（压缩后端会调用它，避免在 preset 里
 * 多挂一行插件——那一行曾让整个 preset 组合失败，模式直接消失）。
 */
export async function registerTools(ctx) {
  const stages = (globalThis.__dcoToolsStages ??= [])
  stages.push('enter:' + typeof ctx?.inject + '/' + typeof ctx?.loader)
  let llmMod
  try {
    llmMod = await ctx.loader.import('@deepseek-ai/dsh-llm')
    stages.push('llm:' + typeof llmMod?.BlockAssembler)
  } catch (error) {
    stages.push('llm-error:' + String(error?.message ?? error))
    throw error
  }
  const BlockAssembler = llmMod?.BlockAssembler

  // 等 tools 服务就绪再注册：apply 时它可能还没注册好（又一类「取一次赌运气」的坑）。
  stages.push('before-inject')
  ctx.inject(['tools'], (scope) => {
    stages.push('cb:register=' + typeof scope?.tools?.register + ',keys=' + Object.keys(scope?.tools ?? {}).slice(0, 12).join('|'))
    const tools = scope.tools
    if (!tools || typeof tools.register !== 'function') {
      ctx?.logger?.warn?.('[context-optimize] tools 服务不可见，三个工具未注册')
      return
    }
    stages.push('guard-passed:effect=' + typeof scope.effect + '/' + typeof ctx.effect)
    ctx.effect(() => {
      const disposers = []
      try {
        const register = (definition) => { disposers.push(tools.register(definition)) }

        register({
          name: 'fold_context',
          description: '请求把本会话最早的一段历史折成一页卡片（下一步生效，会把省下的 token 让出来）。'
            + '只在连续做了很多工具调用、且上下文明显变长时用；刚折过一次就别再折。',
          parameters: { type: 'object', properties: {} },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['ok', 'queued', 'message'],
              properties: {
                ok: { type: 'boolean' },
                queued: { type: 'boolean' },
                message: { type: 'string' },
              },
            },
            render: renderWithPayload,
          },
          execute(_args, exec) {
            const sessionId = sessionIdOf(exec)
            if (sessionId === '') return { ok: false, queued: false, message: NO_SESSION }
            // 防抖：刚折过就别再折（模型看不到「已经折过」这件事，容易被自己的上一步误导）
            if (foldedWithin(sessionId, 30_000)) {
              return { ok: false, queued: false, message: '刚刚折过一次（30 秒内）。等上下文再长一些，或先继续手头的活。' }
            }
            requestFold(sessionId)
            return {
              ok: true,
              queued: true,
              message: '已排队：下一步会折一段（走官方安全选区，即使还没到水位也真的会折）。'
                + '若没有可折的安全区间，这一步会跳过、不产生卡片。',
            }
          },
        })

        register({
          name: 'ask_folded',
          description: '向一段已折叠的历史提问，不用把它展开。返回结论、置信度与「还需要什么」。'
            + '先看卡片里的取回提示，拿到 span id 再问。',
          parameters: {
            type: 'object',
            properties: {
              spanId: { type: 'string', description: '卡片的身份行里的 span id（如 sp_1a2b3c4d）；省略则问最近一段。' },
              question: { type: 'string', description: '具体要问什么，越具体命中率越高。' },
            },
            required: ['question'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['ok', 'spanId', 'answer', 'confidence', 'need', 'message'],
              properties: {
                ok: { type: 'boolean' },
                spanId: { type: 'string' },
                answer: { type: 'string' },
                confidence: { type: 'string' },
                // 注意：harness 的 schema 校验不接受 type 数组（[T, null] 会直接拒绝注册）
                need: { type: 'string', description: '还需要哪方面的信息；空字符串表示不需要' },
                message: { type: 'string' },
              },
            },
            render: renderWithPayload,
          },
          async execute(args, exec) {
            const sessionId = sessionIdOf(exec)
            const question = String(args?.question ?? '').trim()
            if (sessionId === '') {
              return { ok: false, spanId: '', answer: '', confidence: 'low', need: '', message: NO_SESSION }
            }
            if (question.length === 0) {
              return { ok: false, spanId: '', answer: '', confidence: 'low', need: '', message: '缺少问题。' }
            }
            const span = await resolveSpan(sessionId, args?.spanId)
            if (span === undefined) {
              const known = listSpans(sessionId).map((entry) => entry.id)
              return {
                ok: false,
                spanId: String(args?.spanId ?? ''),
                answer: '',
                confidence: 'low',
                need: '',
                message: known.length === 0
                  ? '本会话还没有折叠过任何段落，没有可问的内容。'
                  : `没有这段折叠。可用的 span id: ${known.join(', ')}`,
              }
            }

            const picked = pickExcerpts(span.text, question, { window: 1500, max: 3 })
            const prompt = [
              '## Card of the folded span',
              span.card,
              '',
              '## Archived excerpts',
              picked.hits.join('\n---\n'),
              ...picked.matched
                ? []
                : ['', `(以上是归档的首尾摘要：问题里的关键词 ${picked.keywords.join(' / ') || '(无)'} 在归档中没有直接出现)`],
              '',
              ASK_INSTRUCTION,
            ].join('\n')

            const header = exec?.agent?.session?.requestHeader?.()?.config
            const provider = header?.provider ?? ''
            const model = header?.model ?? ''
            if ((provider === '' || model === '') || typeof BlockAssembler !== 'function') {
              return {
                ok: false,
                spanId: span.id,
                answer: '',
                confidence: 'low',
                need: '',
                message: '没有可用的模型路由，无法回答；可以改用 expand_folded 直接看原文。',
              }
            }

            const assembler = new BlockAssembler()
            try {
              // llm 服务在调用时再取（注册期拿不到也无所谓）
              const llm = ctx.get?.('llm')
              for await (const chunk of llm.stream({
                provider,
                model,
                messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
                maxTokens: 800,
                sessionId,
                purpose: 'compaction',
              })) assembler.push(chunk)
            } catch (error) {
              return {
                ok: false,
                spanId: span.id,
                answer: '',
                confidence: 'low',
                need: '',
                message: `询问失败：${String(error?.message ?? error)}；可以改用 expand_folded 直接看原文。`,
              }
            }
            const text = assembler.blocks().filter((block) => block.type === 'text').map((block) => block.text).join('\n')
            const parsed = parseAnswer(text)
            const matchedNote = picked.matched ? '' : '（归档里没有出现这个问题里的关键词，下面是首尾摘要）'
            return {
              ok: parsed.answer.length > 0,
              spanId: span.id,
              answer: parsed.answer,
              confidence: parsed.confidence,
              need: parsed.need ?? '',
              message: (parsed.answer.length === 0
                ? `模型没有给出回答（${span.id}）。可以改用 expand_folded 直接看原文。`
                : `关于 ${span.id}：${parsed.answer}`)
                + (parsed.confidence === 'low' && parsed.answer.length > 0 ? '（置信度低）' : '')
                + (parsed.need === null ? '' : `\n还需要：${parsed.need}`)
                + (matchedNote.length > 0 ? `\n${matchedNote}` : ''),
            }
          },
        })

        register({
          name: 'expand_folded',
          description: '把一段已折叠历史的原文取回来（按字取，可分段）。代价是原文会占窗口，'
            + '所以先用 ask_folded 问；问不出来再展。',
          parameters: {
            type: 'object',
            properties: {
              spanId: { type: 'string', description: '卡片里的 span id；省略则取最近一段。' },
              offset: { type: 'integer', description: '从第几个字符开始取，默认 0。' },
              limit: { type: 'integer', description: '最多取多少字符，默认 6000，上限 20000。' },
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['ok', 'spanId', 'text', 'total', 'truncated', 'message'],
              properties: {
                ok: { type: 'boolean' },
                spanId: { type: 'string' },
                text: { type: 'string' },
                total: { type: 'integer' },
                truncated: { type: 'boolean' },
                message: { type: 'string' },
              },
            },
            render: renderWithPayload,
          },
          async execute(args, exec) {
            const sessionId = sessionIdOf(exec)
            if (sessionId === '') {
              return { ok: false, spanId: '', text: '', total: 0, truncated: false, message: NO_SESSION }
            }
            const span = await resolveSpan(sessionId, args?.spanId)
            if (span === undefined) {
              return {
                ok: false,
                spanId: String(args?.spanId ?? ''),
                text: '',
                total: 0,
                truncated: false,
                message: '没有这段折叠（本会话没折过，或归档已随会话删除）。',
              }
            }
            const offset = Math.max(0, Math.min(Number(args?.offset) || 0, MAX_ARCHIVE_CHARS))
            const limit = Math.max(1, Math.min(Number(args?.limit) || 6000, 20000))
            const text = span.text.slice(offset, offset + limit)
            const truncated = offset + limit < span.text.length
            return {
              ok: true,
              spanId: span.id,
              text,
              total: span.text.length,
              truncated,
              message: `以下是 ${span.id} 的归档原文（${offset}–${offset + text.length} / ${span.text.length} 字）。`
                + (truncated ? `还有后续，继续用 offset=${offset + limit} 取。` : '')
                + (span.truncated === true ? '\n⚠ 归档本身已截断，更早的部分没有保存。' : ''),
            }
          },
        })

        // 诊断计数走 globalThis：给已加载模块加新导出在热应用下不生效（见 Docs 落地记录）
        globalThis.__dcoToolsRegistered = 3
        ctx.logger?.info?.('[context-optimize] 工具已注册：fold_context / ask_folded / expand_folded')
        stages.push('registered')
        return () => { for (const dispose of disposers) { try { dispose() } catch { /* 卸载时忽略 */ } } }
      } catch (error) {
        stages.push('register-error:' + String(error?.message ?? error))
        return () => {}
      }
    })
  })
}

export const __internals = { parseAnswer, recordSpan, sessionIdOf, resolveSpan }
