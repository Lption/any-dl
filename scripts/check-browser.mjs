#!/usr/bin/env node
/**
 * 真实浏览器检查（架构 2.7）：用无头 Chrome 把示例页走一遍，场景表在 `SCENARIOS`。零新增依赖，只用 Node 内置模块，
 * 加上 Node 22 起的全局 `WebSocket`（经 `globalThis.WebSocket` 取）连 DevTools 协议。
 *
 *   node scripts/check-browser.mjs [--quick] [--screenshot <路径>]
 *
 * 环境变量：`CHROME_BIN`（浏览器的可执行文件，缺省按平台探测）、`CHROME_NO_SANDBOX=1`（加 `--no-sandbox`，CI 用）。
 * 退出码：0 全部通过；1 有场景失败；2 跑不起来（找不到浏览器、Node 低于 22、参数不对）——不悄悄跳过。
 *
 * 演示服务器（`examples/vanilla/server.mjs`）在本进程里起一个随机端口；Chrome 用临时目录当 `--user-data-dir`、按进程组启动，
 * 结束时整组终止并核对没有遗留，不动用户自己开着的 Chrome。页面里的目录选择器与另存为对话框被替换成 OPFS（源私有文件系统）
 * 的句柄：OPFS 根目录充当用户选的目录。
 *
 * 文件分六段：1 找浏览器；2 参数与报告；3 演示服务器与请求记录；4 启动与连接；5 页面桥；6 场景表（连同运行器与命令行
 * 入口）。第 1、2、3 段和场景表是不碰浏览器、也不起进程的数据或纯函数，`tests/check-browser.test.js` 直接驱动；只有作为
 * 主模块运行时才执行命令行入口。
 */

import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { DEMO_FILES } from '../examples/vanilla/demo-content.mjs'
import { createDemoServer } from '../examples/vanilla/server.mjs'

const MiB = 1024 * 1024

/* ---------------------------------- 1 找浏览器 ---------------------------------- */

/** macOS 上 Chrome 的固定安装位置 */
const MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]
/** Linux 上在 `PATH` 里找的几个名字，依次试 */
const LINUX_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium']
/** Windows 上浏览器相对几个环境变量目录的位置 */
const WINDOWS_KEYS = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']
const WINDOWS_SUBDIRS = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Chromium\\Application\\chrome.exe',
]

/**
 * 找浏览器时读到的环境：环境变量与平台。缺省是当前进程的。
 *
 * @typedef {object} ChromeEnv
 * @property {Record<string, string | undefined>} [env]
 * @property {string} [platform] `process.platform` 的取值
 */

/**
 * `findChrome()` 的结果：找到了给可执行文件的路径，没找到给原因。
 *
 * @typedef {{ ok: true, path: string } | { ok: false, reason: string }} ChromeLookup
 */

/**
 * 文件存在且可执行。
 *
 * @param {string} file
 * @returns {boolean}
 */
function isExecutable(file) {
  try {
    accessSync(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 在 `PATH` 的各个目录里找一个可执行文件。只认绝对路径，空目录跳过。
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} platform
 * @param {string} name
 * @returns {string | undefined}
 */
function findOnPath(env, platform, name) {
  const raw = env.PATH ?? env.Path ?? ''
  const dirs = raw.split(platform === 'win32' ? ';' : delimiter)
  for (const dir of dirs) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (isAbsolute(candidate) && isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * 找浏览器：先看 `CHROME_BIN`，给了就只用它（指错了直接报错，不悄悄换别的）；否则按平台依次试常见位置。
 *
 * @param {ChromeEnv} [options]
 * @returns {ChromeLookup}
 */
export function findChrome({
  env = process.env,
  platform = process.platform,
} = {}) {
  const configured = env.CHROME_BIN
  if (configured !== undefined && configured !== '') {
    const path = resolve(configured)
    if (isExecutable(path)) return { ok: true, path }
    return {
      ok: false,
      reason: `CHROME_BIN does not point to an executable file: ${path}`,
    }
  }
  if (platform === 'darwin') {
    const hit = MAC_CANDIDATES.find(isExecutable)
    if (hit) return { ok: true, path: hit }
  } else if (platform === 'linux') {
    for (const name of LINUX_NAMES) {
      const hit = findOnPath(env, platform, name)
      if (hit !== undefined) return { ok: true, path: hit }
    }
  } else if (platform === 'win32') {
    for (const key of WINDOWS_KEYS) {
      const root = env[key]
      if (root === undefined || root === '') continue
      for (const sub of WINDOWS_SUBDIRS) {
        const candidate = join(root, sub)
        if (isExecutable(candidate)) return { ok: true, path: candidate }
      }
    }
    const hit = findOnPath(env, platform, 'chrome.exe')
    if (hit !== undefined) return { ok: true, path: hit }
  }
  return {
    ok: false,
    reason: `no Chrome or Chromium was found for platform "${platform}"`,
  }
}

/* ---------------------------------- 2 参数与报告 ---------------------------------- */

/** `--quick` 跳过的场景：只有 BH-2（三遍 1200 MiB）。它不在场景表里时什么都不跳 */
const QUICK_SKIP = new Set(['BH-2'])

/**
 * 命令行选项。
 *
 * @typedef {object} CheckOptions
 * @property {boolean} quick 只供任务内部的中间迭代：跳过 `QUICK_SKIP` 里的场景
 * @property {string | undefined} screenshot 另存一张整页图的路径（限速下载途中截）
 */

/**
 * `parseArgs()` 的结果。
 *
 * @typedef {{ ok: true, options: CheckOptions } | { ok: false, exitCode: 2, error: string }} ParsedArgs
 */

const USAGE =
  'usage: node scripts/check-browser.mjs [--quick] [--screenshot <path>]'

/**
 * 解析命令行参数。只认 `--quick` 与 `--screenshot <路径>`，其余一律不对。
 *
 * @param {string[]} argv `process.argv.slice(2)`
 * @returns {ParsedArgs}
 */
export function parseArgs(argv) {
  /** @type {CheckOptions} */
  const options = { quick: false, screenshot: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--quick') {
      options.quick = true
    } else if (arg === '--screenshot' || arg.startsWith('--screenshot=')) {
      if (options.screenshot !== undefined) {
        return { ok: false, exitCode: 2, error: '--screenshot was given twice' }
      }
      const value =
        arg === '--screenshot'
          ? argv[index + 1]
          : arg.slice('--screenshot='.length)
      if (value === undefined || value === '' || value.startsWith('--')) {
        return {
          ok: false,
          exitCode: 2,
          error: '--screenshot needs a file path',
        }
      }
      options.screenshot = value
      if (arg === '--screenshot') index += 1
    } else {
      return { ok: false, exitCode: 2, error: `unknown argument: ${arg}` }
    }
  }
  return { ok: true, options }
}

/**
 * 按 `--quick` 挑出要跑的场景，顺序不变。
 *
 * @param {{ quick?: boolean }} [options]
 * @returns {Scenario[]}
 */
export function selectScenarios({ quick = false } = {}) {
  return quick
    ? SCENARIOS.filter((item) => !QUICK_SKIP.has(item.id))
    : SCENARIOS
}

/**
 * 检查跑不到的部分，方案 3.12 的八条，输出末尾固定列出。文字照抄方案，只去掉了「【修订】」这类文档修订标记、
 * 它们带出的「上一版写成……」说明，以及会随代码漂移的源码行号。每次运行都原样打印，报告如实列出不掩盖。
 */
export const UNCOVERED = Object.freeze([
  '真实的目录选择框、权限框（含选「只读」）、另存为对话框：无头浏览器里由替换过的函数代替。其中两件与本期直接相关、没有任何自动化能看见：① 分块直写续传时「先目录、后文件」里，目录授权之后文件句柄的 `queryPermission()` 是不是已经是 `granted`（3.6 的推断，按 Chromium 的实现，没有实测——是的话刷新后的续传只有一个权限框，不是的话两个）；② 两个权限请求先后落在同一个点击里时，第二个会不会因为用户在第一个框上停留过久、瞬时激活已过期而被浏览器压掉——压掉时续传以 `ERR_PERMISSION_DENIED` 结束，再点一次「继续」即可（目录已授权，只剩文件那一个框）；取消则目标文件不删（`fileRemoved: false`）、分块目录删掉、记录删掉，再没有可重试的记录。`fake-fs.js` 的 `requestPermission()` 无条件返回 `requestOutcome`，不建模用户激活；`check:browser` 跑在 OPFS 句柄上，它们没有 `queryPermission`/`requestPermission`，`ensurePermission()` 直接放行。',
  '用户目录下的文件系统：检查跑在 OPFS 目录下。两者用的是同一套 API，但是否还有实现上的差别（交换文件在用户目录里的命名与位置、复制已有内容的代价、Windows 上空洞是否占用磁盘）本方案没有可靠来源。',
  '用户目录下「重开要复制已有内容」的代价：检查只在 OPFS 目录下量到过它，用户目录下是整份复制还是写时复制、代价多大，随平台实现不同，没有实测；README 里只能写带限定的说法。',
  '单文件直写在慢速磁盘上的表现：每次重开要复制文件里已有的内容（OPFS 目录下的观测），停顿随文件大小增长；检查跑在本机磁盘上，量不出慢盘上的停顿。',
  'Windows 上的任何行为（本机是 macOS，CI 是 Linux）：交换文件在 Windows 上的命名与清运、「流中止之后紧接着删文件或目录」能不能成功、整条路径的长度上限（分块文件比目标文件多一层目录）都没有验证。macOS、Linux 之外的其它平台同样没有；Chrome 只验证运行检查的那一个版本。',
  '磁盘写满、被杀毒软件或另一个程序占着文件、下载期间用户在文件管理器里看到的样子。',
  '持续数小时的下载、内存吃紧时的表现；大于 1200 MiB 的文件（时间成本）。',
  '跨标签页的部分只覆盖「同一浏览器配置里的两个标签页」。',
])

/**
 * 一个场景跑完的结果。
 *
 * @typedef {object} ScenarioResult
 * @property {string} id
 * @property {string} title
 * @property {boolean} ok
 * @property {string} [error] 失败原因
 * @property {string} [detail] 失败时的现场
 * @property {string[]} notes 只记录不断言的量到的数字
 * @property {number} elapsedMs
 */

/**
 * 把结果排成报告：每个场景一行（编号、结论、量到的数字）→ 汇总 → 「未覆盖」清单。
 *
 * @param {{ results: ScenarioResult[], elapsedMs: number, uncovered?: readonly string[] }} report
 * @returns {string}
 */
export function formatReport({ results, elapsedMs, uncovered = UNCOVERED }) {
  const lines = []
  for (const result of results) {
    const verdict = result.ok ? 'PASS' : 'FAIL'
    const measured =
      result.notes.length > 0 ? `  ${result.notes.join('；')}` : ''
    lines.push(
      `${result.id}  ${verdict}  ${result.title}${measured}  (${(result.elapsedMs / 1000).toFixed(1)} s)`,
    )
    if (!result.ok && result.error) {
      lines.push(`      ${result.error}`)
      if (result.detail) {
        for (const line of result.detail.split('\n'))
          lines.push(`      ${line}`)
      }
    }
  }
  const failed = results.filter((result) => !result.ok).length
  lines.push('')
  lines.push(
    `${results.length - failed} of ${results.length} scenarios passed in ${(elapsedMs / 1000).toFixed(1)} s`,
  )
  lines.push('')
  lines.push('未覆盖（本检查跑不到、如实列出的部分）：')
  for (const item of uncovered) lines.push(`- ${item}`)
  return lines.join('\n')
}

/* ---------------------------------- 3 演示服务器与请求记录 ---------------------------------- */

/**
 * 一次下载请求的记录，从演示服务器的 `log` 行里解析出来。
 *
 * @typedef {object} RequestRecord
 * @property {number} seq 第几个请求，从 0 起
 * @property {number} at `Date.now()`
 * @property {number} status HTTP 状态码
 * @property {string} file 文件名
 * @property {number} start 请求到的范围起点（闭区间）
 * @property {number} end 范围终点
 * @property {number} size 文件大小
 * @property {string} note `stall`、`connection cut, …` 这类附注；没有时是空串
 * @property {string} line 原始的一行
 */

/** `206 demo-10MiB.bin bytes 0-1048575 of 10485760`、`… (stall)` 这一行 */
const RANGE_LINE = /^(\d{3}) (\S+) bytes (\d+)-(\d+) of (\d+)(?: \((.*)\))?$/

/**
 * 解析演示服务器的一行日志。与下载请求无关的行（静态文件、内部错误）返回 `null`。
 *
 * @param {string} line
 * @param {number} [seq]
 * @param {number} [at]
 * @returns {RequestRecord | null}
 */
export function parseRequestLine(line, seq = 0, at = 0) {
  const match = RANGE_LINE.exec(line)
  if (!match) return null
  return {
    seq,
    at,
    status: Number(match[1]),
    file: /** @type {string} */ (match[2]),
    start: Number(match[3]),
    end: Number(match[4]),
    size: Number(match[5]),
    note: match[6] ?? '',
    line,
  }
}

/**
 * 请求记录：交给 `createDemoServer({ log })` 的 `log` 就取自这里。
 *
 * @typedef {object} RequestLog
 * @property {(line: string) => void} log 演示服务器每个下载请求调一次
 * @property {() => number} mark 记下现在的位置
 * @property {(mark: number) => RequestRecord[]} after 某个位置之后的记录
 * @property {() => RequestRecord[]} all 全部记录
 */

/**
 * 造一份请求记录。
 *
 * @returns {RequestLog}
 */
export function createRequestLog() {
  /** @type {RequestRecord[]} */
  const records = []
  return {
    log(line) {
      const record = parseRequestLine(line, records.length, Date.now())
      if (record) records.push(record)
    },
    mark: () => records.length,
    after: (mark) => records.slice(mark),
    all: () => records.slice(),
  }
}

/**
 * 在途请求数的峰值：挂在演示服务器的 `http.Server` 上数，不改 `server.mjs`。只数下载请求
 * （页面自己的静态文件请求不算）。
 *
 * @typedef {object} InFlight
 * @property {() => number} active 现在有几个下载请求没结束
 * @property {() => number} peak 自上次重置以来同时最多有几个
 * @property {() => void} resetPeak 把峰值重置成现在的在途数
 */

/**
 * @param {import('node:http').Server} server
 * @returns {InFlight}
 */
export function trackInFlight(server) {
  let active = 0
  let peak = 0
  server.on('request', (req, res) => {
    if (!(req.url ?? '').startsWith('/api/download/')) return
    active += 1
    peak = Math.max(peak, active)
    res.once('close', () => {
      active -= 1
    })
  })
  return {
    active: () => active,
    peak: () => peak,
    resetPeak: () => {
      peak = active
    },
  }
}

/* ---------------------------------- 4 启动与连接 ---------------------------------- */

/**
 * DevTools 协议的错误应答。
 */
class CdpError extends Error {
  /**
   * @param {{ code?: number, message?: string, data?: unknown }} error
   * @param {string} method
   */
  constructor(error, method) {
    super(
      `${method} failed: ${error.message ?? 'DevTools error'}${error.data === undefined ? '' : ` (${String(error.data)})`}`,
    )
    this.name = 'CdpError'
    this.cdpCode = error.code
  }
}

/**
 * `GET http://127.0.0.1:<port><path>`，按 JSON 解析应答（DevTools 的 `/json/version`、`/json/list`）。
 *
 * @param {number} port
 * @param {string} path
 * @returns {Promise<any>}
 * @throws {Error} 连不上或应答不是 JSON
 */
function fetchJson(port, path) {
  return new Promise((resolvePromise, reject) => {
    const request = get({ host: '127.0.0.1', port, path }, (response) => {
      /** @type {Uint8Array[]} */
      const chunks = []
      response.on('data', (/** @type {Uint8Array} */ chunk) =>
        chunks.push(chunk),
      )
      response.on('end', () => {
        try {
          resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(
            new Error(
              `the DevTools endpoint answered ${path} with something that is not JSON: ${String(error)}`,
            ),
          )
        }
      })
    })
    request.on('error', (error) =>
      reject(
        new Error(`the DevTools endpoint is not reachable: ${String(error)}`),
      ),
    )
  })
}

/**
 * DevTools 协议连接上的一个会话：浏览器级命令不带 `sessionId`，附着到某个目标上的命令带。
 */
class Session {
  /**
   * @param {Cdp} cdp
   * @param {string} [sessionId]
   */
  constructor(cdp, sessionId) {
    this.cdp = cdp
    this.sessionId = sessionId
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<any>}
   */
  send(method, params) {
    return this.cdp.send(method, params, this.sessionId)
  }

  /**
   * 订阅这个会话上的一个事件，返回取消订阅的函数。
   *
   * @param {string} method
   * @param {(params: Record<string, any>) => void} listener
   * @returns {() => void}
   */
  on(method, listener) {
    return this.cdp.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) listener(params)
    })
  }
}

