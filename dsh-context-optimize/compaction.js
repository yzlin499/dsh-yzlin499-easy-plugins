/**
 * 上下文优化模式的压缩后端。
 *
 * 做法：继承官方 `BasicCompactionEngine`（事务、锁、事件、checkpoint 全复用），
 * 只覆盖两处：
 *   1. `compactIfNeeded` —— 加一道「折叠准入」闸门，防止走一步折一下；
 *      主 agent 在 run_code 里主动调 `tools.fold_context` 时走官方 `context-overflow` 分支兑现
 *      （内部就是 `selectCompactableRange(…, 0)` + `compactRegion`，水位以下也真折）。
 *   2. `summarize`      —— 不再产出官方八段摘要，而是让「巡航」写一句话结论，
 *                          其余字段由代码确定性抽取，渲染成一页卡片。
 *
 * 为什么继承而不是重写：官方把「归档先落盘 → 校验 → 改 surface → 写事件」的
 * 顺序、`compaction/*` 锁语义、tool-pair 平衡校验都放在 region/summarizer 里，
 * 重写等于把这些正确性重新赌一遍。
 *
 * 两段式登记（审核文档高危项）：`summarize()` 只 `stageSpan()`，
 * 宿主的 `compaction/end` 没有 error 才 `commitPending()` 转正、才上防抖锁。
 * 宿主拒稿时账本与磁盘都不显示「已折叠」。
 */

import {
  CLAIM_INSTRUCTION,
  buildFacts,
  deadEndsOf,
  estimateTokens,
  evidenceOf,
  parseClaim,
  renderCard,
} from './lib/card.js'
import { archiveRoot, renderTranscript, spanIdOf, splitSystem } from './lib/archive.js'
import { extractFromMessage, mergeLedger, renderLedger } from './lib/constraints.js'
import { enableSpans, MAX_BODY_CHARS, spanStore } from './lib/spans.js'
import {
  commitPending,
  consumeFoldRequest,
  dropPending,
  hasFoldRequest,
  stageSpan,
} from './lib/store.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'dsh-context-optimize-compaction'

export const DEFAULTS = {
  /**
   * 自动折叠水位（占上下文窗口的比例）。
   *
   * DSH 0.4.0-alpha.2 起官方 compaction-basic 的压力公式为
   * floor(min(W × thresholdRatio, W − headroomTokens))，不再扣请求输出上限 O；
   * 官方默认改为 thresholdRatio 0.9 / headroomTokens 32768（0.4.0-alpha.1 及更早
   * 为 0.8 / 65536 且会先扣输出预留）。本包显式传 0.25 / 65536，因此
   * 阈值 = min(W × 0.25, W − 65536)：1M 窗口约 25%（262,144 tok），不随输出预留变化。
   * 这个模式下折叠是常态：上下文刚过四分之一就折，折完只保留近期一段，
   * 让后续很长一段时间都处在低水位。
   */
  thresholdRatio: 0.25,
  /** 近期逐字保留比例；沿用官方默认 16%（相对 W - 输出预留），0.4 起需 retainTail: true 才生效。 */
  retainRatio: 0.16,
  /** 压力余量（窗口顶部保持空闲的 token 数）；本包沿用旧官方默认 64K（0.4.0-alpha.2 官方默认改为 32768）。 */
  headroomTokens: 65_536,
  /** 距上次折叠至少经过多少个工具步才允许再折；0 表示不设闸门。 */
  minToolStepsBetweenFolds: 3,
  /** 巡航（写卡）用的路由；留空则跟随当前请求路由。 */
  cruiseProvider: '',
  cruiseModel: '',
  /** 卡片输出上限。 */
  maxTokens: 2000,
  /** 卡片语言；'zh' | 'en'。 */
  locale: 'zh',
  /** 卡片渲染预算（估算 token）；超了按固定顺序丢细节。 */
  cardBudgetTokens: 400,
  /** v0.2 起提供 fold/ask/expand 工具，卡片默认渲染「取回」段。 */
  retrievalTools: true,
  /** 是否把归档写到磁盘（测试里关掉，避免污染 ~/.dsh）。 */
  persist: true,
  /** 归档根目录；留空按 DSH_HOME 推导。 */
  spansRoot: '',
}

