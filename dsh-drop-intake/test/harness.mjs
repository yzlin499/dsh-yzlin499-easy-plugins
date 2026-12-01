// 在 Node 里加载 client.js：劫持 window.__ModuleLoader__ 拿到注册对象，
// 再用桩 require 调用 factory，取出实现与 internals。
// 本插件不碰 React，所以只需要一套够用的假 DOM。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const clientPath = path.resolve(here, '..', 'client.js')

/** 极简假元素：只实现插件实际用到的那些方法。 */
export function createFakeElement(tagName) {
  const listeners = new Map()
  const node = {
    tagName: String(tagName).toUpperCase(),
    nodeType: 1,
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    parent: null,
    textContent: '',
    title: '',
    get className() {
      return typeof node.attributes.class === 'string' ? node.attributes.class : ''
    },
    setAttribute(name, value) {
      node.attributes[name] = value
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(node.attributes, name) ? node.attributes[name] : null
    },
    appendChild(child) {
      child.parent = node
      node.children.push(child)
      return child
    },
    append(...nodes) {
      for (const child of nodes) node.appendChild(child)
    },
    replaceChildren(...nodes) {
      for (const child of node.children) child.parent = null
      node.children = []
      for (const child of nodes) node.appendChild(child)
    },
    remove() {
      if (node.parent === null) return
      const index = node.parent.children.indexOf(node)
      if (index >= 0) node.parent.children.splice(index, 1)
      node.parent = null
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
    /** 测试用：触发一次事件 */
    dispatch(type, event = {}) {
      for (const handler of [...(listeners.get(type) ?? [])]) handler(event)
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0
    },
    /** 测试用：深度优先找带 dataset.role 的节点 */
    find(role) {
      if (node.dataset?.role === role) return node
      for (const child of node.children) {
        const hit = typeof child.find === 'function' ? child.find(role) : null
        if (hit !== null) return hit
      }
      return null
    },
    /** 测试用：所有后代文本 */
    allText() {
      const parts = [node.textContent ?? '']
      for (const child of node.children) {
        if (typeof child.allText === 'function') parts.push(child.allText())
        else parts.push(child.textContent ?? '')
      }
      return parts.join(' ')
    },
  }
  return node
}

/** 假 document：记录 document 级监听、style 注入、body 挂载。 */
export function createFakeDocument() {
  const documentListeners = new Map()
  const styleTags = []
  const body = createFakeElement('body')
  const document = {
    body,
    head: {
      appendChild(tag) {
        styleTags.push(tag)
        return tag
      },
    },
    styleTags,
    documentListeners,
    createElement: (tag) => createFakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    querySelector: () => null,
    execCommand: () => true,
    addEventListener(type, handler, capture) {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      documentListeners.get(type).push({ handler, capture })
    },
    removeEventListener(type, handler, capture) {
      const list = documentListeners.get(type)
      if (list === undefined) return
      const index = list.findIndex((entry) => entry.handler === handler && entry.capture === capture)
      if (index >= 0) list.splice(index, 1)
    },
    /** 测试用：该类型在捕获阶段挂了几个监听 */
    captureCount(type) {
      return (documentListeners.get(type) ?? []).filter((entry) => entry.capture === true).length
    },
  }
  return document
}

/** 假 window：只给插件读的尺寸。 */
export function createFakeWindow(document) {
  return {
    document,
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
}

/** 内存版 localStorage。 */
export function installLocalStorage() {
  const data = new Map()
  const storage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: (key) => { data.delete(key) },
    clear: () => data.clear(),
  }
  globalThis.localStorage = storage
  return storage
}

/**
 * 加载 client.js。
 * @returns `{ exports, internals, document, window, styleTags }`
 */
export function loadClient() {
  const source = fs.readFileSync(clientPath, 'utf8')
  let registration = null
  const document = createFakeDocument()
  const window = createFakeWindow(document)
  window.__ModuleLoader__ = { load: (value) => { registration = value } }
  globalThis.document = document
  globalThis.window = window
  // eslint-disable-next-line no-new-func
  new Function('window', source)(window)
  if (registration === null) throw new Error('client.js 没有向 __ModuleLoader__ 注册')
  const exports = registration.factory(() => ({}))
  return { registration, exports, internals: exports.__internals, document, window, styleTags: document.styleTags }
}

/** 假 ctx：记录 effect；locale 服务可切换语言。 */
export function makeCtx(services = {}) {
  const effects = []
  let active = 'zh'
  const locale = {
    getLocale: () => ({ active }),
    subscribe: () => () => {},
  }
  const ctx = {
    effects,
    locale,
    setLocale(next) { active = next },
    get(name) {
      if (name === 'locale') return locale
      return services[name]
    },
    effect(run, label) {
      const disposer = run()
      const teardown = () => {
        if (typeof disposer === 'function') disposer()
      }
      effects.push({ run, label, disposer: teardown })
      return teardown
    },
  }
  return ctx
}
