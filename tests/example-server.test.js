import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { get } from 'node:http'
import { resolve } from 'node:path'
import { readFile, rm, symlink } from 'node:fs/promises'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BLOCK_SIZE,
  DEMO_FILES,
  PIECE_SIZE,
  contentPieces,
  contentSlice,
  demoFileNamed,
  sha256Of,
} from '../examples/vanilla/demo-content.mjs'
import { createDemoServer } from '../examples/vanilla/server.mjs'

/** @typedef {import('../examples/vanilla/server.mjs').DemoServer} DemoServer */

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
/** 示例页自己的目录：静态文件的两个根目录之一 */
const EXAMPLE_DIR = fileURLToPath(
  new URL('../examples/vanilla/', import.meta.url),
)
const MiB = 1024 * 1024
/** 库的缺省分片大小：`failRange` 的序号按它算 */
const CHUNK = 50 * MiB
/** 示例页发给演示服务器的请求头；服务器只看它有没有 */
const AUTH = { Authorization: 'Bearer demo-token' }

/**
 * 按名字取演示文件。名字写错时直接抛错：那是测试自己的问题，不是断言。
 *
 * @param {string} name
 * @returns {import('../examples/vanilla/demo-content.mjs').DemoFile}
 */
function known(name) {
  const file = demoFileNamed(name)
  if (!file) throw new Error(`Unknown demo file: ${name}`)
  return file
}

/**
 * 正在监听的服务器的地址。
 *
 * @param {DemoServer} server
 * @returns {import('node:net').AddressInfo}
 */
function liveAddress(server) {
  const address = server.server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('The demo server is not listening on a TCP port')
  }
  return address
}

/**
 * @param {Buffer} bytes
 * @returns {string}
 */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `promise` 在 `ms` 毫秒内不落定，就以 `message` 失败。落定之后把定时器撤掉：不拖住测试进程。
 *
 * @template T
 * @param {number} ms
 * @param {Promise<T>} promise
 * @param {string} message
 * @returns {Promise<T>}
 */
async function within(ms, promise, message) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 发一个 GET 并读完响应体。
 *
 * @param {string} base 形如 `http://127.0.0.1:5173`
 * @param {string} path 以 `/` 开头
 * @param {{ headers?: Record<string, string> }} [init]
 * @returns {Promise<{ status: number, headers: Headers, bytes: Buffer, ms: number }>}
 */
async function getBytes(base, path, init = {}) {
  const began = performance.now()
  const response = await fetch(new URL(path, base), { headers: init.headers })
  const bytes = Buffer.from(await response.arrayBuffer())
  return {
    status: response.status,
    headers: response.headers,
    bytes,
    ms: performance.now() - began,
  }
}

/**
 * 发一个 GET，读到响应头为止：响应体不等、不读（全量响应可能有几个 GiB）。
 *
 * @param {string} base
 * @param {string} path
 * @param {{ headers?: Record<string, string> }} [init]
 * @returns {Promise<{ status: number, headers: Headers }>}
 */
async function peek(base, path, init = {}) {
  const response = await fetch(new URL(path, base), { headers: init.headers })
  await response.body?.cancel()
  return { status: response.status, headers: response.headers }
}

/**
 * 发一个 GET，把响应体当成 JSON。
 *
 * @param {string} base
 * @param {string} path
 * @param {{ headers?: Record<string, string> }} [init]
 * @returns {Promise<{ status: number, headers: Headers, body: any }>}
 */
async function getJson(base, path, init = {}) {
  const { status, headers, bytes } = await getBytes(base, path, init)
  return { status, headers, body: JSON.parse(bytes.toString('utf8')) }
}

/**
 * 按原样发送请求路径。`fetch` 会先规范化地址（`..` 被折掉、非法编码直接报错），
 * 路径穿越与非法编码只能用 `http` 直接发。
 *
 * @param {number} port
 * @param {string} path
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, bytes: Buffer }>}
 */
