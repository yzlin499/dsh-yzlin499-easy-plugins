/**
 * 折叠区归档：把「被折掉的那段」原文留在自己手里。
 *
 * 为什么自己存一份：官方会话日志里确实有（shadowed 表面可查），但
 *   1. 从 preset realm 里读日志要过 sessionQuery，且被 spill 过的大结果正文
 *      本来就不在日志里（实测：log 里只剩 stub + 一个 %TEMP% 下会消失的地址）；
 *   2. 询问/展开需要「按 spanId 直接取一段文本」，日志是按 seq 索引的。
 * 所以我们折叠时顺手把 `summarize()` 拿到的区域消息序列化一份（有大小上限），
 * 同时在磁盘留一份（重启后仍可取，见 lib/spans.js）。
 *
 * 注意：官方 `buildSummarizationInput()` 返回的是 `[systemMessage, ...regionMessages]`。
 * 归档只该收 region——系统提示词不是「被折掉的对话」，混进来会让卡片里出现
 * 只在系统提示词里提过的路径，也会把 token 账算高。
 */

import { createHash } from 'node:crypto'

export const MAX_ARCHIVE_CHARS = 400_000

/**
 * 拆掉官方的系统提示词前缀。
 * @param {Array} messages - summarize() 收到的 messages
 * @returns {{system: Array, region: Array}}
 */
export function splitSystem(messages) {
  const list = Array.isArray(messages) ? messages : []
  let index = 0
  while (index < list.length && String(list[index]?.role ?? '') === 'system') index += 1
  return { system: list.slice(0, index), region: list.slice(index) }
}

/**
 * 稳定 span id：同一会话、同一段内容重复折叠得到同一个 id。
 *
 * 不要用 Date.now() 做种子——那让「同一段折叠」每次得到不同 id，
 * 也就没法按 id 做持久化与去重（审核文档里的一条）。
 */
export function spanIdOf(messages, meta = {}) {
  const sessionId = String(meta.sessionId ?? '')
  const transcript = typeof meta.transcript === 'string' ? meta.transcript : renderTranscript(messages, meta)
  const list = Array.isArray(messages) ? messages : []
  const first = textOf(list[0]).slice(0, 160)
  const last = textOf(list[list.length - 1]).slice(0, 160)
  const seed = `${sessionId}|${transcript.length}|${first}|${last}`
  return `sp_${createHash('sha1').update(seed).digest('hex').slice(0, 8)}`
}

function textOf(node) {
  const parts = []
  collect(node?.content ?? node ?? null, parts)
  return parts.join(' ').replace(/\s+/gu, ' ').trim()
}

/** 把消息序列成可读、可再喂给模型的纯文本（不带任何工具调用二进制）。 */
export function renderTranscript(messages, options = {}) {
  const limit = Number(options.limit ?? MAX_ARCHIVE_CHARS)
  const blocks = []
  for (const message of messages ?? []) {
    const role = String(message?.role ?? 'unknown')
    const parts = []
    collect(message?.content ?? message, parts)
    const body = parts.join('\n').trim()
    if (body.length === 0) continue
    blocks.push(`<${role}>\n${body}\n</${role}>`)
  }
  const text = blocks.join('\n\n')
  return text.length > limit ? `${text.slice(0, limit)}\n…(归档截断)` : text
}

function collect(node, out) {
  if (node === null || node === undefined) return
  if (typeof node === 'string') { out.push(node); return }
  if (Array.isArray(node)) { for (const item of node) collect(item, out); return }
  if (typeof node !== 'object') return
  if (node.type === 'tool-call' || node.type === 'tool_call') {
    const name = node.name ?? node.toolName ?? 'tool'
    const args = typeof node.arguments === 'string' ? node.arguments : JSON.stringify(node.arguments ?? {})
    out.push(`[call ${name}] ${String(args).slice(0, 400)}`)
    return
  }
  if (typeof node.text === 'string') out.push(node.text)
  else if (typeof node.content === 'string') out.push(node.content)
  else if (node.content && typeof node.content === 'object') collect(node.content, out)
}

