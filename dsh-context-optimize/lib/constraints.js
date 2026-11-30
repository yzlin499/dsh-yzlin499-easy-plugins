/**
 * 约束账本：把用户说过的「必须 / 不要 / 只许」这类句子单独记下来，
 * 挂进**系统提示词**——系统提示词是 surface 的第 0 号节点，官方压缩永远不遮蔽它，
 * 所以这份账本天然免疫一切折叠与压缩。
 *
 * 依据（两条论文结论）：
 *   · "Lost in Context Compaction"：用户提出的附带约束在压缩时最容易消失，
 *     单独维护约束能显著提高保留率；
 *   · "U-Fold"：折叠真正丢的是细粒度约束与中间事实，所以用户原话必须逐字保留。
 *
 * 一条设计红线（审核文档）：**不要自动作废任何一条**。
 * 主题相似只能说明两句话在说同一件事，不能说明后一句否定前一句
 * （「不要动 main」和「不要动 Docs」可以共存）。所以这里只做两件事：
 *   1. 同一句话被重说时，把它的**生效顺序**更新到最新（旧版按全文去重，
 *      导致「必须用 pwsh → 必须用 bash → 必须用 pwsh」最终生效的是 bash）；
 *   2. 主题相近的条目在渲染时**互相标注**，由模型判断冲突、以新的一条为准。
 *
 * 纯函数为主，方便 node --test 直接测。
 */

export const MAX_TEXT = 240
/** 渲染时至少保留这么多条（超预算才省略，且按「更早的」优先省略）。 */
export const MIN_RENDERED = 4
/** 默认渲染预算（字符）。系统提示词要付每一次请求的钱，不能无限长。 */
export const RENDER_BUDGET_CHARS = 2000

