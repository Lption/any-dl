#!/usr/bin/env node
/**
 * Vite 冒烟的产物断言。`npm run check:bundler` 用 Vite 构建完 `examples/vite` 之后运行它：
 *
 *   node scripts/check-worker-bundle.mjs <dist 目录>
 *
 * 检查三件事，缺一不可：
 *
 * 1. `index.html` 引用的每个脚本都是 dist 里的文件，那是入口 chunk；
 * 2. 入口 chunk 里每一处 `new Worker("<地址>")`（或 `new Worker(new URL("<地址>", import.meta.url))`）指向的 JS 文件
 *    同时含 `ERR_RANGE_NOT_SUPPORTED` 与数据库名 `large-file-download-in-web`。那是 worker chunk，说明包的代码确实被打进
 *    去了。按入口 chunk 构造 Worker 的地址找，不按字符串全盘找：一页可以构造好几个 Worker（`examples/vite` 有两种
 *    接入方式），别的 chunk 也可能带着这两个字符串（manager 的错误码表与调试日志前缀）；
 * 3. 每个 worker chunk 加载进一个 Worker 环境之后都会自举并应答命令。`src/worker/index.js` 靠模块尾部的顶层语句
 *    自举，只查字符串查不出这条语句有没有被打包工具摇掉，所以真的加载一次：把 dist 里的 JS 文件写进一个临时目录，
 *    在 Node 的 worker 线程里给它一个 `self`（消息转发到线程端口）和 fake-indexeddb，发一条 `list`，等它的应答。
 *    使用方在自己的 Worker 文件里 `import 'large-file-download-in-web/worker'` 时，这一行能不能留住取决于包的
 *    `sideEffects`（`package.json` 把入口列为例外），`examples/vite/download.worker.js` 守的就是这个。
 *
 * 通过时打印每个 worker chunk 的相对路径，退出码 0；断言不成立退出码 1；用法错误退出码 2。第 3 项要用到开发依赖
 * fake-indexeddb（测试也在用它）。
 *
 * 断言部分（`checkWorkerBundle`）与命令行入口（`main`）分开导出，`tests/check-worker-bundle.test.js` 用假的 dist
 * 目录驱动它们。
 */

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

/** `index.html` 里带 `src` 的 `<script>` */
const SCRIPT_TAG = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi
/**
 * 入口 chunk 里构造 Worker 的两种写法：`new Worker("<地址>")`、`new Worker(new URL("<地址>", import.meta.url))`
 * （Vite 的 IIFE 与 ES 两种 worker 格式、Rollup 自己的写法都是这两样）。地址是变量时认不出来，按断言不成立处理。
 */
const WORKER_URL = /new Worker\s*\(\s*(?:new URL\s*\(\s*)?["']([^"']+)["']/g
/** worker chunk 里必须同时出现的两个字符串：一个错误码与数据库名 */
const WORKER_MARKERS = ['ERR_RANGE_NOT_SUPPORTED', 'large-file-download-in-web']
/** 当作 JS 读的文件 */
const JS_FILE = /\.[cm]?js$/
/** worker chunk 加载后多久不应答就判为没有自举 */
const PROBE_TIMEOUT_MS = 5000
/** 带进错误信息里的子进程输出上限 */
const OUTPUT_LIMIT = 500

/**
 * `new Worker()` 的选项。Node 的文档里有 `type`（`'module'` 把入口当 ES 模块加载），@types/node 没有声明它，这里补上。
 *
 * @typedef {import('node:worker_threads').WorkerOptions & { type?: 'classic' | 'module' }} WorkerOptions
 */

/**
 * 断言不成立。脚本自己出的错不是这个类型，原样抛出。
 */
export class CheckError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'CheckError'
  }
}

/**
 * 目录下的全部文件，路径相对这个目录、用斜杠分隔，按字母序。
 *
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {Promise<string[]>}
 */
async function listFiles(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  /** @type {string[]} */
  const files = []
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listFiles(join(dir, entry.name), rel)))
    } else {
      files.push(rel)
    }
  }
  return files.sort()
}

