/**
 * 演示服务器（方案 3.11）：手测与示例页的载体，不是库的一部分，也不进 npm 包。只用 Node 内置模块。
 *
 * - 静态文件：示例页自己的文件（`examples/vanilla/`，`/` 就是 `index.html`）与包的 `src/`（`/src/…`）。
 *   请求路径先解码、再规范化，解析结果必须落在对应的目录里（含符号链接的真实路径），否则 403。
 * - `GET /api/files`：五个演示文件的名称、大小、sha-256。
 * - `GET /api/download/:name?…`：按 `Range` 流式输出确定性内容（内容出自 `demo-content.mjs`）。不带 `Range`
 *   回 `200` 全量，越界回 `416`。请求头缺 `Authorization` 回 `401`（只看有没有，不校验内容）。
 *   故障参数（可以叠加，不带时服务器行为完全正常）：
 *   - `throttle=<字节/秒>`：限速，便于观察进度；
 *   - `failEvery=<N>`：每 N 个下载请求中断一次连接（`1` 即每个都断），演示失败区间重排与停滞暂停；
 *   - `failRange=<序号>`：序号为 `Range 起点 / 分片大小`（分片大小取库的缺省值）的请求始终回 `500`，
 *     演示缺口优先调度；
 *   - `maxRange=<字节>`：把 Range 响应截短到这个长度以内，`Content-Range` 带实际范围，演示截短自适应；
 *   - `stall=1`：发完响应头后不再发送任何数据，挂住连接，演示空闲超时与看门狗；
 *   - `noRange=1`：忽略 `Range`、总是回 `200` 全文件，演示 `ERR_RANGE_NOT_SUPPORTED`；
 *   - `authFailFrom=<字节>`：`Range` 起点不小于该值的请求一律回 `401`（即使带了 `Authorization`），
 *     演示登录中途过期时「同批其余分片下完、任务立即暂停」。
 *
 * 只监听 `127.0.0.1`（架构第 3 节第 12 条【修订】）：`Authorization` 只是演示，不是真正的鉴权，不该暴露到
 * 局域网；监听地址不提供配置项。`PORT` 环境变量只改端口。
 *
 * 本模块导出 `createDemoServer()`，被测试导入时什么都不监听；只有作为主模块运行时才 `listen`。
 */

import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULTS } from '../../src/defaults.js'
import {
  BLOCK_SIZE,
  DEMO_FILES,
  contentPieces,
  contentSlice,
  demoFileNamed,
} from './demo-content.mjs'

/** @typedef {import('node:http').IncomingMessage} Request */
/** @typedef {import('node:http').Server} Server */
/** @typedef {import('node:http').ServerResponse} ServerResponse */

/** 监听地址，固定不变 */
const HOST = '127.0.0.1'
const DEFAULT_PORT = 5173
/** 示例页自己的目录与包的源码目录 */
const EXAMPLE_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)))
const SRC_DIR = resolve(fileURLToPath(new URL('../../src/', import.meta.url)))
/** `failEvery` 中断连接之前至多先发出的字节数 */
const CUT_AFTER = BLOCK_SIZE

/** 静态文件的 Content-Type */
const CONTENT_TYPES = /** @type {Readonly<Record<string, string>>} */ (
  Object.freeze({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  })
)

/**
 * @typedef {object} DemoServerOptions
 * @property {number} [port] 监听端口，缺省 5173；`0` 让系统挑一个空闲端口（测试用）
 * @property {(line: string) => void} [log] 每个下载请求记一行；缺省不记
 */

/**
 * `createDemoServer()` 的返回值：底层的 `server`，加上 `listen` 与 `close` 两个方法。
 *
 * @typedef {object} DemoServer
 * @property {Server} server 底层的 `http.Server`
 * @property {() => Promise<Server>} listen 在 `127.0.0.1` 的给定端口上开始监听，就绪后 resolve；已经在监听时直接 resolve
 * @property {() => Promise<void>} close 停止监听并断开全部连接（含挂在 `stall` 上的），完成后 resolve
 */