function getRawPath(port, path) {
  return new Promise((resolve, reject) => {
    const request = get(
      { host: '127.0.0.1', port, path },
      /** @param {import('node:http').IncomingMessage} response */
      (response) => {
        /** @type {Buffer[]} */
        const chunks = []
        response.on('data', (/** @type {Buffer} */ chunk) => chunks.push(chunk))
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            bytes: Buffer.concat(chunks),
          })
        })
        response.on('error', reject)
      },
    )
    request.on('error', reject)
  })
}

/**
 * 起一个自己的演示服务器（计数器等状态不与别的用例共用），返回它的根地址与日志。
 *
 * @returns {Promise<{ base: string, port: number, lines: string[], close: () => Promise<void> }>}
 */
async function startOwn() {
  /** @type {string[]} */
  const lines = []
  const own = createDemoServer({ port: 0, log: (line) => lines.push(line) })
  await own.listen()
  const { port } = liveAddress(own)
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    lines,
    close: () => own.close(),
  }
}

describe('demo content', () => {
  const ten = known('demo-10MiB.bin')

  test('lists the five demo files with a name, a size and a sha-256 constant', () => {
    assert.deepEqual(
      DEMO_FILES.map((file) => [file.name, file.size]),
      [
        ['demo-10MiB.bin', 10 * MiB],
        ['demo-200MiB.bin', 200 * MiB],
        ['demo-1200MiB.bin', 1200 * MiB],
        ['demo-3072MiB.bin', 3072 * MiB],
        ['demo-0MiB.bin', 0],
      ],
    )
    for (const file of DEMO_FILES) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/, file.name)
      assert.equal(Object.isFrozen(file), true, `${file.name} is frozen`)
    }
    assert.equal(Object.isFrozen(DEMO_FILES), true)
    assert.equal(demoFileNamed('missing.bin'), undefined)
    assert.equal(demoFileNamed(undefined), undefined)
  })

  test('derives the same content at any offset, and the constants match it', () => {
    // TC-178：常量 sha-256 与现算结果一致
    assert.equal(sha256Of('demo-10MiB.bin'), ten.sha256)
    const empty = known('demo-0MiB.bin')
    // 空内容的 sha-256 是众所周知的那个值
    assert.equal(sha256Of('demo-0MiB.bin'), empty.sha256)
    assert.equal(
      empty.sha256,
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )

    const whole = Buffer.concat([...contentPieces(ten.name, 0, ten.size)])
    assert.equal(sha256(whole), ten.sha256)
    // 任意偏移：文件开头、块内、跨块、跨片、贴着文件末尾
    const offsets = [0, 1234567, BLOCK_SIZE - 5, PIECE_SIZE - 1, ten.size - 100]
    for (const start of offsets) {
      const end = Math.min(ten.size, start + BLOCK_SIZE + 10)
      assert.deepEqual(
        contentSlice(ten.name, start, end),
        whole.subarray(start, end),
        `${start}-${end}`,
      )
    }
    // 分片依次产出，拼起来就是那一段；最后一片是零头
    const from = 777
    const length = 3 * PIECE_SIZE + 123
    const pieces = [...contentPieces(ten.name, from, from + length)]
    assert.deepEqual(
      pieces.map((piece) => piece.length),
      [PIECE_SIZE, PIECE_SIZE, PIECE_SIZE, 123],
    )
    assert.deepEqual(Buffer.concat(pieces), whole.subarray(from, from + length))
  })

  test('rejects unknown files and offsets outside the file', () => {
    assert.throws(() => contentSlice('missing.bin', 0, 1), TypeError)
    assert.throws(() => [...contentPieces('missing.bin', 0, 1)], TypeError)
    assert.throws(() => sha256Of('missing.bin'), TypeError)
    for (const [start, end] of [
      [-1, 1],
      [5, 4],
      [0, ten.size + 1],
      [0.5, 1],
      [Number.NaN, 1],
    ]) {
      assert.throws(
        () => contentSlice(ten.name, start, end),
        RangeError,
        `${start}-${end}`,
      )
      assert.throws(
        () => [...contentPieces(ten.name, start, end)],
        RangeError,
        `${start}-${end}`,
      )
    }
  })

  test('--print-hashes and --check print the computed hash of the named files', () => {
    // TC-178 的命令行：只算点名的小文件，不然要把 4.4 GiB 全算一遍
    const run = (/** @type {string[]} */ args) =>
      execFileSync(
        process.execPath,
        ['examples/vanilla/demo-content.mjs', ...args],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      ).trim()
    const empty = known('demo-0MiB.bin')
    assert.equal(
      run(['--print-hashes', 'demo-10MiB.bin', 'demo-0MiB.bin']),
      `demo-10MiB.bin\t10485760\t${ten.sha256}\ndemo-0MiB.bin\t0\t${empty.sha256}`,
    )
    assert.equal(
      run(['--check', 'demo-10MiB.bin', 'demo-0MiB.bin']),
      `ok      \tdemo-10MiB.bin\t${ten.sha256}\nok      \tdemo-0MiB.bin\t${empty.sha256}`,
    )
    // 参数不对：说明用法，退出码 2
    const fails = (
      /** @type {string[]} */ args,
      /** @type {RegExp} */ pattern,
    ) =>
      assert.throws(
        () => run(args),
        (/** @type {any} */ error) =>
          error.status === 2 && pattern.test(error.stderr),
        args.join(' '),
      )
    fails([], /usage/)
    fails(['--print-hashes', 'missing.bin'], /Unknown demo file/)
    fails(['--check', 'demo-10MiB.bin', 'nope.bin'], /Unknown demo file/)
  })
})

