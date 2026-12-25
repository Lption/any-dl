import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile, rm, symlink } from 'node:fs/promises'
import { get } from 'node:http'
import { resolve } from 'node:path'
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
import {
  applyEvent,
  buildTask,
  buttonsFor,
  bytesText,
  cancelConsequence,
  describeError,
  downloadUrl,
  formatBytes,
  newRow,
  pageDefaults,
  parseFileList,
  progressText,
  statusText,
} from '../examples/vanilla/main.js'
import { createDemoServer } from '../examples/vanilla/server.mjs'
import { DEFAULTS, resolveRunOptions } from '../src/defaults.js'
import { DownloadError } from '../src/errors.js'

/** @typedef {import('../examples/vanilla/server.mjs').DemoServer} DemoServer */
/** @typedef {import('../examples/vanilla/main.js').RowEvent} RowEvent */
/** @typedef {import('../examples/vanilla/main.js').RowModel} RowModel */
/** @typedef {import('../src/types.js').TaskInfo} TaskInfo */

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
/** 示例页自己的目录：静态文件的两个根目录之一 */
const EXAMPLE_DIR = fileURLToPath(
  new URL('../examples/vanilla/', import.meta.url),
)
const MiB = 1024 * 1024
const GiB = 1024 * MiB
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

/**
 * 目录下的全部 `.js` 文件，路径相对仓库根（如 `src/worker/index.js`），按字母序。
 *
 * @param {string} dir 相对仓库根的目录
 * @returns {Promise<string[]>}
 */
async function listJs(dir) {
  const entries = await readdir(new URL(`../${dir}/`, import.meta.url), {
    withFileTypes: true,
  })
  /** @type {string[]} */
  const found = []
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) found.push(...(await listJs(path)))
    else if (entry.name.endsWith('.js')) found.push(path)
  }
  return found.sort()
}

/**
 * 一段源码里相对的导入或再导出：`import … from './x.js'`（花括号可以跨行）、`export … from './x.js'`、
 * `import './x.js'`。库里的导入都是静态导入，没有裸的包名。
 */
