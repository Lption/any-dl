import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeClock } from './helpers/fake-clock.js'
import {
  contentOf,
  createFakeServer,
  createScriptedFetch,
  respond,
} from './helpers/fake-fetch.js'
import {
  driveToError,
  driveToValue,
  expectDownloadError,
  probeResponse,
  track,
} from './helpers/expect.js'
import { CONSTANTS } from '../src/defaults.js'
import {
  downloadChunk,
  ignore,
  isRetryableStatus,
  parseContentRange,
  readBodyLimited,
  requestOnce,
} from '../src/worker/chunk.js'

/** @typedef {import('../src/worker/chunk.js').ChunkRequestOptions} ChunkRequestOptions */
/** @typedef {ReturnType<typeof createFakeClock>} Clock */
/** @typedef {import('./helpers/fake-fetch.js').FakeServerOptions} FakeServerOptions */
/** @typedef {import('./helpers/fake-fetch.js').FetchLike} FetchLike */

const URL_ = 'https://example.com/file.bin'

/**
 * 一份随时可用的入参：记录下来的每次等待，加上各分支都用得上的默认值。
 *
 * @param {FetchLike} fetchImpl
 * @param {Clock} clock
 * @param {Partial<ChunkRequestOptions>} [overrides]
 */
function optionsFor(fetchImpl, clock, overrides = {}) {
  /** @type {number[]} */
  const sleeps = []
  /** @type {ChunkRequestOptions} */
  const options = {
    url: URL_,
    headers: { Authorization: 'Bearer demo' },
    credentials: 'include',
    range: { start: 0, end: 9 },
    fileSize: 100,
    signal: new AbortController().signal,
    maxRetries: 3,
    retryDelayMs: 1000,
    idleTimeoutMs: 30000,
    onBytes: undefined,
    fetchImpl,
    sleep: (ms, signal) => {
      sleeps.push(ms)
      return clock.sleep(ms, signal)
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  }
  return { sleeps, options }
}

/**
 * `optionsFor()`，自带一个假时钟。
 *
 * @param {FetchLike} fetchImpl
 * @param {Partial<ChunkRequestOptions>} [overrides]
 */
function setup(fetchImpl, overrides) {
  const clock = createFakeClock()
  return { clock, ...optionsFor(fetchImpl, clock, overrides) }
}

/**
 * 起一台切片服务器，并与它共用同一个假时钟（请求日志里因此带有假时间）。
 *
 * @param {Uint8Array} content
 * @param {FakeServerOptions} [serverOptions] 测试可以中途修改
 * @param {Partial<ChunkRequestOptions>} [overrides]
 */
function serve(content, serverOptions = {}, overrides = {}) {
  const clock = createFakeClock()
  const server = createFakeServer(content, { ...serverOptions, clock })
  return { clock, server, ...optionsFor(server.fetch, clock, overrides) }
}

/**
 * 一个 206 响应：`Content-Range` 头照给，响应体取确定性内容的前 `bodyLength` 个字节。
 *
 * @param {string} contentRange
 * @param {number} bodyLength
 */
const partial = (contentRange, bodyLength) =>
  respond({
    status: 206,
    headers: { 'Content-Range': contentRange },
    chunks: [contentOf(bodyLength)],
  })

/** @param {import('./helpers/fake-fetch.js').FakeRequest[]} requests */
const requestTimes = (requests) => requests.map((request) => request.at)

describe('ignore', () => {
  // TC-053
  it('swallows whatever the promise does, leaving no unhandled rejection behind', async () => {
    assert.equal(
      await ignore(Promise.reject(new Error('already errored'))),
      undefined,
    )
    await ignore(undefined)
    await ignore('not a promise')
    await ignore(Promise.resolve('fine'))
    // 给 unhandledrejection 一个触发的机会：有的话 node:test 会判本文件失败
    await new Promise((resolve) => setImmediate(resolve))
  })
})

describe('parseContentRange', () => {
  it('parses the forms a server may send', () => {
    assert.deepEqual(parseContentRange('bytes 0-9/100'), {
      start: 0,
      end: 9,
      total: 100,
    })
    assert.deepEqual(parseContentRange('bytes 10-19/*'), {
      start: 10,
      end: 19,
      total: null,
    })
    assert.deepEqual(parseContentRange('bytes */100'), {
      start: null,
      end: null,
      total: 100,
    })
    assert.deepEqual(parseContentRange('bytes */*'), {
      start: null,
      end: null,
      total: null,
    })
  })

  it('tolerates surrounding whitespace and an upper-case unit', () => {
    assert.deepEqual(parseContentRange('  BYTES\t100-199 / 1000  '), {
      start: 100,
      end: 199,
      total: 1000,
    })
  })

  it('returns null for anything it cannot make sense of', () => {
    const unusable = [
      null,
      undefined,
      100,
      '',
      'bytes',
      'bytes 0-9',
      'bytes 0-/100',
      'bytes -9/100',
      'items 0-9/100',
      'bytes 0-9/x',
      'bytes 0-9/100 extra',
      'bytes 99999999999999999999-100000000000000000000/100',
    ]
    for (const value of unusable) {
      assert.equal(
        parseContentRange(/** @type {any} */ (value)),
        null,
        String(value),
      )
    }
  })
})

describe('isRetryableStatus', () => {
  it('retries 408, 425, 429 and the 5xx range, nothing else', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 599]) {
      assert.equal(isRetryableStatus(status), true, String(status))
    }
    for (const status of [200, 204, 206, 301, 400, 401, 403, 404, 416, 499]) {
      assert.equal(isRetryableStatus(status), false, String(status))
    }
  })
})