/**
 * 一个极小的 DevTools 协议客户端：`send(method, params)` 按序号关联应答，`on(event)` 订阅事件。
 *
 * @typedef {object} Cdp
 * @property {Promise<void>} opened 连接建立
 * @property {(method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>} send
 * @property {(method: string, listener: (params: Record<string, any>, sessionId: string | undefined) => void) => () => void} on
 * @property {() => void} close 关掉连接（挂着的调用全部以错误结束）
 */

/**
 * 连上一个 DevTools 协议地址。
 *
 * @param {string} url `webSocketDebuggerUrl`
 * @returns {Cdp}
 */
function connectCdp(url) {
  const Socket = globalThis.WebSocket
  const socket = new Socket(url)
  /** @type {Map<number, { method: string, resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map()
  /** @type {Map<string, Set<(params: Record<string, any>, sessionId: string | undefined) => void>>} */
  const listeners = new Map()
  let nextId = 1
  let closed = false

  /**
   * @param {string} reason
   */
  const failPending = (reason) => {
    for (const entry of pending.values()) entry.reject(new Error(reason))
    pending.clear()
  }

  /** @type {Promise<void>} */
  const opened = new Promise((resolvePromise, reject) => {
    socket.addEventListener('open', () => resolvePromise())
    socket.addEventListener('error', () =>
      reject(new Error(`could not connect to the DevTools endpoint ${url}`)),
    )
    socket.addEventListener('close', () => {
      closed = true
      failPending('the DevTools connection is closed')
    })
  })
  socket.addEventListener('message', (/** @type {MessageEvent} */ event) => {
    /** @type {any} */
    const message = JSON.parse(String(event.data))
    if (typeof message.id === 'number') {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new CdpError(message.error, entry.method))
      else entry.resolve(message.result)
      return
    }
    if (typeof message.method !== 'string') return
    for (const listener of listeners.get(message.method) ?? []) {
      listener(message.params ?? {}, message.sessionId)
    }
  })

  return {
    opened,
    async send(method, params = {}, sessionId) {
      await opened
      if (closed) throw new Error('the DevTools connection is closed')
      const id = nextId
      nextId += 1
      /** @type {Record<string, unknown>} */
      const message = { id, method, params }
      if (sessionId !== undefined) message.sessionId = sessionId
      return new Promise((resolvePromise, reject) => {
        pending.set(id, { method, resolve: resolvePromise, reject })
        socket.send(JSON.stringify(message))
      })
    },
    on(method, listener) {
      const set = listeners.get(method) ?? new Set()
      set.add(listener)
      listeners.set(method, set)
      return () => {
        set.delete(listener)
      }
    },
    close() {
      closed = true
      failPending('the DevTools connection is closed')
      socket.close()
    },
  }
}

/* ------------------------------ 4（续）标签页与浏览器 ------------------------------ */

/**
 * 场景里的断言不成立、或等待超时。
 */
export class CheckFailure extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'CheckFailure'
  }
}

/**
 * 给一个 promise 加上限时。先到的是超时就以 `message` reject。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, message) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${message} (after ${ms} ms)`)),
      ms,
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 轮询到 `probe()` 返回真值为止，有上限；超时按场景失败收场。
 *
 * @template T
 * @param {() => Promise<T | false | null | undefined>} probe
 * @param {{ timeoutMs: number, label: string, intervalMs?: number }} options
 * @returns {Promise<T>}
 * @throws {CheckFailure} 超时
 */
async function waitUntil(probe, options) {
  const { timeoutMs, label, intervalMs = 50 } = options
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() >= deadline) {
      throw new CheckFailure(
        `timed out after ${timeoutMs} ms waiting for ${label}`,
      )
    }
    await sleep(intervalMs)
  }
}

/**
 * 页面里一次异常的文本。
 *
 * @param {Record<string, any>} details `Runtime.exceptionThrown` 的 `exceptionDetails`
 * @returns {string}
 */
function describeException(details) {
  const exception = details.exception ?? {}
  return String(
    exception.description ??
      exception.value ??
      details.text ??
      'unknown exception',
  )
}

