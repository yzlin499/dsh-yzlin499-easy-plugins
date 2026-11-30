/**
 * 上下文优化模式的压缩后端。
 *
 * 做法：继承官方 `BasicCompactionEngine`（事务、锁、事件、checkpoint 全复用），
 * 只覆盖两处：
 *   1. `compactIfNeeded` —— 加一道「折叠准入」闸门，防止走一步折一下；
 *   2. `summarize`      —— 不再产出官方八段摘要，而是让「巡航」写一句话结论，
 *                          其余字段由代码确定性抽取，渲染成一页卡片。
 *
 * 为什么继承而不是重写：官方把「归档先落盘 → 校验 → 改 surface → 写事件」的
 * 顺序、`compaction/*` 锁语义、tool-pair 平衡校验都放在 region/summarizer 里，
 * 重写等于把这些正确性重新赌一遍。
 */

import {
  CLAIM_INSTRUCTION,
  buildFacts,
  cardId,
  estimateTokens,
  parseClaim,
  renderCard,
} from './lib/card.js'
import { archiveRoot, persistSpan, renderTranscript, spanIdOf } from './lib/archive.js'
import { extractFromMessage, mergeLedger, renderLedger } from './lib/constraints.js'
import { consumeFoldRequest, getSpan, hasFoldRequest, noteFoldLanded, recordSpan } from './lib/store.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'dsh-context-optimize-compaction'

const DEFAULTS = {
  /** 距上次折叠至少经过多少个工具步才允许再折；0 表示不设闸门。 */
  minToolStepsBetweenFolds: 6,
  /** 巡航（写卡）用的路由；留空则跟随当前请求路由。 */
  cruiseProvider: '',
  cruiseModel: '',
  /** 卡片输出上限。 */
  maxTokens: 2000,
  /** 卡片语言；'zh' | 'en'。 */
  locale: 'zh',
  /** v0.2 起提供 fold/ask/expand 工具，卡片默认渲染「取回」段。 */
  retrievalTools: true,
}