/** 触发词：句中出现了它，才可能是一条约束。 */
const TRIGGERS = [
  /必须/, /不要/, /别(?![人处])/, /禁止/, /不准/, /不许/, /务必/, /一定要/,
  /只用/, /只能/, /仅/, /一律/, /只[改做用能需要动]/, /少动/, /先别/,
]
const EN_TRIGGER = /\b(must|must not|never|always|only|do not|don't|required|shall not|avoid|make sure)\b/i

/** 这些词不参与「是不是同一条约束」的重叠比较（它们几乎出现在每条约束里）。 */
const STOPWORDS = [
  '必须', '不要', '别', '禁止', '不准', '不许', '务必', '一定', '要', '只', '仅', '一律',
  'must', 'not', 'never', 'always', 'only', 'do', 'don', 'avoid', 'make', 'sure', 'required', 'shall',
]

const INJECTION_TAGS = /<(system-reminder|referenced-sessions|compacted-summary)>[\s\S]*?<\/\1>/gi

export function normalize(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** 去掉注入块（技能目录 / 工作区指令 / 之前的卡片），它们不是用户说的话。 */
export function stripInjections(text) {
  return String(text ?? '').replace(INJECTION_TAGS, ' ')
}

/** 切句：中英文标点 + 换行 + 列表项边界。 */
export function splitSentences(text) {
  return String(text ?? '')
    .split(/(?<=[。！？；!?;\n])|(?<=\.\s)|(?<=[:：]\s)/u)
    .map((line) => normalize(line.replace(/^[-*+\d.、\s]+/, '')))
    .filter((line) => line.length >= 4)
}

export function looksLikeConstraint(sentence) {
  const text = String(sentence ?? '')
  if (text.length === 0) return false
  return TRIGGERS.some((pattern) => pattern.test(text)) || EN_TRIGGER.test(text)
}

/** 去掉触发词与虚词后的「主题词」，用于判断两条约束是不是同一件事。 */
export function subjectTokens(text) {
  let rest = normalize(text)
  for (const word of STOPWORDS) rest = rest.replaceAll(word, ' ')
  rest = rest.replace(/[^\p{Script=Han}A-Za-z0-9_./-]+/gu, ' ')
  const tokens = new Set()
  for (const chunk of rest.split(/\s+/)) {
    if (chunk.length === 0) continue
    if (/^[A-Za-z0-9_./-]+$/.test(chunk)) { if (chunk.length > 1) tokens.add(chunk.toLowerCase()); continue }
    // 中文：双字滑窗
    const chars = [...chunk]
    for (let i = 0; i + 1 < chars.length; i += 1) tokens.add(chars[i] + chars[i + 1])
  }
  return tokens
}

export function overlap(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared += 1
  return shared / Math.min(a.size, b.size)
}

export function makeId(text, at) {
  let hash = 2166136261
  const seed = `${at}:${text}`
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `c_${(hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)}`
}

/**
 * 从一条用户消息里抽约束。
 * @param {object} message - session 事件里的 message（{role, content, source}）
 * @param {object} meta - { turn, at }
 */
export function extractFromMessage(message, meta = {}) {
  if (message?.role !== 'user') return []
  // 注入类消息（source.kind !== 'user'）一律跳过：那是技能目录 / 工作区指令，不是用户说的话
  const kind = message?.source?.kind
  if (kind !== undefined && kind !== 'user') return []

  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') { texts.push(node); return }
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (typeof node !== 'object') return
    if (typeof node.text === 'string') texts.push(node.text)
    else if (node.content && typeof node.content === 'object') walk(node.content)
  }
  walk(message.content)

  const found = []
  for (const raw of texts) {
    const cleaned = stripInjections(raw)
    for (const sentence of splitSentences(cleaned)) {
      if (!looksLikeConstraint(sentence)) continue
      if (sentence.length > MAX_TEXT) continue
      const at = Number(meta.at) || Date.now()
      found.push({
        id: makeId(sentence, at),
        text: sentence,
        turn: Number.isFinite(Number(meta.turn)) ? Number(meta.turn) : null,
        at,
        status: 'active',
      })
    }
  }
  return found
}

/**
 * 合并进账本。
 *
 * 同一句话被重说 → 更新它的轮次/时间戳（= 变成最新生效的一条），
 * 不新增、不删除、**不作废任何一条**。
 */
export function mergeLedger(ledger, incoming, options = {}) {
  const next = [...(ledger ?? [])]
  for (const entry of incoming ?? []) {
    const existing = next.find((item) => item.text === entry.text)
    if (existing !== undefined) {
      existing.turn = entry.turn ?? existing.turn
      existing.at = Math.max(Number(existing.at) || 0, Number(entry.at) || 0)
      existing.repeat = (Number(existing.repeat) || 1) + 1
      continue
    }
    if (next.some((item) => item.id === entry.id)) continue
    next.push({ ...entry, repeat: Number(entry.repeat) || 1 })
  }
  void options
  return next
}

/** 新旧顺序：时间戳优先，同刻按轮次。 */
function byRecency(ledger) {
  return [...ledger].sort((left, right) => {
    const at = (Number(left.at) || 0) - (Number(right.at) || 0)
    if (at !== 0) return at
    return (Number(left.turn) || 0) - (Number(right.turn) || 0)
  })
}

/**
 * 与这条主题最相近的**更新**的一条（只标注更旧的那条，避免每行都挂提示）。
 * 两条都留着：相似 ≠ 否定，由模型判断冲突。
 */
function nearestConflict(entry, entries, threshold) {
  const tokens = subjectTokens(entry.text)
  let best
  for (const other of entries) {
    if (other === entry) continue
    if ((Number(other.at) || 0) <= (Number(entry.at) || 0)) continue
    const score = overlap(tokens, subjectTokens(other.text))
    if (score < threshold) continue
    if (best === undefined || score >= best.score) best = { other, score }
  }
  return best
}

/**
 * 渲染成系统提示词里的一段；没有约束时返回空串（不占 token）。
 *
 * 最新的排在最前面（模型对开头更敏感），并明确写「以最新的一条为准」。
 */
export function renderLedger(ledger, options = {}) {
  const locale = options.locale === 'en' ? 'en' : 'zh'
  const budget = Number(options.maxChars ?? RENDER_BUDGET_CHARS)
  const threshold = Number(options.overlapThreshold ?? 0.6)
  const all = (ledger ?? []).filter((entry) => typeof entry?.text === 'string' && entry.text.length > 0)
  if (all.length === 0) return ''

  const newestFirst = byRecency(all).reverse()
  const head = locale === 'en'
    ? '## Standing constraints from the user (verbatim, never summarized; newest first)'
    : '## 用户约束（逐字保留，永不压缩；最新的在前）'
  const lines = [head]
  let used = head.length
  let rendered = 0

  for (const entry of newestFirst) {
    const turn = entry.turn === null || entry.turn === undefined
      ? ''
      : (locale === 'en' ? ` (turn ${entry.turn})` : `（第 ${entry.turn} 轮）`)
    const conflict = nearestConflict(entry, all, threshold)
    const note = conflict === undefined
      ? ''
      : (locale === 'en'
        ? ` [nearer the newer turn ${conflict.other.turn ?? '?'}; if they conflict, the newer one wins]`
        : `［与更新的第 ${conflict.other.turn ?? '?'} 轮主题相近；冲突时以较新的一条为准］`)
    const line = `- ${entry.text}${turn}${note}`
    if (rendered >= MIN_RENDERED && used + line.length > budget) break
    lines.push(line)
    used += line.length
    rendered += 1
  }

  const omitted = all.length - rendered
  if (omitted > 0) {
    const turns = newestFirst.slice(rendered)
      .map((entry) => entry.turn)
      .filter((turn) => turn !== null && turn !== undefined)
      .slice(0, 8)
    lines.push(locale === 'en'
      ? `- (+${omitted} older constraints${turns.length === 0 ? '' : ` from turn ${turns.join(', ')}`}; ask instead of guessing)`
      : `- （另有 ${omitted} 条更早的约束${turns.length === 0 ? '' : `（第 ${turns.join('、')} 轮）`}；拿不准就问）`)
  }
  lines.push(locale === 'en'
    ? 'These are quoted from the user; do not paraphrase them away, and follow the newest requirement when two conflict.'
    : '以上为用户原话，不要改写、不要当作已过期的历史忽略；两条冲突时以更新的一条为准。')
  return lines.join('\n')
}

/** 从 session 事件流里恢复账本（持久化文件缺失时用；只认 user 消息）。 */
export function rebuildFromEvents(events) {
  let ledger = []
  for (const event of events ?? []) {
    if (event?.type !== 'user/message') continue
    ledger = mergeLedger(ledger, extractFromMessage(event.data?.message ?? event.data, {
      turn: event.data?.turn,
      at: event.time,
    }))
  }
  return ledger
}
