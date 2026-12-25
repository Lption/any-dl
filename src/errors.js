/**
 * `DownloadError` 与全部错误码，主线程和 Worker 两侧共用。
 *
 * `code` 是稳定的字符串，使用方据它分支；`httpStatus`、`expectedSize`、`actualSize`
 * 只在个别错误码下有值（见方案 3.7 的错误模型表）。
 *
 * 另有 `ignore()`：两侧都要用的小工具。按架构 2.1 的依赖方向，它只能定义在两侧都允许依赖的模块里，
 * `worker/chunk.js` 再导出它，Worker 侧的调用点照旧从那里取。
 */

/**
 * 每个错误码的英文默认文案，键与 `ERROR_CODES` 一一对应。
 * 按错误码查文案时下标是任意字符串，所以标成索引签名。
 *
 * @type {Record<string, string>}
 */
const MESSAGES = Object.freeze({
  ERR_NOT_SUPPORTED:
    'This browser does not provide the APIs the library needs (Chromium 116 or later)',
  ERR_INVALID_TASK: 'The task is invalid',
  ERR_PICKER_ABORTED: 'The file or directory picker was closed',
  ERR_PERMISSION_DENIED:
    'Read and write access to the target file was not granted',
  ERR_FILE_EXISTS:
    'A file with this name already exists in the target directory',
  ERR_FILE_IN_USE: 'The target file is being written by another task',
  ERR_ALREADY_RUNNING: 'The task is already running or starting',
  ERR_TASK_NOT_FOUND: 'There is no unfinished task record for this id',
  ERR_DESTROYED: 'The download manager has been destroyed',
  ERR_WORKER: 'The download worker failed',
  ERR_TIMEOUT:
    'The worker did not reply in time; rely on events for the outcome',
  ERR_STORAGE: 'Reading or writing download records in IndexedDB failed',
  ERR_RANGE_NOT_SUPPORTED: 'The server ignored the Range request',
  ERR_SIZE_MISMATCH:
    'The file size reported by the server differs from the known size',
  ERR_SIZE_UNKNOWN: 'The file size could not be determined from the response',
  ERR_BAD_RESPONSE: 'The server sent a malformed or inconsistent response',
  ERR_HTTP: 'The server replied with a non-retryable status',
  ERR_CHUNK_FAILED: 'A chunk kept failing after all retries',
  ERR_WRITE_FAILED:
    'Writing to the target file failed, or the target file does not have the expected size after the final write',
  ERR_FILE_CHANGED:
    'The target file or a part file was truncated or removed repeatedly',
  ERR_INCOMPLETE: 'The download ended with an incomplete file',
  ERR_PROTOCOL: 'The worker received a message it did not understand',
})

/**
 * 全部 22 个错误码。值与键相同，方便 `error.code === ERROR_CODES.ERR_HTTP` 这样的比较。
 */
export const ERROR_CODES = Object.freeze({
  ERR_NOT_SUPPORTED: 'ERR_NOT_SUPPORTED',
  ERR_INVALID_TASK: 'ERR_INVALID_TASK',
  ERR_PICKER_ABORTED: 'ERR_PICKER_ABORTED',
  ERR_PERMISSION_DENIED: 'ERR_PERMISSION_DENIED',
  ERR_FILE_EXISTS: 'ERR_FILE_EXISTS',
  ERR_FILE_IN_USE: 'ERR_FILE_IN_USE',
  ERR_ALREADY_RUNNING: 'ERR_ALREADY_RUNNING',
  ERR_TASK_NOT_FOUND: 'ERR_TASK_NOT_FOUND',
  ERR_DESTROYED: 'ERR_DESTROYED',
  ERR_WORKER: 'ERR_WORKER',
  ERR_TIMEOUT: 'ERR_TIMEOUT',
  ERR_STORAGE: 'ERR_STORAGE',
  ERR_RANGE_NOT_SUPPORTED: 'ERR_RANGE_NOT_SUPPORTED',
  ERR_SIZE_MISMATCH: 'ERR_SIZE_MISMATCH',
  ERR_SIZE_UNKNOWN: 'ERR_SIZE_UNKNOWN',
  ERR_BAD_RESPONSE: 'ERR_BAD_RESPONSE',
  ERR_HTTP: 'ERR_HTTP',
  ERR_CHUNK_FAILED: 'ERR_CHUNK_FAILED',
  ERR_WRITE_FAILED: 'ERR_WRITE_FAILED',
  ERR_FILE_CHANGED: 'ERR_FILE_CHANGED',
  ERR_INCOMPLETE: 'ERR_INCOMPLETE',
  ERR_PROTOCOL: 'ERR_PROTOCOL',
})

/**
 * 下载库里唯一的错误类型。
 */
export class DownloadError extends Error {
  /**
   * @param {string} code 错误码，取值为 `ERROR_CODES` 的键之一
   * @param {string} [message] 未给时用 `MESSAGES[code]` 的英文默认文案
   * @param {{ httpStatus?: number, expectedSize?: number, actualSize?: number, cause?: unknown }} [details]
   */
  constructor(code, message, details) {
    super(message ?? MESSAGES[code] ?? code)
    this.name = 'DownloadError'
    /** @type {string} 错误码 */
    this.code = code
    if (details?.httpStatus !== undefined) this.httpStatus = details.httpStatus
    if (details?.expectedSize !== undefined)
      this.expectedSize = details.expectedSize
    if (details?.actualSize !== undefined) this.actualSize = details.actualSize
    if (details?.cause !== undefined) this.cause = details.cause
  }
}

/**
 * @param {unknown} value
 * @returns {value is DownloadError}
 */
export function isDownloadError(value) {
  return value instanceof DownloadError
}

/**
 * 把任意抛出的值变成 `DownloadError`：已经是的原样返回；其余的尽量保留它的 `message`，
 * 并把原值放进 `cause`。用于把边界上的未知异常收敛成一种类型。
 *
 * @param {unknown} value
 * @param {string} [fallbackCode] 值不是 `DownloadError` 时用的错误码
 * @returns {DownloadError}
 */
export function toDownloadError(value, fallbackCode = 'ERR_WORKER') {
  if (value instanceof DownloadError) return value
  const own =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? value.message
        : ''
  return new DownloadError(
    fallbackCode,
    own || MESSAGES[fallbackCode] || fallbackCode,
    {
      cause: value,
    },
  )
}

/**
 * 吞掉一个不等待的 promise 的失败：`.catch(() => {})`。
 *
 * 尽力而为的 `cancel()`、`abort()`、`remove()` 在流或文件已经出错时会返回 rejected promise，
 * 不吞掉就是 `unhandledrejection`：Worker 里会被入口当成状态机失控，放大成「所有任务暂停」，
 * 主线程上是页面里的一条未处理 rejection。所以库里不等待的 promise 只允许出现在这里。
 *
 * @param {unknown} promise
 * @returns {Promise<void>}
 */
export function ignore(promise) {
  return /** @type {Promise<void>} */ (Promise.resolve(promise).catch(() => {}))
}