export async function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...config }

  const basicMod = await ctx.loader.import('@deepseek-ai/dsh-compaction-basic')
  const llmMod = await ctx.loader.import('@deepseek-ai/dsh-llm')
  const BasicCompactionEngine = basicMod?.BasicCompactionEngine ?? basicMod?.default
  const BlockAssembler = llmMod?.BlockAssembler
  if (typeof BasicCompactionEngine !== 'function') {
    throw new Error('[context-optimize] 找不到 BasicCompactionEngine：@deepseek-ai/dsh-compaction-basic 版本不匹配')
  }
  if (typeof BlockAssembler !== 'function') {
    throw new Error('[context-optimize] 找不到 BlockAssembler：@deepseek-ai/dsh-llm 版本不匹配')
  }

  class ContextOptimizeCompaction extends BasicCompactionEngine {
    constructor(innerCtx) {
      // 阈值/保留策略沿用官方默认；本包只接管「什么时候折」与「折成什么」。
      super(innerCtx, { auto: true })

      /** sessionId → 自上次折叠以来的工具步数 */
      this.toolStepsSinceFold = new Map()
      /** sessionId → 本会话是否已经折过（首折不受闸门限制） */
      this.hasFolded = new Set()
      /** 最近一次卡片，便于 /compact 之外的诊断读取 */
      this.lastCard = new Map()

      innerCtx.on('session/event', (session, event) => {
        if (event?.type !== 'tool/call') return
        const key = session?.id ?? 'unknown'
        this.toolStepsSinceFold.set(key, (this.toolStepsSinceFold.get(key) ?? 0) + 1)
      })
    }

    /** 折叠准入：首折放行；之后要求「连续做过若干工具步」，溢出恢复永远放行。
     *  主 agent 主动调 fold_context 也放行（那是它自己的判断）。 */
    admitted(agent) {
      const key = agent.session.id
      if (hasFoldRequest(key)) return true
      if (options.minToolStepsBetweenFolds <= 0) return true
      if (!this.hasFolded.has(key)) return true
      return (this.toolStepsSinceFold.get(key) ?? 0) >= options.minToolStepsBetweenFolds
    }

    async compactIfNeeded(agent, trigger, signal) {
      if (trigger === 'pressure' && !this.admitted(agent)) return null
      const sessionId = agent.session.id
      consumeFoldRequest(sessionId)
      const result = await super.compactIfNeeded(agent, trigger, signal)
      if (result !== null && result !== undefined) {
        this.hasFolded.add(sessionId)
        this.toolStepsSinceFold.set(sessionId, 0)
        // summarize() 先把归档按时间记下；拿到真实位置后回填，工具才能按 span 定位。
        const latest = [...(getSpan(sessionId) ? [getSpan(sessionId)] : [])][0]
        if (latest !== undefined) recordSpan(sessionId, {
          ...latest,
          start: result.shadowedRange?.start ?? latest.start,
          end: result.shadowedRange?.end ?? latest.end,
          tokens: Number(result.shadowedTokenCount) || latest.tokens,
          nodes: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : latest.nodes,
        })
      }
      return result
    }

    /**
     * 覆盖唯一的内容钩子：巡航写 claim，其余字段确定性抽取。
     * 巡航失败一律降级为「无 claim 的确定性卡片」——卡片必须能渲染出来，
     * 否则一次模型抖动就会卡住整轮。
     */
    async summarize(input, agent, signal) {
      const facts = buildFacts(input.messages)
      const header = agent.session.requestHeader()?.config
      const provider = options.cruiseProvider || header?.provider || ''
      const model = options.cruiseModel || header?.model || ''
      if (provider === '' || model === '') {
        throw new Error('[context-optimize] 没有可用的巡航路由：先路由一次请求，或在 preset 里配置 cruiseProvider/cruiseModel')
      }

      const { claim, open } = await this.writeClaim(input, agent, signal, provider, model)
      // 归档：折叠时把区域原文自己留一份（含磁盘），给 ask/expand 用。
      const transcript = renderTranscript(input.messages)
      const spanId = spanIdOf(input.messages, { at: Date.now() })
      const text = renderCard(facts, {
        id: spanId,
        claim,
        open,
        locale: options.locale,
        tokens: estimateTokens(JSON.stringify(input.messages)),
        retrieval: options.retrievalTools,
      })
      const entry = recordSpan(agent.session.id, {
        id: spanId,
        card: text,
        text: transcript,
        tokens: estimateTokens(JSON.stringify(input.messages)),
        at: Date.now(),
      })
      noteFoldLanded(agent.session.id)
      void this.persistArchive(agent.session.id, spanId, transcript, entry)
      this.lastCard.set(agent.session.id, text)
      return {
        summary: [{ type: 'text', text }],
        rawOutput: [{ type: 'text', text }],
        llmStreamCall: true,
        provider,
        model,
        maxTokens: options.maxTokens,
      }
    }

    /** 落盘一份归档原文；失败只记日志，不影响折叠本身。 */
    async persistArchive(sessionId, spanId, text, entry) {
      try {
        const root = archiveRoot(process.env, process.env.USERPROFILE ?? process.env.HOME ?? '')
        const file = await persistSpan({ mkdir, writeFile }, { join }, root, sessionId, spanId, text)
        if (file !== null && entry !== undefined) entry.path = file
      } catch (error) {
        this.ctx.logger?.warn?.(`[context-optimize] 归档落盘失败（不影响折叠）：${String(error?.message ?? error)}`)
      }
    }

    /** 一次低思考档的巡航调用；任何失败都吞掉并返回空 claim。 */
    async writeClaim(input, agent, signal, provider, model) {
      const messages = [
        ...input.messages,
        { role: 'user', content: [{ type: 'text', text: CLAIM_INSTRUCTION }] },
      ]
      const assembler = new BlockAssembler()
      try {
        for await (const chunk of this.ctx.llm.stream({
          provider,
          model,
          messages,
          toolHistory: agent.session.toolHistory(),
          ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
          maxTokens: options.maxTokens,
          sessionId: agent.session.id,
          purpose: 'compaction',
          ...(signal === undefined ? {} : { signal }),
        })) assembler.push(chunk)
      } catch (error) {
        this.ctx.logger?.warn?.(`[context-optimize] 巡航写卡失败，降级为确定性卡片：${String(error?.message ?? error)}`)
        return { claim: '', open: [] }
      }
      const finish = assembler.finish
      if (finish?.kind === 'error' || finish?.kind === 'aborted' || finish?.kind === 'max-tokens') {
        return { claim: '', open: [] }
      }
      const text = assembler.blocks()
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      const parsed = parseClaim(text)
      return { claim: parsed.claim, open: parsed.open }
    }
  }

  ctx.plugin(ContextOptimizeCompaction)

  // 三个工具与压缩后端同 realm 注册：不再在 preset 里单独挂一行插件
  // （多那一行会让 preset 组合失败，模式直接从选择器里消失）。
  try {
    const { registerTools } = await import('./tools.js')
    await registerTools(ctx)
  } catch (error) {
    ;(globalThis.__dcoToolsStages ??= []).push('register-threw:' + String(error?.message ?? error))
    ctx.logger?.warn?.(`[context-optimize] 工具注册失败（不影响折叠）：${String(error?.message ?? error)}`)
  }

  await registerFoldPrompt(ctx)
  await registerConstraintLedger(ctx)
}

/** 解析 persona 前缀的 order（拿不到就退回一个保守值）。 */
function personaOrder(systemPrompt) {
  for (const name of ['DEPLOYMENT_PERSONA_PREFIX', 'deployment:persona-prefix']) {
    try {
      const resolved = systemPrompt?.getSectionOrder?.(name)
      if (typeof resolved === 'number' && Number.isFinite(resolved)) return resolved
    } catch { /* 名字不认就换下一个 */ }
  }
  return 1000
}