/**
 * 传给官方 `BasicCompactionEngine` 的配置。
 *
 * DSH 0.4.0-alpha.1 起官方移除 `compactionRetries`（未知键会在实例化时抛错），
 * 并新增 `retainTail`，默认 `false` 时 `retainRatio` 不生效、最近对话改为引用进
 * 检查点。本插件的「保留近期原文尾部」设计依赖原始尾部，因此这里固定传
 * `retainTail: true`，让 `retainRatio` 保持原有含义。
 *
 * DSH 0.4.0-alpha.2 起压力阈值不再扣请求输出上限，并在未配置 `summarizationProvider`
 * 时要求触发阈值之上留够 `minSummaryTokens` 的摘要输出空间。本包 `headroomTokens: 65536`
 * 让官方解析出 `maxTokens = 65536`、`minSummaryTokens = 16384`，典型窗口均满足；
 * 若调小 `headroomTokens`，需要重跑 `npm run check:compaction` 核对新公式下的约束。
 * @param {typeof DEFAULTS} [options] - 已与默认值合并后的插件配置。
 * @returns {object} 官方 `BasicCompactionConfig`。
 */
export function buildBaseConfig(options = DEFAULTS) {
  return {
    auto: true,
    thresholdRatio: options.thresholdRatio,
    retainTail: true,
    retainRatio: options.retainRatio,
    headroomTokens: options.headroomTokens,
  }
}