describe('the demo server', () => {
  /** @type {DemoServer} */
  let demo
  /** @type {string} */
  let base
  /** @type {number} */
  let port
  const ten = known('demo-10MiB.bin')
  const big = known('demo-200MiB.bin')

  before(async () => {
    demo = createDemoServer({ port: 0 })
    await demo.listen()
    port = liveAddress(demo).port
    base = `http://127.0.0.1:${port}`
  })

  after(async () => {
    await demo.close()
  })

  test('listens on 127.0.0.1, and only when asked', async () => {
    // TC-184：监听地址是 127.0.0.1，不暴露到局域网
    assert.equal(liveAddress(demo).address, '127.0.0.1')
    assert.ok(port > 0, 'the system picked a port')
    // 工厂本身不监听：被测试导入、调用它都不占端口；没监听时 close 是空操作
    const idle = createDemoServer()
    assert.equal(idle.server.listening, false)
    await idle.close()
    assert.equal(idle.server.listening, false)
    // 重复 listen 不报错，还是同一个服务器
    assert.equal(await demo.listen(), demo.server)
    // 端口已被占用时 listen 以 EADDRINUSE 结束，而不是悄悄换端口或监听别的地址
    const clashing = createDemoServer({ port })
    await assert.rejects(clashing.listen(), { code: 'EADDRINUSE' })
    assert.equal(clashing.server.listening, false)
    for (const bad of [-1, 65536, 1.5, Number.NaN]) {
      assert.throws(() => createDemoServer({ port: bad }), RangeError)
    }
  })

  test('serves GET /api/files with the five demo files', async () => {
    // TC-177
    const { status, headers, body } = await getJson(base, '/api/files')
    assert.equal(status, 200)
    assert.match(headers.get('content-type') ?? '', /^application\/json/)
    assert.equal(body.length, 5)
    assert.deepEqual(
      body.map((/** @type {any} */ file) => [
        file.name,
        file.size,
        file.sha256,
      ]),
      DEMO_FILES.map((file) => [file.name, file.size, file.sha256]),
    )
    for (const file of body) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/, file.name)
    }
  })

  test('answers a Range request with 206, the right headers and the right bytes', async () => {
    // TC-179
    const whole = contentSlice(ten.name, 0, ten.size)
    const last = ten.size - 1
    /** @type {[string, number, number][]} 请求头、期望的起点与终点（闭区间） */
    const cases = [
      ['bytes=0-9', 0, 9],
      ['bytes=1234567-1239999', 1234567, 1239999],
      [
        `bytes=${BLOCK_SIZE - 5}-${BLOCK_SIZE + 5}`,
        BLOCK_SIZE - 5,
        BLOCK_SIZE + 5,
      ],
      [
        `bytes=${PIECE_SIZE - 1}-${PIECE_SIZE * 2 + 1}`,
        PIECE_SIZE - 1,
        PIECE_SIZE * 2 + 1,
      ],
      [`bytes=${last - 100}-`, last - 100, last],
      // 后缀：最后 100 个字节，从 size - 100 起（比上面那个请求早 1 个字节）
      ['bytes=-100', ten.size - 100, last],
      // 后缀比文件还长：就是整个文件
      ['bytes=-99999999', 0, last],
      // 终点越界：截到文件末尾
      [`bytes=${last - 10}-${last + 100}`, last - 10, last],
    ]
    for (const [range, start, end] of cases) {
      const { status, headers, bytes } = await getBytes(
        base,
        `/api/download/${ten.name}`,
        { headers: { ...AUTH, Range: range } },
      )
      assert.equal(status, 206, range)
      assert.equal(
        headers.get('content-range'),
        `bytes ${start}-${end}/${ten.size}`,
        range,
      )
      assert.equal(
        headers.get('content-length'),
        String(end - start + 1),
        range,
      )
      assert.equal(headers.get('accept-ranges'), 'bytes', range)
      assert.equal(
        headers.get('access-control-expose-headers'),
        'Content-Range',
        range,
      )
      assert.equal(
        headers.get('content-type'),
        'application/octet-stream',
        range,
      )
      assert.deepEqual(bytes, whole.subarray(start, end + 1), range)
    }
  })

  test('sends the whole file without a Range, and 416 for one outside the file', async () => {
    // TC-180
    const whole = await getBytes(base, `/api/download/${ten.name}`, {
      headers: AUTH,
    })
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-length'), String(ten.size))
    assert.equal(whole.headers.get('content-range'), null)
    assert.equal(whole.headers.get('accept-ranges'), 'bytes')
    assert.equal(sha256(whole.bytes), ten.sha256)

    for (const range of [
      `bytes=${ten.size}-`,
      `bytes=${ten.size + 1}-${ten.size + 9}`,
      'bytes=5-2',
    ]) {
      const { status, headers, body } = await getJson(
        base,
        `/api/download/${ten.name}`,
        { headers: { ...AUTH, Range: range } },
      )
      assert.equal(status, 416, range)
      assert.equal(headers.get('content-range'), `bytes */${ten.size}`, range)
      assert.equal(body.error, 'range_not_satisfiable', range)
    }
    // 看不懂的 Range（格式不对、多区间、别的单位）照 RFC 9110 忽略：回全量
    for (const range of [
      'bytes=abc',
      'bytes=0-1,3-4',
      'items=0-1',
      'bytes=-',
      'bytes=',
    ]) {
      const { status, headers } = await peek(
        base,
        `/api/download/${ten.name}`,
        {
          headers: { ...AUTH, Range: range },
        },
      )
      assert.equal(status, 200, range)
      assert.equal(headers.get('content-range'), null, range)
      assert.equal(headers.get('content-length'), String(ten.size), range)
    }

    // 空文件：不带 Range 回 200、长度 0；任何 Range 都越界
    const empty = await getBytes(base, '/api/download/demo-0MiB.bin', {
      headers: AUTH,
    })
    assert.deepEqual(
      [empty.status, empty.headers.get('content-length'), empty.bytes.length],
      [200, '0', 0],
    )
    const outside = await getJson(base, '/api/download/demo-0MiB.bin', {
      headers: { ...AUTH, Range: 'bytes=0-' },
    })
    assert.deepEqual(
      [outside.status, outside.headers.get('content-range')],
      [416, 'bytes */0'],
    )
  })

  test('shortens a Range response to maxRange and reports what it actually sent', async () => {
    // TC-181
    const cap = 10 * MiB
    /** @type {[string, number, number][]} */
    const cases = [
      // 要 50 MiB，只给 10 MiB
      [`bytes=0-${50 * MiB - 1}`, 0, cap - 1],
      // 起点不在边界上：截短的是长度，终点跟着起点走
      [`bytes=1000-${50 * MiB + 999}`, 1000, 1000 + cap - 1],
      // 最后一片：截短之后不超过文件末尾
      [
        `bytes=${big.size - 50 * MiB}-`,
        big.size - 50 * MiB,
        big.size - 50 * MiB + cap - 1,
      ],
      // 本来就比 maxRange 短：原样
      ['bytes=0-999', 0, 999],
    ]
    for (const [range, start, end] of cases) {
      const { status, headers } = await peek(
        base,
        `/api/download/${big.name}?maxRange=${cap}`,
        { headers: { ...AUTH, Range: range } },
      )
      assert.equal(status, 206, range)
      assert.equal(
        headers.get('content-range'),
        `bytes ${start}-${end}/${big.size}`,
        range,
      )
      assert.equal(
        headers.get('content-length'),
        String(end - start + 1),
        range,
      )
    }
    // 截短之后给出的字节与全量内容的那一段一致
    const length = 4 * BLOCK_SIZE
    const part = await getBytes(
      base,
      `/api/download/${big.name}?maxRange=${length}`,
      { headers: { ...AUTH, Range: `bytes=777-${777 + 50 * MiB - 1}` } },
    )
    assert.equal(part.status, 206)
    assert.equal(
      part.headers.get('content-range'),
      `bytes 777-${777 + length - 1}/${big.size}`,
    )
    assert.deepEqual(part.bytes, contentSlice(big.name, 777, 777 + length))
  })

  test('wants an Authorization header, whatever its value', async () => {
    // TC-182 ①
    const denied = await getJson(base, `/api/download/${ten.name}`, {
      headers: { Range: 'bytes=0-9' },
    })
    assert.equal(denied.status, 401)
    assert.equal(denied.body.error, 'unauthorized')
    assert.match(denied.headers.get('www-authenticate') ?? '', /^Bearer/)
    // 带了就放行，不看内容
    for (const value of ['Bearer demo-token', 'x', 'Basic abc']) {
      const { status } = await peek(base, `/api/download/${ten.name}`, {
        headers: { Authorization: value, Range: 'bytes=0-9' },
      })
      assert.equal(status, 206, value)
    }
  })

  test('answers 401 from authFailFrom on, leaving the earlier requests alone', async () => {
    // TC-182 ②
    const from = 5 * MiB
    const url = `/api/download/${ten.name}?authFailFrom=${from}`
    const later = await getJson(base, url, {
      headers: { ...AUTH, Range: `bytes=${from}-${from + 9}` },
    })
    assert.equal(later.status, 401)
    assert.equal(later.body.error, 'unauthorized')
    const muchLater = await getJson(base, url, {
      headers: { ...AUTH, Range: `bytes=${ten.size - 10}-` },
    })
    assert.equal(muchLater.status, 401)

    const earlier = await getBytes(base, url, {
      headers: { ...AUTH, Range: `bytes=${from - 10}-${from - 1}` },
    })
    assert.equal(earlier.status, 206)
    assert.deepEqual(earlier.bytes, contentSlice(ten.name, from - 10, from))
    // 起点小于该值的请求照常，哪怕区间跨过它
    const crossing = await getBytes(base, url, {
      headers: { ...AUTH, Range: `bytes=${from - 10}-${from + 9}` },
    })
    assert.equal(crossing.status, 206)
    assert.deepEqual(
      crossing.bytes,
      contentSlice(ten.name, from - 10, from + 10),
    )
    // 不带 Range 的请求起点是 0：照常
    const whole = await peek(base, url, { headers: AUTH })
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-length'), String(ten.size))
  })

  test('always fails the chunk picked by failRange with 500', async () => {
    // TC-182 ③：序号是 `Range 起点 / 分片大小`，分片大小是库的缺省值
    const url = `/api/download/${big.name}?failRange=2`
    const failing = `bytes=${2 * CHUNK}-${2 * CHUNK + 9}`
    for (let attempt = 0; attempt < 2; attempt++) {
      const { status, body } = await getJson(base, url, {
        headers: { ...AUTH, Range: failing },
      })
      assert.equal(status, 500, failing)
      assert.equal(body.error, 'fail_range')
    }
    // 同一片里靠后的请求也属于这一片：照样 500
    for (const start of [2 * CHUNK + CHUNK - 10, 2 * CHUNK + 12345]) {
      const { status, body } = await getJson(base, url, {
        headers: { ...AUTH, Range: `bytes=${start}-${start + 9}` },
      })
      assert.equal(status, 500, String(start))
      assert.equal(body.error, 'fail_range', String(start))
    }
    // 贴在它前面的请求、前面的片、后面的片：照常
    for (const start of [2 * CHUNK - 10, CHUNK, 3 * CHUNK]) {
      const { status, headers } = await peek(base, url, {
        headers: { ...AUTH, Range: `bytes=${start}-${start + 9}` },
      })
      assert.equal(status, 206, String(start))
      assert.equal(
        headers.get('content-range'),
        `bytes ${start}-${start + 9}/${big.size}`,
        String(start),
      )
    }
    // 不带 Range 的请求起点是 0，算第 0 片
    const first = await getJson(base, `/api/download/${ten.name}?failRange=0`, {
      headers: AUTH,
    })
    assert.equal(first.status, 500)
    const all = await getJson(base, `/api/download/${ten.name}?failRange=0`, {
      headers: { ...AUTH, Range: 'bytes=9999-99999' },
    })
    assert.equal(all.status, 500)
  })

  test('ignores Range when noRange=1 and sends the whole file', async () => {
    // TC-182 ④
    const response = await peek(
      base,
      `/api/download/${ten.name}?noRange=1&maxRange=100`,
      {
        headers: { ...AUTH, Range: 'bytes=0-9' },
      },
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), String(ten.size))
    assert.equal(response.headers.get('content-range'), null)
    assert.equal(response.headers.get('accept-ranges'), 'bytes')
    // 开关关着时照常处理 Range
    const off = await peek(base, `/api/download/${ten.name}?noRange=0`, {
      headers: { ...AUTH, Range: 'bytes=0-9' },
    })
    assert.equal(off.status, 206)
  })

  test('cuts the connection on every N-th download request', async () => {
    // TC-183：failEvery
    const own = await startOwn()
    try {
      const url = `/api/download/${ten.name}?failEvery=2`
      const headers = { ...AUTH, Range: 'bytes=0-2097151' }
      const first = await getBytes(own.base, url, { headers })
      assert.equal(first.status, 206)
      assert.equal(first.bytes.length, 2 * MiB)
      // 第二个请求：响应头照发，响应体读到一半连接断了
      const second = await fetch(new URL(url, own.base), { headers })
      assert.equal(second.status, 206)
      assert.equal(second.headers.get('content-length'), String(2 * MiB))
      await assert.rejects(second.arrayBuffer())
      const third = await getBytes(own.base, url, { headers })
      assert.equal(third.bytes.length, 2 * MiB)
      const fourth = await fetch(new URL(url, own.base), { headers })
      assert.equal(fourth.status, 206)
      await assert.rejects(fourth.arrayBuffer())
      // 每个下载请求记一行，手测时能从服务器窗口看出是哪个请求被断了
      const served = `206 ${ten.name} bytes 0-2097151 of ${ten.size}`
      assert.deepEqual(own.lines, [
        served,
        `${served} (connection cut, failEvery=2)`,
        served,
        `${served} (connection cut, failEvery=2)`,
      ])
    } finally {
      await own.close()
    }
    // failEvery=1：每个请求都断，区间很短时也一样（发出的字节一定比声明的少）
    const every = await startOwn()
    try {
      const response = await fetch(
        new URL(`/api/download/${ten.name}?failEvery=1`, every.base),
        { headers: { ...AUTH, Range: 'bytes=0-9' } },
      )
      assert.equal(response.status, 206)
      await assert.rejects(response.arrayBuffer())
    } finally {
      await every.close()
    }
  })

  test('sends the response headers and then nothing when stall=1', async () => {
    // TC-183：stall
    const controller = new AbortController()
    const response = await fetch(
      new URL(`/api/download/${ten.name}?stall=1`, base),
      {
        headers: { ...AUTH, Range: 'bytes=0-999' },
        signal: controller.signal,
      },
    )
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-length'), '1000')
    assert.equal(
      response.headers.get('content-range'),
      `bytes 0-999/${ten.size}`,
    )
    assert.ok(response.body)
    const reading = response.body.getReader().read()
    assert.equal(
      await Promise.race([reading, pause(300).then(() => 'pending')]),
      'pending',
      'no body byte should arrive',
    )
    // 客户端放弃：读取以中止结束
    controller.abort()
    await assert.rejects(reading)

    // 客户端没有放弃的挂住连接也拦不住 close()：停服务器时把它一并断开
    const own = await startOwn()
    const hanging = await fetch(
      new URL(`/api/download/${ten.name}?stall=1`, own.base),
      { headers: { ...AUTH, Range: 'bytes=0-999' } },
    )
    assert.equal(hanging.status, 206)
    assert.ok(hanging.body)
    const stuck = hanging.body.getReader().read()
    stuck.catch(() => {})
    await within(
      2000,
      own.close(),
      'close() did not finish while a stalled connection was open',
    )
    await assert.rejects(stuck)
  })

  test('throttles the response to the given number of bytes per second', async () => {
    // TC-183：throttle。2 MiB 以 4 MiB/s 发，第二片要等 0.25 秒；不限速时只要几毫秒
    const headers = { ...AUTH, Range: 'bytes=0-2097151' }
    const plain = await getBytes(base, `/api/download/${ten.name}`, { headers })
    const slow = await getBytes(
      base,
      `/api/download/${ten.name}?throttle=${4 * MiB}`,
      { headers },
    )
    assert.deepEqual(slow.bytes, plain.bytes)
    assert.equal(slow.bytes.length, 2 * MiB)
    assert.ok(slow.ms >= 200, `throttled: ${slow.ms} ms`)
    assert.ok(
      plain.ms < slow.ms / 2,
      `plain: ${plain.ms} ms, throttled: ${slow.ms} ms`,
    )
  })

  test('answers 404 for an unknown file or API, 400 for malformed fault parameters, 405 for other methods', async () => {
    const unknown = await getJson(base, '/api/download/missing.bin', {
      headers: AUTH,
    })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error, 'unknown_file')
    const api = await getJson(base, '/api/nothing')
    assert.equal(api.status, 404)
    assert.equal(api.body.error, 'not_found')

    for (const [query, name] of [
      ['throttle=abc', 'throttle'],
      ['throttle=0', 'throttle'],
      ['throttle=1.5', 'throttle'],
      ['failEvery=0', 'failEvery'],
      ['failRange=-1', 'failRange'],
      ['maxRange=1.5', 'maxRange'],
      ['authFailFrom=', 'authFailFrom'],
      ['stall=2', 'stall'],
      ['noRange=yes', 'noRange'],
    ]) {
      // 带上限：坏参数若被当成 stall 放行，请求会一直挂着，那样靠断言失败收场而不是等超时
      const bad = await within(
        3000,
        getJson(base, `/api/download/${ten.name}?${query}`, {
          headers: AUTH,
        }),
        `${query}: the server did not answer`,
      )
      assert.equal(bad.status, 400, query)
      assert.equal(bad.body.error, 'bad_param', query)
      assert.ok(
        bad.body.message.includes(name),
        `${query}: ${bad.body.message}`,
      )
    }
    // 鉴权与路径的核对在参数之前：缺 Authorization 的请求即使参数不对也是 401
    const unauthorized = await getJson(
      base,
      `/api/download/${ten.name}?stall=2`,
      {
        headers: { Range: 'bytes=0-9' },
      },
    )
    assert.equal(unauthorized.status, 401)

    const post = await fetch(new URL('/api/files', base), { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET')
    await post.body?.cancel()
  })

  test('serves the package sources and the example folder, and refuses to leave them', async (t) => {
    // TC-185：`/` 与 `/main.js` 要等 T14 的示例页文件就位才能断言 200；这里先钉住目录映射与防穿越
    const files = [
      ['/src/index.js', 'src/index.js'],
      ['/src/worker/index.js', 'src/worker/index.js'],
      ['/src/worker/core.js', 'src/worker/core.js'],
      ['/demo-content.mjs', 'examples/vanilla/demo-content.mjs'],
      ['/server.mjs', 'examples/vanilla/server.mjs'],
    ]
    for (const [path, file] of files) {
      const { status, headers, bytes } = await getBytes(base, path)
      assert.equal(status, 200, path)
      assert.match(headers.get('content-type') ?? '', /^text\/javascript/, path)
      assert.equal(headers.get('content-length'), String(bytes.length), path)
      assert.deepEqual(
        bytes,
        await readFile(new URL(`../${file}`, import.meta.url)),
        path,
      )
    }
    // `/` 就是示例页的 index.html：T14 之前还没有这个文件，两者同为 404；之后同为 200 且内容相同
    const root = await getRawPath(port, '/')
    const index = await getRawPath(port, '/index.html')
    assert.equal(root.status, index.status)
    if (root.status === 200) assert.deepEqual(root.bytes, index.bytes)
    // 目录与不存在的文件；给文件加上结尾斜杠也不算这个文件
    for (const path of [
      '/src',
      '/src/',
      '/missing.js',
      '/src/missing.js',
      '/src/worker/',
      '/src/index.js/',
    ]) {
      assert.equal((await getRawPath(port, path)).status, 404, path)
    }

    // 路径穿越：两种目录之外的文件都拿不到
    const marker = '"name": "large-file-download-in-web"'
    const escapes = [
      '/../package.json',
      '/src/../package.json',
      '/src/../../package.json',
      '/src/..%2fpackage.json',
      '/src/%2e%2e/package.json',
      '/src/%2e%2e%2fpackage.json',
      '/..%2f..%2fpackage.json',
      '/%2e%2e%2fpackage.json',
      '/src/....//package.json',
      '/src/..%252fpackage.json',
      '/../.git/config',
      '/src/../../.git/config',
    ]
    for (const path of escapes) {
      const { status, bytes } = await getRawPath(port, path)
      assert.ok(status === 403 || status === 404, `${path} → ${status}`)
      assert.equal(bytes.includes(marker), false, path)
      assert.equal(bytes.includes('[core]'), false, path)
    }
    // 非法的百分号编码、NUL 字节
    assert.equal((await getRawPath(port, '/src/%E0%A4%A')).status, 400)
    assert.equal((await getRawPath(port, '/%00')).status, 400)

    // 穿越到目录之外一个并不存在的文件：是拒绝（403），不是「找不到」（404）
    const ghost = await getRawPath(port, '/src/..%2fno-such-file.txt')
    assert.equal(ghost.status, 403)
    assert.equal(
      ghost.headers['content-type'],
      'application/json; charset=utf-8',
    )

    // 目录里的符号链接指向目录之外：按真实路径拒绝。链接只在这一段里存在，用完即删
    const link = resolve(EXAMPLE_DIR, 'zz-escape-link')
    await rm(link, { force: true })
    let linked = true
    try {
      await symlink(resolve(REPO_ROOT, 'package.json'), link)
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
      linked = false
    }
    try {
      if (linked) {
        const viaLink = await getRawPath(port, '/zz-escape-link')
        assert.equal(viaLink.status, 403)
        assert.equal(viaLink.bytes.includes(marker), false)
      } else {
        t.diagnostic(
          'cannot create a symlink here: the symlink escape check is skipped',
        )
      }
    } finally {
      await rm(link, { force: true })
    }
  })
})
