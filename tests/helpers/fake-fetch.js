/**
 * 假的 `fetch`，供 Worker 侧代码的测试使用。
 *
 * - `createFakeServer(content, options)`：按 `Range` 头切片的脚本化服务器，支持 `maxRange`、
 *   按起点 / 按次失败、`stall`、慢速发送，并记录请求日志。
 * - `createScriptedFetch(steps)`：逐条指定应答的脚本，适合测单个请求的各种分支。
 * - `respond(plan)`：造一个真实的 `Response`，响应体逐块发出，可以停住、可以慢速，
 *   并把请求的 `signal` 接到流上：`signal` 中止时流出错，与真实的 `fetch` 一致。
 *
 * 两者返回的 `fetch` 都可以直接当 `fetchImpl` 注入。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

/**
 * 一次被记录的请求。
 *
 * @typedef {object} FakeRequest
 * @property {string} url
 * @property {Record<string, string>} headers 传给 `fetch` 的请求头对象
 * @property {RequestInit['credentials'] | undefined} credentials
 * @property {AbortSignal} signal 这次请求所用的中止信号（调用方传入的那个）
 * @property {number | null} start `Range` 头的起点；没有 `Range` 头时为 `null`
 * @property {number | null} end `Range` 头的终点（闭区间）
 * @property {number} index 从 0 数的请求序号
 * @property {number | null} at 发出请求时的假时间；服务器没有 `clock` 时为 `null`
 */

/** @typedef {{ setTimer: (fn: () => void, ms: number) => unknown, now?: () => number }} FakeClock */

/**
 * 库调用 `fetchImpl` 的方式。
 *
 * @typedef {(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>} FetchLike
 */

/**
 * 怎么发一个响应体。
 *
 * @typedef {object} ResponsePlan
 * @property {number} [status]
 * @property {Record<string, string>} [headers]
 * @property {(Uint8Array | string)[]} [chunks] 逐块发出
 * @property {number} [stallAfter] 发完这么多块之后停住：既不发送也不关闭
 * @property {{ bytes: number, everyMs: number }} [drip] 慢速发送：每 `everyMs` 毫秒（假时间）发 `bytes` 个字节，需要 `clock`
 * @property {FakeClock} [clock]
 * @property {AbortSignal | null} [signal] 中止时响应体流出错，错误原因就是 `signal.reason`
 * @property {unknown} [failWith] 发完全部的块之后不让流正常关闭，而是以这个错误出错：连接中途断开
 */

/**
 * @typedef {object} FakeServerOptions
 * @property {number} [maxRange] 每次 Range 响应最多给这么多字节，`Content-Range` 报告实际给出的范围
 * @property {number[]} [failStarts] `Range` 起点在其中的请求始终回 `failStatus`
 * @property {number} [failStatus] 默认 500
 * @property {number} [failEvery] 每 N 个请求里第 N 个断开连接：`fetch` 以 `TypeError` 拒绝
 * @property {'headers' | 'body'} [stall] `'headers'`：不回响应头；`'body'`：回完响应头、发出第一块之后不再发送
 * @property {number[]} [stallStarts] 只让 `Range` 起点在其中的请求这样停住（同 `'body'`），用来把请求留在在途
 * @property {{ bytes: number, everyMs: number }} [drip] 慢速发送，含义同 `ResponsePlan.drip`
 * @property {FakeClock} [clock] 用 `drip` 时必须给
 */

/**
 * 脚本里的一条：直接给出 `Response`；给出 `Error` 表示这次请求抛出它；
 * 给出函数则按当时的请求造响应。
 *
 * @typedef {Response | Error | ((request: FakeRequest) => Response | Promise<Response>)} FetchStep
 */

const encoder = new TextEncoder()

/**
 * 生成确定性的内容：第 i 个字节是 `(i * 31 + 7) & 255`。
 *
 * @param {number} size
 * @returns {Uint8Array}
 */
export function contentOf(size) {
  const content = new Uint8Array(size)
  for (let i = 0; i < size; i++) content[i] = (i * 31 + 7) & 255
  return content
}

/**
 * @param {(Uint8Array | string)[]} chunks
 * @returns {Uint8Array}
 */
function concat(chunks) {
  const parts = chunks.map((chunk) =>
    typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
  )
  const whole = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  )
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.byteLength
  }
  return whole
}

/**
 * @param {(Uint8Array | string)[]} chunks
 * @param {number} size
 * @returns {Uint8Array[]}
 */
function cut(chunks, size) {
  const whole = concat(chunks)
  /** @type {Uint8Array[]} */
  const pieces = []
  for (let at = 0; at < whole.byteLength; at += size) {
    pieces.push(whole.subarray(at, at + size))
  }
  return pieces
}

/**
 * 造一个真实的 `Response`。
 *
 * @param {ResponsePlan} plan
 * @returns {Response}
 */
