/**
 * dsh-ime-compat — 中文输入法兼容（Client 半侧，无运行时依赖）
 *
 * 需求：在原生 `/` 能触发的位置（行首、空白后、标点后）敲「、」同样打开
 * 原生命令面板；敲「、」本身不改草稿，只有真正选中命令时才由原生流程把
 * 「、」替换成「/」（如带输入命令变成 `/goal …` chip、技能变成 `/name `），
 * 直接执行 / 弹窗类命令则与原生 `/` 一样消费触发 token；没选命令（Esc、
 * 点外部关闭、继续打普通文本）草稿仍然是「、」。
 *
 * 做法：只包装 `inputTriggers` 会话控制器的 `track()`。在把草稿交给原生
 * `detectTrigger()` 之前，若从光标往前能在「/」的同一套边界规则下找到一个
 * 「、」，就生成一份等长的影子草稿，只把“作为触发符的那一个『、』”临时换成
 * 「/」；真实草稿、光标、DOM、draftRev 全不动。原生检测于是按 `/` 打开
 * 命令 / 技能菜单；之后的候选、键盘、鼠标、参数、popup、chip 与消费全部是
 * 原生代码，span 偏移与真实草稿一致，卸载/停用后还原原型。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ime-compat',
  factory() {
    const COMMA = '\u3001'
    const SLASH = '/'
    const WORD_CHAR = /[\p{L}\p{N}_]/u
    const WHITESPACE = /\s/u
    // 与 @deepseek-ai/dsh-file-reference/grammar 的 activeAtToken 保持一致。
    const AT_QUOTED = /(?:^|\s)(@"([^"]*))$/u
    const AT_PLAIN = /(?:^|\s)(@([^\s]*))$/u

    /**
     * 原生 detectTrigger 中 `/` 的边界规则（逐条对齐 dsh-client-input-trigger
     * 的 src/core/detect.ts，只判断触发符前面的字符）。
     * @param {string} draft 真实草稿。
     * @param {number} index 候选触发符下标。
     * @returns {boolean} 该位置是否允许 `/` 触发。
     */
    function boundaryOk(draft, index) {
      if (index === 0) return true
      const prev = draft.charAt(index - 1)
      if (WHITESPACE.test(prev)) return true
      if (WORD_CHAR.test(prev)) return false
      if (prev === '/') return false
      if (prev === ':' && index >= 2 && !WHITESPACE.test(draft.charAt(index - 2))) return false
      return true
    }

    /**
     * 生成交给原生 track() 的影子草稿：仅当原生 `/` 会在该位置触发、而真实
     * 位置是「、」时，把那个「、」换成「/」；其余情况原样返回。返回串与输入
     * 草稿长度相同，触发 span（start/end）与 draftRev 对真实草稿依然有效。
     * @param {string} draft 投影后的草稿文本（detectText）。
     * @param {number} caret 光标偏移（UTF-16 码元）。
     * @param {{tier?: string}|undefined|null} guard 输入阶段护栏。
     * @returns {string} 影子草稿或原草稿。
     */
    function shadowSlashDraft(draft, caret, guard) {
      if (typeof draft !== 'string') return draft
      if (typeof caret !== 'number' || !Number.isInteger(caret)) return draft
      if (caret < 1 || caret > draft.length) return draft
      const tier = guard !== null && typeof guard === 'object' ? guard.tier : undefined
      // frozen：原生直接返回 null；claimed：原生抑制 `/` 触发。都不影子化。
      if (tier === 'frozen' || tier === 'claimed') return draft
      const before = draft.slice(0, caret)
      // `@` 在原生里先于 `/` 判定：@ 引用进行中保持原样，包括其中的「、」。
      if (AT_QUOTED.test(before) || AT_PLAIN.test(before)) return draft
      // 与 detectTrigger 相同的反向扫描：遇到空白停止；看第一个符合边界的触发符。
      for (let i = caret - 1; i >= 0; i -= 1) {
        const ch = draft.charAt(i)
        if (WHITESPACE.test(ch)) return draft
        if (ch !== SLASH && ch !== COMMA) continue
        if (!boundaryOk(draft, i)) continue
        // 真实 `/` 已能触发：保持原样，原生的 `/` 行为一点不变。
        if (ch === SLASH) return draft
        return draft.slice(0, i) + SLASH + draft.slice(i + 1)
      }
      return draft
    }

    /**
     * 包装 inputTriggers 服务的 sessionOf 与会话控制器的 track。
     * 每次 sessionOf 都会取回控制器（composer 每轮编辑都重新解析），所以即
     * 使会话在插件加载前已存在，下一次 track 前也会被包上。
     * @param {object} service ctx.get('inputTriggers') 返回的服务。
     * @returns {() => void} 卸载时恢复原型与已包装 track 的函数。
     */
    function patchInputTriggers(service) {
      const noop = () => {}
      if (service === null || typeof service !== 'object') return noop
      const serviceProto = Object.getPrototypeOf(service)
      if (serviceProto === null || typeof serviceProto.sessionOf !== 'function') return noop
      const originalSessionOf = serviceProto.sessionOf
      let controllerProto = null
      let originalTrack = null
      let patchedTrack = null

      const ensureTrackPatched = (controller) => {
        if (controller === null || typeof controller !== 'object') return
        const proto = Object.getPrototypeOf(controller)
        if (proto === null || typeof proto.track !== 'function') return
        if (proto === controllerProto && proto.track === patchedTrack) return
        const before = proto.track
        const wrapped = function track(draft, caret, guard, draftRev) {
          let shadow = draft
          try {
            shadow = shadowSlashDraft(draft, caret, guard)
          } catch (error) {
            console.error('[ime-compat] shadow draft failed, passing the draft through:', error)
          }
          return before.call(this, shadow, caret, guard, draftRev)
        }
        proto.track = wrapped
        controllerProto = proto
        originalTrack = before
        patchedTrack = wrapped
      }

      const patchedSessionOf = function sessionOf(...args) {
        const controller = originalSessionOf.apply(this, args)
        try {
          ensureTrackPatched(controller)
        } catch (error) {
          console.error('[ime-compat] failed to wrap the input trigger controller:', error)
        }
        return controller
      }
      serviceProto.sessionOf = patchedSessionOf

      return () => {
        if (serviceProto.sessionOf === patchedSessionOf) serviceProto.sessionOf = originalSessionOf
        if (controllerProto !== null && patchedTrack !== null && controllerProto.track === patchedTrack) {
          controllerProto.track = originalTrack
        }
      }
    }

    /**
     * @param {object} ctx DSH Client 根上下文。
     */
    function apply(ctx) {
      ctx.inject(['inputTriggers'], (scope) => {
        const service = scope.get('inputTriggers')
        if (service === null || typeof service !== 'object') return
        scope.effect(() => {
          try {
            return patchInputTriggers(service)
          } catch (error) {
            console.error('[ime-compat] install failed:', error)
            return () => {}
          }
        }, 'dsh-ime-compat: trigger tracking')
      })
    }

    // 仅供 test/ 使用：不参与运行时契约。
    const __internals = { shadowSlashDraft, boundaryOk, patchInputTriggers, COMMA, SLASH }
    return { inject: [], apply, __internals }
  },
})
