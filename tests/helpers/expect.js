import assert from 'node:assert/strict'
import { DownloadError } from '../../src/errors.js'

/**
 * 断言 `promise` 以指定错误码的 `DownloadError` 拒绝，并返回这个错误。
 * 处理器在调用时就挂上，所以时间推进（假时钟）期间发生的 rejection 也不会被判成未处理。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {string} code
 * @returns {Promise<DownloadError>}
 */
export async function expectDownloadError(promise, code) {
  const error = await promise.then(
    () => null,
    (reason) => reason,
  )
  assert.ok(
    error instanceof DownloadError,
    `expected a DownloadError, got ${String(error)}`,
  )
  assert.equal(error.code, code)
  return error
}

/**
 * 断言 `fn` 同步抛出指定错误码的 `DownloadError`，并返回这个错误。
 *
 * @param {() => unknown} fn
 * @param {string} code
 * @returns {DownloadError}
 */
export function catchDownloadError(fn, code) {
  try {
    fn()
  } catch (error) {
    assert.ok(
      error instanceof DownloadError,
      `expected a DownloadError, got ${String(error)}`,
    )
    assert.equal(error.code, code)
    return error
  }
  throw new Error(`expected the function to throw ${code}`)
}

/**
 * 给一个真实的 `Response` 装上计数器：响应体被取消了几次（`body.cancel()` 与
 * `reader.cancel()` 都算）、`getReader()` 与 `blob()` 被调用了几次。
 *
 * 在 `cancel()` 这一层计数，而不是在流底层的 `cancel` 回调上：小的响应体在库去取消之前
 * 流往往已经关闭，这时取消不会走到底层回调，真实的 `fetch` 也是如此。
 *
 * @param {Response} response
 * @returns {{ cancel: () => number, getReader: () => number, blob: () => number }}
 */
export function probeResponse(response) {
  const counts = { cancel: 0, getReader: 0, blob: 0 }
  const body = response.body
  if (!body) throw new TypeError('probeResponse() needs a response with a body')
  const cancel = body.cancel.bind(body)
  const getReader = body.getReader.bind(body)
  body.cancel = (reason) => {
    counts.cancel += 1
    return cancel(reason)
  }
  // getReader 带重载签名，替换函数绕不开它，所以参数与函数类型都标成 any
  body.getReader = /** @type {any} */ (
    (/** @type {any} */ options) => {
      counts.getReader += 1
      const reader = getReader(options)
      const readerCancel = reader.cancel.bind(reader)
      reader.cancel = (reason) => {
        counts.cancel += 1
        return readerCancel(reason)
      }
      return reader
    }
  )
  response.blob = () => {
    counts.blob += 1
    return Promise.resolve(new Blob())
  }
  return {
    cancel: () => counts.cancel,
    getReader: () => counts.getReader,
    blob: () => counts.blob,
  }
}

/**
 * 立刻给 `promise` 挂上结局处理器（推进假时钟期间的 rejection 不会被判成未处理），
 * 返回一个可以随时查询的结局对象。
 *
 * @template T
 * @param {Promise<T>} promise
 * @returns {{ settled: boolean, value?: T, reason?: unknown }}
 */
export function track(promise) {
  /** @type {{ settled: boolean, value?: T, reason?: unknown }} */
  const outcome = { settled: false }
  promise.then(
    (value) => {
      outcome.settled = true
      outcome.value = value
    },
    (reason) => {
      outcome.settled = true
      outcome.reason = reason
    },
  )
  return outcome
}

/**
 * 推进假时钟直到 `promise` 落定，每步推进 `step` 毫秒，最多 `limit` 步。
 * 返回它的结局：成功时 `value` 有值，失败时 `error` 有值。
 * 结局的处理器在调用时就挂上，所以推进期间的 rejection 不会被判成未处理。
 *
 * @template T
 * @param {{ flush: () => Promise<void>, advance: (ms: number) => Promise<void> }} clock
 * @param {Promise<T>} promise
 * @param {number} [step]
 * @param {number} [limit]
 * @returns {Promise<{ ok: boolean, value?: T, error?: unknown }>}
 */
export async function drive(clock, promise, step = 1000, limit = 1000) {
  /** @type {{ ok: boolean, value?: T, error?: unknown }} */
  let state = { ok: false }
  promise.then(
    (value) => {
      state = { ok: true, value }
    },
    (error) => {
      state = { ok: true, error }
    },
  )
  await clock.flush()
  for (let steps = 0; !state.ok && steps < limit; steps++) {
    await clock.advance(step)
  }
  assert.ok(
    state.ok,
    `the promise did not settle within ${limit} steps of ${step} ms`,
  )
  return state
}

/**
 * `drive()` 并断言结局是成功，返回它的值。
 *
 * @template T
 * @param {{ flush: () => Promise<void>, advance: (ms: number) => Promise<void> }} clock
 * @param {Promise<T>} promise
 * @param {number} [step]
 * @param {number} [limit]
 * @returns {Promise<T>}
 */
export async function driveToValue(clock, promise, step, limit) {
  const state = await drive(clock, promise, step, limit)
  assert.equal(
    state.error,
    undefined,
    `expected the promise to fulfil, got ${String(state.error)}`,
  )
  return /** @type {T} */ (state.value)
}

/**
 * `drive()` 并断言结局是以指定错误码的 `DownloadError` 拒绝，返回该错误。
 *
 * @template T
 * @param {{ flush: () => Promise<void>, advance: (ms: number) => Promise<void> }} clock
 * @param {Promise<T>} promise
 * @param {string} code
 * @param {number} [step]
 * @param {number} [limit]
 * @returns {Promise<DownloadError>}
 */
export async function driveToError(clock, promise, code, step, limit) {
  const state = await drive(clock, promise, step, limit)
  assert.ok(
    state.error instanceof DownloadError,
    `expected a DownloadError, got ${String(state.error)}`,
  )
  assert.equal(state.error.code, code)
  return state.error
}