describe('readBodyLimited', () => {
  // TC-048
  it('returns the body as one Blob and reports every chunk as it arrives', async () => {
    const response = respond({
      chunks: [Uint8Array.of(1, 2), 'ab', Uint8Array.of(9)],
    })
    /** @type {number[]} */
    const sizes = []

    const blob = await readBodyLimited(response, 5, (size) => sizes.push(size))

    assert.equal(blob.size, 5)
    assert.deepEqual(
      new Uint8Array(await blob.arrayBuffer()),
      Uint8Array.of(1, 2, 97, 98, 9),
    )
    assert.deepEqual(sizes, [2, 2, 1])
  })

  it('cancels the reader and throws ERR_BAD_RESPONSE as soon as the body exceeds maxBytes', async () => {
    const response = respond({
      chunks: [Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5), Uint8Array.of(6)],
    })
    const counts = probeResponse(response)
    /** @type {number[]} */
    const sizes = []

    const error = await expectDownloadError(
      readBodyLimited(response, 4, (size) => sizes.push(size)),
      'ERR_BAD_RESPONSE',
    )

    assert.match(error.message, /longer than the 4 bytes/)
    assert.equal(counts.cancel(), 1)
    // 超出的那一块不算到达
    assert.deepEqual(sizes, [2])
  })

  it('stops on the first chunk when even that is too long', async () => {
    const response = respond({
      chunks: [Uint8Array.of(1, 2, 3)],
    })
    const counts = probeResponse(response)
    await expectDownloadError(readBodyLimited(response, 2), 'ERR_BAD_RESPONSE')
    assert.equal(counts.cancel(), 1)
  })

  it('returns an empty Blob for an empty body and for a response without one', async () => {
    assert.equal((await readBodyLimited(respond({ chunks: [] }), 10)).size, 0)
    assert.equal(
      (await readBodyLimited(new Response(null, { status: 200 }), 10)).size,
      0,
    )
  })

  it('lets a read error propagate untouched', async () => {
    const failure = new Error('connection reset while reading')
    const response = respond({
      chunks: [Uint8Array.of(1, 2)],
      failWith: failure,
    })

    const reason = await readBodyLimited(response, 10).then(
      () => null,
      (error) => error,
    )

    assert.equal(reason, failure)
  })

  // TC-053：流已经出错时 reader.cancel() 返回 rejected promise
  it('leaves no unhandled rejection when reader.cancel() rejects on an errored stream', async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3))
          controller.enqueue(Uint8Array.of(4))
        },
        cancel() {
          throw new Error('the stream is already errored')
        },
      }),
      { status: 200 },
    )
    await expectDownloadError(readBodyLimited(response, 3), 'ERR_BAD_RESPONSE')
    await new Promise((resolve) => setImmediate(resolve))
  })
})

