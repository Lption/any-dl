import { DownloadError, toDownloadError } from './errors.js'

/** @typedef {import('./types.js').CommandType} CommandType */
/** @typedef {import('./types.js').ReplyMessage} ReplyMessage */
/** @typedef {import('./types.js').RequestTracker} RequestTracker */
/** @typedef {import('./types.js').SerializedError} SerializedError */
/** @typedef {import('./types.js').PendingRequest} PendingRequest */

/** 主线程 → Worker 的五种命令 */
export const COMMANDS = /** @type {readonly CommandType[]} */ (
  Object.freeze(['start', 'pause', 'cancel', 'list', 'get'])
)

/** Worker → 主线程的事件 */
export const WORKER_EVENTS = /** @type {readonly string[]} */ (
  Object.freeze(['progress', 'completed', 'paused', 'cancelled', 'error'])
)

/** 每次运行有且只有一个的终态事件 */
export const TERMINAL_EVENTS = /** @type {readonly string[]} */ (
  Object.freeze(['completed', 'paused', 'cancelled', 'error'])
)

/**
 * @param {unknown} type
 * @returns {type is CommandType}
 */
export function isCommand(type) {
  return (
    typeof type === 'string' &&
    COMMANDS.includes(/** @type {CommandType} */ (type))
  )
}

/**
 * @param {unknown} data
 * @returns {data is SerializedError}
 */
function isSerializedError(data) {
  if (typeof data !== 'object' || data === null) return false
  const record = /** @type {Record<string, unknown>} */ (data)
  return (
    typeof record.code === 'string' &&
    typeof record.message === 'string' &&
    ['httpStatus', 'expectedSize', 'actualSize'].every(
      (key) => record[key] === undefined || typeof record[key] === 'number',
    )
  )
}

/**
 * 把错误变成能跨线程传递的普通对象，只带方案 3.5 列出的五个字段。
 * 传进来的不是 `DownloadError` 时先按 `ERR_WORKER` 收敛，保证输出总是合法的。
 *
 * @param {unknown} error
 * @returns {SerializedError}
 */
export function serializeError(error) {
  const source = toDownloadError(error)
  /** @type {SerializedError} */
  const data = { code: source.code, message: source.message }
  if (source.httpStatus !== undefined) data.httpStatus = source.httpStatus
  if (source.expectedSize !== undefined) data.expectedSize = source.expectedSize
  if (source.actualSize !== undefined) data.actualSize = source.actualSize
  return data
}

/**
 * `serializeError` 的逆操作，把 Worker 送来的错误对象还原成 `DownloadError`。
 * 形状不对时得到一个 `ERR_PROTOCOL`，不让一条坏消息把消息处理器搞崩。
 *
 * @param {unknown} data
 * @returns {DownloadError}
 */
export function deserializeError(data) {
  if (!isSerializedError(data)) {
    return new DownloadError(
      'ERR_PROTOCOL',
      'The worker sent a malformed error object',
    )
  }
  const { code, message, httpStatus, expectedSize, actualSize } = data
  return new DownloadError(code, message, {
    httpStatus,
    expectedSize,
    actualSize,
  })
}

/**
 * 跟踪发往 Worker 的请求：分配 `requestId`、关联应答与超时。
 *
 * 超时的请求以 `ERR_TIMEOUT` reject，但登记保留到它的应答到达为止；这条迟到的应答不再影响
 * 已经结束的 Promise，而是连同原请求的类型交给 `onLateReply`。超时后操作本身未必失败
 * （例如 `pause` 只是在等一次耗时的合并），使用方以事件为准。
 *
 * @param {{
 *   timeoutMs: number,
 *   setTimer: (fn: () => void, ms: number) => unknown,
 *   clearTimer: (id: unknown) => void,
 * }} options 定时器以参数注入
 * @returns {RequestTracker}
 */
export function createRequestTracker({ timeoutMs, setTimer, clearTimer }) {
  /** @type {Map<number, PendingRequest>} */
  const pending = new Map()
  let nextId = 1
  const useTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0

  /** @type {RequestTracker} */
  const tracker = {
    onLateReply: null,

    issue(type) {
      const requestId = nextId++
      /** @type {PendingRequest} */
      const entry = {
        type,
        requestId,
        resolve: () => {},
        reject: () => {},
        timedOut: false,
        timer: null,
      }
      const promise = new Promise((resolve, reject) => {
        entry.resolve = resolve
        entry.reject = reject
      })
      if (useTimeout) {
        entry.timer = setTimer(() => {
          entry.timedOut = true
          entry.timer = null
          entry.reject(new DownloadError('ERR_TIMEOUT'))
        }, timeoutMs)
      }
      pending.set(requestId, entry)
      return { requestId, promise }
    },

    settle(reply) {
      const requestId = reply?.requestId
      const entry =
        typeof requestId === 'number' ? pending.get(requestId) : undefined
      if (!entry) return false
      pending.delete(entry.requestId)
      if (entry.timedOut) {
        tracker.onLateReply?.(entry.type, reply)
        return true
      }
      if (entry.timer !== null) clearTimer(entry.timer)
      if (reply.ok) entry.resolve(reply.result)
      else entry.reject(deserializeError(reply.error))
      return true
    },

    rejectAll(error) {
      for (const entry of pending.values()) {
        pending.delete(entry.requestId)
        if (entry.timer !== null) clearTimer(entry.timer)
        entry.reject(error)
      }
    },

    get size() {
      return pending.size
    },
  }

  return tracker
}