/** 页面状态：`ready` 示例页可用、`unsupported` 浏览器能力不够、`loading` 还在加载 */
const READY_EXPRESSION = `(() => {
  const support = document.querySelector('#support')
  if (!support) return 'loading'
  if (support.classList.contains('unsupported')) return 'unsupported'
  const bridge = window.__check
  const ready = Boolean(bridge && bridge.manager && document.querySelector('#files button'))
  return ready ? 'ready' : 'loading'
})()`

/** 等页面加载、DevTools 命令应答的上限 */
const PAGE_TIMEOUT_MS = 30 * 1000
/** 等示例页变成可用（模块加载、文件列表出来）的上限 */
const READY_TIMEOUT_MS = 20 * 1000
/** 等 Chrome 写出 `DevToolsActivePort` 的上限 */
const START_TIMEOUT_MS = 30 * 1000
/** `Browser.close` 之后等进程自己退出的上限，超过就按进程组强杀 */
const EXIT_TIMEOUT_MS = 5 * 1000
/** 留着的 Chrome stderr 行数 */
const STDERR_LINES = 30

/**
 * 一个标签页：附着到一个页面目标上的会话，加上检查用得着的几个动作。页面上抛出的异常收在 `errors` 里。
 *
 * @typedef {object} Tab
 * @property {string} targetId
 * @property {string[]} errors 页面里未捕获的异常（`Runtime.exceptionThrown`）
 * @property {() => Promise<void>} init 打开 Page、Runtime 两个域，装上页面桥（刷新之后仍然生效）
 * @property {(expression: string) => Promise<any>} evaluate 在页面里求值（等它的 promise），结果按值传回；页面里抛错时 reject
 * @property {(name: string, ...args: unknown[]) => Promise<any>} call 调页面桥 `window.__check` 上的一个函数
 * @property {(url: string) => Promise<void>} navigate 导航并等 `load`
 * @property {() => Promise<void>} reload 刷新并等 `load`
 * @property {() => Promise<void>} ready 等示例页可用；浏览器能力不够时 reject
 * @property {(selector: string) => Promise<void>} click 点一个元素
 * @property {(fileName: string) => Promise<void>} clickDownload 点文件列表里这一项的「下载」
 * @property {(fileName: string, kind: 'pause' | 'resume' | 'cancel' | 'overwrite') => Promise<void>} clickRowButton 点任务行上的一个按钮；按钮没显示时 reject
 * @property {(fileName: string) => Promise<string | null>} rowStatus 任务行状态那一格的文字；没有这一行时 `null`
 * @property {(id: string, checked: boolean) => Promise<void>} setCheckbox 勾选框设成要的状态（经点击，和真人操作一样）
 * @property {(path: string) => Promise<void>} screenshot 整页截图，存成 PNG
 * @property {() => string[]} takeErrors 取走到目前为止的页面异常
 */

/**
 * 造一个标签页。
 *
 * @param {Cdp} cdp
 * @param {string} sessionId 附着到页面目标上的会话 id
 * @param {string} targetId
 * @returns {Tab}
 */
function createTab(cdp, sessionId, targetId) {
  const session = new Session(cdp, sessionId)
  /** @type {string[]} */
  const errors = []
  session.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    errors.push(describeException(exceptionDetails ?? {}))
  })

  /**
   * @param {string} method
   * @param {number} timeoutMs
   * @returns {Promise<Record<string, any>>} 事件参数
   */
  function waitForEvent(method, timeoutMs) {
    return new Promise((resolvePromise, reject) => {
      /** @type {() => void} */
      let off = () => {}
      const timer = setTimeout(() => {
        off()
        reject(
          new Error(`timed out after ${timeoutMs} ms waiting for ${method}`),
        )
      }, timeoutMs)
      off = session.on(method, (params) => {
        clearTimeout(timer)
        off()
        resolvePromise(params)
      })
    })
  }

  return {
    targetId,
    errors,
    async init() {
      await session.send('Page.enable')
      await session.send('Runtime.enable')
      // 刷新之后仍然生效：第一期冒烟踩过的坑（监听登记晚了）就靠它
      await session.send('Page.addScriptToEvaluateOnNewDocument', {
        source: PAGE_BRIDGE,
      })
    },
    async evaluate(expression) {
      const result = await session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) {
        throw new Error(
          `the page threw: ${describeException(result.exceptionDetails)}`,
        )
      }
      return result.result.value
    },
    async call(name, ...args) {
      const list = args.map((arg) => JSON.stringify(arg)).join(', ')
      return this.evaluate(
        `(() => { const bridge = window.__check; if (!bridge) throw new Error('the page bridge is not installed'); return bridge[${JSON.stringify(name)}](${list}) })()`,
      )
    },
    async navigate(url) {
      const loaded = waitForEvent('Page.loadEventFired', PAGE_TIMEOUT_MS)
      const result = await session.send('Page.navigate', { url })
      if (result.errorText) {
        throw new Error(
          `navigation to ${url} failed: ${String(result.errorText)}`,
        )
      }
      await loaded
    },
    async reload() {
      const loaded = waitForEvent('Page.loadEventFired', PAGE_TIMEOUT_MS)
      await session.send('Page.reload', { ignoreCache: true })
      await loaded
    },
    async ready() {
      const state = await waitUntil(
        async () => {
          // `loading` 不是终态：只有 `ready` 与 `unsupported` 才算等到
          const seen = await this.evaluate(READY_EXPRESSION)
          return seen === 'ready' || seen === 'unsupported' ? seen : false
        },
        {
          timeoutMs: READY_TIMEOUT_MS,
          label: 'the example page to become ready',
        },
      )
      if (state !== 'ready') {
        throw new CheckFailure(
          state === 'unsupported'
            ? 'the example page reports that this browser is not supported'
            : `the example page is in an unexpected state: ${String(state)}`,
        )
      }
    },
    click(selector) {
      return this.evaluate(
        `(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('no element matches ' + ${JSON.stringify(selector)}); element.click() })()`,
      )
    },
    clickDownload(fileName) {
      return this.evaluate(
        `(() => { const item = [...document.querySelectorAll('#files li')].find((li) => li.querySelector('.name')?.textContent === ${JSON.stringify(fileName)}); const button = item && item.querySelector('button'); if (!button) throw new Error('no download button for ' + ${JSON.stringify(fileName)}); if (button.disabled) throw new Error('the download button for ' + ${JSON.stringify(fileName)} + ' is disabled'); button.click() })()`,
      )
    },
    clickRowButton(fileName, kind) {
      return this.evaluate(
        `(() => { const row = [...document.querySelectorAll('#tasks li.task')].find((li) => li.querySelector('.name')?.textContent === ${JSON.stringify(fileName)}); if (!row) throw new Error('no task row for ' + ${JSON.stringify(fileName)}); const button = row.querySelector('button.' + ${JSON.stringify(kind)}); if (!button) throw new Error('no ' + ${JSON.stringify(kind)} + ' button on the row'); if (button.hidden || button.disabled) throw new Error('the ' + ${JSON.stringify(kind)} + ' button on the row is not available'); button.click() })()`,
      )
    },
    rowStatus(fileName) {
      return this.evaluate(
        `(() => { const row = [...document.querySelectorAll('#tasks li.task')].find((li) => li.querySelector('.name')?.textContent === ${JSON.stringify(fileName)}); return row ? row.querySelector('.status').textContent : null })()`,
      )
    },
    setCheckbox(id, checked) {
      return this.evaluate(
        `(() => { const box = document.getElementById(${JSON.stringify(id)}); if (!box) throw new Error('no #' + ${JSON.stringify(id)}); if (box.checked !== ${checked}) box.click(); if (box.checked !== ${checked}) throw new Error('#' + ${JSON.stringify(id)} + ' did not toggle') })()`,
      )
    },
    async screenshot(path) {
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
      })
      await writeFile(path, Buffer.from(String(data), 'base64'))
    },
    takeErrors() {
      return errors.splice(0, errors.length)
    },
  }
}

/**
 * 启动 Chrome 的参数：无头、随机调试端口、临时用户目录；去掉首次运行与后台联网。
 *
 * @param {string} userDataDir
 * @param {boolean} noSandbox
 * @returns {string[]}
 */
function chromeArgs(userDataDir, noSandbox) {
  return [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--mute-audio',
    '--window-size=1280,1000',
    ...(noSandbox ? ['--no-sandbox'] : []),
    'about:blank',
  ]
}

/**
 * 进程组还在不在（信号 0 只探测、不发送）。
 *
 * @param {number} pid 进程组首进程的 pid
 * @returns {boolean}
 */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') {
      return false
    }
    throw error
  }
}

/**
 * 等 Chrome 写出 `DevToolsActivePort`（第一行是端口）。Chrome 先退出了、或者根本没起起来，就带着原因报错。
 *
 * @param {string} file
 * @param {{ stopped: () => string | null, stderr: () => string }} child `stopped` 给出浏览器的进程已经不在了的原因
 * @returns {Promise<number>}
 * @throws {Error}
 */
async function waitForDevToolsPort(file, child) {
  const deadline = Date.now() + START_TIMEOUT_MS
  /** @type {string | null} */
  let stopped = null
  while (Date.now() < deadline && (stopped = child.stopped()) === null) {
    const text = await readFile(file, 'utf8').catch(() => null)
    const port = Number(text === null ? NaN : text.split('\n')[0])
    if (Number.isInteger(port) && port > 0) return port
    await sleep(100)
  }
  const output = child.stderr().trim()
  const why =
    stopped ??
    `the browser did not open a DevTools port within ${START_TIMEOUT_MS} ms`
  throw new Error(
    `${why}${output === '' ? '' : `; its stderr ended with:\n${output}`}`,
  )
}

/**
 * 启动起来的浏览器。
 *
 * @typedef {object} Browser
 * @property {string} version `Browser` 版本串，写进报告
 * @property {() => Promise<Tab>} mainPage 初始的那个页面目标
 * @property {(url: string) => Promise<Tab>} openTab 在同一个浏览器配置里新开一个标签页并导航
 * @property {(targetId: string) => Promise<void>} closeTab 关掉一个标签页
 * @property {() => Promise<void>} close 关浏览器、整组终止、核对没有遗留、删临时目录
 */

/**
 * 启动浏览器并连上它的 DevTools 端点。按进程组启动（`detached`），收场时整组终止，不动用户自己开着的 Chrome。
 * 启动失败时先收场再抛。
 *
 * @param {string} chromePath
 * @param {{ noSandbox?: boolean }} [options]
 * @returns {Promise<Browser>}
 * @throws {Error} 起不来、连不上
 */