/**
 * 带状态码的应答：`code` 是给使用方看的简短代号。
 */
class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, string>} [headers]
   */
  constructor(status, code, message, headers) {
    super(message)
    this.status = status
    this.code = code
    this.headers = headers
  }
}

/**
 * 发一段 JSON。
 *
 * @param {ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, body, headers) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

/**
 * 只接受 GET，返回解析后的请求地址。
 *
 * @param {Request} req
 * @returns {URL}
 * @throws {HttpError} 405
 */
function readGet(req) {
  if (req.method !== 'GET') {
    throw new HttpError(
      405,
      'method_not_allowed',
      `Only GET is supported for ${req.url ?? '/'}`,
      { Allow: 'GET' },
    )
  }
  return new URL(req.url ?? '/', 'http://demo.invalid')
}

/**
 * 查询参数里的非负整数：缺省时给 `undefined`，给了就必须是不少于 `minimum` 的整数。
 *
 * @param {URLSearchParams} query
 * @param {string} key
 * @param {number} minimum
 * @returns {number | undefined}
 * @throws {HttpError} 400
 */
function integerParam(query, key, minimum) {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) {
    throw new HttpError(
      400,
      'bad_param',
      `${key} must be an integer of at least ${minimum}, got "${raw}"`,
    )
  }
  return value
}

/**
 * 查询参数里的开关：`1` 为真、`0` 为假，缺省为假。
 *
 * @param {URLSearchParams} query
 * @param {string} key
 * @returns {boolean}
 * @throws {HttpError} 400
 */
function flagParam(query, key) {
  const raw = query.get(key)
  if (raw === null || raw === '0') return false
  if (raw === '1') return true
  throw new HttpError(400, 'bad_param', `${key} must be 1 or 0, got "${raw}"`)
}

/**
 * 一次下载请求上的全部故障参数。
 *
 * @typedef {object} FaultOptions
 * @property {number | undefined} throttle
 * @property {number | undefined} failEvery
 * @property {number | undefined} failRange
 * @property {number | undefined} maxRange
 * @property {number | undefined} authFailFrom
 * @property {boolean} stall
 * @property {boolean} noRange
 */

/**
 * @param {URLSearchParams} query
 * @returns {FaultOptions}
 * @throws {HttpError} 400
 */
function readFaultOptions(query) {
  return {
    throttle: integerParam(query, 'throttle', 1),
    failEvery: integerParam(query, 'failEvery', 1),
    failRange: integerParam(query, 'failRange', 0),
    maxRange: integerParam(query, 'maxRange', 1),
    authFailFrom: integerParam(query, 'authFailFrom', 0),
    stall: flagParam(query, 'stall'),
    noRange: flagParam(query, 'noRange'),
  }
}

/**
 * 一个闭区间。
 *
 * @typedef {object} ByteRange
 * @property {number} start
 * @property {number} end
 */

/**
 * 解析单区间的 `Range` 头（`bytes=a-b`、`bytes=a-`、`bytes=-n`）。
 * 没有这个头、或者格式看不懂（包括多区间）时返回 `null`：照 RFC 9110 忽略它、回全量；
 * 起点越界、起点大于终点、后缀长度为 0 时返回 `'unsatisfiable'`。
 *
 * @param {string | undefined} header
 * @param {number} size
 * @returns {ByteRange | 'unsatisfiable' | null}
 */
function parseRange(header, size) {
  if (header === undefined) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, from, to] = match
  if (from === '' && to === '') return null
  if (from === '') {
    // 后缀：最后 n 个字节；整个文件比 n 还短时就是整个文件
    const suffix = Number(to)
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(from)
  const end = to === '' ? size - 1 : Math.min(Number(to), size - 1)
  if (to !== '' && Number(to) < start) return 'unsatisfiable'
  if (start >= size) return 'unsatisfiable'
  return { start, end }
}