export async function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...config }
  const runtime = (globalThis.__dcoRuntime ??= { sessions: {} })
  runtime.sessions ??= {}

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

  // 归档：进程内一份、磁盘一份；磁盘那份让重启后还能按 span id 取回。
  if (options.persist !== false) {
    enableSpans(options.spansRoot.length > 0 ? { root: options.spansRoot } : {})
  }

  class ContextOptimizeCompaction extends BasicCompactionEngine {
    constructor(innerCtx) {
      // 低水位与保留策略交给官方 BasicCompactionEngine 计算（0.4.0-alpha.2 公式）：
      //   threshold = floor(min(W × thresholdRatio, W - headroomTokens))，不再扣输出预留。
      // 1M 窗口用本包 0.25 / 65536 得 262,144 tok；官方默认 0.9 / 32768 要到 ~943K tok。
      // 0.4.0-alpha.1 起官方不再接受 compactionRetries，且 retainTail 默认 false；
      // buildBaseConfig 负责只传官方认可且能保住原始尾部语义的键。
      super(innerCtx, buildBaseConfig(options))

      /** sessionId → 自上次折叠以来的工具步数 */
      this.toolStepsSinceFold = new Map()
      /** sessionId → 本会话是否已经折过（首折不受闸门限制） */
      this.hasFolded = new Set()
      /** sessionId → 最近一次卡片，便于诊断读取 */
      this.lastCard = new Map()
      /** sessionId → 最近一次成功提交的区间信息（compaction/summary 给的） */
      this.lastSummary = new Map()
      /** sessionId → 本次 compactIfNeeded 的触发来源（summary/end 事件期间有效） */
      this.foldTrigger = new Map()
      /** sessionId → 最近一次落地的触发来源，供侧边栏显示 */
      this.lastTrigger = new Map()

      innerCtx.on('session/event', (session, event) => {
        const key = session?.id ?? 'unknown'
        // 原生/传统工具根每个工具调用记一条 tool/call；PTC 根下外层 run_code 记
        // tool/call，程序内的工具调用记 tool/ptc-dispatch-start（不产生 tool/call）。
        // 两种工具根都把每次工具调用计作一个工具步，闸门口径保持一致。
        if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch-start') {
          this.toolStepsSinceFold.set(key, (this.toolStepsSinceFold.get(key) ?? 0) + 1)
          this.publishRuntime(key)
          return
        }
        if (event?.type === 'compaction/summary') {
          this.lastSummary.set(key, {
            start: event.data?.shadowedRange?.start ?? null,
            end: event.data?.shadowedRange?.end ?? null,
            tokens: Number(event.data?.shadowedTokenCount) || 0,
            nodes: Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs.length : 0,
            trigger: this.foldTrigger.get(key)
              ?? (event.data?.sourceCommandId ? 'manual' : 'pressure'),
          })
          return
        }
        if (event?.type !== 'compaction/end') return
        // 宿主拒稿（选区变了 / 卡片不比原文小 / 提交失败）时 end 带 error：
        // 这时绝不能把这一段记成「已折叠」。
        if (event.data?.error !== undefined) {
          const dropped = dropPending(key)
          if (dropped) this.ctx.logger?.warn?.('[context-optimize] 折叠未提交，已丢弃这一段归档登记')
          this.publishRuntime(key)
          return
        }
        const patch = this.lastSummary.get(key) ?? {}
        this.lastSummary.delete(key)
        commitPending(key, patch)
        this.publishRuntime(key)
      })
    }

    /** 把侧边栏要显示的实时状态发布到同一进程的 Host 半侧。 */
    publishRuntime(sessionId) {
      const key = String(sessionId)
      runtime.sessions[key] = {
        stepsSinceFold: this.toolStepsSinceFold.get(key) ?? 0,
        hasFolded: this.hasFolded.has(key),
        minToolSteps: options.minToolStepsBetweenFolds,
        thresholdRatio: options.thresholdRatio,
        retainRatio: options.retainRatio,
        headroomTokens: options.headroomTokens,
        activeTrigger: this.foldTrigger.get(key) ?? null,
        lastTrigger: this.lastTrigger.get(key) ?? null,
        updatedAt: Date.now(),
      }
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
      const sessionId = agent.session.id
      const requested = hasFoldRequest(sessionId)
      if (trigger === 'pressure' && !requested && !this.admitted(agent)) {
        this.publishRuntime(sessionId)
        return null
      }
      if (requested) consumeFoldRequest(sessionId)
      const kind = requested ? 'manual' : trigger === 'context-overflow' ? 'overflow' : 'pressure'
      this.foldTrigger.set(sessionId, kind)
      this.publishRuntime(sessionId)
      // 主动折叠：借用官方 context-overflow 分支——它就是
      // `selectCompactableRange(session, measure, 0)` + `compactRegion`，
      // 所以「水位以下什么都不做」的旧毛病没有了。
      const effective = requested ? 'context-overflow' : trigger
      let result
      try {
        result = await super.compactIfNeeded(agent, effective, signal)
      } finally {
        this.foldTrigger.delete(sessionId)
        this.publishRuntime(sessionId)
      }
      if (result !== null && result !== undefined) {
        this.hasFolded.add(sessionId)
        this.toolStepsSinceFold.set(sessionId, 0)
        this.lastTrigger.set(sessionId, kind)
      } else if (requested) {
        // 没有可折的安全区间：如实告诉下一轮（回执已经承诺过要折）。
        this.ctx.logger?.info?.('[context-optimize] 主动折叠：当前没有安全可折的区间')
        dropPending(sessionId)
      }
      this.publishRuntime(sessionId)
      return result
    }

    /**
     * 覆盖唯一的内容钩子：巡航写 claim，其余字段确定性抽取。
     * 巡航失败一律降级为「无 claim 的确定性卡片」——卡片必须能渲染出来，
     * 否则一次模型抖动就会卡住整轮。
     */
    async summarize(input, agent, signal) {
      // 官方给的 messages 是 [systemMessage, ...region]；系统提示词不是「被折掉的对话」。
      const { region } = splitSystem(input.messages)
      const facts = buildFacts(region)
      const header = agent.session.requestHeader()?.config
      const provider = options.cruiseProvider || header?.provider || ''
      const model = options.cruiseModel || header?.model || ''
      if (provider === '' || model === '') {
        throw new Error('[context-optimize] 没有可用的巡航路由：先路由一次请求，或在 preset 里配置 cruiseProvider/cruiseModel')
      }

      const { claim, conclude, open } = await this.writeClaim(input, agent, signal, provider, model)
      const transcript = renderTranscript(region)
      const shadowedTokens = estimateTokens(transcript)
      const sessionId = agent.session.id
      const spanId = spanIdOf(region, { sessionId, transcript })
      const truncated = transcript.length > MAX_BODY_CHARS
      const text = renderCard(facts, {
        id: spanId,
        claim,
        conclude,
        open,
        evidence: evidenceOf(region, facts),
        deadEnds: deadEndsOf(region),
        locale: options.locale,
        shadowedTokens,
        budget: options.cardBudgetTokens,
        retrieval: options.retrievalTools,
        archive: { truncated },
      })

      // 先落盘再登记：工具立刻能按 id 取回，重启后也能。
      const store = options.persist === false ? null : spanStore()
      if (store !== null) {
        const saved = await store.save(sessionId, {
          id: spanId,
          tokens: shadowedTokens,
          card: text,
          at: Date.now(),
          trigger: this.foldTrigger.get(sessionId) ?? null,
        }, transcript)
        if (!saved.ok) {
          this.ctx.logger?.warn?.(`[context-optimize] 归档落盘失败（本进程内仍可取回）：${saved.error}`)
        }
      }

      stageSpan(sessionId, {
        id: spanId,
        card: text,
        text: transcript,
        tokens: shadowedTokens,
        at: Date.now(),
        truncated,
      })
      this.lastCard.set(sessionId, text)
      return {
        summary: [{ type: 'text', text }],
        rawOutput: [{ type: 'text', text }],
        llmStreamCall: true,
        provider,
        model,
        maxTokens: options.maxTokens,
      }
    }

    /** 一次低思考档的巡航调用；任何失败都吞掉并返回空的 claim/结论。 */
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
        return { claim: '', conclude: [], open: [] }
      }
      const finish = assembler.finish
      if (finish?.kind === 'error' || finish?.kind === 'aborted' || finish?.kind === 'max-tokens') {
        return { claim: '', conclude: [], open: [] }
      }
      const text = assembler.blocks()
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      const parsed = parseClaim(text)
      return { claim: parsed.claim, conclude: parsed.conclude, open: parsed.open }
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

  const ledger = await registerConstraintLedger(ctx)
  await registerFoldPrompt(ctx)

  // /fold-tree：主动折一次 + 派生新 agent 诊断整棵折叠树
  try {
    const { registerFoldTreeCommand } = await import('./commands.js')
    await registerFoldTreeCommand(ctx, { ledger, locale: options.locale })
  } catch (error) {
    ctx.logger?.warn?.(`[context-optimize] /fold-tree 注册失败：${String(error?.message ?? error)}`)
  }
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
 *
 * @returns {{ entriesFor: (sessionId: string) => Array, renderFor: (sessionId: string) => string }}
 */