export async function launchBrowser(chromePath, { noSandbox = false } = {}) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'any-dl-browser-'))
  /** @type {import('node:child_process').ChildProcess} */
  let child
  try {
    child = spawn(chromePath, chromeArgs(userDataDir, noSandbox), {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    })
  } catch (error) {
    // 可执行文件起了进程就报错（ENOEXEC 之类）：还没进到要收场的那一段，临时目录自己删
    await rm(userDataDir, { recursive: true, force: true })
    throw error
  }
  /** @type {string[]} */
  const stderr = []
  child.stderr?.on('data', (/** @type {Buffer} */ chunk) => {
    stderr.push(String(chunk))
    if (stderr.length > STDERR_LINES) stderr.shift()
  })
  let hasExited = false
  let spawnError = /** @type {Error | null} */ (null)
  const exit = new Promise(
    (
      /** @type {(value: { code: number | null, signal: NodeJS.Signals | null }) => void} */ resolve,
    ) =>
      child.once('exit', (code, signal) => {
        hasExited = true
        resolve({ code, signal })
      }),
  )
  child.once('error', (error) => {
    // 没起起来（可执行文件不对之类）：没有这个进程，也就没有退出事件
    spawnError = error
    hasExited = true
  })
  /** 浏览器的进程已经不在了的原因；还在时是 `null` */
  const stopped = () =>
    spawnError
      ? `the browser could not be started: ${spawnError.message}`
      : hasExited
        ? 'the browser exited before it opened a DevTools port'
        : null
  /** @type {Cdp | null} */
  let cdp = null
  /** 收场只做一次：终止信号与正常的 `finally` 可能都要收场 */
  let closing = null

  const closeOnce = async () => {
    if (cdp !== null && !hasExited) {
      // 先客气地关：让 Chrome 自己收尾
      await withTimeout(
        cdp.send('Browser.close'),
        EXIT_TIMEOUT_MS,
        'Browser.close',
      ).catch(() => {})
    }
    // 没起起来（`spawn` 出错）时没有进程可等；进程组还在才整组强杀
    if (!hasExited && child.pid !== undefined) {
      const gone = await withTimeout(
        exit.then(() => true),
        EXIT_TIMEOUT_MS,
        'the browser to exit',
      ).catch(() => false)
      if (!gone) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // 组已经不在了
        }
        await withTimeout(
          exit.then(() => true),
          EXIT_TIMEOUT_MS,
          'the browser to exit',
        ).catch(() => false)
      }
    }
    cdp?.close()
    if (child.pid !== undefined && groupAlive(child.pid)) {
      throw new Error(
        `Chrome (process group ${child.pid}) is still running after the check`,
      )
    }
    await rm(userDataDir, { recursive: true, force: true })
  }
  const close = () => {
    closing ??= closeOnce()
    return closing
  }

  try {
    const port = await waitForDevToolsPort(
      join(userDataDir, 'DevToolsActivePort'),
      {
        stopped,
        stderr: () => stderr.join(''),
      },
    )
    const version = await fetchJson(port, '/json/version')
    const endpoint = version.webSocketDebuggerUrl
    if (typeof endpoint !== 'string') {
      throw new Error('the DevTools endpoint reports no webSocketDebuggerUrl')
    }
    const connection = connectCdp(endpoint)
    cdp = connection
    await connection.opened
    const browser = new Session(connection)

    /**
     * @param {string} targetId
     * @returns {Promise<Tab>}
     */
    const attach = async (targetId) => {
      const { sessionId } = await browser.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      })
      const tab = createTab(connection, sessionId, targetId)
      await tab.init()
      return tab
    }

    return {
      version: String(version.Browser ?? 'unknown'),
      async mainPage() {
        const { targetInfos } = await browser.send('Target.getTargets')
        const page = /** @type {{ targetId: string, type: string }[]} */ (
          targetInfos
        ).find((target) => target.type === 'page')
        if (!page) throw new Error('the browser has no page target')
        return attach(page.targetId)
      },
      async openTab(url) {
        const { targetId } = await browser.send('Target.createTarget', {
          url: 'about:blank',
        })
        const tab = await attach(targetId)
        await tab.navigate(url)
        return tab
      },
      closeTab: async (targetId) => {
        await browser.send('Target.closeTarget', { targetId })
      },
      close,
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

/* ---------------------------------- 5 页面桥 ---------------------------------- */

/**
 * 页面桥：`Page.addScriptToEvaluateOnNewDocument` 注入的页面脚本的全文（刷新之后仍然生效），见 `PAGE_BRIDGE`。
 *
 * 它替换两个选择器（目录选择器交出 OPFS 根目录，充当用户选的目录；另存为在根目录里建出或取回同名文件），并在
 * `window.__check` 上装检查用的辅助函数：流式计算 sha-256、数 IndexedDB 两个表里的记录、列 OPFS 目录、清场、
 * 事件收集器（manager 一出现就订阅它的七个事件，脚本经 `Runtime.evaluate` 轮询，不睡固定时间）。
 *
 * 这是一个自成一体的函数：除了参数不用模块里的任何东西，源码原样进页面（`PAGE_BRIDGE`）；所以它在这里被类型检查和
 * lint。页面的全局对象是它的参数 `view`，缺省是当前的全局对象（在页面里就是 `window`）；测试传一个假对象直接调它。
 * 导出只为测试，命令行入口不调它。
 * 两个规矩：
 * - 清场只清表、不删库。Worker 入口只在自举时打开一次连接，每个连接都挂着 `onversionchange` 主动断开；
 *   删库会把当前 Worker 的连接关掉且不会重开，之后它的所有存储操作都以 `ERR_STORAGE` 失败，直到页面刷新——
 *   场景表面上照样「下完」，却是每一步落库都在失败。清表不触发 `versionchange`，别的连接不受影响。
 * - 库名与分块目录的后缀经动态 `import()` 读页面模块 `/src/defaults.js` 的 `CONSTANTS`，不写死（库名本期改了）。
 *
 * @typedef {Window & typeof globalThis & {
 *   showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>,
 *   showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>,
 * }} PageGlobal 页面的全局对象；两个文件选择器 lib.dom 没有声明，在这里补上
 *
 * @typedef {FileSystemDirectoryHandle & {
 *   entries(): AsyncIterableIterator<[string, FileSystemHandle]>,
 * }} IterableDirectoryHandle 目录句柄；`entries()` lib.dom 没有声明，在这里补上
 */
export function pageBridge(view = /** @type {PageGlobal} */ (globalThis)) {
  /** OPFS 根目录，充当用户选的目录 */
  const rootDirectory = async () =>
    /** @type {IterableDirectoryHandle} */ (
      await view.navigator.storage.getDirectory()
    )

  // 两个选择器
  view.showDirectoryPicker = async () => rootDirectory()
  view.showSaveFilePicker = async ({ suggestedName } = {}) => {
    if (typeof suggestedName !== 'string' || suggestedName === '') {
      throw new DOMException(
        'showSaveFilePicker needs a suggestedName',
        'TypeError',
      )
    }
    return (await rootDirectory()).getFileHandle(suggestedName, {
      create: true,
    })
  }

  /* ---------------- 库名与常量 ---------------- */

  /** 页面模块的地址：演示服务器把包的 `src/` 挂在 `/src/` 下 */
  const moduleUrl = ['/src/', 'defaults.js'].join('')
  /** @type {Promise<any> | null} */
  let constantsPromise = null
  const constants = () => {
    if (constantsPromise === null) {
      constantsPromise = import(moduleUrl).then(
        (module) =>
          /** @type {{ CONSTANTS: Record<string, unknown> }} */ (module)
            .CONSTANTS,
      )
    }
    return constantsPromise
  }

  /* ---------------- IndexedDB：只清表、不删库 ---------------- */

  const STORES = ['tasks', 'chunks']
  /** 等 Worker 把库建出来的上限（毫秒） */
  const DATABASE_TIMEOUT_MS = 10 * 1000

  /**
   * 在当前版本上打开库（不带版本号、不带升级回调：表由库自己的 Worker 建）。
   */
  async function openDatabase() {
    const name = (await constants()).DB_NAME
    const deadline = performance.now() + DATABASE_TIMEOUT_MS
    for (;;) {
      const known = await view.indexedDB.databases()
      if (known.some((info) => info.name === name)) break
      if (performance.now() >= deadline) {
        throw new Error(`the database ${String(name)} does not exist yet`)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return new Promise((resolve, reject) => {
      const request = view.indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () =>
        reject(
          request.error ??
            new Error(`could not open the database ${String(name)}`),
        )
    })
  }

  /**
   * 在两个表上开一个事务，等它结束才落定：提交成功 resolve，中止或出错 reject。请求的结果先收进 `holder`。
   *
   * @param {IDBTransactionMode} mode
   * @param {(tx: IDBTransaction) => unknown} body
   * @returns {Promise<unknown>}
   */
  function transact(mode, body) {
    return openDatabase().then(
      (db) =>
        new Promise((resolve, reject) => {
          /** @type {IDBTransaction} */
          let tx
          try {
            tx = db.transaction(STORES, mode)
          } catch (error) {
            db.close()
            reject(error)
            return
          }
          /** @type {{ value: unknown }} */
          const out = { value: undefined }
          tx.oncomplete = () => {
            db.close()
            resolve(out.value)
          }
          tx.onabort = () => {
            db.close()
            reject(
              tx.error ?? new Error('the IndexedDB transaction was aborted'),
            )
          }
          try {
            out.value = body(tx)
          } catch (error) {
            try {
              tx.abort()
            } catch {
              // 事务已经结束，不会再发 abort 事件
            }
            db.close()
            reject(error)
          }
        }),
    )
  }

  /**
   * 请求成功时把结果收进 `holder.value`。
   *
   * @param {IDBRequest} request
   * @param {{ value: unknown }} holder
   */
  function collect(request, holder) {
    request.onsuccess = () => {
      holder.value = request.result
    }
  }

  /** 两个表里各有几条记录 */
  async function idbCounts() {
    const tasks = { value: 0 }
    const chunks = { value: 0 }
    await transact('readonly', (tx) => {
      collect(tx.objectStore('tasks').count(), tasks)
      collect(tx.objectStore('chunks').count(), chunks)
    })
    return { tasks: Number(tasks.value), chunks: Number(chunks.value) }
  }

  /** `chunks` 表里的分片范围（闭区间），按起点升序 */
  async function idbChunkRanges() {
    const all = { value: [] }
    await transact('readonly', (tx) => {
      collect(tx.objectStore('chunks').getAll(), all)
    })
    return /** @type {{ id: string, start: number, end: number }[]} */ (
      all.value
    )
      .map((record) => ({
        id: record.id,
        start: record.start,
        end: record.end,
      }))
      .sort((a, b) => a.start - b.start)
  }

  /** 清场：一个 `readwrite` 事务把两个表各 `clear()` 一次，等事务完成 */
  async function idbClear() {
    await transact('readwrite', (tx) => {
      for (const name of STORES) tx.objectStore(name).clear()
    })
  }

  /* ---------------- OPFS ---------------- */

  /**
   * 根目录里的一个文件句柄；没有这个文件时是 `null`。
   *
   * @param {string} name
   * @returns {Promise<FileSystemFileHandle | null>}
   */
  async function fileHandle(name) {
    try {
      return await (await rootDirectory()).getFileHandle(name)
    } catch (error) {
      if (/** @type {DOMException} */ (error).name === 'NotFoundError') {
        return null
      }
      throw error
    }
  }

  /**
   * 文件在磁盘上的大小；不存在时是 -1。
   *
   * @param {string} name
   * @returns {Promise<number>}
   */
  async function fileSize(name) {
    const handle = await fileHandle(name)
    return handle === null ? -1 : (await handle.getFile()).size
  }

  /** 根目录里的条目：名字、种类、文件大小 */
  async function entryInfo() {
    /** @type {{ name: string, kind: string, size: number | null }[]} */
    const out = []
    for await (const [name, handle] of (await rootDirectory()).entries()) {
      out.push({
        name,
        kind: handle.kind,
        size:
          handle.kind === 'file'
            ? (await /** @type {FileSystemFileHandle} */ (handle).getFile())
                .size
            : null,
      })
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  /**
   * 删掉根目录里的一个条目（连同里面的内容）；本来就没有不算错。
   *
   * @param {string} name
   */
  async function removeEntry(name) {
    try {
      await (await rootDirectory()).removeEntry(name, { recursive: true })
    } catch (error) {
      if (/** @type {DOMException} */ (error).name !== 'NotFoundError') {
        throw error
      }
    }
  }

  /**
   * 分块目录：根目录里名字以 `CONSTANTS.PARTS_DIR_SUFFIX` 结尾的目录。常量还没有（库里没有分块直写）时找不到。
   *
   * @returns {Promise<{ name: string } | null>}
   */
  async function findPartsDirectory() {
    const suffix = (await constants()).PARTS_DIR_SUFFIX
    if (typeof suffix !== 'string') return null
    for await (const [name, handle] of (await rootDirectory()).entries()) {
      if (handle.kind === 'directory' && name.endsWith(suffix)) {
        return { name }
      }
    }
    return null
  }

  /** BH-20 种下的子目录的名字与里面文件的名字 */
  const SEEDED_DIR = 'seeded-by-check'
  const SEEDED_FILE = 'seed.bin'

  /**
   * 在分块目录里建一个子目录并放一个文件：库删分块目录时只删文件不递归，删除必然失败。
   *
   * @returns {Promise<{ parts: string }>}
   */
  async function seedPartsSubdir() {
    const parts = await findPartsDirectory()
    if (parts === null) throw new Error('no parts directory in the OPFS root')
    const root = await rootDirectory()
    const partsDir = await root.getDirectoryHandle(parts.name)
    const seeded = await partsDir.getDirectoryHandle(SEEDED_DIR, {
      create: true,
    })
    const file = await seeded.getFileHandle(SEEDED_FILE, { create: true })
    const writable = await file.createWritable()
    await writable.write(new Uint8Array([1, 2, 3]))
    await writable.close()
    return { parts: parts.name }
  }

  /** 清掉种下的子目录；分块目录已经不在了不算错 */
  async function removePartsSubdir() {
    const parts = await findPartsDirectory()
    if (parts === null) return
    const partsDir = await (
      await rootDirectory()
    ).getDirectoryHandle(parts.name)
    try {
      await partsDir.removeEntry(SEEDED_DIR, { recursive: true })
    } catch (error) {
      if (/** @type {DOMException} */ (error).name !== 'NotFoundError') {
        throw error
      }
    }
  }

  /**
   * 清场：OPFS 根目录下的条目逐个删掉，IndexedDB 只清表，事件收集器清空。返回删掉的条目数。
   */
  async function reset() {
    const root = await rootDirectory()
    /** @type {string[]} */
    const names = []
    for await (const [name] of root.entries()) names.push(name)
    for (const name of names) await removeEntry(name)
    await idbClear()
    events.length = 0
    return names.length
  }

  /* ---------------- sha-256（增量、流式） ---------------- */

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ])

  /**
   * 增量 SHA-256。WebCrypto 的 `digest()` 不能分块喂，而把 GiB 级的文件整个读进内存不合适，所以自己算。
   *
   * @returns {{ push: (bytes: Uint8Array) => void, digest: () => string }}
   */
  function createHash() {
    const state = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
      0x1f83d9ab, 0x5be0cd19,
    ])
    const block = new Uint8Array(64)
    const view = new DataView(block.buffer)
    const w = new Uint32Array(64)
    let used = 0
    let length = 0

    function compress() {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(i * 4)
      for (let i = 16; i < 64; i += 1) {
        const x = w[i - 15]
        const y = w[i - 2]
        const s0 =
          ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
        const s1 =
          ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
      }
      let [a, b, c, d, e, f, g, h] = state
      for (let i = 0; i < 64; i += 1) {
        const S1 =
          ((e >>> 6) | (e << 26)) ^
          ((e >>> 11) | (e << 21)) ^
          ((e >>> 25) | (e << 7))
        const ch = (e & f) ^ (~e & g)
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0
        const S0 =
          ((a >>> 2) | (a << 30)) ^
          ((a >>> 13) | (a << 19)) ^
          ((a >>> 22) | (a << 10))
        const maj = (a & b) ^ (a & c) ^ (b & c)
        const t2 = (S0 + maj) | 0
        h = g
        g = f
        f = e
        e = (d + t1) | 0
        d = c
        c = b
        b = a
        a = (t1 + t2) | 0
      }
      state[0] = (state[0] + a) | 0
      state[1] = (state[1] + b) | 0
      state[2] = (state[2] + c) | 0
      state[3] = (state[3] + d) | 0
      state[4] = (state[4] + e) | 0
      state[5] = (state[5] + f) | 0
      state[6] = (state[6] + g) | 0
      state[7] = (state[7] + h) | 0
    }

    /** @param {Uint8Array} bytes */
    function push(bytes) {
      let offset = 0
      length += bytes.length
      while (offset < bytes.length) {
        const take = Math.min(64 - used, bytes.length - offset)
        block.set(bytes.subarray(offset, offset + take), used)
        used += take
        offset += take
        if (used === 64) {
          compress()
          used = 0
        }
      }
    }

    function digest() {
      const bits = length * 8
      const high = Math.floor(bits / 4294967296)
      block[used] = 0x80
      used += 1
      if (used > 56) {
        block.fill(0, used, 64)
        compress()
        used = 0
      }
      block.fill(0, used, 56)
      view.setUint32(56, high)
      view.setUint32(60, bits >>> 0)
      compress()
      let hex = ''
      for (const word of state) hex += word.toString(16).padStart(8, '0')
      return hex
    }

    return { push, digest }
  }

  /**
   * 一个文件（Blob）的 sha-256，边读边算。
   *
   * @param {Blob} blob
   * @returns {Promise<string>}
   */
  async function sha256Of(blob) {
    const hash = createHash()
    const reader = blob.stream().getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.push(value)
    }
    return hash.digest()
  }

  /**
   * 根目录里一个文件的 sha-256；不存在时是 `null`。
   *
   * @param {string} name
   * @returns {Promise<string | null>}
   */
  async function sha256(name) {
    const handle = await fileHandle(name)
    return handle === null ? null : sha256Of(await handle.getFile())
  }

  /* ---------------- 事件收集器 ---------------- */

  /** 主线程对外的七个事件 */
  const EVENT_TYPES = [
    'started',
    'progress',
    'completed',
    'paused',
    'cancelled',
    'error',
    'workererror',
  ]
  /** 收到的事件：`{ type, at, payload }`，`at` 是页面里的 `performance.now()` */
  /** @type {{ type: string, at: number, payload: unknown }[]} */
  const events = []
  /** @type {any} */
  let manager = null

  /**
   * 载荷变成能按值传回的普通数据：错误对象只留几个字段。
   *
   * @param {unknown} value
   * @returns {unknown}
   */
  function plain(value) {
    if (value instanceof Error) {
      const error = /** @type {Error & Record<string, unknown>} */ (value)
      return {
        name: error.name,
        code: error.code,
        message: error.message,
        httpStatus: error.httpStatus,
        expectedSize: error.expectedSize,
        actualSize: error.actualSize,
      }
    }
    if (Array.isArray(value)) return value.map(plain)
    if (value !== null && typeof value === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {}
      for (const [key, item] of Object.entries(value)) out[key] = plain(item)
      return out
    }
    return value
  }

  // 示例页把 manager 挂到 window 上（手测在控制台里直接调它）：赋值那一刻就订阅，一个事件都不漏
  Object.defineProperty(view, '__dlManager', {
    configurable: true,
    get: () => manager,
    set: (next) => {
      manager = next
      for (const type of EVENT_TYPES) {
        next.on(type, (/** @type {unknown} */ payload) => {
          events.push({ type, at: performance.now(), payload: plain(payload) })
        })
      }
    },
  })

  const hasManager = () => manager !== null

  // 页面脚本没有类型，这个对象在页面里按名字用
  const target = /** @type {Record<string, any>} */ (view)
  target.__check = {
    events,
    /** 第 `index` 个之后的事件 */
    since: (/** @type {number} */ index) => events.slice(index),
    resetEvents: () => {
      events.length = 0
    },
    get manager() {
      return manager
    },
    hasManager,
    constants,
    sha256Of,
    sha256,
    fileSize,
    entryInfo,
    removeEntry,
    idbCounts,
    idbChunkRanges,
    idbClear,
    findPartsDirectory,
    seedPartsSubdir,
    removePartsSubdir,
    reset,
  }
}

