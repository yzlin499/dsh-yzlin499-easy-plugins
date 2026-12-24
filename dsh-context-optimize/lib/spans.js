/**
 * 折叠段的持久化层。
 *
 * 为什么要有这一层：内存里的 Map 活得比会话短。DSH 重启、插件热重载、
 * 或者同一个会话折过太多次（>32 段）都会让旧 span id 变成「没有这段折叠」，
 * 而卡片上明明写着「可以取回」。审核文档把这条列为高危：**卡片不能承诺
 * 一个注定失败的取回**。
 *
 * 布局（`$DSH_HOME/storages/context-optimize/spans/`）：
 *
 *   <sessionId>/index.json      每段一条：id / seq 区间 / token / 卡片 / 字符数
 *   <sessionId>/<spanId>.txt    被遮蔽区间的原文（按角色标注）
 *
 * 会话目录就是删除单位：会话记录被清掉时，整个目录一起删。
 * 写索引用「先写临时文件再 rename」，并按会话串行化，避免旧快照覆盖新快照。
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { archiveRoot } from './archive.js'

/** 单段归档正文上限（字符）。超出部分截断，并在索引里标 truncated。 */
export const MAX_BODY_CHARS = 400_000

/** 当前进程启用的持久化实例；未 configure 时为 null（纯内存，测试默认如此）。 */
let store = null

function safeId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_.-]/gu, '_').slice(0, 120)
}

/**
 * 建一个 span 存储。
 * @param {object} options - { root, fs }
 *   fs 可注入（测试用），默认 node:fs/promises。
 */
export function createSpanStore({ root, fs = { mkdir, readFile, rename, unlink, writeFile } }) {
  const queues = new Map()

  /** 同一会话的写操作串行化：索引是全量快照，并发写会让旧内容覆盖新内容。 */
  function serial(key, operation) {
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.then(operation, operation)
    queues.set(key, next.then(() => undefined, () => undefined))
    return next
  }

  const dirOf = (sessionId) => join(root, safeId(sessionId))
  const indexPath = (sessionId) => join(dirOf(sessionId), 'index.json')
  const bodyPath = (sessionId, spanId) => join(dirOf(sessionId), `${safeId(spanId)}.txt`)

  async function readIndex(sessionId) {
    try {
      const parsed = JSON.parse(await fs.readFile(indexPath(sessionId), 'utf8'))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  async function writeIndex(sessionId, entries) {
    const target = indexPath(sessionId)
    const tmp = `${target}.tmp`
    await fs.writeFile(tmp, JSON.stringify(entries, null, 2), 'utf8')
    await fs.rename(tmp, target)
  }

  /**
   * 落盘一段：正文 → 索引。
   * @returns {{ok: boolean, path?: string, chars?: number, truncated?: boolean, error?: string}}
   */
  async function save(sessionId, entry, text) {
    return serial(sessionId, async () => {
      const body = String(text ?? '')
      const truncated = body.length > MAX_BODY_CHARS
      const stored = truncated ? `${body.slice(0, MAX_BODY_CHARS)}\n…(归档截断)` : body
      const file = bodyPath(sessionId, entry.id)
      try {
        await fs.mkdir(dirOf(sessionId), { recursive: true })
        await fs.writeFile(file, stored, 'utf8')
        const entries = (await readIndex(sessionId)).filter((item) => item.id !== entry.id)
        entries.push({
          id: String(entry.id),
          start: entry.start ?? null,
          end: entry.end ?? null,
          tokens: Number(entry.tokens) || 0,
          nodes: Number(entry.nodes) || 0,
          at: Number(entry.at) || Date.now(),
          trigger: entry.trigger ?? null,
          chars: stored.length,
          truncated,
          card: String(entry.card ?? ''),
        })
        entries.sort((left, right) => left.at - right.at)
        await writeIndex(sessionId, entries)
        return { ok: true, path: file, chars: stored.length, truncated }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    })
  }

  /** 读回一段；spanId 省略时取索引里最新的一条。 */
  async function load(sessionId, spanId) {
    const entries = await readIndex(sessionId)
    if (entries.length === 0) return undefined
    const wanted = spanId === undefined || spanId === null ? '' : String(spanId)
    const entry = wanted === '' ? entries[entries.length - 1] : entries.find((item) => item.id === wanted)
    if (entry === undefined) return undefined
    const file = bodyPath(sessionId, entry.id)
    try {
      return { ...entry, text: await fs.readFile(file, 'utf8'), path: file }
    } catch {
      return { ...entry, text: '', path: null }
    }
  }

  async function list(sessionId) {
    return readIndex(sessionId)
  }

  async function remove(sessionId, spanId) {
    return serial(sessionId, async () => {
      const entries = await readIndex(sessionId)
      const keep = entries.filter((item) => item.id !== String(spanId))
      await writeIndex(sessionId, keep)
      try {
        await fs.unlink(bodyPath(sessionId, spanId))
      } catch { /* 文件可能已经不在了 */ }
      return keep.length
    })
  }

  return { root, save, load, list, remove }
}

/** 启用/替换持久化实例；传 null 表示退回纯内存。 */
export function configureSpans(instance) {
  store = instance ?? null
  return store
}

/** 按 DSH_HOME 建默认存储（插件启动时调用一次）。 */
export function enableSpans(options = {}) {
  const root = options.root ?? archiveRoot(options.env ?? process.env, options.home ?? process.env.USERPROFILE ?? process.env.HOME ?? '')
  return configureSpans(createSpanStore({ root, ...(options.fs === undefined ? {} : { fs: options.fs }) }))
}

/** 当前实例（未启用时为 null）。 */
export function spanStore() {
  return store
}