/**
 * 一边生成一边写出 `[start, end]` 的内容；`throttle` 给了就限速（字节/秒）。
 * 客户端断开时停止：`res` 的 `close` 事件中止等待，不再排定时器。
 *
 * @param {ServerResponse} res
 * @param {string} name
 * @param {number} start
 * @param {number} end
 * @param {number | undefined} throttle
 */
async function pump(res, name, start, end, throttle) {
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  res.once('error', () => abort.abort())
  const began = performance.now()
  let sent = 0
  try {
    for (const piece of contentPieces(name, start, end + 1)) {
      if (throttle !== undefined) {
        // 按已发送的字节数算出这一片应当发出的时刻
        const due = began + (sent / throttle) * 1000
        await sleep(Math.max(0, due - performance.now()), undefined, {
          signal: abort.signal,
        })
      }
      if (abort.signal.aborted || res.destroyed) return
      if (!res.write(piece)) await once(res, 'drain', { signal: abort.signal })
      sent += piece.length
    }
    res.end()
  } catch (error) {
    // 客户端断开时 `sleep` 与 `once` 以 AbortError 结束：响应随之销毁，不需要处理
    if (!abort.signal.aborted) throw error
  }
}

/**
 * `GET /api/download/:name`。
 *
 * @param {Request} req
 * @param {ServerResponse} res
 * @param {string} name
 * @param {URLSearchParams} query
 * @param {(line: string) => void} log
 * @param {() => number} nextDownloadCount 返回这是第几个下载请求，`failEvery` 按它计数
 */