/** 归档目录：优先 DSH_HOME，退回 ~/.dsh。 */
export function archiveRoot(env = process.env, home = '') {
  const base = env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : `${home}/.dsh`
  return `${base}/storages/context-optimize/spans`
}

/**
 * 落盘一份原文（薄封装，保留给直接调用的场合）。
 * 真正的索引与并发控制见 lib/spans.js。
 */
export async function persistSpan(fs, path, root, sessionId, spanId, text) {
  try {
    const dir = path.join(root, String(sessionId))
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${spanId}.txt`)
    await fs.writeFile(file, text, 'utf8')
    return file
  } catch {
    return null
  }
}

/** 中文虚词：出现在问题里但不该当作检索关键词。 */
const QUESTION_NOISE = [
  '什么', '怎么', '为什么', '当时', '这个', '那个', '一下', '还是', '以及', '是不是',
  '有没有', '我们', '他们', '可以', '现在', '如果', '就是', '到底', '哪儿', '哪里',
]

/**
 * 从一句自然语言问题里抽检索关键词：英文按词、中文按双字窗口。
 * 只用来在归档里定位片段，不参与任何语义判断。
 */
export function keywordsOf(question, options = {}) {
  const minLength = Number(options.minLength ?? 3)
  const limit = Number(options.limit ?? 24)
  const text = String(question ?? '')
  const tokens = []
  for (const chunk of text.split(/[^\p{Script=Han}A-Za-z0-9_./-]+/u)) {
    if (chunk.length === 0) continue
    if (/^[A-Za-z0-9_./-]+$/u.test(chunk)) {
      if (chunk.length >= minLength) tokens.push(chunk.toLowerCase())
      continue
    }
    // 中文：整段先去掉虚词，再取双字窗口
    let rest = chunk
    for (const noise of QUESTION_NOISE) rest = rest.replaceAll(noise, ' ')
    for (const piece of rest.split(/\s+/u)) {
      const chars = [...piece]
      for (let index = 0; index + 1 < chars.length; index += 1) tokens.push(chars[index] + chars[index + 1])
      if (chars.length === 1) tokens.push(chars[0])
    }
  }
  return [...new Set(tokens)].slice(0, limit)
}

/**
 * 按关键词从归档里挑出相关片段。
 *
 * 与旧版的区别：关键词一个都没命中时**不再假装取到料**（旧版直接返回开头
 * 1,500 字，模型会把「没找到」当成「档案里没有」）。现在明确返回
 * `matched: false` + 首尾摘要，由调用方如实告诉模型「档案里没有这些问题关键词」。
 *
 * @returns {{hits: string[], matched: boolean, keywords: string[]}}
 */
export function pickExcerpts(text, question, options = {}) {
  const window = Number(options.window ?? 1200)
  const max = Math.max(1, Number(options.max ?? 3))
  const source = String(text ?? '')
  if (source.length === 0) return { hits: [], matched: false, keywords: [] }

  const keywords = keywordsOf(question)
  const ranges = []
  for (const keyword of keywords) {
    if (ranges.length >= max) break
    const at = source.toLowerCase().indexOf(keyword)
    if (at < 0) continue
    const start = Math.max(0, at - Math.floor(window / 2))
    const end = Math.min(source.length, at + window)
    if (ranges.some((range) => start < range.end && end > range.start)) continue
    ranges.push({ start, end })
  }

  if (ranges.length === 0) {
    const head = source.slice(0, window)
    const tail = source.length > window ? source.slice(-window) : ''
    return { hits: tail.length > 0 ? [head, tail] : [head], matched: false, keywords }
  }
  ranges.sort((left, right) => left.start - right.start)
  return { hits: ranges.map((range) => source.slice(range.start, range.end)), matched: true, keywords }
}

/** 兼容旧调用：只要片段。 */
export function excerpts(text, keyword, options = {}) {
  return pickExcerpts(text, keyword, options).hits
}
