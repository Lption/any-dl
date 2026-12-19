/**
 * 单分片请求：发一次 `Range` 请求，拿到响应头就按状态码校验应答，按声明的长度读完响应体，
 * 可重试的失败在区间内退避重试。
 *
 * `fetch`、时钟、定时器与等待全部由参数注入，不碰 `self`、IndexedDB 与锁，所以每条分支都能在 Node 里测。
 * 所有不被等待的 promise 都经 `ignore()`，不留 unhandled rejection。
 */

import { CONSTANTS } from '../defaults.js'
import { DownloadError } from '../errors.js'

/** @typedef {import('../types.js').ByteRange} ByteRange */
/** @typedef {import('../types.js').Chunk} Chunk */
/** @typedef {import('../types.js').ContentRange} ContentRange */

/**
 * `downloadChunk()` 与 `requestOnce()` 的入参。`fetch`、时钟、等待、定时器全部以参数注入。
 * 最后三个重试参数只有 `downloadChunk()` 用到。
 *
 * @typedef {object} ChunkRequestOptions
 * @property {string} url
 * @property {Record<string, string>} [headers] 使用方给的附加请求头；自带的 `Range` 会被覆盖
 * @property {RequestInit['credentials']} [credentials]
 * @property {ByteRange} range 请求的闭区间
 * @property {number | null} fileSize 已知的文件大小；探测时为 `null`
 * @property {AbortSignal} signal 中止信号，原因只有 `pause`、`cancel`、`stall`，或同批的致命错误
 * @property {number} idleTimeoutMs 多少毫秒没有数据到达就放弃这次尝试
 * @property {((byteLength: number) => void) | undefined} [onBytes] 每读到一块响应体调用一次
 * @property {typeof fetch} fetchImpl
 * @property {(fn: () => void, ms: number) => unknown} setTimer
 * @property {(id: unknown) => void} clearTimer
 * @property {number} maxRetries 首次之外再试的次数
 * @property {number} retryDelayMs 首次重试前的等待，之后每次翻倍
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} sleep 可被中止的等待，中止时以 `signal.reason` reject
 */

/**
 * `Content-Range` 的两种写法：`bytes a-b/N`（`N` 可以是星号），以及 416 响应用来报告总长度的
 * 「星号、空范围、斜杠、总长度」写法。
 */
const CONTENT_RANGE =
  /^[ \t]*bytes[ \t]+(?:(\d+)-(\d+)|\*)[ \t]*\/[ \t]*(\d+|\*)[ \t]*$/i

/**
 * 吞掉一个不等待的 promise 的失败：`.catch(() => {})`。
 *
 * 尽力而为的 `cancel()`、`abort()` 在流已经出错时会返回 rejected promise，不吞掉就是
 * `unhandledrejection`，会被 Worker 入口当成状态机失控，放大成「所有任务暂停」。
 * 所以库里的不等待的 promise 只允许出现在这里。
 *
 * @param {unknown} promise
 * @returns {Promise<void>}
 */
export function ignore(promise) {
  return /** @type {Promise<void>} */ (Promise.resolve(promise).catch(() => {}))
}

/**
 * 解析 `Content-Range` 头。
 *
 * 只管语法，不管语义：范围是否与请求相符、`end` 是否小于 `start`，由 `requestOnce()` 结合
 * 请求区间来判断。数字超出安全整数范围时视为解析不了。
 *
 * @param {string | null} value
 * @returns {ContentRange | null} complete-length 为星号时 `total` 为 `null`；416 的写法没有范围，`start`、`end` 为 `null`
 */
export function parseContentRange(value) {
  if (typeof value !== 'string') return null
  const match = CONTENT_RANGE.exec(value)
  if (!match) return null
  const [, startText, endText, totalText] = match
  const total = totalText === '*' ? null : Number(totalText)
  if (!startText || !endText) return { start: null, end: null, total }
  const start = Number(startText)
  const end = Number(endText)
  const safe =
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    (total === null || Number.isSafeInteger(total))
  return safe ? { start, end, total } : null
}