/**
 * 注入页面的脚本：上面那个函数的源码在严格模式下立即执行一次。它是数据（一个字符串），不碰浏览器；
 * `tests/check-browser.test.js` 据此断言里面没有 `deleteDatabase(`。
 */
export const PAGE_BRIDGE = `(() => { 'use strict'; return (${pageBridge})() })()`

/* ---------------------------------- 6 场景表 ---------------------------------- */

/**
 * 按名字取演示文件。名字写错是脚本自己的问题，直接抛。
 *
 * @param {string} name
 * @returns {{ name: string, size: number, sha256: string }}
 */
function demoFile(name) {
  const file = DEMO_FILES.find((item) => item.name === name)
  if (!file) throw new Error(`unknown demo file: ${name}`)
  return file
}

/**
 * 「中速 200 MiB」：200 MiB 的演示文件，地址栏带 `chunkSize=5242880`（5 MiB 一片，一批 25 MiB）与
 * `throttle=2097152`（每个请求 2 MiB/s，一批约 2.5 秒，全程约 20 秒），中途停得下来、停的时候有已落库的分片。
 */
const MEDIUM = Object.freeze({
  file: 'demo-200MiB.bin',
  search: 'chunkSize=5242880&throttle=2097152',
  chunk: 5 * MiB,
  batch: 5,
})
/** 中速场景停下来的时候：已落库的字节到了这么多 */
const STOP_AT = 50 * MiB
/** 示例页发给演示服务器的请求头；服务器只看它有没有 */
const AUTH_HEADERS = { Authorization: 'Bearer demo-token' }

