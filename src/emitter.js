/** @typedef {import('./types.js').Emitter} Emitter */

/**
 * 极简事件发射器：同步按注册顺序调用，listener 抛错不中断 `emit`、也不传播给调用方。
 * 一个 listener 在调用过程中增删监听，不影响正在进行的这次派发。
 *
 * @param {{ reportError?: (error: unknown) => void }} [options] listener 抛错时的上报渠道；没给就 `console.error`
 * @returns {Emitter}
 */
export function createEmitter(options = {}) {
  /** @type {Map<string, Set<(payload: unknown) => void>>} */
  const listeners = new Map()
  const reportError = options.reportError ?? ((error) => console.error(error))

  return {
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => listeners.get(event)?.delete(listener)
    },

    off(event, listener) {
      listeners.get(event)?.delete(listener)
    },

    emit(event, payload) {
      const set = listeners.get(event)
      if (!set) return
      for (const listener of [...set]) {
        try {
          listener(payload)
        } catch (error) {
          reportError(error)
        }
      }
    },

    clear() {
      listeners.clear()
    },
  }
}