async function serveDownload(req, res, name, query, log, nextDownloadCount) {
  const file = demoFileNamed(name)
  if (!file) {
    throw new HttpError(404, 'unknown_file', `Unknown demo file: ${name}`)
  }
  const challenge = { 'WWW-Authenticate': 'Bearer realm="demo"' }
  if (req.headers.authorization === undefined) {
    throw new HttpError(
      401,
      'unauthorized',
      'The demo API wants an Authorization header; any value will do',
      challenge,
    )
  }
  const options = readFaultOptions(query)
  const range = options.noRange
    ? null
    : parseRange(req.headers.range, file.size)
  if (range === 'unsatisfiable') {
    log(`416 ${file.name} range not satisfiable`)
    throw new HttpError(
      416,
      'range_not_satisfiable',
      'The requested range is outside the file',
      { 'Content-Range': `bytes */${file.size}` },
    )
  }
  const partial = range !== null
  const start = partial ? range.start : 0
  let end = partial ? range.end : file.size - 1
  // 只截短 Range 响应；`noRange` 的全量响应不截
  if (
    partial &&
    options.maxRange !== undefined &&
    end - start + 1 > options.maxRange
  ) {
    end = start + options.maxRange - 1
  }

  if (
    partial &&
    options.authFailFrom !== undefined &&
    start >= options.authFailFrom
  ) {
    log(`401 ${file.name} auth expired from byte ${options.authFailFrom}`)
    throw new HttpError(
      401,
      'unauthorized',
      'The demo session expired: requests from this offset need a new login',
      challenge,
    )
  }
  const chunkIndex = Math.floor(start / DEFAULTS.chunkSize)
  if (options.failRange === chunkIndex) {
    log(`500 ${file.name} chunk ${chunkIndex} (failRange)`)
    throw new HttpError(
      500,
      'fail_range',
      `Chunk ${chunkIndex} of ${file.name} always fails (failRange)`,
    )
  }

  /** @type {Record<string, string>} */
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${file.name}"`,
    'Content-Length': String(end - start + 1),
    'Access-Control-Expose-Headers': 'Content-Range',
    'Cache-Control': 'no-store',
  }
  if (partial) {
    headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`
  }
  const status = partial ? 206 : 200
  const describe = `${status} ${file.name} bytes ${start}-${end} of ${file.size}`
  res.writeHead(status, headers)

  if (options.stall) {
    // 发完响应头就挂住：不写任何数据，直到客户端断开
    log(`${describe} (stall)`)
    res.flushHeaders()
    return
  }
  const count = nextDownloadCount()
  if (options.failEvery !== undefined && count % options.failEvery === 0) {
    log(`${describe} (connection cut, failEvery=${options.failEvery})`)
    // 先发一部分再断开连接，比 Content-Length 至少少 1 个字节：客户端读到响应体中途出错
    const cutLength = Math.max(0, Math.min(CUT_AFTER, end - start))
    res.write(contentSlice(name, start, start + cutLength), () => res.destroy())
    return
  }
  log(describe)
  await pump(res, file.name, start, end, options.throttle)
}

/**
 * `candidate` 是否不在 `base` 目录里面。
 *
 * @param {string} base
 * @param {string} candidate
 * @returns {boolean}
 */
function isOutside(base, candidate) {
  const rel = relative(base, candidate)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

/**
 * 静态文件：`/src/…` 取包的 `src/`，其余路径取示例页自己的目录，`/` 是 `index.html`。
 * 路径已经在调用方解码；这里先按字面解析一次并要求落在目录里（挡住 `..`），再对真实路径（符号链接解析之后）
 * 要求一次，最后只发送普通文件。
 *
 * @param {ServerResponse} res
 * @param {string} pathname
 * @throws {HttpError} 403、404
 */
async function serveStatic(res, pathname) {
  const underSrc = pathname === '/src' || pathname.startsWith('/src/')
  const root = underSrc ? SRC_DIR : EXAMPLE_DIR
  const rest = underSrc ? pathname.slice('/src'.length) : pathname
  if (rest.length > 1 && rest.endsWith('/')) {
    // 结尾的斜杠只属于目录；目录本来就不发送
    throw new HttpError(404, 'not_found', `No such file: ${pathname}`)
  }
  const target =
    !underSrc && (rest === '/' || rest === '')
      ? resolve(EXAMPLE_DIR, 'index.html')
      : resolve(root, `.${rest}`)
  if (isOutside(root, target)) {
    throw new HttpError(
      403,
      'forbidden',
      'Refusing to serve a path outside the demo roots',
    )
  }
  /** @type {string} */
  let realTarget
  try {
    const [realRoot, found] = await Promise.all([
      realpath(root),
      realpath(target),
    ])
    realTarget = found
    if (isOutside(realRoot, realTarget)) {
      throw new HttpError(
        403,
        'forbidden',
        'Refusing to serve a path outside the demo roots',
      )
    }
  } catch (error) {
    if (isHttpError(error)) throw error
    const code = /** @type {NodeJS.ErrnoException} */ (error).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
      throw new HttpError(404, 'not_found', `No such file: ${pathname}`)
    }
    throw error
  }
  const info = await stat(realTarget)
  if (!info.isFile()) {
    throw new HttpError(404, 'not_found', `Not a file: ${pathname}`)
  }
  res.writeHead(200, {
    'Content-Type':
      CONTENT_TYPES[extname(realTarget).toLowerCase()] ??
      'application/octet-stream',
    'Content-Length': String(info.size),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  })
  createReadStream(realTarget)
    .on('error', () => res.destroy())
    .pipe(res)
}

/**
 * @param {unknown} error
 * @returns {error is HttpError}
 */
function isHttpError(error) {
  return error instanceof HttpError
}

/**
 * 一个请求的全程：路由，把各处的 `HttpError` 变成 JSON 应答。
 *
 * @param {Request} req
 * @param {ServerResponse} res
 * @param {(line: string) => void} log
 * @param {() => number} nextDownloadCount
 */
async function handle(req, res, log, nextDownloadCount) {
  try {
    const url = readGet(req)
    if (url.pathname === '/api/files') {
      sendJson(res, 200, DEMO_FILES)
      return
    }
    const download = /^\/api\/download\/([^/]+)$/.exec(url.pathname)
    if (download) {
      await serveDownload(
        req,
        res,
        decodeURIComponent(download[1]),
        url.searchParams,
        log,
        nextDownloadCount,
      )
      return
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      throw new HttpError(404, 'not_found', `No such API: ${url.pathname}`)
    }
    const pathname = decodeURIComponent(url.pathname)
    if (pathname.includes('\0')) {
      throw new HttpError(
        400,
        'bad_path',
        'The request path contains a NUL byte',
      )
    }
    await serveStatic(res, pathname)
  } catch (error) {
    if (res.headersSent) {
      // 应答已经开始，只能断开连接
      res.destroy()
      return
    }
    if (isHttpError(error)) {
      sendJson(
        res,
        error.status,
        { error: error.code, message: error.message },
        error.headers,
      )
      return
    }
    if (error instanceof URIError) {
      sendJson(res, 400, {
        error: 'bad_path',
        message: 'The request path is not valid percent-encoding',
      })
      return
    }
    log(`500 ${req.method} ${req.url}: ${String(error)}`)
    sendJson(res, 500, {
      error: 'internal',
      message: 'The demo server failed to handle the request',
    })
  }
}

/**
 * 造一个演示服务器（尚未监听）。监听地址固定是 `127.0.0.1`，没有配置项。
 *
 * @param {DemoServerOptions} [options]
 * @returns {DemoServer}
 * @throws {RangeError} `port` 不是 0 到 65535 的整数
 */
export function createDemoServer(options = {}) {
  const { port = DEFAULT_PORT, log = () => {} } = options
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(
      `port must be an integer between 0 and 65535, got ${port}`,
    )
  }
  let downloads = 0
  const server = createServer((req, res) => {
    // 客户端中途断开时响应会出错；各个处理器自己决定怎么收场，这里只保证不让它变成未捕获的异常
    res.on('error', () => {})
    void handle(req, res, log, () => ++downloads)
  })

  /** @type {DemoServer['listen']} */
  const listen = () =>
    new Promise((resolvePromise, reject) => {
      if (server.listening) {
        resolvePromise(server)
        return
      }
      const onError = (/** @type {Error} */ error) => reject(error)
      server.once('error', onError)
      server.listen(port, HOST, () => {
        server.off('error', onError)
        resolvePromise(server)
      })
    })

  /** @type {DemoServer['close']} */
  const close = () =>
    new Promise((resolvePromise) => {
      if (!server.listening) {
        resolvePromise()
        return
      }
      server.close(() => resolvePromise())
      // 挂在 `stall` 上或空闲的连接不会自己结束：全部断开，close 的回调才会触发
      server.closeAllConnections()
    })

  return { server, listen, close }
}

/**
 * `PORT` 环境变量 → 端口。没给时用缺省值；给了就必须是端口号。
 *
 * @param {string | undefined} raw
 * @returns {number}
 * @throws {RangeError}
 */
function portFromEnv(raw) {
  if (raw === undefined || raw === '') return DEFAULT_PORT
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
    throw new RangeError(`PORT must be a port number, got "${raw}"`)
  }
  return Number(raw)
}

/**
 * 命令行入口：读 `PORT`，开始监听，Ctrl+C 时收场。
 *
 * @returns {Promise<number>} 进程的退出码（监听成功时进程由监听中的服务器保持着，不退出）
 */
async function main() {
  let port
  try {
    port = portFromEnv(process.env.PORT)
  } catch (error) {
    console.error(String(error))
    return 2
  }
  const demo = createDemoServer({ port, log: console.log })
  const stop = () => {
    void demo.close().then(() => process.exit(0))
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, stop)
  }
  try {
    const server = await demo.listen()
    const address = server.address()
    const shown =
      address !== null && typeof address === 'object' ? address.port : port
    console.log(
      `Demo server: http://${HOST}:${shown} (same as http://localhost:${shown})`,
    )
    console.log('Press Ctrl+C to stop.')
    return 0
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code
    if (code === 'EADDRINUSE') {
      console.error(
        `Port ${port} is already in use. Stop that process or set PORT=<another port>.`,
      )
    } else {
      console.error(`The demo server could not start: ${String(error)}`)
    }
    return 1
  }
}

/** 只有作为主模块运行（`node examples/vanilla/server.mjs`、`npm run example`）时才监听 */
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  process.exitCode = await main()
}