/**
 * 一个地址（页面的 `<script src>`，或入口 chunk 里构造 Worker 的地址）换算成 dist 目录里的相对路径。相对地址按页面
 * 在 dist 里的位置解析，查询串与片段不算；站外的地址不行。页面部署在子路径下时地址会多出一段前缀（Vite 的 `base`），
 * 找不到时按「地址以文件路径结尾」去找。
 *
 * @param {string} src
 * @param {string} page 这个页面在 dist 里的路径
 * @param {string[]} files dist 目录里的全部文件
 * @param {string} what 这个地址属于谁，用在出错时的说明里
 * @returns {string}
 * @throws {CheckError}
 */
function toDistPath(src, page, files, what) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) {
    throw new CheckError(`${what} ${src} is outside dist`)
  }
  const pageDir = page.slice(0, page.lastIndexOf('/') + 1)
  const { pathname } = new URL(
    src.split(/[?#]/)[0] ?? '',
    `https://dist.invalid/${pageDir}`,
  )
  const wanted = pathname.replace(/^\/+/, '')
  if (wanted === '') {
    throw new CheckError(`${what} ${src} has no path`)
  }
  const hits = files.includes(wanted)
    ? [wanted]
    : files.filter((file) => wanted.endsWith(`/${file}`))
  const hit = hits[0]
  if (hit === undefined) {
    throw new CheckError(`${what} ${src} is not in dist`)
  }
  if (hits.length > 1) {
    throw new CheckError(
      `${what} ${src} matches more than one file: ${hits.join(', ')}`,
    )
  }
  return hit
}

/**
 * fake-indexeddb 的 `auto` 入口（把 `indexedDB` 等全局装进当前环境），`file:` 地址。
 *
 * @returns {string}
 * @throws {CheckError} 没有装这个开发依赖
 */
function fakeIndexedDbUrl() {
  /** @type {string} */
  let resolved
  try {
    resolved =
      typeof import.meta.resolve === 'function'
        ? import.meta.resolve('fake-indexeddb/auto')
        : createRequire(import.meta.url).resolve('fake-indexeddb/auto')
  } catch {
    throw new CheckError(
      'fake-indexeddb is not installed; it is a devDependency this check needs',
    )
  }
  // `import.meta.resolve` 给的是地址，`require.resolve` 给的是路径
  return /^[a-z][a-z0-9+.-]*:/i.test(resolved)
    ? resolved
    : pathToFileURL(resolved).href
}

/**
 * 把 worker chunk 加载进 Node 的 worker 线程，发一条 `list`，等它的应答。
 *
 * 线程里没有 Worker 的全局，所以先经 `--import` 预装一小段脚本：造一个 `self`——一个 `EventTarget`，
 * 它的 `postMessage` 转发到线程端口，线程端口收到的消息转成 `message` 事件——再挂上 `fetch`、`performance`、
 * 定时器，`indexedDB` 取自 fake-indexeddb。Worker 全局的成员同时也是全局变量，`postMessage`、
 * `addEventListener`、`removeEventListener` 照样各给一个全局的。入口模块尾部的自举语句认的是
 * `typeof self !== 'undefined'`，在这里成立。chunk 是 IIFE 还是 ES 模块都能这样加载。
 *
 * @param {string} chunkPath worker chunk 的绝对路径
 * @param {number} timeoutMs
 * @returns {Promise<{ reply: Record<string, unknown> }>}
 * @throws {CheckError}
 */
function probeWorkerChunk(chunkPath, timeoutMs) {
  const preload = `
import ${JSON.stringify(fakeIndexedDbUrl())}
import { parentPort } from 'node:worker_threads'
const target = new EventTarget()
target.postMessage = (message) => parentPort.postMessage(message)
parentPort.on('message', (data) => target.dispatchEvent(new MessageEvent('message', { data })))
target.indexedDB = globalThis.indexedDB
target.fetch = globalThis.fetch
target.performance = globalThis.performance
target.setTimeout = globalThis.setTimeout
target.clearTimeout = globalThis.clearTimeout
globalThis.self = target
globalThis.postMessage = target.postMessage
globalThis.addEventListener = target.addEventListener.bind(target)
globalThis.removeEventListener = target.removeEventListener.bind(target)
`
  const preloadUrl = `data:text/javascript,${encodeURIComponent(preload)}`
  return new Promise((resolve, reject) => {
    /** @type {string[]} 线程写到 stdout、stderr 的内容，出错时带进信息里 */
    const output = []
    /** @type {Worker} */
    let worker
    /** 按 ES 模块加载：浏览器里能跑的 worker chunk（IIFE 或 ES 模块）都是合法的模块脚本，不写明的话 Node 按 CommonJS 加载 */
    const options = /** @type {WorkerOptions} */ ({
      type: 'module',
      execArgv: ['--import', preloadUrl],
      stdout: true,
      stderr: true,
    })
    try {
      worker = new Worker(pathToFileURL(chunkPath), options)
    } catch (error) {
      reject(
        new CheckError(
          `the worker chunk could not be loaded: ${String(error)}`,
        ),
      )
      return
    }
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    /** 预装脚本的地址很长，对定位问题没有帮助：信息里换成占位 */
    const brief = (/** @type {string} */ text) =>
      text.replaceAll(preloadUrl, '<preload>')
    /** @param {Error} failure */
    const fail = (failure) => {
      clearTimeout(timer)
      worker.terminate()
      reject(failure)
    }
    const excerpt = () => {
      const text = brief(output.join('')).trim()
      return text === ''
        ? ''
        : ` (worker output: ${text.slice(0, OUTPUT_LIMIT)})`
    }
    worker.stdout?.on('data', (/** @type {Buffer} */ chunk) =>
      output.push(String(chunk)),
    )
    worker.stderr?.on('data', (/** @type {Buffer} */ chunk) =>
      output.push(String(chunk)),
    )
    worker.on('message', (/** @type {unknown} */ message) => {
      const reply =
        typeof message === 'object' && message !== null
          ? /** @type {Record<string, unknown>} */ (message)
          : {}
      if (reply.type === 'crash') {
        const error = /** @type {Record<string, unknown>} */ (reply.error ?? {})
        fail(
          new CheckError(
            `the worker chunk bootstrapped but reported a crash: ${String(error.code)}: ${String(error.message)}`,
          ),
        )
        return
      }
      if (reply.type !== 'reply' || reply.requestId !== 1) return
      if (reply.ok !== true || !Array.isArray(reply.result)) {
        fail(
          new CheckError(
            `the worker chunk answered the list command with something unexpected: ${JSON.stringify(reply)}`,
          ),
        )
        return
      }
      clearTimeout(timer)
      worker.terminate()
      resolve({ reply })
    })
    worker.on('error', (/** @type {Error} */ error) => {
      fail(
        new CheckError(
          brief(
            `the worker chunk threw while loading or running: ${error.message}${excerpt()}`,
          ),
        ),
      )
    })
    worker.on('exit', (/** @type {number} */ code) => {
      fail(
        new CheckError(
          `the worker chunk exited (code ${code}) without answering a command${excerpt()}`,
        ),
      )
    })
    timer = setTimeout(() => {
      fail(
        new CheckError(
          `the worker chunk never answered a command within ${timeoutMs} ms: the bootstrap call at the end of the worker entry (src/worker/index.js) is missing from the bundle`,
        ),
      )
    }, timeoutMs)
    worker.postMessage({ type: 'list', requestId: 1 })
  })
}

/**
 * 断言一个 dist 目录。
 *
 * @param {string} distDir 构建产物目录的绝对路径
 * @param {{ probeTimeoutMs?: number }} [options]
 * @returns {Promise<{ entry: string[], workerChunks: string[], replies: Record<string, unknown>[] }>}
 *          入口 chunk 与每个 worker chunk 相对 dist 目录的路径，以及每个 worker chunk 对 `list` 的应答（顺序相同）
 * @throws {CheckError}
 */
export async function checkWorkerBundle(distDir, options = {}) {
  const { probeTimeoutMs = PROBE_TIMEOUT_MS } = options
  if (!(await stat(distDir).catch(() => null))?.isDirectory()) {
    throw new CheckError(`${distDir} is not a directory`)
  }
  const files = await listFiles(distDir)
  const page = files.find((file) => file === 'index.html')
  if (page === undefined) {
    throw new CheckError(
      `${distDir} has no index.html: nothing was built into it`,
    )
  }
  const html = await readFile(join(distDir, page), 'utf8')
  const scripts = [...html.matchAll(SCRIPT_TAG)].map(
    (match) => match[1] ?? match[2] ?? '',
  )
  if (scripts.length === 0) {
    throw new CheckError(`${page} does not load any script`)
  }
  const entry = scripts.map((src) =>
    toDistPath(src, page, files, "the page's script"),
  )

  /** @type {Map<string, string>} dist 里每个 JS 文件的内容 */
  const sources = new Map()
  for (const file of files) {
    if (JS_FILE.test(file)) {
      sources.set(file, await readFile(join(distDir, file), 'utf8'))
    }
  }

  /** @type {string[]} worker chunk 相对 dist 目录的路径，按入口 chunk 里出现的先后，不重复 */
  const workerChunks = []
  for (const file of entry) {
    const text = sources.get(file) ?? ''
    if (!text.includes('new Worker')) {
      throw new CheckError(
        `the entry chunk ${file} does not construct a Worker (no "new Worker")`,
      )
    }
    const urls = [...text.matchAll(WORKER_URL)].map((match) => match[1] ?? '')
    if (urls.length === 0) {
      throw new CheckError(
        `the entry chunk ${file} constructs a Worker without an address this check can read: expected new Worker("<url>") or new Worker(new URL("<url>", import.meta.url))`,
      )
    }
    for (const url of urls) {
      const chunk = toDistPath(
        url,
        page,
        files,
        `the Worker that the entry chunk ${basename(file)} constructs`,
      )
      if (!workerChunks.includes(chunk)) workerChunks.push(chunk)
    }
  }
  for (const chunk of workerChunks) {
    const text = sources.get(chunk) ?? ''
    const missing = WORKER_MARKERS.filter((marker) => !text.includes(marker))
    if (missing.length > 0) {
      throw new CheckError(
        `the worker chunk ${chunk} does not contain ${missing.join(' nor ')}: the library's worker code is not in it. If it was imported into a worker file of the consuming project, check that the package's "sideEffects" still lists its worker entry`,
      )
    }
  }

  // 换个地方加载。Node 按离文件最近的 `package.json` 决定 `.js` 是 ES 模块还是 CommonJS（没有 `package.json` 时
  // 靠语法探测，Node 22.7 之前没有探测）：dist 在哪个项目里、用哪个版本的 Node 跑这个脚本，都不该影响断言。
  // JS 文件原样写进临时目录，相对位置不变，chunk 之间的相对导入照常成立
  const stage = await mkdtemp(
    join(tmpdir(), 'large-file-download-in-web-bundle-'),
  )
  try {
    await writeFile(join(stage, 'package.json'), '{"type":"module"}')
    for (const [file, text] of sources) {
      const target = join(stage, file)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text)
    }
    /** @type {Record<string, unknown>[]} */
    const replies = []
    for (const chunk of workerChunks) {
      const { reply } = await probeWorkerChunk(
        join(stage, chunk),
        probeTimeoutMs,
      )
      replies.push(reply)
    }
    return { entry, workerChunks, replies }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/**
 * 命令行入口。
 *
 * @param {string[]} args
 * @returns {Promise<number>} 退出码
 */
export async function main(args) {
  const [target, ...extra] = args
  if (target === undefined || extra.length > 0) {
    console.error(
      'usage: node scripts/check-worker-bundle.mjs <dist directory>',
    )
    return 2
  }
  const distDir = resolve(target)
  try {
    const result = await checkWorkerBundle(distDir)
    /** 路径按相对当前目录打印；dist 不在当前目录之下时给绝对路径 */
    const shown = (/** @type {string} */ file) => {
      const rel = relative(process.cwd(), join(distDir, file))
      return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
        ? join(distDir, file)
        : rel.split(sep).join('/')
    }
    for (const chunk of result.workerChunks) {
      console.log(`worker chunk: ${shown(chunk)}`)
    }
    const names = result.entry.map(shown).join(', ')
    console.log(
      result.workerChunks.length === 1
        ? `entry chunk ${names} constructs it; loaded in a worker thread, the chunk bootstraps and answers a command`
        : `entry chunk ${names} constructs them; loaded in worker threads, the chunks bootstrap and answer a command`,
    )
    return 0
  } catch (error) {
    if (!(error instanceof CheckError)) throw error
    console.error(`check-worker-bundle: ${error.message}`)
    return 1
  }
}

/** 只有作为主模块运行时才执行命令行逻辑 */
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  process.exitCode = await main(process.argv.slice(2))
}