/** 每个等待的上限（毫秒） */
const WAIT = Object.freeze({
  /** 等 `started`、等确认框打开 */
  start: 20 * 1000,
  /** 等进度到一个里程碑 */
  loaded: 120 * 1000,
  /** 等结局 */
  end: 120 * 1000,
})
/** 一个场景的全部时间上限；超过了就放弃，之后的步骤不再碰页面 */
const SCENARIO_TIMEOUT_MS = 5 * 60 * 1000

/** 四个结局事件 */
const ENDING_TYPES = new Set(['completed', 'paused', 'cancelled', 'error'])

/**
 * 场景：`{ id, title, run }`，数组顺序即编号顺序。
 *
 * @typedef {object} Scenario
 * @property {string} id
 * @property {string} title
 * @property {(h: Harness) => Promise<void>} run 断言不成立时抛 `CheckFailure`
 */

/**
 * 场景拿到的上下文。
 *
 * @typedef {object} Harness
 * @property {Tab} page 主标签页
 * @property {string} origin 演示服务器的地址，`http://127.0.0.1:<端口>`
 * @property {RequestLog} requests 服务器收到的下载请求
 * @property {InFlight} inFlight 在途请求数
 * @property {boolean} abandoned 场景超时被放弃了：之后的每一步都直接失败，不再碰页面
 * @property {(search?: string) => string} pageUrl 示例页的地址，带地址栏参数（不带开头的问号）
 * @property {(fileName: string, search?: string) => string} downloadUrl 一个演示文件的下载地址
 * @property {(name: string, ...args: unknown[]) => Promise<any>} bridge 调页面桥 `window.__check` 上的函数
 * @property {() => Promise<number>} eventsLength 页面里的事件收集器现在有几个事件
 * @property {(search?: string) => Promise<void>} begin 场景的第一步：打开带参数的示例页、清场（OPFS 根目录的两个选择器落下的条目与
 *   IndexedDB 的两个表）、刷新、等页面可用
 * @property {(url: string) => Promise<Tab>} openTab 同一个浏览器配置里新开一个标签页（场景结束时关掉）
 * @property {() => Promise<void>} screenshot `--screenshot` 给了就截一张整页图（整个检查只截一次）；没给时不做任何事
 * @property {(name: string, value: string | number) => void} measure 记一个只记录不断言的数字
 */

/**
 * 场景被放弃之后不再碰页面。
 *
 * @param {Harness} h
 * @throws {CheckFailure}
 */
function guard(h) {
  if (h.abandoned) {
    throw new CheckFailure(
      'the scenario was abandoned after it exceeded its time limit',
    )
  }
}

/**
 * 断言。
 *
 * @param {unknown} condition
 * @param {string} message 不成立时说的话
 * @throws {CheckFailure}
 */
function expect(condition, message) {
  if (!condition) throw new CheckFailure(message)
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function show(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

/**
 * 断言两者严格相等。
 *
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} label 被比的是什么
 * @throws {CheckFailure}
 */
function expectEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new CheckFailure(
      `${label} is ${show(actual)}, expected ${show(expected)}`,
    )
  }
}

/**
 * 页面里的一次事件：`{ type, at, payload }`。
 *
 * @typedef {{ type: string, at: number, payload: Record<string, any> }} PageEvent
 */

/**
 * 收集器里出现 `workererror` 就当场失败：Worker 故障时等别的事件只会等到超时。
 *
 * @param {PageEvent[]} events
 * @throws {CheckFailure}
 */
function failOnWorkerError(events) {
  for (const event of events) {
    if (event.type === 'workererror') {
      const error = event.payload.error ?? {}
      throw new CheckFailure(
        `the worker crashed: ${String(error.code ?? '')} ${String(error.message ?? '')}`.trim(),
      )
    }
  }
}

/**
 * 等某个任务的下一个某类事件。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {string} type
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitForEvent(h, id, type, { after = 0, timeoutMs = WAIT.end } = {}) {
  guard(h)
  return waitUntil(
    async () => {
      const events = /** @type {PageEvent[]} */ (await h.bridge('since', after))
      failOnWorkerError(events)
      return (
        events.find(
          (event) => event.type === type && event.payload?.id === id,
        ) ?? false
      )
    },
    { timeoutMs, label: `the ${type} event of ${id}` },
  )
}

/**
 * 等一个任务出现结局（`completed`、`paused`、`cancelled`、`error` 里最先到的那个）。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitEnding(h, id, { after = 0, timeoutMs = WAIT.end } = {}) {
  guard(h)
  return waitUntil(
    async () => {
      const events = /** @type {PageEvent[]} */ (await h.bridge('since', after))
      failOnWorkerError(events)
      return (
        events.find(
          (event) => event.payload?.id === id && ENDING_TYPES.has(event.type),
        ) ?? false
      )
    },
    { timeoutMs, label: `${id} to end` },
  )
}

/**
 * 等一个任务的 `loaded` 到 `bytes`：到了给那一个进度事件；先出了结局（下载结束了、被暂停了）就给结局事件，
 * 由调用方断言。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number} bytes
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitLoaded(h, id, bytes, { after = 0, timeoutMs = WAIT.loaded } = {}) {
  guard(h)
  return waitUntil(
    async () => {
      const events = /** @type {PageEvent[]} */ (await h.bridge('since', after))
      failOnWorkerError(events)
      for (const event of events) {
        if (event.payload?.id !== id) continue
        if (ENDING_TYPES.has(event.type)) return event
        if (
          (event.type === 'progress' || event.type === 'completed') &&
          Number(event.payload.task?.loaded ?? 0) >= bytes
        ) {
          return event
        }
      }
      return false
    },
    { timeoutMs, label: `the loaded size of ${id} to reach ${bytes}` },
  )
}

/**
 * 「下载」点下去，等这个任务的 `started`，返回它的载荷 `{ id, task, resumed, reset }`。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @returns {Promise<Record<string, any>>}
 */
async function startDownload(h, fileName) {
  guard(h)
  const after = await h.eventsLength()
  await h.page.clickDownload(fileName)
  const event = await waitForEvent(h, fileName, 'started', {
    after,
    timeoutMs: WAIT.start,
  })
  return event.payload
}

/**
 * 任务行上点「暂停」，等 `paused`，返回它的载荷 `{ id, task, reason, error? }`。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @returns {Promise<Record<string, any>>}
 */
async function pauseFromRow(h, fileName) {
  guard(h)
  const after = await h.eventsLength()
  await h.page.clickRowButton(fileName, 'pause')
  const event = await waitForEvent(h, fileName, 'paused', { after })
  return event.payload
}

/**
 * 任务行上点「继续」，等它重新 `started`、再等结局。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @returns {Promise<PageEvent>} 结局事件
 */
async function resumeFromRow(h, fileName) {
  guard(h)
  const after = await h.eventsLength()
  await h.page.clickRowButton(fileName, 'resume')
  await waitForEvent(h, fileName, 'started', { after, timeoutMs: WAIT.start })
  return waitEnding(h, fileName, { after })
}

/**
 * 任务行上点「取消」，在确认框里点「删除文件并取消」，等 `cancelled`，返回它的载荷 `{ id, fileRemoved }`。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @returns {Promise<Record<string, any>>}
 */
async function cancelFromRow(h, fileName) {
  guard(h)
  const after = await h.eventsLength()
  await h.page.clickRowButton(fileName, 'cancel')
  await waitUntil(
    () =>
      h.page.evaluate(
        'Boolean(document.querySelector(\'#cancel-dialog[open] button[value="confirm"]\'))',
      ),
    { timeoutMs: WAIT.start, label: 'the cancel dialog to open' },
  )
  await h.page.click('#cancel-dialog button[value="confirm"]')
  const event = await waitForEvent(h, fileName, 'cancelled', { after })
  return event.payload
}

/**
 * 目标文件在磁盘上：大小与 sha-256 都和 `DEMO_FILES` 的常量一致。
 *
 * @param {Harness} h
 * @param {string} fileName
 */
async function assertFileOnDisk(h, fileName) {
  const file = demoFile(fileName)
  const size = await h.bridge('fileSize', fileName)
  expect(
    size === file.size,
    `${fileName} is ${size} bytes on disk, expected ${file.size}`,
  )
  const digest = await h.bridge('sha256', fileName)
  expect(
    digest === file.sha256,
    `the sha-256 of ${fileName} is ${show(digest)}, expected ${file.sha256}`,
  )
}

/**
 * 没有这个任务的记录了：`tasks` 表里没有，`listTasks()` 里也没有。
 *
 * @param {Harness} h
 * @param {string} id
 */
async function assertNoRecord(h, id) {
  const counts = await h.bridge('idbCounts')
  expectEqual(counts.tasks, 0, 'rows in the tasks table')
  /** @type {{ id: string }[]} */
  const tasks = await h.page.evaluate('window.__check.manager.listTasks()')
  expect(
    !tasks.some((task) => task.id === id),
    `${id} is still listed by listTasks()`,
  )
}

/**
 * 一次下载请求的范围（闭区间）是否伸进了这些分片范围（闭区间）里的某一个。
 *
 * @param {RequestRecord} request
 * @param {{ start: number, end: number }} range
 * @returns {boolean}
 */
function overlaps(request, range) {
  return request.start <= range.end && range.start <= request.end
}

/**
 * 这些请求里，有没有哪个的范围与这些分片范围重叠。
 *
 * @param {RequestRecord[]} requests
 * @param {{ start: number, end: number }[]} ranges
 * @returns {string[]} 重叠的「请求范围 与 分片范围」对
 */