/**
 * HTTP 状态是否值得重试：408、425、429 和 5xx。其余状态（401、403、404 等）重试没有意义。
 *
 * @param {number} status
 * @returns {boolean}
 */
export function isRetryableStatus(status) {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  )
}

/**
 * 读完响应体，最多读 `maxBytes` 字节：一旦超过就立刻取消流并抛 `ERR_BAD_RESPONSE`，
 * 所以内存上限就是 `maxBytes`，永远不会把整个大文件读进来。
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @param {((byteLength: number) => void) | undefined} [onBytes] 每读到一块调用一次，参数是这块的字节数
 * @returns {Promise<Blob>}
 * @throws {DownloadError} 响应体比 `maxBytes` 长时抛 `ERR_BAD_RESPONSE`
 */
export async function readBodyLimited(response, maxBytes, onBytes) {
  if (!response.body) return new Blob([])
  const reader = response.body.getReader()
  /** @type {Uint8Array[]} */
  const parts = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > maxBytes) {
      ignore(reader.cancel())
      throw new DownloadError(
        'ERR_BAD_RESPONSE',
        `The response body is longer than the ${maxBytes} bytes that were expected`,
      )
    }
    parts.push(value)
    onBytes?.(value.byteLength)
  }
  // 读出来的块都是 ArrayBuffer 上的 Uint8Array；类型上的断言只是绕开 lib 对 typed array 泛型的苛刻要求
  return new Blob(/** @type {BlobPart[]} */ (parts))
}

/**
 * 一次失败是否值得在区间内重试。
 *
 * 只有三种值得重试：可重试状态的 `ERR_HTTP`、响应体比声明的短、空闲超时（后两者都是
 * 尝试级别的 `ERR_CHUNK_FAILED`）；以及一切非 `DownloadError` 的异常，也就是网络错误和读流失败。
 * 其余 `DownloadError` 的含义都是「再试也一样」，原样上抛。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryable(error) {
  if (!(error instanceof DownloadError)) return true
  if (error.code === 'ERR_HTTP') {
    return error.httpStatus !== undefined && isRetryableStatus(error.httpStatus)
  }
  return error.code === 'ERR_CHUNK_FAILED'
}

/**
 * 响应体不再需要时立刻取消。它返回的 promise 可能 reject（流已经出错），所以经 `ignore()`。
 *
 * @param {Response} response
 */
function discard(response) {
  ignore(response.body?.cancel())
}

/**
 * `206`：范围以服务器报告的为准，所以先核对 `Content-Range`，再按它声明的长度读响应体。
 *
 * 跨域部署时服务器可能没有暴露 `Content-Range`。文件大小已知时宽容接受，长度校验照做；
 * 大小未知时无从推断，只能报 `ERR_SIZE_UNKNOWN`。
 *
 * @param {Response} response
 * @param {ByteRange} range
 * @param {number | null} fileSize
 * @param {(byteLength: number) => void} onChunk
 * @returns {Promise<Chunk>}
 */
async function readPartial(response, range, fileSize, onChunk) {
  const bad = (/** @type {string} */ message) => {
    discard(response)
    return new DownloadError('ERR_BAD_RESPONSE', message)
  }
  const header = response.headers.get('content-range')
  const parsed = header === null ? null : parseContentRange(header)
  if (header !== null && parsed === null) {
    throw bad(`Malformed Content-Range "${header}"`)
  }

  /** @type {{ start: number, end: number, total: number }} */
  let actual
  if (parsed === null) {
    if (fileSize === null) {
      discard(response)
      throw new DownloadError(
        'ERR_SIZE_UNKNOWN',
        'The server did not send a Content-Range header; cross-origin servers must expose it with Access-Control-Expose-Headers',
      )
    }
    actual = { start: range.start, end: range.end, total: fileSize }
  } else {
    const { start, end, total: announced } = parsed
    if (start === null || end === null) {
      throw bad(`Content-Range "${header}" has no range`)
    }
    if (announced === null) {
      // complete-length 是星号：跳过总大小校验，长度校验照做
      if (fileSize === null) {
        discard(response)
        throw new DownloadError(
          'ERR_SIZE_UNKNOWN',
          'Content-Range reports the total length as "*", so the file size is unknown',
        )
      }
      actual = { start, end, total: fileSize }
    } else if (fileSize !== null && announced !== fileSize) {
      discard(response)
      throw new DownloadError('ERR_SIZE_MISMATCH', undefined, {
        expectedSize: fileSize,
        actualSize: announced,
      })
    } else {
      actual = { start, end, total: announced }
    }
  }

  const { start, end, total } = actual
  if (start !== range.start || end < start || end > range.end || end >= total) {
    throw bad(
      `Content-Range "${header}" does not match the requested bytes ${range.start}-${range.end} of a ${total}-byte file`,
    )
  }

  const blob = await readBodyLimited(response, end - start + 1, onChunk)
  if (blob.size !== end - start + 1) {
    throw new DownloadError(
      'ERR_CHUNK_FAILED',
      'The response body was shorter than Content-Range announced',
    )
  }
  return { blob, start, end, total }
}