/**
 * 约束账本：挂在系统提示词里（surface 第 0 号节点），所以官方压缩永远折不掉它。
 *
 * 论文依据：
 *   · Lost in Context Compaction（arXiv 2608.11242）：用户附带约束在压缩时最易消失，
 *     单独维护约束显著提升保留率；
 *   · U-Fold（ACL Findings 2026）：折叠丢的是细粒度约束，用户原话必须逐字保留。
 */
async function registerConstraintLedger(ctx) {
  const ledgers = new Map()      // sessionId → entries
  const loading = new Set()      // 已经尝试过磁盘恢复的会话
  const stage = (globalThis.__dcoLedger ??= { loaded: false, sessions: {}, lastError: null })
  stage.loaded = true

  const dirOf = () => join(archiveRoot(process.env, process.env.USERPROFILE ?? process.env.HOME ?? ''), '..', 'ledger')
  const fileOf = (sessionId) => join(dirOf(), `${sessionId}.json`)

  const persist = (sessionId) => {
    const entries = ledgers.get(sessionId) ?? []
    void (async () => {
      try {
        await mkdir(dirOf(), { recursive: true })
        await writeFile(fileOf(sessionId), JSON.stringify(entries, null, 2), 'utf8')
      } catch (error) {
        stage.lastError = String(error?.message ?? error)
      }
    })()
  }

  const hydrate = (sessionId) => {
    if (loading.has(sessionId)) return
    loading.add(sessionId)
    void (async () => {
      try {
        const raw = await readFile(fileOf(sessionId), 'utf8')
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length > 0 && (ledgers.get(sessionId) ?? []).length === 0) {
          ledgers.set(sessionId, parsed)
        }
      } catch { /* 没有历史账本就是空账本 */ }
    })()
  }

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (sessionId === undefined || sessionId === null) return
    hydrate(sessionId)
    if (event?.type !== 'user/message') return
    const found = extractFromMessage(event.data?.message ?? event.data, {
      turn: event.data?.turn,
      at: event.time,
    })
    if (found.length === 0) return
    const before = ledgers.get(sessionId) ?? []
    const after = mergeLedger(before, found)
    if (after.length === before.length) return
    ledgers.set(sessionId, after)
    stage.sessions[sessionId] = after.length
    persist(sessionId)
  })

  const systemPrompt = ctx.get?.('systemPrompt')
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    stage.lastError = 'systemPrompt 不可见'
    ctx.logger?.warn?.('[context-optimize] systemPrompt 不可见，约束账本未注册')
    return
  }

  const order = personaOrder(systemPrompt) + 1
  ctx.effect(() => systemPrompt.section({
    name: 'context-optimize:constraints',
    order,
    // 每个组装期求值：账本一变，下一步的系统提示词就跟着变。
    text: (assembly) => {
      const sessionId = assembly?.agent?.session?.id
      if (sessionId === undefined || sessionId === null) return ''
      return renderLedger(ledgers.get(sessionId) ?? [], { locale: 'zh' })
    },
  }))
  stage.order = order
  ctx.logger?.info?.(`[context-optimize] 约束账本已注册（order ${order}）`)
}

/**
 * 把 prompts/fold-mode.md 注册成系统提示词的一段。
 *
 * 为什么读文件而不是写死在 YAML 里：这份提示词是要**微调**的（措辞、工具用法、
 * 什么时候该折），放成 md 改完重载即可，不用碰代码。段落 order 取 persona 前缀的
 * 后一位，保证紧跟人格之后。
 */
async function registerFoldPrompt(ctx) {
  try {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(new URL('./prompts/fold-mode.md', import.meta.url), 'utf8').trim()
    if (text.length === 0) {
      globalThis.__dcoPrompt = { loaded: false, reason: 'empty' }
      return
    }
    const systemPrompt = ctx.get?.('systemPrompt')
    if (!systemPrompt || typeof systemPrompt.section !== 'function') {
      globalThis.__dcoPrompt = { loaded: false, reason: 'systemPrompt 不可见' }
      ctx.logger?.warn?.('[context-optimize] systemPrompt 服务不可见，折叠提示词未注册')
      return
    }

    // 约束账本占 persona+1，折叠说明放 persona+2
    const order = personaOrder(systemPrompt) + 2

    ctx.effect(() => systemPrompt.section({
      name: 'context-optimize:fold-mode',
      order,
      text,
    }))
    globalThis.__dcoPrompt = { loaded: true, order, chars: text.length }
    ctx.logger?.info?.(`[context-optimize] 折叠提示词已注册（${text.length} 字，order ${order}）`)
  } catch (error) {
    globalThis.__dcoPrompt = { loaded: false, reason: String(error?.message ?? error) }
    ctx.logger?.warn?.(`[context-optimize] 折叠提示词注册失败：${String(error?.message ?? error)}`)
  }
}