function overlapsFound(requests, ranges) {
  /** @type {string[]} */
  const hits = []
  for (const request of requests) {
    for (const range of ranges) {
      if (overlaps(request, range)) {
        hits.push(
          `${request.file} bytes ${String(request.start)}-${String(request.end)} overlaps ${range.start}-${range.end}`,
        )
      }
    }
  }
  return hits
}

/**
 * 一批请求一共要了多少字节。
 *
 * @param {RequestRecord[]} requests
 * @returns {number}
 */
function requestedBytes(requests) {
  return requests.reduce(
    (sum, request) => sum + request.end - request.start + 1,
    0,
  )
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 续传之后服务器收到的范围都不与这些分片范围重叠（已经完整收到的字节不再要）。
 *
 * @param {Harness} h
 * @param {RequestRecord[]} requests
 * @param {{ id: string, start: number, end: number }[]} ranges
 */
function expectNoRerequest(h, requests, ranges) {
  const hits = overlapsFound(requests, ranges)
  expect(
    hits.length === 0,
    `after the resume the server received ranges that had been received in full before: ${hits
      .slice(0, 3)
      .join('; ')}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ''}`,
  )
  h.measure('requestsAfterResume', requests.length)
  h.measure('bytesRequestedAfterResume', requestedBytes(requests))
}

/**
 * 拿到 `loaded` 到了 `STOP_AT` 的那个进度事件；先出了结局就当场失败。
 *
 * @param {Harness} h
 * @param {string} id
 * @returns {Promise<PageEvent>}
 */
async function reachStopAt(h, id) {
  const event = await waitLoaded(h, id, STOP_AT)
  expect(
    event.type === 'progress',
    `${id} ${event.type === 'completed' ? 'finished' : `ended with ${event.type}`} before it could be stopped at ${STOP_AT} bytes`,
  )
  return event
}

/**
 * 场景表。BH-3、BH-4、BH-6 断言的是缓冲写盘的内部状态（`chunks` 表里的分片），所以勾上「用缓冲写盘」跑；
 * 其余按页面的默认——目录模式的任务是分块直写，另存为的任务在单文件直写的写入端到来之前按缓冲写盘
 * （T1 的断言只取 0.1.0 提供的字段，这一步不改断言；分块直写的断言由 T6 补）。
 */
export const SCENARIOS = /** @type {Scenario[]} */ (
  Object.freeze([
    {
      id: 'BH-3',
      title:
        '缓冲写盘（勾「用缓冲写盘」）：中速 200 MiB，已落库到 50 MiB 时暂停，再继续',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        await h.page.setCheckbox('opt-buffered', true)
        await startDownload(h, name)
        const reached = await reachStopAt(h, name)
        await h.screenshot()
        const paused = await pauseFromRow(h, name)
        expectEqual(paused.reason, 'user', 'the reason of the pause')
        // 缓冲写盘「已经完整收到的范围」就是 chunks 表里的分片
        const persisted = await h.bridge('idbChunkRanges')
        expect(
          persisted.length > 0,
          'no chunk was in the chunks table when the download was paused',
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        expectNoRerequest(h, h.requests.after(mark), persisted)
        h.measure('loadedAtPause', reached.payload.task.loaded)
        h.measure('mergedSizeAtPause', paused.task.mergedSize)
        h.measure('chunksAtPause', persisted.length)
      },
    },
    {
      id: 'BH-4',
      title:
        '缓冲写盘（勾「用缓冲写盘」）：中速 200 MiB，已落库到 50 MiB 时刷新页面，再继续',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        await h.page.setCheckbox('opt-buffered', true)
        await startDownload(h, name)
        const reached = await reachStopAt(h, name)
        await h.page.reload()
        await h.page.ready()
        // 页面可用（文件列表出来）时 `listTasks()` 未必已经把任务行恢复出来：等到这一行出现为止
        const status = await waitUntil(() => h.page.rowStatus(name), {
          timeoutMs: WAIT.start,
          label: `the task row of ${name} to be restored`,
        })
        expectEqual(
          status,
          '已暂停',
          'the status of the task row after the reload',
        )
        // 只记录不断言：刷新后目录里有没有残留的 .crswap
        const entries = /** @type {{ name: string }[]} */ (
          await h.bridge('entryInfo')
        )
        h.measure(
          'crswapEntriesAfterReload',
          entries.filter((entry) => entry.name.includes('.crswap')).length,
        )
        const persisted = await h.bridge('idbChunkRanges')
        expect(persisted.length > 0, 'no chunk survived the reload')
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        expectNoRerequest(h, h.requests.after(mark), persisted)
        h.measure('loadedBeforeReload', reached.payload.task.loaded)
        h.measure('chunksAfterReload', persisted.length)
      },
    },
    {
      id: 'BH-5',
      title: '中速 200 MiB，下载途中取消并确认',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        await startDownload(h, name)
        await waitLoaded(h, name, 1)
        const cancelled = await cancelFromRow(h, name)
        expectEqual(cancelled.fileRemoved, true, 'fileRemoved')
        expectEqual(
          await h.bridge('fileSize', name),
          -1,
          `the size of ${name} on disk`,
        )
        await assertNoRecord(h, name)
        const counts = await h.bridge('idbCounts')
        expectEqual(counts.chunks, 0, 'rows in the chunks table')
      },
    },
    {
      id: 'BH-6',
      title:
        '缓冲写盘（勾「用缓冲写盘」）：中速 200 MiB，下载期间 IndexedDB 的 chunks 表里有分片，下完 sha-256 一致',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        await h.page.setCheckbox('opt-buffered', true)
        await startDownload(h, name)
        await waitLoaded(h, name, 1)
        // 下载期间读一次库：chunks 表里有分片，一片一条、每片 5 MiB。两次读之间至多又到一批
        const counts = await h.bridge('idbCounts')
        const snapshot = await h.page.evaluate(
          `window.__check.manager.getTask(${JSON.stringify(name)})`,
        )
        expect(
          counts.chunks > 0,
          'the chunks table is empty while the download is running',
        )
        const gap = snapshot.bufferedSize - counts.chunks * MEDIUM.chunk
        expect(
          gap >= 0 && gap <= MEDIUM.batch * MEDIUM.chunk,
          `the chunks table holds ${counts.chunks} rows while the snapshot reports ${snapshot.bufferedSize} bytes buffered`,
        )
        h.measure('chunkRows', counts.chunks)
        h.measure('bufferedSizeRead', snapshot.bufferedSize)
        const ending = await waitEnding(h, name)
        expectEqual(ending.type, 'completed', 'the ending of the download')
        await assertFileOnDisk(h, name)
        expectEqual(
          ending.payload.task.mergedSize,
          demoFile(name).size,
          'mergedSize at completion',
        )
        expectEqual(
          ending.payload.task.bufferedSize,
          0,
          'bufferedSize at completion',
        )
        await assertNoRecord(h, name)
      },
    },
    {
      id: 'BH-7',
      title: '缓冲写盘：勾「另存为」下载 10 MiB',
      async run(h) {
        const name = 'demo-10MiB.bin'
        await h.begin()
        await h.page.setCheckbox('opt-save-as', true)
        await startDownload(h, name)
        const ending = await waitEnding(h, name)
        expectEqual(ending.type, 'completed', 'the ending of the download')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
      },
    },
    {
      id: 'BH-12',
      title:
        '跨标签页互斥：A 下载中，同一浏览器配置里的 B 对同一任务 resume 与 cancel',
      async run(h) {
        const name = 'demo-10MiB.bin'
        const search = 'throttle=1048576'
        await h.begin(search)
        const other = await h.openTab(h.pageUrl(search))
        // B 先等记录出现再动手：记录是在 A 的 Worker 拿到任务锁之后才建出来的，它一出现，A 就一定正拿着锁。
        // 等 Node 这边看到 `started` 再去另一个标签页求值，多一段往返；在页面里等更紧
        const attempt = other.evaluate(
          `(async () => {
            const manager = window.__check.manager
            const deadline = performance.now() + 15000
            for (;;) {
              if ((await manager.listTasks()).some((task) => task.id === ${JSON.stringify(name)})) break
              if (performance.now() > deadline) throw new Error('the task never appeared in this tab')
              await new Promise((resolve) => setTimeout(resolve, 20))
            }
            const out = {}
            try {
              await manager.resume(${JSON.stringify(name)}, { url: ${JSON.stringify(h.downloadUrl(name, search))}, headers: ${JSON.stringify(AUTH_HEADERS)} })
              out.resume = 'resolved'
            } catch (error) {
              out.resume = error.code
            }
            try {
              out.cancel = JSON.stringify(await manager.cancel(${JSON.stringify(name)}))
            } catch (error) {
              out.cancel = error.code
            }
            return out
          })()`,
        )
        // 两件事一起等：页面里的那次求值在没有被 await 之前就失败的话，它的拒绝不能变成未处理的 rejection
        const [, outcome] = await Promise.all([startDownload(h, name), attempt])
        expectEqual(
          outcome.resume,
          'ERR_ALREADY_RUNNING',
          'what resume() got in the other tab',
        )
        expectEqual(
          outcome.cancel,
          'ERR_ALREADY_RUNNING',
          'what cancel() got in the other tab',
        )
        const ending = await waitEnding(h, name)
        expectEqual(
          ending.type,
          'completed',
          'the ending of the download in the first tab',
        )
        await assertFileOnDisk(h, name)
      },
    },
    {
      id: 'BH-13',
      title: '两个任务同时限速下载：200 MiB 用目录模式，10 MiB 勾「另存为」',
      async run(h) {
        const first = 'demo-200MiB.bin'
        const second = 'demo-10MiB.bin'
        await h.begin(MEDIUM.search)
        await h.page.setCheckbox('opt-save-as', false)
        const firstStart = startDownload(h, first)
        await h.page.setCheckbox('opt-save-as', true)
        const secondStart = startDownload(h, second)
        await Promise.all([firstStart, secondStart])
        const endings = await Promise.all([
          waitEnding(h, first),
          waitEnding(h, second),
        ])
        expectEqual(endings[0].type, 'completed', `the ending of ${first}`)
        expectEqual(endings[1].type, 'completed', `the ending of ${second}`)
        await assertFileOnDisk(h, first)
        await assertFileOnDisk(h, second)
        h.measure('inFlightPeak', h.inFlight.peak())
      },
    },
    {
      id: 'BH-14',
      title: '0 字节文件：目录模式与「另存为」各下载一遍',
      async run(h) {
        const name = 'demo-0MiB.bin'
        await h.begin()
        for (const saveAs of [false, true]) {
          await h.page.setCheckbox('opt-save-as', saveAs)
          await startDownload(h, name)
          const ending = await waitEnding(h, name)
          expectEqual(
            ending.type,
            'completed',
            `the ending of the ${saveAs ? 'save-as' : 'directory'} download`,
          )
          expectEqual(
            await h.bridge('fileSize', name),
            0,
            `the size of ${name} on disk`,
          )
          expectEqual(
            await h.bridge('sha256', name),
            demoFile(name).sha256,
            `the sha-256 of ${name}`,
          )
          await assertNoRecord(h, name)
          // 下一遍从头来：文件删掉
          await h.bridge('removeEntry', name)
        }
      },
    },
  ])
)