/**
 * `200`：服务器忽略了 Range。只有「请求的就是整个文件」时才读响应体，否则整个文件会被
 * 当成一个分片读进内存，立刻取消并报 `ERR_RANGE_NOT_SUPPORTED`。
 *
 * 探测时（`fileSize` 未知）最多读一个分片的上限：读满了还有数据，说明文件比一个分片大，
 * 同样是不支持 Range。
 *
 * @param {Response} response
 * @param {ByteRange} range
 * @param {number | null} fileSize
 * @param {(byteLength: number) => void} onChunk
 * @returns {Promise<Chunk>}
 */
async function readWhole(response, range, fileSize, onChunk) {
  const whole =
    range.start === 0 && (fileSize === null || range.end >= fileSize - 1)
  if (!whole) {
    discard(response)
    throw new DownloadError('ERR_RANGE_NOT_SUPPORTED')
  }

  const limit = fileSize ?? range.end - range.start + 1
  let blob
  try {
    blob = await readBodyLimited(response, limit, onChunk)
  } catch (error) {
    if (
      fileSize === null &&
      error instanceof DownloadError &&
      error.code === 'ERR_BAD_RESPONSE'
    ) {
      throw new DownloadError(
        'ERR_RANGE_NOT_SUPPORTED',
        'The server ignored the Range request and sent a body longer than one chunk',
      )
    }
    throw error
  }

  if (fileSize !== null && blob.size !== fileSize) {
    throw new DownloadError(
      'ERR_CHUNK_FAILED',
      'The response body was shorter than the known file size',
    )
  }
  // 响应体为空时 end 为 -1，表示没有分片
  return { blob, start: 0, end: blob.size - 1, total: blob.size }
}

/**
 * `416`：只有探测空文件这一种合理结局（总长度报告为 0）。其余都是不合规的响应。
 *
 * @param {Response} response
 * @param {number | null} fileSize
 * @returns {Chunk}
 */
function readUnsatisfiable(response, fileSize) {
  discard(response)
  const header = response.headers.get('content-range')
  const parsed = header === null ? null : parseContentRange(header)
  if (fileSize === null && parsed !== null && parsed.total === 0) {
    return { blob: new Blob([]), start: 0, end: -1, total: 0 }
  }
  throw new DownloadError(
    'ERR_BAD_RESPONSE',
    `Unexpected 416 response${header === null ? '' : ` with Content-Range "${header}"`}`,
  )
}

/**
 * 拿到响应头就按状态码分流，`200` 不再无条件读 body。
 *
 * @param {Response} response
 * @param {ByteRange} range
 * @param {number | null} fileSize
 * @param {(byteLength: number) => void} onChunk
 * @returns {Promise<Chunk>}
 */
async function dispatch(response, range, fileSize, onChunk) {
  if (response.status === 206)
    return readPartial(response, range, fileSize, onChunk)
  if (response.status === 200)
    return readWhole(response, range, fileSize, onChunk)
  if (response.status === 416) return readUnsatisfiable(response, fileSize)

  discard(response)
  throw new DownloadError(
    'ERR_HTTP',
    `The server replied with status ${response.status}`,
    {
      httpStatus: response.status,
    },
  )
}