describe('requestOnce', () => {
  // TC-033
  it('sends the caller headers plus a Range of its own, overriding theirs, and passes credentials through', async () => {
    const server = createFakeServer(contentOf(100))
    const { options } = setup(server.fetch, {
      headers: { Authorization: 'Bearer demo', Range: 'bytes=50-' },
      credentials: 'include',
      range: { start: 30, end: 39 },
    })

    const chunk = await requestOnce(options)

    assert.equal(server.requests.length, 1)
    const [request] = server.requests
    assert.equal(request.url, URL_)
    assert.deepEqual(request.headers, {
      Authorization: 'Bearer demo',
      Range: 'bytes=30-39',
    })
    assert.equal(request.credentials, 'include')
    assert.equal(request.signal.aborted, false)
    assert.deepEqual([chunk.start, chunk.end], [30, 39])
  })

  it('passes credentials through even when the caller gave none', async () => {
    const server = createFakeServer(contentOf(100))
    const { options } = setup(server.fetch, { credentials: undefined })
    await requestOnce(options)
    assert.equal(server.requests[0].credentials, undefined)
  })

  // TC-034
  it('accepts a 206 whose Content-Range matches the request and the known size', async () => {
    const content = contentOf(100)
    const server = createFakeServer(content)

    const chunk = await requestOnce(
      setup(server.fetch, { range: { start: 60, end: 79 } }).options,
    )

    assert.deepEqual(
      { start: chunk.start, end: chunk.end, total: chunk.total },
      { start: 60, end: 79, total: 100 },
    )
    assert.equal(chunk.blob.size, 20)
    assert.deepEqual(
      new Uint8Array(await chunk.blob.arrayBuffer()),
      content.subarray(60, 80),
    )
  })

  it('accepts the probe response for an unknown size and reports the total it announced', async () => {
    const server = createFakeServer(contentOf(100))
    const chunk = await requestOnce(
      setup(server.fetch, { fileSize: null, range: { start: 0, end: 49 } })
        .options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 49, 100])
  })

  it('accepts the last chunk of a file even when the range reached past its end', async () => {
    // 请求 [90, 149]，文件只有 100 字节：服务器把范围裁到最后一个字节
    const server = createFakeServer(contentOf(100))
    const chunk = await requestOnce(
      setup(server.fetch, { range: { start: 90, end: 149 } }).options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [90, 99, 100])
  })

  // TC-036：服务器截短了这次响应
  it('accepts a response the server cut short and returns the range actually delivered', async () => {
    const server = createFakeServer(contentOf(100), { maxRange: 10 })
    const chunk = await requestOnce(
      setup(server.fetch, { range: { start: 0, end: 49 } }).options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 9, 100])
    assert.equal(chunk.blob.size, 10)
  })

  // TC-035
  it('cancels the body and throws ERR_SIZE_MISMATCH when the total differs from the known size', async () => {
    const response = partial('bytes 0-9/101', 10)
    const counts = probeResponse(response)
    const { options } = setup(createScriptedFetch([response]).fetch)

    const error = await expectDownloadError(
      requestOnce(options),
      'ERR_SIZE_MISMATCH',
    )

    assert.equal(error.expectedSize, 100)
    assert.equal(error.actualSize, 101)
    assert.equal(counts.cancel(), 1)
    assert.equal(counts.getReader(), 0)
  })

  it('takes the total from the response while probing, so no size mismatch can arise there', async () => {
    const response = partial('bytes 0-9/101', 10)
    const { options } = setup(createScriptedFetch([response]).fetch, {
      fileSize: null,
    })
    const chunk = await requestOnce(options)
    assert.equal(chunk.total, 101)
  })

  // TC-037
  it('cancels the body and throws ERR_BAD_RESPONSE when Content-Range contradicts the request', async () => {
    /** @type {[string, number][]} */
    const cases = [
      ['bytes 10-19/100', 10], // 起点与请求不符
      ['bytes 9-5/100', 5], // end 小于 start
      ['bytes 0-19/100', 20], // 超出请求的范围
      ['bytes 0-100/100', 100], // 伸到总长度之外
      ['bytes */100', 10], // 没有范围
      ['bytes=0-9/100', 10], // 格式不对
      ['nonsense', 0],
    ]
    for (const [header, bodyLength] of cases) {
      const response = partial(header, bodyLength)
      const counts = probeResponse(response)
      const { options } = setup(createScriptedFetch([response]).fetch)

      const error = await expectDownloadError(
        requestOnce(options),
        'ERR_BAD_RESPONSE',
      )

      assert.match(error.message, /Content-Range/, header)
      assert.equal(counts.cancel(), 1, header)
      assert.equal(counts.getReader(), 0, header)
    }
  })

  // TC-038
  it('accepts "bytes a-b/*" when the size is known, taking total from it and still checking the length', async () => {
    const good = partial('bytes 0-9/*', 10)
    const chunk = await requestOnce(
      setup(createScriptedFetch([good]).fetch).options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 9, 100])

    const short = partial('bytes 0-9/*', 4)
    const error = await expectDownloadError(
      requestOnce(setup(createScriptedFetch([short]).fetch).options),
      'ERR_CHUNK_FAILED',
    )
    assert.match(error.message, /shorter/)
  })

  it('throws ERR_SIZE_UNKNOWN for "bytes a-b/*" when the size is unknown', async () => {
    const response = partial('bytes 0-9/*', 10)
    const counts = probeResponse(response)
    const error = await expectDownloadError(
      requestOnce(
        setup(createScriptedFetch([response]).fetch, { fileSize: null })
          .options,
      ),
      'ERR_SIZE_UNKNOWN',
    )
    assert.equal(counts.cancel(), 1)
    assert.match(error.message, /\*/)
  })

  // TC-039
  it('accepts a 206 without Content-Range when the size is known, assuming the requested range', async () => {
    const exact = respond({ status: 206, chunks: [contentOf(10)] })
    const chunk = await requestOnce(
      setup(createScriptedFetch([exact]).fetch).options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 9, 100])
  })

  it('still checks the length of a 206 without Content-Range', async () => {
    const short = respond({ status: 206, chunks: [contentOf(4)] })
    const error = await expectDownloadError(
      requestOnce(setup(createScriptedFetch([short]).fetch).options),
      'ERR_CHUNK_FAILED',
    )
    assert.match(error.message, /shorter/)

    const long = respond({ status: 206, chunks: [contentOf(11)] })
    const counts = probeResponse(long)
    await expectDownloadError(
      requestOnce(setup(createScriptedFetch([long]).fetch).options),
      'ERR_BAD_RESPONSE',
    )
    assert.equal(counts.cancel(), 1)
  })

  it('throws ERR_SIZE_UNKNOWN, mentioning Access-Control-Expose-Headers, for a 206 without Content-Range of unknown size', async () => {
    const response = respond({ status: 206, chunks: [contentOf(10)] })
    const counts = probeResponse(response)
    const error = await expectDownloadError(
      requestOnce(
        setup(createScriptedFetch([response]).fetch, { fileSize: null })
          .options,
      ),
      'ERR_SIZE_UNKNOWN',
    )
    assert.equal(counts.cancel(), 1)
    assert.match(error.message, /Access-Control-Expose-Headers/)
  })

  // TC-040：原实现把 200 的整个响应体当成一个分片写进文件
  it('cancels the body without reading it and throws ERR_RANGE_NOT_SUPPORTED when a 200 answers a partial request', async () => {
    for (const range of [
      { start: 10, end: 19 }, // 起点不是 0
      { start: 0, end: 49 }, // 没有到文件末尾
    ]) {
      const response = respond({
        status: 200,
        chunks: [contentOf(100)],
      })
      const counts = probeResponse(response)
      const { options } = setup(createScriptedFetch([response]).fetch, {
        range,
      })

      await expectDownloadError(requestOnce(options), 'ERR_RANGE_NOT_SUPPORTED')

      assert.equal(counts.cancel(), 1)
      assert.equal(counts.getReader(), 0)
      assert.equal(counts.blob(), 0)
    }
  })

  // TC-041
  it('accepts a 200 that carries the whole file, whether the size is known or being probed', async () => {
    const content = contentOf(100)
    const known = respond({ status: 200, chunks: [content] })
    const whole = await requestOnce(
      setup(createScriptedFetch([known]).fetch, {
        range: { start: 0, end: 99 },
      }).options,
    )
    assert.deepEqual([whole.start, whole.end, whole.total], [0, 99, 100])
    assert.deepEqual(new Uint8Array(await whole.blob.arrayBuffer()), content)

    // 范围比文件还大（规划时大小还不知道）也算整个文件
    const again = respond({ status: 200, chunks: [content] })
    const roomy = await requestOnce(
      setup(createScriptedFetch([again]).fetch, {
        range: { start: 0, end: 999 },
      }).options,
    )
    assert.deepEqual([roomy.start, roomy.end, roomy.total], [0, 99, 100])

    const probed = respond({ status: 200, chunks: [contentOf(5)] })
    const small = await requestOnce(
      setup(createScriptedFetch([probed]).fetch, {
        fileSize: null,
        range: { start: 0, end: 149 },
      }).options,
    )
    assert.deepEqual([small.start, small.end, small.total], [0, 4, 5])

    const empty = respond({ status: 200, chunks: [] })
    const none = await requestOnce(
      setup(createScriptedFetch([empty]).fetch, {
        fileSize: null,
        range: { start: 0, end: 149 },
      }).options,
    )
    assert.deepEqual([none.start, none.end, none.total], [0, -1, 0])
    assert.equal(none.blob.size, 0)
  })

  it('treats a shorter body as a retryable failure when a 200 should carry a known whole file', async () => {
    const short = respond({ status: 200, chunks: [contentOf(60)] })
    const error = await expectDownloadError(
      requestOnce(
        setup(createScriptedFetch([short]).fetch, {
          range: { start: 0, end: 99 },
        }).options,
      ),
      'ERR_CHUNK_FAILED',
    )
    assert.match(error.message, /shorter than the known file size/)
  })

  // TC-042
  it('reads at most one chunk of a 200 while probing and reports ERR_RANGE_NOT_SUPPORTED beyond that', async () => {
    const response = respond({ status: 200, chunks: [contentOf(150)] })
    const counts = probeResponse(response)
    const error = await expectDownloadError(
      requestOnce(
        setup(createScriptedFetch([response]).fetch, {
          fileSize: null,
          range: { start: 0, end: 99 },
        }).options,
      ),
      'ERR_RANGE_NOT_SUPPORTED',
    )
    assert.equal(counts.cancel(), 1)
    assert.match(error.message, /longer than one chunk/)
  })

  it('accepts a 200 that fits in one chunk while probing, body empty included', async () => {
    for (const length of [100, 60, 0]) {
      const response = respond({ status: 200, chunks: [contentOf(length)] })
      const chunk = await requestOnce(
        setup(createScriptedFetch([response]).fetch, {
          fileSize: null,
          range: { start: 0, end: 99 },
        }).options,
      )
      assert.deepEqual(
        [chunk.start, chunk.end, chunk.total],
        [0, length - 1, length],
      )
    }
  })

  // TC-043
  it('turns a 416 that reports a total of 0 into an empty chunk while probing', async () => {
    const server = createFakeServer(new Uint8Array(0))
    const chunk = await requestOnce(
      setup(server.fetch, { fileSize: null, range: { start: 0, end: 49 } })
        .options,
    )
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, -1, 0])
    assert.equal(chunk.blob.size, 0)
  })

  it('throws ERR_BAD_RESPONSE for any other 416', async () => {
    const scriptedCases = [
      // 探测时 416 报告的总长度不是 0
      respond({
        status: 416,
        headers: { 'Content-Range': 'bytes */100' },
      }),
      // 416 没有 Content-Range
      respond({ status: 416 }),
    ]
    for (const response of scriptedCases) {
      const counts = probeResponse(response)
      const { options } = setup(createScriptedFetch([response]).fetch, {
        fileSize: null,
      })
      await expectDownloadError(requestOnce(options), 'ERR_BAD_RESPONSE')
      assert.equal(counts.cancel(), 1)
    }

    // 大小已知时请求越界的范围
    const server = createFakeServer(contentOf(100))
    await expectDownloadError(
      requestOnce(
        setup(server.fetch, { range: { start: 100, end: 109 } }).options,
      ),
      'ERR_BAD_RESPONSE',
    )
  })

  // TC-044
  it('cancels the body and throws ERR_HTTP with the status for every other status code', async () => {
    for (const status of [301, 400, 403, 404, 418, 500]) {
      const response = respond({
        status,
        chunks: [contentOf(3)],
      })
      const counts = probeResponse(response)
      const { options } = setup(createScriptedFetch([response]).fetch)

      const error = await expectDownloadError(requestOnce(options), 'ERR_HTTP')

      assert.equal(error.httpStatus, status)
      assert.equal(counts.cancel(), 1)
      assert.equal(counts.getReader(), 0)
    }
  })

  it('reports every chunk of the body through onBytes', async () => {
    const response = respond({
      status: 206,
      headers: { 'Content-Range': 'bytes 0-4/100' },
      chunks: ['ab', 'cde'],
    })
    /** @type {number[]} */
    const sizes = []
    const { options } = setup(createScriptedFetch([response]).fetch, {
      onBytes: (size) => sizes.push(size),
    })
    await requestOnce(options)
    assert.deepEqual(sizes, [2, 3])
  })

  // TC-053：body.cancel() 返回 rejected promise 的响应走完取消路径
  it('leaves no unhandled rejection when discarding a body whose cancel() rejects', async () => {
    const response = respond({ status: 200, chunks: [contentOf(100)] })
    const body = response.body
    if (!body) throw new Error('expected a response with a body')
    body.cancel = () =>
      Promise.reject(new Error('the stream is already errored'))
    const { options } = setup(createScriptedFetch([response]).fetch, {
      range: { start: 5, end: 9 },
    })

    await expectDownloadError(requestOnce(options), 'ERR_RANGE_NOT_SUPPORTED')
    await new Promise((resolve) => setImmediate(resolve))
  })
})