/* ---------------------------------- 6（续）运行器与命令行入口 ---------------------------------- */

/**
 * 失败时的现场：页面异常、最近的事件、任务行、OPFS 目录、IndexedDB 的条数、最近的请求。每一项尽力而为，取不到也照常收场。
 *
 * @param {Harness} h
 * @returns {Promise<string>}
 */
async function collectState(h) {
  /** @type {string[]} */
  const parts = []
  /**
   * @param {string} label
   * @param {() => unknown | Promise<unknown>} probe
   */
  const tryPart = async (label, probe) => {
    try {
      parts.push(`${label}: ${JSON.stringify(await probe())}`)
    } catch (error) {
      parts.push(
        `${label}: <not available: ${error instanceof Error ? error.message : String(error)}>`,
      )
    }
  }
  await tryPart('page errors', async () => h.page.takeErrors())
  await tryPart('recent events', async () => {
    const length = await h.eventsLength()
    return /** @type {PageEvent[]} */ (
      await h.bridge('since', Math.max(0, length - 8))
    ).map((event) => [
      event.type,
      event.payload?.id ?? null,
      event.payload?.task?.loaded ?? null,
      event.payload?.reason ?? null,
      event.payload?.error?.code ?? null,
    ])
  })
  await tryPart('task rows', () =>
    h.page.evaluate(
      `[...document.querySelectorAll('#tasks li.task')].map((row) => [row.querySelector('.name').textContent, row.querySelector('.status').textContent, row.querySelector('.progress').textContent, row.querySelector('.error').textContent])`,
    ),
  )
  await tryPart('OPFS root', () => h.bridge('entryInfo'))
  await tryPart('IndexedDB rows', () => h.bridge('idbCounts'))
  await tryPart('downloads in flight', () => h.inFlight.active())
  await tryPart('recent requests', () =>
    h.requests
      .all()
      .slice(-10)
      .map((request) => request.line),
  )
  return parts.join('\n')
}

/**
 * 跑一个场景：清场、执行、核对页面没有抛异常；永不 reject。
 *
 * @param {Scenario} scenario
 * @param {{ page: Tab, browser: Browser, origin: string, requests: RequestLog, inFlight: InFlight, screenshotPath: string | undefined }} setup
 * @returns {Promise<{ result: ScenarioResult, screenshotTaken: boolean }>}
 */
async function runScenario(scenario, setup) {
  const startedAt = Date.now()
  /** @type {Map<string, string | number>} */
  const measured = new Map()
  /** @type {Tab[]} */
  const extraTabs = []
  let screenshotTaken = false
  /** @type {Harness} */
  const h = {
    page: setup.page,
    origin: setup.origin,
    requests: setup.requests,
    inFlight: setup.inFlight,
    abandoned: false,
    pageUrl: (search = '') =>
      `${setup.origin}/${search === '' ? '' : `?${search}`}`,
    downloadUrl: (fileName, search = '') =>
      `${setup.origin}/api/download/${encodeURIComponent(fileName)}${search === '' ? '' : `?${search}`}`,
    bridge: async (name, ...args) => {
      guard(h)
      return setup.page.call(name, ...args)
    },
    eventsLength: async () => {
      guard(h)
      return setup.page.evaluate('window.__check.events.length')
    },
    begin: async (search = '') => {
      guard(h)
      await setup.page.navigate(h.pageUrl(search))
      await setup.page.ready()
      await h.bridge('reset')
      await setup.page.reload()
      await setup.page.ready()
      setup.page.takeErrors()
      h.requests.mark()
      setup.inFlight.resetPeak()
    },
    openTab: async (url) => {
      guard(h)
      const tab = await setup.browser.openTab(url)
      await tab.ready()
      extraTabs.push(tab)
      return tab
    },
    screenshot: async () => {
      guard(h)
      if (setup.screenshotPath !== undefined && !screenshotTaken) {
        await setup.page.screenshot(setup.screenshotPath)
        screenshotTaken = true
      }
    },
    measure: (name, value) => {
      measured.set(name, value)
    },
  }
  const notes = () =>
    [...measured].map(([name, value]) => `${name}=${String(value)}`)

  let ending = 'passed'
  /** @type {string} */
  let error = ''
  /** @type {string | undefined} */
  let detail
  try {
    await withTimeout(
      scenario.run(h),
      SCENARIO_TIMEOUT_MS,
      `the scenario exceeded ${SCENARIO_TIMEOUT_MS} ms`,
    )
  } catch (caught) {
    ending = 'failed'
    error = describeError(caught)
    // 趁还没被放弃，先把现场收下来
    detail = await collectState(h)
  }
  // 从这里起这个场景不再碰页面：超时之后还在跑的步骤，下一步就会停下
  h.abandoned = true
  if (ending === 'passed') {
    // 页面抛出过未捕获的异常也算失败：库的状态机失控时才看得见它
    const errors = setup.page.takeErrors()
    if (errors.length > 0) {
      ending = 'failed'
      error = `the page threw: ${errors.join(' | ')}`
    }
  }
  for (const tab of extraTabs) {
    await setup.browser.closeTab(tab.targetId).catch(() => {})
  }
  return {
    screenshotTaken,
    result: {
      id: scenario.id,
      title: scenario.title,
      ok: ending === 'passed',
      error: ending === 'passed' ? undefined : error,
      detail,
      notes: notes(),
      elapsedMs: Date.now() - startedAt,
    },
  }
}

/**
 * Node 的主版本号。
 *
 * @returns {number}
 */
function nodeMajor() {
  return Number(process.versions.node.split('.')[0])
}

/**
 * 命令行入口。
 *
 * @param {string[]} args
 * @returns {Promise<number>} 退出码
 */
export async function main(args) {
  const parsed = parseArgs(args)
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${USAGE}`)
    return parsed.exitCode
  }
  if (nodeMajor() < 22 || typeof globalThis.WebSocket !== 'function') {
    console.error(
      `check-browser needs Node 22 or newer (it uses the global WebSocket); this is Node ${process.version}`,
    )
    return 2
  }
  const chrome = findChrome()
  if (!chrome.ok) {
    console.error(
      `check-browser cannot find a browser: ${chrome.reason}. Install Google Chrome or Chromium, or set CHROME_BIN to its executable.`,
    )
    return 2
  }
  const requests = createRequestLog()
  const demo = createDemoServer({ port: 0, log: requests.log })
  const inFlight = trackInFlight(demo.server)
  await demo.listen()
  const address = demo.server.address()
  const origin = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`
  const startedAt = Date.now()
  /** @type {Browser | null} */
  let browser = null
  /** 先关浏览器、再关演示服务器；浏览器没起来时只剩后一件 */
  let closeBrowser = false
  const cleanUp = async () => {
    if (closeBrowser) await browser?.close()
    await demo.close()
  }
  /** 收到终止信号：先收场再退出，不留 Chrome */
  const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
    void cleanUp().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  /** 没料到的异常（例如某个没等到 promise 的拒绝）：照样先收场，再以 1 退出，不留 Chrome */
  const onFatal = (/** @type {unknown} */ error) => {
    console.error(`check-browser failed: ${describeError(error)}`)
    void cleanUp().finally(() => process.exit(1))
  }
  for (const signal of /** @type {NodeJS.Signals[]} */ ([
    'SIGINT',
    'SIGTERM',
  ])) {
    process.once(signal, onSignal)
  }
  process.once('uncaughtException', onFatal)
  process.once('unhandledRejection', onFatal)
  /** @type {number} */
  let code = 1
  /** @type {string | undefined} 收场自己出了错时的原因 */
  let cleanupFailure
  try {
    try {
      browser = await launchBrowser(chrome.path, {
        noSandbox: process.env.CHROME_NO_SANDBOX === '1',
      })
    } catch (error) {
      console.error(
        `check-browser could not start the browser: ${describeError(error)}`,
      )
      code = 2
    }
    if (browser !== null) {
      closeBrowser = true
      const page = await browser.mainPage()
      console.log(
        `browser: ${browser.version} (${chrome.path}); node: ${process.version}`,
      )
      const scenarios = selectScenarios(parsed.options)
      /** @type {ScenarioResult[]} */
      const results = []
      let screenshotTaken = false
      for (const scenario of scenarios) {
        console.log(`${scenario.id}  ${scenario.title}`)
        const run = await runScenario(scenario, {
          page,
          browser,
          origin,
          requests,
          inFlight,
          screenshotPath: parsed.options.screenshot,
        })
        screenshotTaken = screenshotTaken || run.screenshotTaken
        results.push(run.result)
      }
      if (parsed.options.screenshot !== undefined && !screenshotTaken) {
        results.push({
          id: '--screenshot',
          title: `a full-page screenshot at ${parsed.options.screenshot}`,
          ok: false,
          error:
            'the screenshot was never taken (it is taken during BH-3 while the throttled download is running)',
          notes: [],
          elapsedMs: 0,
        })
      }
      console.log()
      console.log(formatReport({ results, elapsedMs: Date.now() - startedAt }))
      code = results.every((result) => result.ok) ? 0 : 1
    }
  } finally {
    for (const signal of /** @type {NodeJS.Signals[]} */ ([
      'SIGINT',
      'SIGTERM',
    ])) {
      process.off(signal, onSignal)
    }
    process.off('uncaughtException', onFatal)
    process.off('unhandledRejection', onFatal)
    try {
      await cleanUp()
    } catch (error) {
      cleanupFailure = describeError(error)
    }
  }
  if (cleanupFailure !== undefined) {
    console.error(
      `check-browser could not clean up after itself: ${cleanupFailure}`,
    )
    return 1
  }
  return code
}

/** 只有作为主模块运行时才执行命令行逻辑 */
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    console.error(`check-browser failed: ${describeError(error)}`)
    return 1
  })
}