const IMPORT =
  /\b(?:import|export)\s+[\w*\s{},]*?\s*from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g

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
    // TC-185：`/`、`/main.js`、`/src/index.js`、`/src/worker/index.js` 四个正常路径都是 200，内容与磁盘上一致；
    // `/` 就是示例页的 index.html
    const files = [
      ['/index.html', 'examples/vanilla/index.html'],
      ['/main.js', 'examples/vanilla/main.js'],
      ['/style.css', 'examples/vanilla/style.css'],
      ['/src/index.js', 'src/index.js'],
      ['/src/worker/index.js', 'src/worker/index.js'],
      ['/src/worker/core.js', 'src/worker/core.js'],
      ['/demo-content.mjs', 'examples/vanilla/demo-content.mjs'],
      ['/server.mjs', 'examples/vanilla/server.mjs'],
    ]
    /** @type {Record<string, RegExp>} 期望的 Content-Type；没列出的是 `text/javascript` */
    const types = {
      '/index.html': /^text\/html/,
      '/style.css': /^text\/css/,
    }
    for (const [path, file] of files) {
      const { status, headers, bytes } = await getBytes(base, path)
      assert.equal(status, 200, path)
      assert.match(
        headers.get('content-type') ?? '',
        types[path] ?? /^text\/javascript/,
        path,
      )
      assert.equal(headers.get('content-length'), String(bytes.length), path)
      assert.deepEqual(
        bytes,
        await readFile(new URL(`../${file}`, import.meta.url)),
        path,
      )
    }
    const root = await getRawPath(port, '/')
    assert.equal(root.status, 200)
    assert.deepEqual(
      root.bytes,
      await readFile(
        new URL('../examples/vanilla/index.html', import.meta.url),
      ),
    )
    assert.equal((await getRawPath(port, '/main.js')).status, 200)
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
    const marker = '"name": "any-dl"'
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

  test('serves the example page: its three blocks, and every module it loads', async () => {
    // TC-186：两处标题在页面里；能力提示、文件列表、任务列表三个位置都在
    const page = await getBytes(base, '/')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/)
    const html = page.bytes.toString('utf8')
    assert.match(html, /<h2 id="files-title">可下载文件<\/h2>/)
    assert.match(html, /<h2 id="tasks-title">下载任务<\/h2>/)
    for (const id of [
      'support',
      'notices',
      'files',
      'opt-no-size',
      'opt-save-as',
      'tasks',
      'cancel-dialog',
      'cancel-name',
    ]) {
      assert.ok(html.includes(`id="${id}"`), id)
    }

    // 页面引用自己的文件只用相对地址；都取得到，类型正确
    const linked = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)]
      .map((match) => match[1] ?? '')
      .filter((path) => path.startsWith('./'))
      .sort()
    assert.deepEqual(linked, ['./main.js', './style.css'])
    const script = await getBytes(base, '/main.js')
    assert.equal(script.status, 200)
    assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/)
    const style = await getBytes(base, '/style.css')
    assert.equal(style.status, 200)
    assert.match(style.headers.get('content-type') ?? '', /^text\/css/)
    const source = script.bytes.toString('utf8')

    // 架构【修订】B2：库入口写成磁盘上的相对路径，浏览器从 /main.js 解析到 /src/index.js
    assert.ok(source.includes("from '../../src/index.js'"))
    assert.equal((await getBytes(base, '/src/index.js')).status, 200)

    // Worker 的地址相对页面脚本解析，落在 /src/worker/index.js
    assert.ok(
      source.includes("new URL('./src/worker/index.js', import.meta.url)"),
    )
    const origin = new URL(base)
    const worker = new URL('./src/worker/index.js', new URL('/main.js', origin))
    assert.equal(worker.pathname, '/src/worker/index.js')

    // 页面启动要加载两张模块图：主线程的从 /main.js 走，Worker 的从入口走。沿相对导入各走一遍：
    // 每个导入都是相对的、落在 /src/ 里、取得到，类型是 JavaScript
    /** @type {URL[]} */
    const queue = [new URL('/main.js', origin), worker]
    /** @type {Set<string>} */
    const seen = new Set()
    while (queue.length > 0) {
      const url = /** @type {URL} */ (queue.shift())
      if (seen.has(url.pathname)) continue
      seen.add(url.pathname)
      const module = await getBytes(base, url.pathname)
      assert.equal(module.status, 200, url.pathname)
      assert.match(
        module.headers.get('content-type') ?? '',
        /^text\/javascript/,
        url.pathname,
      )
      for (const match of module.bytes.toString('utf8').matchAll(IMPORT)) {
        const specifier = match[1] ?? match[2] ?? ''
        const where = `${url.pathname}: ${specifier}`
        assert.ok(specifier.startsWith('.'), where)
        const target = new URL(specifier, url)
        assert.equal(target.origin, origin.origin, where)
        assert.ok(target.pathname.startsWith('/src/'), where)
        queue.push(target)
      }
    }
    // 库里的每个模块都在这两张图里，没有页面加载不到的模块。
    // `types.js` 例外：它只有 JSDoc 类型，运行时没有模块导入它
    const expected = (await listJs('src'))
      .filter((path) => path !== 'src/types.js')
      .map((path) => `/${path}`)
    assert.deepEqual([...seen].sort(), ['/main.js', ...expected].sort())
  })

  test('serves the example page with the buffered-writing checkbox and the span for the consequence of a cancel', async () => {
    // 方案 3.11：第三个复选框 `#opt-buffered`，确认框里说后果的半句是 `<span id="cancel-consequence">`
    const html = (await getBytes(base, '/')).bytes.toString('utf8')
    assert.match(html, /<input type="checkbox" id="opt-buffered" \/>/)
    assert.match(html, /用缓冲写盘（先存 IndexedDB，再合并进文件）/)
    // 另外两个复选框仍在；确认按钮的文字不变
    assert.match(html, /<input type="checkbox" id="opt-no-size" \/>/)
    assert.match(html, /<input type="checkbox" id="opt-save-as" \/>/)
    assert.match(html, /删除文件并取消/)
    // 那半句缺省是普通任务的说法；页面脚本打开对话框之前按任务重填它
    const consequence =
      /<span id="cancel-consequence"\s*>会删除未完成的文件。<\/span\s*>确定取消吗？/
    assert.match(html, consequence)
    const script = (await getBytes(base, '/main.js')).bytes.toString('utf8')
    assert.ok(script.includes("byId('opt-buffered')"))
    assert.ok(script.includes("byId('cancel-consequence')"))
  })
})

