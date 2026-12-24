/**
 * 折叠账本（本插件私有状态）的共享单例。
 *
 * 压缩后端（compaction.js）负责写，工具（tools.js）负责读；两者同属
 * `context-optimize` preset 的 realm，同一个进程、同一个模块实例。
 *
 * 两段式登记（审核文档的高危项）：
 *   summarize() 只把这一段 `stageSpan()` 进 **pending**；
 *   等宿主的 `compaction/end` 事件没有 error（= 替换真的落盘了），才
 *   `commitPending()` 转正、才上防抖锁。宿主拒稿（选区变了 / 卡片不比原文小）
 *   时 `dropPending()`，账本与磁盘都不显示「已折叠」。
 *
 * 内存只留最近 32 段（窗口里也用不到更早的），磁盘上的索引与正文不受此限，
 * 由 lib/spans.js 负责；工具读不到内存时回落磁盘。
 */

const MAX_SPANS_PER_SESSION = 32
const MAX_TEXT_CHARS = 400_000

/** sessionId → Map<spanId, span>（已提交） */
const sessions = new Map()
/** sessionId → span（本次折叠已写盘、尚未确认提交） */
const pending = new Map()
/** sessionId → 最近一次请求折叠的标记 */
const foldRequests = new Set()
/** sessionId → 最近活跃的会话（诊断用） */
const lastActive = new Map()
/** sessionId → 最近一次真正落地折叠的时间戳（防抖：别让模型连折） */
const lastFold = new Map()

function bucket(sessionId) {
  const key = String(sessionId ?? '')
  let map = sessions.get(key)
  if (map === undefined) {
    map = new Map()
    sessions.set(key, map)
  }
  return map
}

function normalize(sessionId, span) {
  const text = String(span.text ?? '')
  return {
    id: String(span.id),
    card: String(span.card ?? ''),
    text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n…(归档截断)` : text,
    truncated: Boolean(span.truncated) || text.length > MAX_TEXT_CHARS,
    tokens: Number(span.tokens) || 0,
    nodes: Number(span.nodes) || 0,
    start: span.start ?? null,
    end: span.end ?? null,
    trigger: typeof span.trigger === 'string' ? span.trigger : null,
    at: Number(span.at) || Date.now(),
    path: span.path ?? null,
    sessionId: String(sessionId ?? ''),
  }
}

export function noteActive(sessionId) {
  if (sessionId === undefined || sessionId === null) return
  const key = String(sessionId)
  lastActive.set(key, Date.now())
  if (lastActive.size > 64) {
    const oldest = [...lastActive.entries()].sort((a, b) => a[1] - b[1])[0]
    if (oldest !== undefined) lastActive.delete(oldest[0])
  }
}

export function recentSessionId() {
  const entries = [...lastActive.entries()].sort((a, b) => b[1] - a[1])
  return entries[0]?.[0]
}

/** 直接写进已提交账本（测试、以及从磁盘水合时用）。 */
export function recordSpan(sessionId, span) {
  const map = bucket(sessionId)
  const entry = normalize(sessionId, span)
  map.set(entry.id, entry)
  while (map.size > MAX_SPANS_PER_SESSION) {
    const oldest = [...map.keys()][0]
    map.delete(oldest)
  }
  noteActive(sessionId)
  return entry
}

/** 暂存这一段：还没确认提交，工具读不到。 */
export function stageSpan(sessionId, span) {
  const entry = normalize(sessionId, span)
  pending.set(String(sessionId ?? ''), entry)
  noteActive(sessionId)
  return entry
}

export function pendingSpan(sessionId) {
  return pending.get(String(sessionId ?? ''))
}

/**
 * 提交转正：把 pending 合上宿主给的补丁（真实 seq 区间 / token / 节点数）放进已提交账本。
 * @returns 转正后的条目，或 null（没有 pending）。
 */
export function commitPending(sessionId, patch = {}) {
  const key = String(sessionId ?? '')
  const entry = pending.get(key)
  if (entry === undefined) return null
  pending.delete(key)
  const landed = recordSpan(key, { ...entry, ...patch })
  noteFoldLanded(key)
  return landed
}

/** 宿主拒稿：丢弃 pending，不写账本、不上防抖锁。 */
export function dropPending(sessionId) {
  return pending.delete(String(sessionId ?? ''))
}

export function listSpans(sessionId) {
  return [...bucket(sessionId).values()].sort((a, b) => a.at - b.at)
}

export function getSpan(sessionId, spanId) {
  const map = bucket(sessionId)
  if (spanId === undefined || spanId === null || spanId === '') {
    const all = listSpans(sessionId)
    return all[all.length - 1]
  }
  return map.get(String(spanId))
}

export function requestFold(sessionId) {
  const key = String(sessionId ?? '')
  foldRequests.add(key)
  return key
}

export function consumeFoldRequest(sessionId) {
  return foldRequests.delete(String(sessionId ?? ''))
}

export function hasFoldRequest(sessionId) {
  return foldRequests.has(String(sessionId ?? ''))
}

export function noteFoldLanded(sessionId) {
  if (sessionId === undefined || sessionId === null) return
  lastFold.set(String(sessionId), Date.now())
}

export function foldedWithin(sessionId, windowMs) {
  const at = lastFold.get(String(sessionId ?? ''))
  return typeof at === 'number' && Date.now() - at < windowMs
}

/** 仅供测试：清空所有状态。 */
export function resetStore() {
  lastFold.clear()
  sessions.clear()
  pending.clear()
  foldRequests.clear()
  lastActive.clear()
}