/**
 * 发一次请求并校验应答，不重试。返回的 `start`、`end` 是实际拿到的闭区间，
 * 服务器截短了这次响应时小于请求的区间，由调用方按实际范围记账。
 *
 * 空闲超时靠一个只为此服务的 `AbortController`：`idleTimeoutMs` 内没有收到响应头，
 * 或读响应体期间没有新字节到达，就中止这次请求。它和外层中止靠「哪个 signal 中止了」区分：
 * 外层 `signal` 中止（暂停、取消、停滞）时原样上抛中止原因，只有空闲超时才算一次可重试的失败。
 *
 * @param {ChunkRequestOptions} options
 * @returns {Promise<Chunk>}
 * @throws {DownloadError} 响应不合规时抛对应的错误码；外层中止时抛中止原因
 */
export async function requestOnce(options) {
  const {
    url,
    headers,
    credentials,
    range,
    fileSize,
    signal,
    idleTimeoutMs,
    onBytes,
    fetchImpl,
    setTimer,
    clearTimer,
  } = options
  const requestAbort = new AbortController()
  const combined = AbortSignal.any([signal, requestAbort.signal])
  /** @type {unknown} */
  let timer = null
  let phase = 'waiting for the response headers'

  /** 把空闲计时重新拨到「从现在起 idleTimeoutMs」 */
  const touch = () => {
    if (timer !== null) clearTimer(timer)
    timer = setTimer(() => requestAbort.abort(), idleTimeoutMs)
  }

  try {
    touch()
    const response = await fetchImpl(url, {
      headers: { ...headers, Range: `bytes=${range.start}-${range.end}` },
      credentials,
      signal: combined,
    })
    phase = 'reading the response body'
    touch()
    return await dispatch(response, range, fileSize, (byteLength) => {
      touch()
      onBytes?.(byteLength)
    })
  } catch (error) {
    if (!signal.aborted && requestAbort.signal.aborted) {
      throw new DownloadError(
        'ERR_CHUNK_FAILED',
        `No data arrived for ${idleTimeoutMs} ms while ${phase}`,
      )
    }
    throw error
  } finally {
    if (timer !== null) clearTimer(timer)
  }
}

/**
 * 下载一个区间，返回 `{ blob, start, end, total }`，其中 `start`、`end` 是实际拿到的闭区间。
 * 在被接受的路径上 `total` 总是一个非负整数；`end` 为 `-1` 表示没有分片（空文件）。
 *
 * 区间内的重试在这里做：可重试的失败（网络错误、空闲超时、408/425/429/5xx、响应体比声明的短）
 * 按指数退避再试 `maxRetries` 次，间隔 `retryDelayMs × 2^(n-1)`，上限 30 秒。
 * 不可重试的 HTTP 状态不重试，原样上抛 `ERR_HTTP`。用尽之后抛 `ERR_CHUNK_FAILED`——
 * 这只表示「可重试的错误在区间内用尽」，这个区间随后被放回队尾，不是任务的终点。
 * `signal` 中止时不重试，直接抛出中止原因。
 *
 * @param {ChunkRequestOptions} options
 * @returns {Promise<Chunk>}
 * @throws {DownloadError}
 */
export async function downloadChunk(options) {
  const { range, signal, maxRetries, retryDelayMs, sleep } = options
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw signal.reason
    try {
      return await requestOnce(options)
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (!isRetryable(error)) throw error
      if (attempt >= maxRetries) {
        throw new DownloadError(
          'ERR_CHUNK_FAILED',
          `Chunk ${range.start}-${range.end} failed ${attempt + 1} times; last failure: ${error instanceof Error ? error.message : String(error)}`,
          {
            httpStatus:
              error instanceof DownloadError ? error.httpStatus : undefined,
          },
        )
      }
      await sleep(
        Math.min(retryDelayMs * 2 ** attempt, CONSTANTS.RETRY_BACKOFF_CAP_MS),
        signal,
      )
    }
  }
}