export function respond({
  status = 200,
  headers = {},
  chunks = [],
  stallAfter,
  drip,
  clock,
  signal = null,
  failWith,
}) {
  const queue = drip
    ? cut(chunks, drip.bytes)
    : chunks.map((chunk) =>
        typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
      )
  const limit = stallAfter ?? Infinity
  let sent = 0
  let stopped = false
  /** @type {ReadableStreamDefaultController<Uint8Array>} */
  let controller
  const stream = new ReadableStream(
    /** @type {UnderlyingDefaultSource<Uint8Array<ArrayBuffer>>} */ ({
      start(c) {
        controller = c
      },
      async pull() {
        if (stopped) return
        if (drip && clock) {
          /** @type {Promise<void>} */
          const tick = new Promise((resolve) =>
            clock.setTimer(resolve, drip.everyMs),
          )
          await tick
        }
        if (stopped) return
        if (sent >= limit) return // 停住：既不发送也不关闭
        if (sent >= queue.length) {
          // 块发完了：正常关闭，或者模拟连接中途断开
          stopped = true
          if (failWith === undefined) controller.close()
          else controller.error(failWith)
          return
        }
        controller.enqueue(queue[sent])
        sent += 1
      },
      cancel() {
        stopped = true
      },
    }),
  )
  signal?.addEventListener('abort', () => {
    stopped = true
    try {
      controller.error(signal.reason)
    } catch {
      // 流已经关闭或已经出错，无需处理
    }
  })
  return new Response(stream, { status, headers })
}

/**
 * 发出请求后一直不回响应头，直到 `signal` 中止。
 *
 * @param {AbortSignal} signal
 * @returns {Promise<Response>}
 */
export function hang(signal) {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    })
  })
}

/**
 * 记下一次请求。库发出去的请求总是带 `Range` 头和 `signal`，这里不做别的校验。
 *
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @param {FakeRequest[]} requests
 * @param {FakeClock} [clock] 给了就记下发出请求时的假时间
 * @returns {FakeRequest}
 */
function record(input, init, requests, clock) {
  const rangeHeader = new Headers(init?.headers).get('range')
  const match =
    rangeHeader === null ? null : /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)
  const signal = init?.signal
  if (!signal)
    throw new TypeError('fake fetch: every request must carry a signal')
  /** @type {FakeRequest} */
  const request = {
    url:
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    headers: { .../** @type {Record<string, string>} */ (init?.headers) },
    credentials: init?.credentials,
    signal,
    start: match ? Number(match[1]) : null,
    end: match ? Number(match[2]) : null,
    index: requests.length,
    at: clock?.now?.() ?? null,
  }
  requests.push(request)
  return request
}

/**
 * 按 `Range` 头切片的脚本化服务器。`options` 在每次请求时读取，测试可以中途改它。
 *
 * @param {Uint8Array} content 文件内容
 * @param {FakeServerOptions} [options]
 * @returns {{ fetch: FetchLike, requests: FakeRequest[] }}
 */
export function createFakeServer(content, options = {}) {
  /** @type {FakeRequest[]} */
  const requests = []
  /** @type {FetchLike} */
  const fetch = async (input, init) => {
    const request = record(input, init, requests, options.clock)
    const { start, end, signal } = request

    if (options.failEvery && requests.length % options.failEvery === 0) {
      throw new TypeError('fetch failed: the connection was reset')
    }
    if (start !== null && options.failStarts?.includes(start)) {
      return respond({ status: options.failStatus ?? 500, signal })
    }
    if (options.stall === 'headers') return hang(signal)

    const slow = { drip: options.drip, clock: options.clock }
    if (start === null || end === null) {
      return respond({ status: 200, chunks: [content], signal, ...slow })
    }
    if (start >= content.length) {
      // 范围的起点越界（空文件的任何范围都越界）：按 RFC 9110 回 416，并用星号报告总长度
      const total = `bytes */${content.length}`
      return respond({
        status: 416,
        headers: { 'Content-Range': total },
        signal,
      })
    }
    const last = Math.min(
      end,
      content.length - 1,
      start + (options.maxRange ?? Infinity) - 1,
    )
    const slice = content.subarray(start, last + 1)
    // 停在响应体上：发一块就不再发送，请求一直留在在途，直到 `signal` 中止
    const stalling =
      options.stall === 'body' || options.stallStarts?.includes(start)
    return respond({
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${last}/${content.length}` },
      chunks: stalling ? [slice.subarray(0, 1), slice.subarray(1)] : [slice],
      stallAfter: stalling ? 1 : undefined,
      signal,
      ...slow,
    })
  }
  return { fetch, requests }
}

/**
 * 逐条指定应答的脚本。请求到来时取出下一条；脚本用完之后再来的请求以 `TypeError` 拒绝。
 *
 * @param {FetchStep[]} steps
 * @param {FakeClock} [clock] 给了就记下发出请求时的假时间
 * @returns {{ fetch: FetchLike, requests: FakeRequest[] }}
 */
export function createScriptedFetch(steps, clock) {
  /** @type {FakeRequest[]} */
  const requests = []
  /** @type {FetchLike} */
  const fetch = async (input, init) => {
    const request = record(input, init, requests, clock)
    const step = steps.shift()
    if (step === undefined) {
      throw new TypeError(
        `fake fetch: no scripted response left for request #${request.index}`,
      )
    }
    if (typeof step === 'function') return step(request)
    if (step instanceof Error) throw step
    return step
  }
  return { fetch, requests }
}
