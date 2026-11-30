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
 * 纯函数为主，方便 node --test 直接测。
 */

export const MAX_RENDERED = 8
export const MAX_TEXT = 240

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
 * 合并进账本：按文本去重；新约束与旧约束主题重叠足够高时，
 * 把旧的标成 `superseded?`（**只标记不删除**——用户原话要留着查）。
 */
export function mergeLedger(ledger, incoming, options = {}) {
  const threshold = Number(options.overlapThreshold ?? 0.6)
  const next = [...ledger]
  for (const entry of incoming) {
    if (next.some((existing) => existing.text === entry.text)) continue
    const tokens = subjectTokens(entry.text)
    for (const existing of next) {
      if (existing.status !== 'active') continue
      if (overlap(tokens, subjectTokens(existing.text)) >= threshold) {
        existing.status = 'superseded?'
        existing.supersededBy = entry.id
      }
    }
    next.push(entry)
  }
  return next
}

/** 渲染成系统提示词里的一段；没有约束时返回空串（不占 token）。 */
export function renderLedger(ledger, options = {}) {
  const locale = options.locale === 'en' ? 'en' : 'zh'
  const active = ledger.filter((entry) => entry.status === 'active')
  const superseded = ledger.filter((entry) => entry.status !== 'active')
  if (active.length === 0 && superseded.length === 0) return ''

  const head = locale === 'en'
    ? '## Standing constraints from the user (verbatim, never summarized)'
    : '## 用户约束（逐字保留，永不压缩）'
  const lines = [head]

  for (const entry of active.slice(-MAX_RENDERED)) {
    const turn = entry.turn === null || entry.turn === undefined
      ? ''
      : (locale === 'en' ? ` (turn ${entry.turn})` : `（第 ${entry.turn} 轮）`)
    lines.push(`- ${entry.text}${turn}`)
  }
  if (active.length > MAX_RENDERED) {
    lines.push(locale === 'en'
      ? `- (+${active.length - MAX_RENDERED} earlier active constraints)`
      : `- （另有 ${active.length - MAX_RENDERED} 条更早的生效约束）`)
  }
  if (superseded.length > 0) {
    lines.push(locale === 'en'
      ? `Earlier requirements possibly replaced by later ones: ${superseded.length}. If a conflict matters, ask instead of guessing.`
      : `更早的要求中有 ${superseded.length} 条可能已被后续要求取代；有冲突时以最新为准，拿不准就问。`)
  }
  lines.push(locale === 'en'
    ? 'These are quoted from the user; do not paraphrase them away.'
    : '以上为用户原话，不要改写、不要当作已过期的历史忽略。')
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