describe('example page (the half of main.js that does not touch the DOM)', () => {
  const PAGE = 'http://127.0.0.1:5173/'
  /** 目录句柄的替身：`buildTask` 只看它在不在 */
  const directory = /** @type {FileSystemDirectoryHandle} */ (
    /** @type {unknown} */ ({})
  )

  /**
   * 一份任务快照，缺的字段取 10 MiB 文件刚启动时的值。
   *
   * @param {Partial<TaskInfo>} [fields]
   * @returns {TaskInfo}
   */
  const info = (fields = {}) => ({
    id: 'demo-10MiB.bin',
    fileName: 'demo-10MiB.bin',
    fileSize: 10 * MiB,
    chunkSize: 50 * MiB,
    mergedSize: 0,
    bufferedSize: 0,
    loaded: 0,
    savedSize: 0,
    writeMode: 'buffered',
    directLayout: null,
    assembled: false,
    createdAt: 1,
    updatedAt: 1,
    ...fields,
  })

  /** @type {RowEvent} */
  const attempt = { type: 'attempt', attempt: 1 }
  /** @type {RowEvent} */
  const started = { type: 'started', task: info(), reset: false }

  /**
   * 依次把事件作用在一个新任务行上。
   *
   * @param {RowEvent[]} events
   * @param {string} [id]
   * @returns {RowModel}
   */
  const run = (events, id = 'demo-10MiB.bin') =>
    events.reduce(applyEvent, newRow(id, id))

  test('download URLs carry the address bar fault parameters verbatim, and nothing else', () => {
    // 手测 3、5、8、12、14、15、18 条：地址栏上的故障参数原样附加到每个下载地址上
    const search =
      '?maxStallMs=60000&throttle=52428800&stall=1&failEvery=2&debug=1&noRange=0&failRange=2&maxRange=10485760&authFailFrom=314572800'
    const url = new URL(downloadUrl(PAGE, 'demo-10MiB.bin', search))
    assert.equal(url.pathname, '/api/download/demo-10MiB.bin')
    assert.deepEqual(
      [...url.searchParams],
      [
        ['throttle', '52428800'],
        ['stall', '1'],
        ['failEvery', '2'],
        ['noRange', '0'],
        ['failRange', '2'],
        ['maxRange', '10485760'],
        ['authFailFrom', '314572800'],
      ],
    )
    // 一个故障参数都没有：不带查询串
    assert.equal(
      downloadUrl(PAGE, 'demo-10MiB.bin', ''),
      `${PAGE}api/download/demo-10MiB.bin`,
    )
    assert.equal(
      downloadUrl(PAGE, 'demo-10MiB.bin', '?maxStallMs=1000'),
      `${PAGE}api/download/demo-10MiB.bin`,
    )
    // 值原样保留（服务器不接受它的活，由任务行上的错误说明）；同一个键出现两次也照样带上
    const odd = new URL(
      downloadUrl(PAGE, 'demo-10MiB.bin', '?failRange=abc&failRange=2'),
    )
    assert.deepEqual(odd.searchParams.getAll('failRange'), ['abc', '2'])
    // 文件名里会拆开地址的字符被转义
    const tricky = new URL(downloadUrl(PAGE, 'a?b#c.bin', '?stall=1'))
    assert.equal(tricky.pathname, '/api/download/a%3Fb%23c.bin')
    assert.deepEqual([...tricky.searchParams], [['stall', '1']])
  })

  test('page defaults: a 300 MiB threshold, a 300 MiB commit interval and a 10 s stall budget, accepted by the library', () => {
    // 5 片一批、每片 50 MiB，阈值在批末检查：首次合并发生在已缓冲 500 MiB 时。提交间隔与它并列：
    // 1.2 GiB 的另存为下载因此有多次提交
    assert.deepEqual(pageDefaults(''), {
      defaults: {
        mergeThresholdBytes: 300 * MiB,
        commitIntervalBytes: 300 * MiB,
        maxStallMs: 10 * 1000,
      },
      warnings: [],
    })
    // 其余 5 个运行参数由库填上它的默认值（`requestTimeoutMs` 是 manager 选项，不在运行参数里）
    assert.deepEqual(resolveRunOptions({}, pageDefaults('').defaults), {
      chunkSize: DEFAULTS.chunkSize,
      parallel: DEFAULTS.parallel,
      maxRetries: DEFAULTS.maxRetries,
      retryDelayMs: DEFAULTS.retryDelayMs,
      idleTimeoutMs: DEFAULTS.idleTimeoutMs,
      mergeThresholdBytes: 300 * MiB,
      commitIntervalBytes: 300 * MiB,
      maxStallMs: 10 * 1000,
    })
  })

  test('the address bar overrides maxStallMs and idleTimeoutMs; other values are ignored with a warning', () => {
    // 手测 12、15 条
    assert.deepEqual(pageDefaults('?maxStallMs=60000&idleTimeoutMs=5000'), {
      defaults: {
        mergeThresholdBytes: 300 * MiB,
        commitIntervalBytes: 300 * MiB,
        maxStallMs: 60000,
        idleTimeoutMs: 5000,
      },
      warnings: [],
    })
    assert.deepEqual(pageDefaults('?idleTimeoutMs=5000').defaults, {
      mergeThresholdBytes: 300 * MiB,
      commitIntervalBytes: 300 * MiB,
      maxStallMs: 10 * 1000,
      idleTimeoutMs: 5000,
    })
    for (const bad of ['abc', '0', '-5', '1.5', '1e3', '']) {
      const { defaults, warnings } = pageDefaults(`?maxStallMs=${bad}`)
      assert.equal(defaults.maxStallMs, 10 * 1000, bad)
      assert.equal(defaults.idleTimeoutMs, undefined, bad)
      assert.deepEqual(warnings, [
        `地址栏参数 maxStallMs=${bad} 不是正整数，已忽略`,
      ])
    }
    assert.equal(
      pageDefaults('?maxStallMs=x&idleTimeoutMs=y').warnings.length,
      2,
    )
  })

  test('the address bar overrides chunkSize (bytes); the default leaves it to the library', () => {
    // 真实浏览器检查的「中速 200 MiB」靠它把分片改成 5 MiB：一批 25 MiB，中途停得下来
    assert.deepEqual(pageDefaults('?chunkSize=5242880'), {
      defaults: {
        mergeThresholdBytes: 300 * MiB,
        commitIntervalBytes: 300 * MiB,
        maxStallMs: 10 * 1000,
        chunkSize: 5 * MiB,
      },
      warnings: [],
    })
    // 不写时不传：分片大小沿用库的默认值
    assert.equal('chunkSize' in pageDefaults('').defaults, false)
    // 与别的参数写法、校验都一样：正整数才用，其余忽略并提醒
    assert.equal(
      pageDefaults('?chunkSize=1048576&maxStallMs=60000').defaults.chunkSize,
      MiB,
    )
    for (const bad of ['abc', '0', '-5', '1.5', '1e3', '']) {
      const { defaults, warnings } = pageDefaults(`?chunkSize=${bad}`)
      assert.equal('chunkSize' in defaults, false, bad)
      assert.deepEqual(warnings, [
        `地址栏参数 chunkSize=${bad} 不是正整数，已忽略`,
      ])
    }
    // 它不进下载地址：不是故障参数，只是页面交给库的默认值
    assert.equal(
      new URL(downloadUrl(PAGE, 'demo-10MiB.bin', '?chunkSize=5242880')).search,
      '',
    )
  })

  test('the address bar overrides commitIntervalBytes (bytes); the page default is 300 MiB', () => {
    // TC-187：写法与校验同 maxStallMs。真实浏览器检查的单文件直写场景靠它把提交间隔调小，看得到多次提交
    assert.deepEqual(pageDefaults('?commitIntervalBytes=20971520'), {
      defaults: {
        mergeThresholdBytes: 300 * MiB,
        commitIntervalBytes: 20 * MiB,
        maxStallMs: 10 * 1000,
      },
      warnings: [],
    })
    // 与别的参数互不影响
    assert.equal(
      pageDefaults('?commitIntervalBytes=1048576&maxStallMs=60000').defaults
        .commitIntervalBytes,
      MiB,
    )
    for (const bad of ['abc', '0', '-5', '1.5', '1e3', '']) {
      const { defaults, warnings } = pageDefaults(`?commitIntervalBytes=${bad}`)
      assert.equal(defaults.commitIntervalBytes, 300 * MiB, bad)
      assert.deepEqual(warnings, [
        `地址栏参数 commitIntervalBytes=${bad} 不是正整数，已忽略`,
      ])
    }
    // 它不进下载地址：只是页面交给库的默认值
    assert.equal(
      new URL(
        downloadUrl(PAGE, 'demo-10MiB.bin', '?commitIntervalBytes=20971520'),
      ).search,
      '',
    )
  })

  test('the task handed to start(): the fixed header, the size, the cached directory', () => {
    const file = known('demo-10MiB.bin')
    const context = {
      base: PAGE,
      search: '?stall=1',
      directoryHandle: directory,
      overwrite: false,
    }
    const task = buildTask(
      { file, noSize: false, saveAs: false, buffered: false },
      context,
    )
    assert.deepEqual(task, {
      id: 'demo-10MiB.bin',
      url: 'http://127.0.0.1:5173/api/download/demo-10MiB.bin?stall=1',
      fileName: 'demo-10MiB.bin',
      headers: { Authorization: 'Bearer demo-token' },
      fileSize: 10 * MiB,
      directoryHandle: directory,
    })
    // 没有缓存的目录：不传 directoryHandle，manager 会弹目录选择器
    assert.equal(
      'directoryHandle' in
        buildTask(
          { file, noSize: false, saveAs: false, buffered: false },
          { ...context, directoryHandle: null },
        ),
      false,
    )
    // 两次 `start` 各有自己的 headers 对象
    assert.notEqual(
      buildTask(
        { file, noSize: false, saveAs: false, buffered: false },
        context,
      ).headers,
      buildTask(
        { file, noSize: false, saveAs: false, buffered: false },
        context,
      ).headers,
    )
  })

  test('the two checkboxes: no size leaves fileSize out; save-as passes pickerMode and drops the directory', () => {
    // 手测 10、11、14、16、21 条
    const file = known('demo-10MiB.bin')
    const context = {
      base: PAGE,
      search: '',
      directoryHandle: directory,
      overwrite: false,
    }
    const noSize = buildTask(
      { file, noSize: true, saveAs: false, buffered: false },
      context,
    )
    assert.equal('fileSize' in noSize, false)
    assert.equal(noSize.directoryHandle, directory)
    const saveAs = buildTask(
      { file, noSize: false, saveAs: true, buffered: false },
      context,
    )
    assert.deepEqual(
      [saveAs.pickerMode, 'directoryHandle' in saveAs, saveAs.fileSize],
      ['save-file', false, 10 * MiB],
    )
    const plain = buildTask(
      { file, noSize: false, saveAs: false, buffered: false },
      context,
    )
    assert.equal('pickerMode' in plain, false)
    assert.equal('overwrite' in plain, false)
  })

  test('overwrite and retry: the same task with overwrite: true and the cached directory', () => {
    // 手测 6 条
    const file = known('demo-10MiB.bin')
    const context = {
      base: PAGE,
      search: '',
      directoryHandle: directory,
      overwrite: false,
    }
    const first = buildTask(
      { file, noSize: false, saveAs: false, buffered: false },
      context,
    )
    const retried = buildTask(
      { file, noSize: false, saveAs: false, buffered: false },
      { ...context, overwrite: true },
    )
    assert.equal(retried.overwrite, true)
    const { overwrite, ...rest } = retried
    assert.equal(overwrite, true)
    assert.deepEqual(rest, first)
  })

  test('a row follows the events: the buttons switch with the state, terminal rows stay', () => {
    // 手测 4、20 条
    let row = run([attempt])
    assert.deepEqual(
      [row.state, buttonsFor(row), statusText(row)],
      ['starting', [], '启动中…'],
    )
    row = run([attempt, started])
    assert.deepEqual(
      [row.state, buttonsFor(row), statusText(row), row.fileName],
      ['downloading', ['pause', 'cancel'], '下载中', 'demo-10MiB.bin'],
    )
    row = run([
      attempt,
      started,
      {
        type: 'progress',
        task: info({ loaded: 4 * MiB, bufferedSize: 4 * MiB }),
      },
    ])
    assert.deepEqual(
      [row.state, row.task?.loaded, row.task?.bufferedSize],
      ['downloading', 4 * MiB, 4 * MiB],
    )

    // 用户暂停、出错暂停、`error` 终态：都是「继续」「取消」
    const byUser = run([
      attempt,
      started,
      { type: 'paused', task: info(), reason: 'user' },
    ])
    assert.deepEqual(
      [byUser.state, statusText(byUser), byUser.error, buttonsFor(byUser)],
      ['paused', '已暂停', null, ['resume', 'cancel']],
    )
    const byError = run([
      attempt,
      started,
      {
        type: 'paused',
        task: info(),
        reason: 'error',
        error: new DownloadError('ERR_HTTP', undefined, { httpStatus: 401 }),
      },
    ])
    assert.deepEqual(
      [byError.state, statusText(byError), buttonsFor(byError)],
      ['paused', '已暂停（出错）', ['resume', 'cancel']],
    )
    assert.match(byError.error ?? '', /登录已过期/)
    const failed = run([
      attempt,
      started,
      {
        type: 'error',
        task: info(),
        error: new DownloadError('ERR_RANGE_NOT_SUPPORTED'),
      },
    ])
    assert.deepEqual(
      [
        failed.state,
        statusText(failed),
        buttonsFor(failed),
        failed.task?.fileSize,
        failed.error,
      ],
      [
        'failed',
        '出错',
        ['resume', 'cancel'],
        10 * MiB,
        'ERR_RANGE_NOT_SUPPORTED: The server ignored the Range request',
      ],
    )
    // `error` 事件不带快照时沿用最近一次的
    const withoutTask = applyEvent(run([attempt, started]), {
      type: 'error',
      task: null,
      error: new DownloadError('ERR_INCOMPLETE'),
    })
    assert.equal(withoutTask.task?.fileSize, 10 * MiB)
    assert.equal(
      withoutTask.error,
      'ERR_INCOMPLETE: The download ended with an incomplete file',
    )

    // 终态的行保留，没有按钮
    const completed = run([
      attempt,
      started,
      {
        type: 'completed',
        task: info({ loaded: 10 * MiB, mergedSize: 10 * MiB }),
      },
    ])
    assert.deepEqual(
      [
        completed.state,
        statusText(completed),
        buttonsFor(completed),
        completed.task?.mergedSize,
      ],
      ['completed', '已完成', [], 10 * MiB],
    )
    const removed = run([
      attempt,
      started,
      { type: 'cancelled', fileRemoved: true },
    ])
    assert.deepEqual(
      [removed.state, statusText(removed), buttonsFor(removed), removed.note],
      ['cancelled', '已取消', [], null],
    )
    // `cancelled` 里 fileRemoved 为 false：提示文件没有删除（手测 6、16 条看得到）
    const kept = run([
      attempt,
      started,
      { type: 'cancelled', fileRemoved: false },
    ])
    assert.equal(kept.note, '未完成的文件没有删除')

    // 上次没下完的任务：页面加载时渲染成「已暂停」行（手测 2 条）
    row = run([
      { type: 'restored', task: info({ loaded: MiB, bufferedSize: MiB }) },
    ])
    assert.deepEqual(
      [row.state, statusText(row), buttonsFor(row), row.task?.loaded],
      ['paused', '已暂停', ['resume', 'cancel'], MiB],
    )
    // 续传时记录因文件大小变化被重置：行里说明
    row = run([
      { type: 'restored', task: info() },
      { type: 'attempt', attempt: 2 },
      { type: 'started', task: info(), reset: true },
    ])
    assert.equal(row.note, '文件大小与记录里的不同，已从头开始')
  })

  test('applyEvent leaves its input alone, and a row that has not started has nothing to show', () => {
    const idle = newRow('demo-0MiB.bin', 'demo-0MiB.bin')
    assert.deepEqual(
      [
        idle.state,
        statusText(idle),
        buttonsFor(idle),
        progressText(idle.state, idle.task),
      ],
      ['idle', '', [], ''],
    )
    assert.equal(idle.task, null)
    assert.equal(idle.error, null)
    // 启动成功清掉上一次留下的错误与「同名文件」标记
    const restarted = applyEvent(
      { ...idle, fileExists: true, error: 'ERR_FILE_EXISTS', note: 'old' },
      { type: 'started', task: info(), reset: false },
    )
    assert.deepEqual(
      [
        restarted.state,
        restarted.error,
        restarted.fileExists,
        restarted.note,
        restarted.fileName,
      ],
      ['downloading', null, false, null, 'demo-10MiB.bin'],
    )
    const before = run([attempt, started])
    const after = applyEvent(before, {
      type: 'progress',
      task: info({ loaded: MiB }),
    })
    assert.notEqual(after, before)
    assert.equal(before.task?.loaded, 0)
    assert.equal(after.task?.loaded, MiB)
    // 一次新的尝试清掉上一次的错误与说明
    const retry = applyEvent(
      { ...run([attempt, started]), error: 'old', note: 'old note' },
      { type: 'attempt', attempt: 9 },
    )
    assert.deepEqual(
      [retry.state, retry.error, retry.note, retry.beforeStart, retry.attempt],
      ['starting', null, null, 'downloading', 9],
    )
  })

  test('the "buffered writing" checkbox: ticked passes writeMode, unticked leaves it to the library', () => {
    // TC-188
    const file = known('demo-10MiB.bin')
    const context = {
      base: PAGE,
      search: '',
      directoryHandle: directory,
      overwrite: false,
    }
    const buffered = buildTask(
      { file, noSize: false, saveAs: false, buffered: true },
      context,
    )
    // 勾上时只多一个字段，其余与不勾时一样
    const { writeMode, ...rest } = buffered
    assert.equal(writeMode, 'buffered')
    assert.deepEqual(
      rest,
      buildTask(
        { file, noSize: false, saveAs: false, buffered: false },
        context,
      ),
    )
    // 「覆盖并重试」照记下的选项重建任务：勾过「用缓冲写盘」的仍是缓冲写盘
    const retried = buildTask(
      { file, noSize: false, saveAs: false, buffered: true },
      { ...context, overwrite: true },
    )
    assert.deepEqual([retried.overwrite, retried.writeMode], [true, 'buffered'])
    // 两个复选框各管各的：另存为的任务也可以缓冲写盘
    const both = buildTask(
      { file, noSize: false, saveAs: true, buffered: true },
      context,
    )
    assert.deepEqual(
      [both.pickerMode, both.writeMode, 'directoryHandle' in both],
      ['save-file', 'buffered', false],
    )
    // 不勾时不传 writeMode：目录模式与另存为都一样，用库的默认
    for (const saveAs of [false, true]) {
      assert.equal(
        'writeMode' in
          buildTask({ file, noSize: false, saveAs, buffered: false }, context),
        false,
      )
    }
  })

  test('bytes text: merged and buffered, or saved and unsaved by the layout', () => {
    // TC-189
    const buffered = info({
      loaded: 6 * MiB,
      mergedSize: 2 * MiB,
      bufferedSize: 4 * MiB,
      savedSize: 6 * MiB,
    })
    assert.equal(bytesText(buffered), '已合并 2 MiB · 已缓冲 4 MiB')
    /** @param {Partial<TaskInfo>} [fields] */
    const direct = (fields = {}) =>
      info({
        writeMode: 'direct',
        directLayout: 'chunked',
        loaded: 6 * MiB,
        mergedSize: 2 * MiB,
        bufferedSize: 4 * MiB,
        savedSize: 2 * MiB,
        ...fields,
      })
    assert.equal(bytesText(direct()), '分块直写 · 已保存 2 MiB · 未保存 4 MiB')
    assert.equal(
      bytesText(direct({ directLayout: 'single-file' })),
      '单文件直写 · 已保存 2 MiB · 未保存 4 MiB',
    )
    // 已全部保存（savedSize === loaded）时只显示「已保存 A」
    assert.equal(
      bytesText(direct({ savedSize: 6 * MiB })),
      '分块直写 · 已保存 6 MiB',
    )
    assert.equal(
      bytesText(direct({ directLayout: 'single-file', savedSize: 6 * MiB })),
      '单文件直写 · 已保存 6 MiB',
    )
    // 一片都还没保存
    assert.equal(
      bytesText(
        direct({
          loaded: 3 * MiB,
          mergedSize: 0,
          bufferedSize: 3 * MiB,
          savedSize: 0,
        }),
      ),
      '分块直写 · 已保存 0 B · 未保存 3 MiB',
    )
  })

  test('a cancelled row says what was left behind: the file, the parts directory, or both', () => {
    // TC-190
    /** @param {RowEvent} event */
    const noteOf = (event) => run([attempt, started, event]).note
    assert.equal(
      noteOf({ type: 'cancelled', fileRemoved: false }),
      '未完成的文件没有删除',
    )
    assert.equal(
      noteOf({ type: 'cancelled', fileRemoved: true, partsRemoved: false }),
      '分块目录没有删除',
    )
    assert.equal(
      noteOf({ type: 'cancelled', fileRemoved: false, partsRemoved: false }),
      '未完成的文件没有删除；分块目录没有删除',
    )
    // 都删掉了，或不是分块直写的任务（没有 partsRemoved）：没有附注
    assert.equal(
      noteOf({ type: 'cancelled', fileRemoved: true, partsRemoved: true }),
      null,
    )
    assert.equal(noteOf({ type: 'cancelled', fileRemoved: true }), null)
    // 状态与按钮照旧
    const both = run([
      attempt,
      started,
      { type: 'cancelled', fileRemoved: false, partsRemoved: false },
    ])
    assert.deepEqual(
      [both.state, statusText(both), buttonsFor(both)],
      ['cancelled', '已取消', []],
    )
  })

  test('a restored row whose file is already complete says so, until the next attempt', () => {
    // TC-191、TC-192
    const complete = info({
      writeMode: 'direct',
      directLayout: 'chunked',
      loaded: 10 * MiB,
      mergedSize: 10 * MiB,
      savedSize: 10 * MiB,
      assembled: true,
    })
    const row = run([{ type: 'restored', task: complete }])
    assert.deepEqual(
      [
        row.state,
        statusText(row),
        buttonsFor(row),
        progressText(row.state, row.task),
      ],
      ['paused', '已暂停', ['resume', 'cancel'], '10 MiB / 10 MiB（100%）'],
    )
    assert.equal(
      row.note,
      '文件已完整，点『继续』只清理分块目录（不需要网络）；『取消』会连同文件一起删除',
    )
    // 随后的启动尝试把附注清掉，启动之后也没有
    assert.equal(
      run([
        { type: 'restored', task: complete },
        { type: 'attempt', attempt: 2 },
      ]).note,
      null,
    )
    const restarted = run([
      { type: 'restored', task: complete },
      { type: 'attempt', attempt: 2 },
      { type: 'started', task: complete, reset: false },
    ])
    assert.equal(restarted.note, null)

    // 没有标记的记录没有附注：普通暂停的记录
    assert.equal(
      run([
        { type: 'restored', task: info({ loaded: MiB, bufferedSize: MiB }) },
      ]).note,
      null,
    )
    // 范围齐了而拼接没做成（loaded === fileSize，没有标记）：目标文件还没写出来，不算「文件已完整」
    const unassembled = info({
      writeMode: 'direct',
      directLayout: 'chunked',
      loaded: 10 * MiB,
      mergedSize: 10 * MiB,
      savedSize: 10 * MiB,
    })
    assert.equal(run([{ type: 'restored', task: unassembled }]).note, null)
    // 缓冲写盘与单文件直写的记录 assembled 恒为假
    assert.equal(
      run([
        {
          type: 'restored',
          task: info({ loaded: 10 * MiB, mergedSize: 10 * MiB }),
        },
      ]).note,
      null,
    )
    assert.equal(
      run([
        {
          type: 'restored',
          task: info({ writeMode: 'direct', directLayout: 'single-file' }),
        },
      ]).note,
      null,
    )
  })

  test('the cancel dialog names the consequence: the complete file only when it is complete', () => {
    // TC-193
    const complete = info({
      writeMode: 'direct',
      directLayout: 'chunked',
      loaded: 10 * MiB,
      savedSize: 10 * MiB,
      assembled: true,
    })
    assert.equal(
      cancelConsequence(complete),
      '会删除已经下载完整的文件（只想清理残留，请返回后点『继续』）。',
    )
    // 其余任务（含 loaded === fileSize 而没有标记的、没有快照的行）是原来的半句
    const others = [
      null,
      info(),
      info({ loaded: 10 * MiB, mergedSize: 10 * MiB }),
      info({ writeMode: 'direct', directLayout: 'chunked', loaded: 10 * MiB }),
      info({
        writeMode: 'direct',
        directLayout: 'single-file',
        loaded: 10 * MiB,
        savedSize: 10 * MiB,
      }),
    ]
    for (const task of others) {
      assert.equal(cancelConsequence(task), '会删除未完成的文件。')
    }
    assert.equal(
      others.filter((task) => cancelConsequence(task).includes('已经下载完整'))
        .length,
      0,
    )
    assert.ok(cancelConsequence(complete).includes('已经下载完整'))
  })

  test('the snapshot of a task just started carries the four fields of this release', () => {
    // TC-194
    assert.deepEqual(info(), {
      id: 'demo-10MiB.bin',
      fileName: 'demo-10MiB.bin',
      fileSize: 10 * MiB,
      chunkSize: 50 * MiB,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
      writeMode: 'buffered',
      directLayout: null,
      assembled: false,
      createdAt: 1,
      updatedAt: 1,
    })
  })

  test('ERR_FILE_EXISTS offers overwrite and retry wherever the row returns to; other start failures only show the error', () => {
    // 手测 6 条
    const exists = run([
      attempt,
      {
        type: 'start-failed',
        attempt: 1,
        error: new DownloadError('ERR_FILE_EXISTS'),
      },
    ])
    assert.deepEqual(
      [exists.state, buttonsFor(exists), exists.fileExists, exists.error],
      [
        'idle',
        ['overwrite'],
        true,
        'ERR_FILE_EXISTS: A file with this name already exists in the target directory',
      ],
    )
    // 已经完成的行再点一次「下载」、撞上同名文件：行还是「已完成」，按钮只有「覆盖并重试」
    const again = run([
      attempt,
      started,
      { type: 'completed', task: info({ loaded: 10 * MiB }) },
      { type: 'attempt', attempt: 2 },
      {
        type: 'start-failed',
        attempt: 2,
        error: new DownloadError('ERR_FILE_EXISTS'),
      },
    ])
    assert.deepEqual(
      [again.state, statusText(again), again.fileExists, buttonsFor(again)],
      ['completed', '已完成', true, ['overwrite']],
    )
    // 继续被另一个标签页挡住（手测 7 条）：回到已暂停，错误显示出来
    const refused = run([
      { type: 'restored', task: info() },
      { type: 'attempt', attempt: 3 },
      {
        type: 'start-failed',
        attempt: 3,
        error: new DownloadError('ERR_ALREADY_RUNNING'),
      },
    ])
    assert.deepEqual(
      [refused.state, refused.fileExists, refused.error, buttonsFor(refused)],
      [
        'paused',
        false,
        'ERR_ALREADY_RUNNING: The task is already running or starting',
        ['resume', 'cancel'],
      ],
    )
    // 不是库抛出的值：只留文案
    const plain = run([
      attempt,
      { type: 'start-failed', attempt: 1, error: new TypeError('boom') },
    ])
    assert.deepEqual(
      [plain.state, plain.error, buttonsFor(plain)],
      ['idle', 'boom', []],
    )
    // 别的启动尝试的失败不动这一行（手测 20 条：对运行中的行又点了一次下载）
    const running = run([attempt, started])
    assert.equal(
      applyEvent(running, {
        type: 'start-failed',
        attempt: 2,
        error: new DownloadError('ERR_ALREADY_RUNNING'),
      }),
      running,
    )
    // 尝试编号对得上、但这一行已经进入运行：同样不动
    assert.equal(
      applyEvent(running, {
        type: 'start-failed',
        attempt: 1,
        error: new Error('late'),
      }),
      running,
    )
    // 编号对不上：不动
    const waiting = run([{ type: 'attempt', attempt: 5 }])
    assert.equal(
      applyEvent(waiting, {
        type: 'start-failed',
        attempt: 4,
        error: new Error('late'),
      }).state,
      'starting',
    )
  })

  test('progress text: unknown size, writing to disk, and the fraction', () => {
    // 手测 10、19 条
    assert.equal(
      progressText('downloading', info({ fileSize: null })),
      '正在获取文件大小…',
    )
    assert.equal(
      progressText('downloading', info({ loaded: 10 * MiB })),
      '正在写入磁盘',
    )
    // 完成或暂停之后不再说「正在写入磁盘」
    assert.equal(
      progressText('completed', info({ loaded: 10 * MiB })),
      '10 MiB / 10 MiB（100%）',
    )
    assert.equal(
      progressText('paused', info({ loaded: 10 * MiB })),
      '10 MiB / 10 MiB（100%）',
    )
    assert.equal(
      progressText('downloading', info({ loaded: MiB })),
      '1 MiB / 10 MiB（10%）',
    )
    assert.equal(
      progressText('downloading', info({ loaded: 3 * MiB + 512 * 1024 + 3 })),
      '3.50 MiB / 10 MiB（35%）',
    )
    assert.equal(
      progressText(
        'downloading',
        info({ fileSize: 3 * GiB, loaded: 650 * MiB }),
      ),
      '650 MiB / 3 GiB（21.1%）',
    )
    assert.equal(
      progressText('completed', info({ fileSize: 0, loaded: 0 })),
      '0 B / 0 B（100%）',
    )
  })

  test('an error is shown with its code, message, HTTP status and sizes; a 401 asks to log in again', () => {
    // 手测 5、18 条
    assert.equal(
      describeError(
        new DownloadError('ERR_HTTP', undefined, { httpStatus: 401 }),
      ),
      'ERR_HTTP: The server replied with a non-retryable status（HTTP 401）。登录已过期，请重新登录后继续',
    )
    assert.equal(
      describeError(
        new DownloadError('ERR_CHUNK_FAILED', 'chunk 2 failed', {
          httpStatus: 500,
        }),
      ),
      'ERR_CHUNK_FAILED: chunk 2 failed（HTTP 500）',
    )
    assert.equal(
      describeError(
        new DownloadError('ERR_SIZE_MISMATCH', undefined, {
          expectedSize: 3 * GiB,
          actualSize: 3 * GiB + 1,
        }),
      ),
      'ERR_SIZE_MISMATCH: The file size reported by the server differs from the known size（应为 3 GiB，实际 3072.00 MiB）',
    )
    assert.equal(
      describeError(new DownloadError('ERR_RANGE_NOT_SUPPORTED')),
      'ERR_RANGE_NOT_SUPPORTED: The server ignored the Range request',
    )
    assert.equal(describeError(new TypeError('boom')), 'boom')
    assert.equal(describeError('plain'), 'plain')
    assert.equal(describeError(null), 'null')
  })

  test('bytes are shown in the largest exact unit', () => {
    assert.deepEqual(
      [
        0,
        1024,
        10 * MiB,
        1200 * MiB,
        3 * GiB,
        3 * MiB + 512 * 1024,
        3 * MiB + 512 * 1024 + 3,
      ].map((bytes) => formatBytes(bytes)),
      ['0 B', '1 KiB', '10 MiB', '1200 MiB', '3 GiB', '3584 KiB', '3.50 MiB'],
    )
  })

  test('the file list is checked before it is shown', () => {
    assert.deepEqual(parseFileList(DEMO_FILES), {
      files: DEMO_FILES.map((file) => ({
        name: file.name,
        size: file.size,
        sha256: file.sha256,
      })),
      problems: [],
    })
    assert.deepEqual(parseFileList('nope'), {
      files: [],
      problems: ['文件列表不是一个数组'],
    })
    const bad = parseFileList([
      { name: '../escape', size: 1, sha256: 'a'.repeat(64) },
      { name: 'ok.bin', size: -1, sha256: 'a'.repeat(64) },
      { name: 'ok.bin', size: 1, sha256: 'xyz' },
      null,
      { name: 'fine.bin', size: 0, sha256: 'b'.repeat(64) },
    ])
    assert.deepEqual(
      bad.files.map((file) => file.name),
      ['fine.bin'],
    )
    assert.deepEqual(bad.problems, [
      '第 1 项的名字不合法',
      'ok.bin 的大小不合法',
      'ok.bin 的 sha-256 不合法',
      '第 4 项的名字不合法',
    ])
  })
})