async function registerConstraintLedger(ctx) {
  const ledgers = new Map()      // sessionId → entries
  const loading = new Set()      // 已经尝试过磁盘恢复的会话
  const writing = new Map()      // sessionId → 串行化写盘（避免旧快照覆盖新快照）
  const stage = (globalThis.__dcoLedger ??= { loaded: false, sessions: {}, lastError: null })
  stage.loaded = true

  const dirOf = () => join(archiveRoot(process.env, process.env.USERPROFILE ?? process.env.HOME ?? ''), '..', 'ledger')
  const fileOf = (sessionId) => join(dirOf(), `${String(sessionId).replace(/[^A-Za-z0-9_.-]/gu, '_')}.json`)

  const persist = (sessionId) => {
    const key = String(sessionId)
    const snapshot = JSON.stringify(ledgers.get(key) ?? [], null, 2)
    const previous = writing.get(key) ?? Promise.resolve()
    const next = previous.then(async () => {
      try {
        await mkdir(dirOf(), { recursive: true })
        await writeFile(fileOf(key), snapshot, 'utf8')
      } catch (error) {
        stage.lastError = String(error?.message ?? error)
      }
    })
    writing.set(key, next.then(() => undefined, () => undefined))
    return next
  }

  const hydrate = (sessionId) => {
    if (loading.has(sessionId)) return
    loading.add(sessionId)
    void (async () => {
      try {
        const parsed = JSON.parse(await readFile(fileOf(sessionId), 'utf8'))
        if (Array.isArray(parsed) && parsed.length > 0 && (ledgers.get(sessionId) ?? []).length === 0) {
          ledgers.set(sessionId, parsed)
        }
      } catch { /* 没有历史账本就是空账本 */ }
    })()
  }

  const entriesFor = (sessionId) => ledgers.get(String(sessionId)) ?? []
  const renderFor = (sessionId, locale = 'zh') => renderLedger(entriesFor(sessionId), { locale })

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
    const before = entriesFor(sessionId)
    const after = mergeLedger(before, found)
    if (after.length === before.length
      && after.every((entry, index) => entry === before[index])) return
    ledgers.set(sessionId, after)
    stage.sessions[sessionId] = after.length
    void persist(sessionId)
  })

  const systemPrompt = ctx.get?.('systemPrompt')
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    stage.lastError = 'systemPrompt 不可见'
    ctx.logger?.warn?.('[context-optimize] systemPrompt 不可见，约束账本未注册')
    return { entriesFor, renderFor }
  }

  const order = personaOrder(systemPrompt) + 1
  ctx.effect(() => systemPrompt.section({
    name: 'context-optimize:constraints',
    order,
    // 每个组装期求值：账本一变，下一步的系统提示词就跟着变。
    text: (assembly) => {
      const sessionId = assembly?.agent?.session?.id
      if (sessionId === undefined || sessionId === null) return ''
      return renderFor(sessionId, 'zh')
    },
  }))
  stage.order = order
  ctx.logger?.info?.(`[context-optimize] 约束账本已注册（order ${order}）`)
  return { entriesFor, renderFor }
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