describe('downloadChunk', () => {
  it('returns the chunk after a single successful attempt, without sleeping', async () => {
    const server = createFakeServer(contentOf(100))
    const { options, sleeps, clock } = setup(server.fetch)
    const chunk = await downloadChunk(options)
    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 9, 100])
    assert.equal(server.requests.length, 1)
    assert.deepEqual(sleeps, [])
    assert.equal(clock.timerCount, 0)
  })

  // TC-045
  it('retries a 206 whose body is shorter than announced, then gives up with ERR_CHUNK_FAILED', async () => {
    const scripted = createScriptedFetch([
      partial('bytes 0-9/100', 4),
      partial('bytes 0-9/100', 4),
      partial('bytes 0-9/100', 4),
      partial('bytes 0-9/100', 4),
      partial('bytes 0-9/100', 4),
    ])
    const { options, clock, sleeps } = setup(scripted.fetch)

    const error = await driveToError(
      clock,
      downloadChunk(options),
      'ERR_CHUNK_FAILED',
    )

    assert.equal(scripted.requests.length, 4)
    assert.deepEqual(sleeps, [1000, 2000, 4000])
    assert.equal('httpStatus' in error, false)
    assert.match(error.message, /failed 4 times; last failure: .*shorter/)
  })

  // TC-046
  it('retries the retryable statuses and ends with ERR_CHUNK_FAILED that carries the status', async () => {
    for (const status of [408, 425, 429, 500, 502, 503, 599]) {
      const { options, server, sleeps, clock } = serve(contentOf(100), {
        failStarts: [0],
        failStatus: status,
      })

      const error = await driveToError(
        clock,
        downloadChunk(options),
        'ERR_CHUNK_FAILED',
      )

      assert.equal(server.requests.length, 4, String(status))
      assert.deepEqual(sleeps, [1000, 2000, 4000], String(status))
      assert.equal(error.httpStatus, status)
    }
  })

  it('does not retry a non-retryable status and rethrows ERR_HTTP as is', async () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      const { options, server, sleeps, clock } = serve(contentOf(100), {
        failStarts: [0],
        failStatus: status,
      })

      const error = await expectDownloadError(
        downloadChunk(options),
        'ERR_HTTP',
      )

      assert.equal(error.httpStatus, status)
      assert.equal(server.requests.length, 1, String(status))
      assert.deepEqual(sleeps, [], String(status))
      assert.equal(clock.timerCount, 0)
    }
  })

  it('does not retry the other fatal responses either', async () => {
    /** @type {[Response, Partial<ChunkRequestOptions>, string][]} */
    const fatal = [
      // 探测时 200 的响应体超过一个分片
      [
        respond({ status: 200, chunks: [contentOf(100)] }),
        { fileSize: null },
        'ERR_RANGE_NOT_SUPPORTED',
      ],
      // 探测时 206 没有 Content-Range
      [
        respond({ status: 206, chunks: [contentOf(10)] }),
        { fileSize: null },
        'ERR_SIZE_UNKNOWN',
      ],
      // 已知大小与报告的总长度不一致
      [partial('bytes 0-9/101', 10), {}, 'ERR_SIZE_MISMATCH'],
      // 范围与请求不符
      [partial('bytes 5-9/100', 5), {}, 'ERR_BAD_RESPONSE'],
    ]
    for (const [response, overrides, code] of fatal) {
      const scripted = createScriptedFetch([response])
      const { options, sleeps } = setup(scripted.fetch, overrides)

      await expectDownloadError(downloadChunk(options), code)

      assert.equal(scripted.requests.length, 1, code)
      assert.deepEqual(sleeps, [], code)
    }
  })

  // TC-047
  it('tries maxRetries more times with backoff of 1 s, 2 s and 4 s between the attempts', async () => {
    const { options, server, sleeps, clock } = serve(contentOf(100), {
      failEvery: 1,
    })

    const error = await driveToError(
      clock,
      downloadChunk(options),
      'ERR_CHUNK_FAILED',
    )

    assert.equal(server.requests.length, 4)
    assert.deepEqual(requestTimes(server.requests), [0, 1000, 3000, 7000])
    assert.deepEqual(sleeps, [1000, 2000, 4000])
    assert.equal('httpStatus' in error, false)
    assert.match(error.message, /failed 4 times; last failure: fetch failed/)
  })

  it('caps each backoff at 30 s', async () => {
    const { options, server, clock } = serve(
      contentOf(100),
      { failEvery: 1 },
      { retryDelayMs: 20000, maxRetries: 4 },
    )

    await driveToError(clock, downloadChunk(options), 'ERR_CHUNK_FAILED')

    assert.equal(CONSTANTS.RETRY_BACKOFF_CAP_MS, 30000)
    assert.deepEqual(
      requestTimes(server.requests),
      [0, 20000, 50000, 80000, 110000],
    )
  })

  it('gives up after the very first failure when maxRetries is 0', async () => {
    const { options, server, sleeps } = serve(
      contentOf(100),
      { failEvery: 1 },
      { maxRetries: 0 },
    )
    const error = await expectDownloadError(
      downloadChunk(options),
      'ERR_CHUNK_FAILED',
    )
    assert.equal(server.requests.length, 1)
    assert.deepEqual(sleeps, [])
    assert.match(error.message, /failed 1 times/)
  })

  it('recovers as soon as an attempt succeeds', async () => {
    const content = contentOf(100)
    const scripted = createScriptedFetch([
      respond({ status: 503 }),
      partial('bytes 0-9/100', 10),
    ])
    const { options, clock, sleeps } = setup(scripted.fetch)

    const chunk = await driveToValue(clock, downloadChunk(options))

    assert.deepEqual([chunk.start, chunk.end, chunk.total], [0, 9, 100])
    assert.deepEqual(
      new Uint8Array(await chunk.blob.arrayBuffer()),
      content.subarray(0, 10),
    )
    assert.equal(scripted.requests.length, 2)
    assert.deepEqual(sleeps, [1000])
  })

  it('retries when the connection drops while the body is being read', async () => {
    const scripted = createScriptedFetch([
      respond({
        status: 206,
        headers: { 'Content-Range': 'bytes 0-9/100' },
        chunks: [contentOf(4)],
        failWith: new TypeError('fetch failed: connection reset'),
      }),
      partial('bytes 0-9/100', 10),
    ])
    const { options, clock, sleeps } = setup(scripted.fetch)

    const chunk = await driveToValue(clock, downloadChunk(options))

    assert.equal(chunk.blob.size, 10)
    assert.equal(scripted.requests.length, 2)
    assert.deepEqual(sleeps, [1000])
  })

  // TC-049
  it('abandons a request whose headers do not arrive within idleTimeoutMs, then retries', async () => {
    const clock = createFakeClock()
    /** @type {FakeServerOptions} */
    const serverOptions = { stall: 'headers', clock }
    const server = createFakeServer(contentOf(100), serverOptions)
    const { options, sleeps } = optionsFor(server.fetch, clock, {
      idleTimeoutMs: 5000,
    })
    const outcome = track(downloadChunk(options))
    await clock.flush()
    assert.equal(server.requests.length, 1)

    await clock.advance(4999)
    assert.equal(outcome.settled, false)
    assert.equal(server.requests[0].signal.aborted, false)

    await clock.advance(1)
    // 到点即中止这条挂起的请求；空闲超时是一次可重试的失败，所以先退避
    assert.equal(server.requests[0].signal.aborted, true)
    assert.equal(outcome.settled, false)
    serverOptions.stall = undefined

    await clock.advance(1000)
    assert.equal(outcome.settled, true)
    assert.equal(outcome.reason, undefined)
    assert.equal(server.requests.length, 2)
    assert.deepEqual(sleeps, [1000])
    assert.equal(clock.timerCount, 0)
  })

  it('ends with ERR_CHUNK_FAILED naming the idle timeout when every attempt times out', async () => {
    const { options, server, clock } = serve(
      contentOf(100),
      { stall: 'headers' },
      { idleTimeoutMs: 5000 },
    )

    const error = await driveToError(
      clock,
      downloadChunk(options),
      'ERR_CHUNK_FAILED',
    )

    assert.equal(server.requests.length, 4)
    assert.equal('httpStatus' in error, false)
    assert.match(
      error.message,
      /No data arrived for 5000 ms while waiting for the response headers/,
    )
  })

  // TC-050
  it('abandons a body that stops arriving after the headers, then retries', async () => {
    const clock = createFakeClock()
    /** @type {FakeServerOptions} */
    const serverOptions = { stall: 'body', clock }
    const server = createFakeServer(contentOf(100), serverOptions)
    /** @type {number[]} */
    const sizes = []
    const { options, sleeps } = optionsFor(server.fetch, clock, {
      idleTimeoutMs: 5000,
      range: { start: 0, end: 9 },
      onBytes: (size) => sizes.push(size),
    })
    const outcome = track(downloadChunk(options))
    await clock.flush()
    assert.equal(server.requests.length, 1)
    assert.deepEqual(sizes, [1])

    await clock.advance(4999)
    assert.equal(outcome.settled, false)
    assert.equal(server.requests[0].signal.aborted, false)

    await clock.advance(1)
    assert.equal(server.requests[0].signal.aborted, true)
    assert.deepEqual(sizes, [1])
    serverOptions.stall = undefined

    await clock.advance(1000)
    assert.equal(outcome.settled, true)
    assert.equal(outcome.reason, undefined)
    assert.deepEqual(sizes, [1, 10])
    assert.equal(server.requests.length, 2)
    assert.deepEqual(sleeps, [1000])
  })

  // TC-051
  it('does not time out a slow body as long as bytes keep arriving', async () => {
    const clock = createFakeClock()
    const server = createFakeServer(contentOf(20), {
      drip: { bytes: 1, everyMs: 10000 },
      clock,
    })
    const { options, sleeps } = optionsFor(server.fetch, clock, {
      fileSize: 20,
      idleTimeoutMs: 30000,
      range: { start: 0, end: 19 },
    })

    const chunk = await driveToValue(clock, downloadChunk(options), 10000, 40)

    assert.equal(chunk.blob.size, 20)
    // 全程 200 秒，远超 30 秒的空闲上限，却从没有连续 30 秒没有字节到达
    assert.ok(clock.now() > 6 * 30000)
    assert.equal(server.requests.length, 1)
    assert.deepEqual(sleeps, [])
  })

  // TC-052
  it('rethrows the abort reason as is and never retries once the caller aborts', async () => {
    for (const reason of ['pause', 'cancel']) {
      const controller = new AbortController()
      const { options, server, sleeps, clock } = serve(
        contentOf(100),
        { stall: 'headers' },
        { signal: controller.signal },
      )
      const outcome = track(downloadChunk(options))
      await clock.flush()
      assert.equal(server.requests.length, 1, reason)

      controller.abort(reason)
      await clock.flush()

      assert.equal(outcome.settled, true, reason)
      assert.equal(outcome.reason, reason)
      await clock.advance(60000)
      assert.equal(server.requests.length, 1, reason)
      assert.deepEqual(sleeps, [], reason)
      assert.equal(clock.timerCount, 0)
    }
  })

  it('does not even send a request when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort('pause')
    const server = createFakeServer(contentOf(100))
    const { options } = setup(server.fetch, { signal: controller.signal })

    const reason = await downloadChunk(options).then(
      () => null,
      (error) => error,
    )

    assert.equal(reason, 'pause')
    assert.equal(server.requests.length, 0)
  })

  it('stops waiting in the backoff and rethrows the abort reason', async () => {
    const scripted = createScriptedFetch([
      respond({ status: 500 }),
      partial('bytes 0-9/100', 10),
    ])
    const controller = new AbortController()
    const { options, clock, sleeps } = setup(scripted.fetch, {
      signal: controller.signal,
    })
    const outcome = track(downloadChunk(options))
    await clock.flush()
    assert.equal(scripted.requests.length, 1)
    assert.deepEqual(sleeps, [1000])

    controller.abort('cancel')
    await clock.flush()

    assert.equal(outcome.settled, true)
    assert.equal(outcome.reason, 'cancel')
    await clock.advance(60000)
    assert.equal(scripted.requests.length, 1)
    assert.equal(clock.timerCount, 0)
  })

  it('clears the idle timer however an attempt ends', async () => {
    const succeed = setup(createFakeServer(contentOf(100)).fetch)
    await downloadChunk(succeed.options)
    assert.equal(succeed.clock.timerCount, 0)

    const refuse = serve(contentOf(100), { failStarts: [0], failStatus: 404 })
    await expectDownloadError(downloadChunk(refuse.options), 'ERR_HTTP')
    assert.equal(refuse.clock.timerCount, 0)

    const stall = serve(contentOf(100), { stall: 'body' })
    await driveToError(
      stall.clock,
      downloadChunk(stall.options),
      'ERR_CHUNK_FAILED',
    )
    assert.equal(stall.clock.timerCount, 0)
  })
})
