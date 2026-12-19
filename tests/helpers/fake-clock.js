/**
 * 假时钟：时间只在 `advance()` 时前进，`setTimer` 与 `sleep` 都按假时间触发。
 * 返回的 `now`、`sleep`、`setTimer`、`clearTimer` 可以原样注入给需要它们的模块。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

/**
 * @typedef {object} FakeTimer
 * @property {number} at 触发的假时间（毫秒）
 * @property {() => void} fn
 */

/** 让当前排队的微任务全部跑完，再回到这里 */
function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

export function createFakeClock() {
  let time = 0
  let nextId = 1
  /** @type {Map<number, FakeTimer>} 键是定时器 id；Map 按插入顺序迭代，同一时刻先排的先触发 */
  const timers = new Map()

  /**
   * @param {() => void} fn
   * @param {number} ms
   * @returns {number} 定时器 id
   */
  function schedule(fn, ms) {
    const id = nextId++
    timers.set(id, { at: time + Math.max(0, ms), fn })
    return id
  }

  /**
   * 找出时刻不晚于 `target` 的定时器里最早的那一个。
   *
   * @param {number} target
   * @returns {{ id: number, timer: FakeTimer } | null}
   */
  function nextDue(target) {
    /** @type {{ id: number, timer: FakeTimer } | null} */
    let found = null
    for (const [id, timer] of timers) {
      if (timer.at <= target && (!found || timer.at < found.timer.at))
        found = { id, timer }
    }
    return found
  }

  /** @returns {number} 当前的假时间 */
  function now() {
    return time
  }

  /**
   * @param {() => void} fn
   * @param {number} ms
   * @returns {number}
   */
  function setTimer(fn, ms) {
    return schedule(fn, ms)
  }

  /**
   * 与真实的 `clearTimeout` 一样接受任何句柄。
   *
   * @param {unknown} id
   */
  function clearTimer(id) {
    timers.delete(/** @type {number} */ (id))
  }

  /**
   * 可被中止的等待。中止时以 `signal.reason` reject，与 `fetch` 被中止时的表现一致。
   *
   * @param {number} ms
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      /** @type {() => void} */
      let onAbort = () => {}
      const id = schedule(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      if (signal) {
        const reason = signal
        onAbort = () => {
          timers.delete(id)
          reject(reason.reason)
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * 把时间拨快 `ms` 毫秒，依次触发这段时间里到期的定时器和 `sleep`。
   *
   * 进入时先让出一次事件循环：调用前刚发起的异步流程（例如一个刚发出的请求）往往要等
   * 几个 Promise 续体跑完才会排下自己的定时器，先让它们跑完，这些定时器才落在窗口里。
   * 每触发一个定时器也让出一次，回调引起的续体里新排的定时器只要仍在窗口内就照常触发。
   *
   * @param {number} ms
   * @returns {Promise<void>}
   */
  async function advance(ms) {
    if (!(ms >= 0)) {
      throw new RangeError(
        `advance() expects a non-negative number of milliseconds, got ${ms}`,
      )
    }
    await flush()
    const target = time + ms
    for (;;) {
      const next = nextDue(target)
      if (!next) break
      timers.delete(next.id)
      time = next.timer.at
      next.timer.fn()
      await flush()
    }
    time = target
  }

  return {
    now,
    sleep,
    setTimer,
    clearTimer,
    advance,
    flush,
    get timerCount() {
      return timers.size
    },
  }
}
