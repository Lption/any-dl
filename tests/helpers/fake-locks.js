/**
 * 假的 Web Locks。只实现本库用到的那一种用法：`request(name, { ifAvailable: true }, callback)`，
 * 可用性的判定与释放的时机都照 `navigator.locks` 的规定：
 *
 * - **可用性在 `request()` 被调用的当下同步判定。** 锁空着就当场占下，后来者一律拿不到；
 *   回调要到之后的微任务才拿到锁对象。锁被占着——包括占着它的就是本标签页自己，Web Locks
 *   不可重入——回调拿到 `null`，`request()` 随即落定。
 * - **释放函数被调用之后，锁要到之后的微任务才真正空出来。** 所以「放锁之后立刻再取」取不到；
 *   要断言锁已经空出，先让微任务跑完。
 *
 * 测试里把 `locks` 当 `LockManager` 交给 `createCore`；`hold(name)` 用来扮演另一个标签页。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

/**
 * 一次 `request()` 的记录。
 *
 * @typedef {object} LockRequest
 * @property {string} name
 * @property {boolean} granted 拿到了锁
 */

/**
 * 假的 `LockManager`。`request` 只建模 `ifAvailable` 的用法，其余请求直接抛错。
 *
 * @typedef {object} FakeLockManager
 * @property {(name: string, options: { ifAvailable?: boolean, mode?: LockMode }, callback: (lock: Lock | null) => unknown) => Promise<void>} request
 */

export function createFakeLocks() {
  /** @type {Set<string>} */
  const held = new Set()
  /** @type {LockRequest[]} */
  const requests = []

  /** @type {FakeLockManager} */
  const locks = {
    async request(name, options, callback) {
      if (options?.ifAvailable !== true) {
        throw new Error(
          'fake locks: only { ifAvailable: true } requests are modelled',
        )
      }
      const granted = !held.has(name)
      requests.push({ name, granted })
      if (!granted) {
        // 判定已经做出，回调稍后才被调用
        await Promise.resolve()
        await callback(null)
        return
      }
      held.add(name)
      const lock = { name, mode: options.mode ?? 'exclusive' }
      const released = new Promise((resolve) => {
        queueMicrotask(() => resolve(callback(lock)))
      })
      await released
      // 回调的 promise 落定之后的这一个微任务里，锁才空出来
      held.delete(name)
    },
  }

  /**
   * 让测试扮演另一个标签页：占住一把锁，返回释放函数。
   *
   * @param {string} name
   * @returns {() => void}
   */
  function hold(name) {
    held.add(name)
    return () => {
      held.delete(name)
    }
  }

  return {
    locks,
    requests,
    /** @param {string} name */
    held: (name) => held.has(name),
    hold,
  }
}
