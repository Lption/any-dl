#!/usr/bin/env node
/**
 * 真实浏览器检查（架构 2.7）：用无头 Chrome 把示例页走一遍，场景表在 `SCENARIOS`。零新增依赖，只用 Node 内置模块，
 * 加上 Node 22 起的全局 `WebSocket`（经 `globalThis.WebSocket` 取）连 DevTools 协议。
 *
 *   node scripts/check-browser.mjs [--quick] [--screenshot <路径>]
 *
 * 环境变量：`CHROME_BIN`（浏览器的可执行文件，缺省按平台探测）、`CHROME_NO_SANDBOX=1`（加 `--no-sandbox` 与
 * `--disable-dev-shm-usage`，CI 与容器里用）、`CHECK_BROWSER_BUDGET_MS`（整条检查的总时限，毫秒，缺省 12 分钟）。
 * 退出码：0 全部通过；1 有场景没通过、超出了总时限、或者收场没收干净；2 跑不起来（找不到浏览器、Node 低于 22、参数不对）——
 * 不悄悄跳过。
 *
 * 总时限：场景开跑之后计，超过 `CHECK_BROWSER_BUDGET_MS` 就不再等——打出已有的结果（跑完的、跑到一半的、还没跑的），
 * 收场，以 1 退出。收场之后进程若还活着（哪一步没收干净），几秒后也强制退出。两头都不给「无声地挂到 CI 的作业超时」留路。
 * CI 上（`GITHUB_ACTIONS=true`）另把场景结果表与关键计时打成注解（`::notice::`、`::error::`、`::warning::`），
 * 读不到日志的人经公开接口也看得到结论。
 *
 * 演示服务器（`examples/vanilla/server.mjs`）在本进程里起一个随机端口；Chrome 用临时目录当 `--user-data-dir`、按进程组启动，
 * 结束时整组终止并核对没有遗留（Chrome 的辅助进程比主进程晚走几毫秒，等它们），不动用户自己开着的 Chrome。页面里的目录选择器
 * 与另存为对话框被替换成 OPFS（源私有文件系统）的句柄：OPFS 根目录充当用户选的目录。
 *
 * 文件分六段：1 找浏览器；2 参数与报告；3 演示服务器与请求记录；4 启动与连接；5 页面桥；6 场景表（连同运行器与命令行
 * 入口）。第 1、2、3 段和场景表是不碰浏览器、也不起进程的数据或纯函数，页面桥在假的 OPFS 上也能直接调，
 * `tests/check-browser.test.js` 据此驱动；只有作为主模块运行时才执行命令行入口。
 */

import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { DEMO_FILES } from '../examples/vanilla/demo-content.mjs'
import { pageDefaults } from '../examples/vanilla/main.js'
import { CONSTANTS } from '../src/defaults.js'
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

/** `--quick` 跳过的场景：只有 BH-2（1200 MiB，要下三遍，最慢）。它不在场景表里时什么都不跳 */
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

/** 整条检查的总时限（缺省）：超过就拿着已有的结果收场退出。本机完整一遍约 6 分钟（方案要求 10 分钟以内），CI 的作业上限是 30 分钟 */
export const DEFAULT_BUDGET_MS = 12 * 60 * 1000

/**
 * 整条检查的总时限：环境变量 `CHECK_BROWSER_BUDGET_MS` 给了正整数（毫秒）就用它，没给就用缺省的；给了但不是正整数是错。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 * @throws {Error}
 */
export function budgetFromEnv(env = process.env) {
  const raw = env.CHECK_BROWSER_BUDGET_MS
  if (raw === undefined || raw === '') return DEFAULT_BUDGET_MS
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `CHECK_BROWSER_BUDGET_MS must be a positive number of milliseconds, got ${JSON.stringify(raw)}`,
    )
  }
  return value
}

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
 * @property {'passed' | 'failed' | 'abandoned' | 'not-run'} [status] 结论。没给时按 `ok` 是「通过」或「失败」。
 *   `abandoned` 是跑到一半时总时限到了，`not-run` 是总时限到了还没轮到它；这两种 `ok` 都是假
 * @property {string} [error] 没通过的原因
 * @property {string} [detail] 失败时的现场
 * @property {string[]} notes 只记录不断言的量到的数字
 * @property {number} elapsedMs
 */

/** 四种结论在报告里的写法 */
const VERDICTS = Object.freeze({
  passed: 'PASS',
  failed: 'FAIL',
  abandoned: 'ABANDONED',
  'not-run': 'NOT RUN',
})

/**
 * 一个场景的结论：给了 `status` 就用它，否则看 `ok`。
 *
 * @param {Pick<ScenarioResult, 'ok' | 'status'>} result
 * @returns {'passed' | 'failed' | 'abandoned' | 'not-run'}
 */
export function statusOf(result) {
  return result.status ?? (result.ok ? 'passed' : 'failed')
}

/**
 * 把结果排成报告：每个场景一行（编号、结论、量到的数字）→ 汇总 → 「未覆盖」清单。
 *
 * @param {{ results: ScenarioResult[], elapsedMs: number, uncovered?: readonly string[] }} report
 * @returns {string}
 */
export function formatReport({ results, elapsedMs, uncovered = UNCOVERED }) {
  const lines = []
  for (const result of results) {
    const status = statusOf(result)
    const measured =
      result.notes.length > 0 ? `  ${result.notes.join('；')}` : ''
    lines.push(
      `${result.id}  ${VERDICTS[status]}  ${result.title}${measured}  (${(result.elapsedMs / 1000).toFixed(1)} s)`,
    )
    if (status !== 'passed' && result.error) {
      lines.push(`      ${result.error}`)
      if (result.detail) {
        for (const line of result.detail.split('\n'))
          lines.push(`      ${line}`)
      }
    }
  }
  const count = (/** @type {ReturnType<typeof statusOf>} */ status) =>
    results.filter((result) => statusOf(result) === status).length
  const passed = count('passed')
  const unfinished = count('abandoned') + count('not-run')
  lines.push('')
  lines.push(
    `${passed} of ${results.length} scenarios passed in ${(elapsedMs / 1000).toFixed(1)} s${
      unfinished > 0
        ? ` (${count('abandoned')} abandoned, ${count('not-run')} not run)`
        : ''
    }`,
  )
  lines.push('')
  lines.push('未覆盖（本检查跑不到、如实列出的部分）：')
  for (const item of uncovered) lines.push(`- ${item}`)
  return lines.join('\n')
}

/**
 * 一次检查的结论，注解从它生成。
 *
 * @typedef {object} Summary
 * @property {ScenarioResult[]} results
 * @property {number} elapsedMs
 * @property {number} exitCode
 * @property {string} [reason] 跑不起来、收场没收干净的原因
 * @property {boolean} [budgetExceeded] 超出了总时限
 * @property {string} [browser] 浏览器的版本串
 */

/** 一条注解消息的上限（字符）：GitHub 那边的硬上限比它大，留出余量 */
const ANNOTATION_MAX_CHARS = 3000
/** 逐场景的 error 注解最多几条：加上总结那条，不超过 GitHub 每一步 10 条 error 的上限 */
const MAX_ERROR_NOTES = 8

/**
 * 注解消息里的转义：`%`、回车、换行。
 *
 * @param {string} message
 * @returns {string}
 */
function escapeAnnotation(message) {
  return message
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
}

/**
 * 截到 `max` 个字符，截了的话末尾是省略号。
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * 把转义之后的注解消息截到 `max` 个字符以内：转义会让它变长，所以上限要在转义之后的文本上卡。
 * 截了的话另起一行写省略号，并且不留半个转义序列（`%0A` 被截成 `%0` 的话页面上就原样显示出来了）。
 *
 * @param {string} escaped
 * @param {number} max
 * @returns {string}
 */
function clipEscaped(escaped, max) {
  if (escaped.length <= max) return escaped
  const head = escaped.slice(0, max - 5).replace(/%[0-9A-F]?$/, '')
  return `${head}%0A…`
}

/**
 * GitHub Actions 的注解命令。读不到作业日志的人只能看注解，所以把场景结果表与关键计时放在这里：
 * - 一条总结：全部通过是 `::notice::`，有没通过的是 `::error::`。每行一个场景（编号、结论、秒数、量到的数字），
 *   没通过的另起一行写原因；
 * - 每个没通过的场景另有一条 `::error::`（编号在标题里，正文是标题与原因），最多 `MAX_ERROR_NOTES` 条；
 * - 超出了总时限另有一条 `::warning::`。
 * GitHub 每一步只收 10 条 error、10 条 warning 注解，所以条数收着；消息太长会被截掉，所以先去量到的数字、再截行。
 * 只在 CI 上打（`main()` 看 `GITHUB_ACTIONS`）；这里只生成文本，导出只为测试。
 *
 * @param {Summary} summary
 * @returns {string[]} 每一条是一行工作流命令
 */
export function ciAnnotations(summary) {
  const {
    results,
    elapsedMs,
    exitCode,
    reason,
    budgetExceeded = false,
    browser,
  } = summary
  const failed = results.filter((result) => statusOf(result) !== 'passed')
  const passed = results.length - failed.length
  const seconds = (/** @type {number} */ ms) => `${(ms / 1000).toFixed(1)} s`
  /** @type {string[]} */
  const lines = []
  const head =
    results.length === 0
      ? `check-browser ${exitCode === 2 ? 'could not run' : 'failed before any scenario finished'}: ${reason ?? 'unknown reason'}`
      : `check-browser ${exitCode === 0 ? 'passed' : 'failed'}: ${passed} of ${results.length} scenarios passed in ${seconds(elapsedMs)}${budgetExceeded ? ' (ran out of its budget)' : ''}${browser === undefined ? '' : ` [${browser}]`}`
  /**
   * 结果表的各行；`brief` 为真时不带量到的数字。
   *
   * @param {boolean} brief
   * @returns {string[]}
   */
  const rows = (brief) => {
    /** @type {string[]} */
    const out = []
    for (const result of results) {
      const status = statusOf(result)
      out.push(
        `${result.id} ${VERDICTS[status]} ${seconds(result.elapsedMs)}${!brief && result.notes.length > 0 ? ` | ${result.notes.join('，')}` : ''}`,
      )
      // 多行的原因只留第一行：表里一个场景占一行
      if (status !== 'passed' && result.error) {
        out.push(`   ${clip(result.error.split('\n')[0], 240)}`)
      }
    }
    if (reason !== undefined && results.length > 0) {
      out.push(`reason: ${clip(reason, 300)}`)
    }
    return out
  }
  /** @type {string} */
  let message = [head, ...rows(false)].join('\n')
  if (message.length > ANNOTATION_MAX_CHARS) {
    message = [head, ...rows(true)].join('\n')
  }
  lines.push(
    `::${exitCode === 0 ? 'notice' : 'error'}::${clipEscaped(escapeAnnotation(message), ANNOTATION_MAX_CHARS)}`,
  )
  if (budgetExceeded) {
    lines.push(
      `::warning::check-browser ran out of its budget: ${passed} of ${results.length} scenarios passed; the table is in the error annotation`,
    )
  }
  for (const result of failed.slice(0, MAX_ERROR_NOTES)) {
    lines.push(
      `::error title=${result.id} ${VERDICTS[statusOf(result)]}::${clipEscaped(escapeAnnotation(`${result.title}\n${result.error ?? ''}`), 600)}`,
    )
  }
  return lines
}

/**
 * 把结论打成注解，只在 CI 上（`GITHUB_ACTIONS=true`）；别处什么都不打。
 *
 * @param {Summary} summary
 */
function annotate(summary) {
  if (process.env.GITHUB_ACTIONS !== 'true') return
  for (const line of ciAnnotations(summary)) console.log(line)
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

/** 等 DevTools 的 HTTP 应答、等 WebSocket 握手完成 */
const CONNECT_TIMEOUT_MS = 10 * 1000
/**
 * 一条 DevTools 命令等应答的上限（最后一道）：页面里算一次 1200 MiB 的 sha-256 要好几秒，慢的运行器上更久，所以给得宽；
 * 它只防「应答永远不来」（页面卡死、目标崩了），正常的等待都远在它之内；调用处自己给的更短上限照旧生效
 */
const COMMAND_TIMEOUT_MS = 120 * 1000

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
 * 连上了却一直不应答（Chrome 忙不过来、卡住了）也不能把检查挂住：套接字上 `timeoutMs` 没有动静就断开。导出只为测试。
 *
 * @param {number} port
 * @param {string} path
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 * @throws {Error} 连不上、不应答，或应答不是 JSON
 */
export function fetchJson(port, path, timeoutMs = CONNECT_TIMEOUT_MS) {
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
    request.setTimeout(timeoutMs, () =>
      request.destroy(
        new Error(
          `the DevTools endpoint did not answer ${path} within ${timeoutMs} ms`,
        ),
      ),
    )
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
 * 连上一个 DevTools 协议地址。握不上手、命令没有应答，都各有上限（`openTimeoutMs`、`commandTimeoutMs`）：DevTools 那头
 * 卡死、目标崩了的时候，等它的人以错误结束，而不是把检查挂住。导出只为测试。
 *
 * @param {string} url `webSocketDebuggerUrl`
 * @param {{ openTimeoutMs?: number, commandTimeoutMs?: number }} [timeouts]
 * @returns {Cdp}
 */
export function connectCdp(
  url,
  {
    openTimeoutMs = CONNECT_TIMEOUT_MS,
    commandTimeoutMs = COMMAND_TIMEOUT_MS,
  } = {},
) {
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
    // 连不上、或者一直握不上手，都不能把检查挂住
    const timer = setTimeout(() => {
      reject(
        new Error(
          `the DevTools connection did not open within ${openTimeoutMs} ms`,
        ),
      )
      // 还在连的那一头也收掉，不留句柄。它会再报一个「连不上」，没人听
      socket.close()
    }, openTimeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolvePromise()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`could not connect to the DevTools endpoint ${url}`))
    })
    socket.addEventListener('close', () => {
      clearTimeout(timer)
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
        // 应答不来（页面卡死、目标崩了）就以错误结束这一条，不让等它的人永远等下去；迟到的应答没人认，丢掉
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(
            new CdpError(
              {
                code: -1,
                message: `no answer within ${commandTimeoutMs} ms`,
              },
              method,
            ),
          )
        }, commandTimeoutMs)
        pending.set(id, {
          method,
          resolve: (/** @type {any} */ value) => {
            clearTimeout(timer)
            resolvePromise(value)
          },
          reject: (/** @type {Error} */ error) => {
            clearTimeout(timer)
            reject(error)
          },
        })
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
/**
 * 浏览器进程退出之后，等它的进程组空掉的上限：Chrome 的辅助进程（崩溃上报器那一类）比主进程晚走几毫秒，
 * 等不到就整组强杀再等同样长。本机与 Linux 容器里实测都是几十毫秒之内
 */
const GROUP_EXIT_TIMEOUT_MS = 2 * 1000
/** 场景失败之后收现场时，每一项的上限 */
const STATE_PROBE_TIMEOUT_MS = 3 * 1000
/** 收场时关浏览器、关演示服务器各有的上限 */
const CLEANUP_TIMEOUT_MS = 30 * 1000
/** 收场完之后，进程若还活着，再等这么久就强制退出 */
const STRAY_EXIT_MS = 5 * 1000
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
 * @property {(fileName: string) => Promise<string>} rowNote 任务行附注的文字；没有这一行或没有附注时是空串
 * @property {() => Promise<string>} dialogConsequence 确认框打开时说后果的那半句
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
    rowNote(fileName) {
      return this.evaluate(
        `(() => { const row = [...document.querySelectorAll('#tasks li.task')].find((li) => li.querySelector('.name')?.textContent === ${JSON.stringify(fileName)}); const note = row && row.querySelector('.note'); return !note || note.hidden ? '' : note.textContent })()`,
      )
    },
    dialogConsequence() {
      return this.evaluate(
        `(() => { const dialog = document.getElementById('cancel-dialog'); if (!dialog || !dialog.open) throw new Error('the cancel dialog is not open'); return document.getElementById('cancel-consequence').textContent })()`,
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
 * `noSandbox` 为真时（CI、容器）另加 `--no-sandbox` 与 `--disable-dev-shm-usage`：后一个让 Chrome 不把共享内存放在
 * `/dev/shm` 里，容器里它常常只有 64 MB，Chrome 自己的文档让容器里一律加上。导出只为测试。
 *
 * @param {string} userDataDir
 * @param {boolean} noSandbox
 * @returns {string[]}
 */
export function chromeArgs(userDataDir, noSandbox) {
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
    ...(noSandbox ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ]
}

/**
 * `/proc/<pid>/stat` 的开头几个字段：`pid (comm) state ppid pgrp …`。进程名里可以有空格和括号，所以从最后一个 `)` 之后开始切。
 * 读不懂时是 `null`。
 *
 * @typedef {{ state: string, pgrp: string }} ProcStat
 */

/**
 * 解析一行 `/proc/<pid>/stat`。
 *
 * @param {string} text
 * @returns {ProcStat | null}
 */
export function parseProcStat(text) {
  const end = text.lastIndexOf(')')
  if (end < 0) return null
  const [state, , pgrp] = text.slice(end + 2).split(' ')
  if (state === undefined || pgrp === undefined) return null
  return { state, pgrp }
}

/**
 * `/proc` 下的进程号；没有 `/proc` 时是空数组。
 *
 * @returns {Promise<string[]>}
 */
const listProc = async () =>
  (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name))

/**
 * 一个进程的 `stat`；读不到（进程刚退出）时是 `null`。
 *
 * @param {string} pid
 * @returns {Promise<string | null>}
 */
const readProcStat = (pid) =>
  readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)

/**
 * Linux 上，一个进程组里还活着的进程号：按 `/proc` 逐个看，僵尸不算。Chrome 的辅助进程（崩溃上报器那一类）比主进程
 * 晚退出几毫秒，先被托管给 PID 1、由它来收尸；PID 1 不收尸的容器里它们会一直以僵尸挂着，而僵尸既杀不掉、也不再占任何资源。
 * 把它们算成「还活着」的话，收场永远收不干净。
 *
 * @param {number | string} pgid 进程组号
 * @param {() => Promise<string[]>} [listPids] 列出进程号（测试传假的）
 * @param {(pid: string) => Promise<string | null>} [readStat] 读一个进程的 `stat`（测试传假的）
 * @returns {Promise<string[]>}
 */
export async function livingGroupMembers(
  pgid,
  listPids = listProc,
  readStat = readProcStat,
) {
  /** @type {string[]} */
  const living = []
  for (const pid of await listPids()) {
    const stat = parseProcStat(String(await readStat(pid)))
    if (stat !== null && stat.pgrp === String(pgid) && stat.state !== 'Z') {
      living.push(pid)
    }
  }
  return living
}

/**
 * 进程组还在不在（还有没有活着的进程）。Linux 上看 `/proc`（僵尸不算，见 `livingGroupMembers()`）；
 * 没有 `/proc` 的平台（macOS）只能问内核这个组里还有没有进程：`kill(-pgid, 0)`，信号 0 只探测、不发送。
 *
 * macOS 上这个提问有三种结局，只把「还有能发信号的进程」算作还在：
 * - 成功：组里还有活着的进程；
 * - `ESRCH`：组已经不在了；
 * - `EPERM`：组里的进程全都退出了、只是还没被收尸——找到了进程，却一个都没法发信号。Chrome 的辅助进程在主进程
 *   退出之后有几十毫秒正是这样，之后自己变成 `ESRCH`。僵尸不占端口、不占文件，把它当成错误，一次全部通过的检查
 *   就会被报成「没收干净」；与 Linux 上不把僵尸算作「还在」是同一个口径。
 * 别的错误照旧抛出。
 *
 * 导出只为测试：平台与探测函数可以注入。
 *
 * @param {number} pid 进程组首进程的 pid
 * @param {{ platform?: NodeJS.Platform, kill?: typeof process.kill }} [deps]
 * @returns {Promise<boolean>}
 */
export async function groupAlive(
  pid,
  {
    platform = process.platform,
    kill = (pgid, signal) => process.kill(pgid, signal),
  } = {},
) {
  if (platform === 'linux') {
    return (await livingGroupMembers(pid)).length > 0
  }
  try {
    kill(-pid, 0)
    return true
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code
    if (code === 'ESRCH' || code === 'EPERM') {
      return false
    }
    throw error
  }
}

/**
 * 轮询到 `alive()` 为假为止，到上限为止；不在了是 `true`。导出只为测试。
 *
 * @param {() => boolean | Promise<boolean>} alive
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
export async function waitUntilGone(alive, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await alive())) return true
    if (Date.now() >= deadline) return false
    await sleep(50)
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
  child.once('exit', () => {
    hasExited = true
  })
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

  /** 整组强杀；没有进程号（没起起来）、组已经不在了，都不算错 */
  const killGroup = () => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // 组已经不在了
    }
  }
  const closeOnce = async () => {
    if (cdp !== null && !hasExited) {
      // 先客气地关：让 Chrome 自己收尾
      await withTimeout(
        cdp.send('Browser.close'),
        EXIT_TIMEOUT_MS,
        'Browser.close',
      ).catch(() => {})
    }
    const pid = child.pid
    // 没起起来（`spawn` 出错）时没有进程号，也就没有进程可收；主进程还在就等它，等不到整组强杀再等
    if (
      pid !== undefined &&
      !(await waitUntilGone(() => hasExited, EXIT_TIMEOUT_MS))
    ) {
      killGroup()
      await waitUntilGone(() => hasExited, EXIT_TIMEOUT_MS)
    }
    cdp?.close()
    // 主进程退出了，组里往往还有几个辅助进程在收尾：Linux 上 Chrome 一退它们还要几十毫秒，立刻核对十次有九次还有残留
    // （CI 上就是这么报的「still running」）。等它们自己走，等不到就整组强杀再等，还不走才算没收干净
    if (pid !== undefined) {
      const groupIsAlive = () => groupAlive(pid)
      if (!(await waitUntilGone(groupIsAlive, GROUP_EXIT_TIMEOUT_MS))) {
        killGroup()
        await waitUntilGone(groupIsAlive, GROUP_EXIT_TIMEOUT_MS)
      }
      if (await groupIsAlive()) {
        throw new Error(
          `Chrome (process group ${pid}) is still running after the check`,
        )
      }
    }
    // stderr 的管道：Chrome 的辅助进程也可能拿着写端，不等它
    child.stderr?.destroy()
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
 * 事件收集器（manager 一出现就订阅它的七个事件，脚本经 `Runtime.evaluate` 轮询，不睡固定时间），以及分块直写的场景
 * 要用的几个：找分块目录、列分块文件、BH-10 改动分块文件、BH-20 在分块目录里种一个删不掉的子目录并收尾、目录采样器
 * （只记录不断言的数字）、BH-19 的代点暂停（收集器一看到 `loaded === fileSize` 的 `progress` 就调 `manager.pause()`）。
 *
 * 这是一个自成一体的函数：除了参数不用模块里的任何东西，源码原样进页面（`PAGE_BRIDGE`）；所以它在这里被类型检查和
 * lint。页面的全局对象是它的参数 `view`，缺省是当前的全局对象（在页面里就是 `window`）；另一个参数 `defaultsUrl` 是
 * 页面模块 `/src/defaults.js` 的地址，缺省就是那个根相对的地址（页面里的写法）。测试传一个假对象和仓库里那个文件的
 * `file:` 地址直接调它，读常量、动 OPFS 的那些辅助函数就都能在 Node 里测。导出只为测试，命令行入口不调它。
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
export function pageBridge(
  view = /** @type {PageGlobal} */ (globalThis),
  defaultsUrl = '/src/defaults.js',
) {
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

  /** 页面模块的地址：演示服务器把包的 `src/` 挂在 `/src/` 下；测试传进来的是仓库里那个文件的 `file:` 地址 */
  const moduleUrl = defaultsUrl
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
   * 分块目录：根目录里名字以 `CONSTANTS.PARTS_DIR_SUFFIX` 结尾的目录里排在最前的那个；一个也没有时 `null`。
   *
   * @returns {Promise<{ name: string } | null>}
   */
  async function findPartsDirectory() {
    const names = await partsDirectoryNames()
    return names.length === 0 ? null : { name: names[0] }
  }

  /**
   * 根目录里全部分块目录的名字，升序（几个任务并行时各有一个）。
   *
   * @returns {Promise<string[]>}
   */
  async function partsDirectoryNames() {
    const suffix = /** @type {string} */ ((await constants()).PARTS_DIR_SUFFIX)
    /** @type {string[]} */
    const names = []
    for await (const [name, handle] of (await rootDirectory()).entries()) {
      if (handle.kind === 'directory' && name.endsWith(suffix)) names.push(name)
    }
    return names.sort()
  }

  /**
   * 一个分块目录里的文件：名字与大小。子目录不列。
   *
   * @param {string} partsName
   * @returns {Promise<{ name: string, size: number }[]>}
   */
  async function partsFiles(partsName) {
    const directory = /** @type {IterableDirectoryHandle} */ (
      await (await rootDirectory()).getDirectoryHandle(partsName)
    )
    /** @type {{ name: string, size: number }[]} */
    const files = []
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'file') {
        files.push({
          name,
          size: (await /** @type {FileSystemFileHandle} */ (handle).getFile())
            .size,
        })
      }
    }
    return files.sort((a, b) => (a.name < b.name ? -1 : 1))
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
   * BH-20 收尾：把根目录里的分块目录连同里面种下的子目录一起删掉（库自己删不掉它：只删文件、不递归），
   * 不让检查留下没人认得的目录。
   *
   * @returns {Promise<string[]>} 根目录里还剩的分块目录
   */
  async function removePartsDirectory() {
    for (const name of await partsDirectoryNames()) await removeEntry(name)
    return partsDirectoryNames()
  }

  /**
   * BH-10：像另一个程序那样改动分块目录里的分块文件。`remove` 里的删掉；`truncate` 是「文件名 → 保留的比例」，
   * 把文件重写成只剩开头的那一段。下载暂停着的时候调用，分块文件都没有流开着。
   *
   * @param {{ remove?: string[], truncate?: Record<string, number> }} plan
   * @returns {Promise<{ removed: string[], truncated: { name: string, before: number, after: number }[] }>}
   */
  async function damageParts(plan) {
    const parts = await findPartsDirectory()
    if (parts === null) throw new Error('no parts directory in the OPFS root')
    const directory = await (
      await rootDirectory()
    ).getDirectoryHandle(parts.name)
    /** @type {string[]} */
    const removed = []
    for (const name of plan.remove ?? []) {
      await directory.removeEntry(name)
      removed.push(name)
    }
    /** @type {{ name: string, before: number, after: number }[]} */
    const truncated = []
    for (const [name, keep] of Object.entries(plan.truncate ?? {})) {
      const file = await directory.getFileHandle(name)
      const before = (await file.getFile()).size
      const after = Math.floor(before * keep)
      const head = new Uint8Array(
        await (await file.getFile()).slice(0, after).arrayBuffer(),
      )
      // 不带 keepExistingData：关闭之后文件只剩写进去的这一段
      const writable = await file.createWritable()
      await writable.write(head)
      await writable.close()
      truncated.push({ name, before, after })
    }
    return { removed, truncated }
  }

  /* ---------------- 目录采样器（只记录不断言的数字） ---------------- */

  /** 交换文件的名字里有这一段 */
  const CRSWAP = '.crswap'

  /** @type {{ timer: number, state: SamplerResult } | null} */
  let sampler = null

  /**
   * 开始采样：每 `intervalMs` 毫秒把根目录和各分块目录里的文件列一遍。只读，不往任何目录里写。
   * 上一次还没列完时跳过这一次。
   *
   * @param {number} intervalMs
   * @returns {number} 采样间隔
   */
  function startSampler(intervalMs) {
    stopSampler()
    /** @type {SamplerResult} */
    const state = {
      samples: 0,
      peakBytes: 0,
      maxCrswapBytes: 0,
      partFiles: [],
      maxPartFiles: 0,
      partsDirectories: [],
      errors: 0,
    }
    const seen = { partFiles: new Set(), partsDirectories: new Set() }
    let busy = false
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const suffix = /** @type {string} */ (
          (await constants()).PARTS_DIR_SUFFIX
        )
        const root = await rootDirectory()
        let bytes = 0
        let partCount = 0
        for await (const [name, handle] of root.entries()) {
          if (handle.kind === 'file') {
            const size = await sizeOf(
              /** @type {FileSystemFileHandle} */ (handle),
              state,
            )
            bytes += size
            if (name.includes(CRSWAP)) {
              state.maxCrswapBytes = Math.max(state.maxCrswapBytes, size)
            }
            continue
          }
          if (!name.endsWith(suffix)) continue
          seen.partsDirectories.add(name)
          const inside = /** @type {IterableDirectoryHandle} */ (
            await root.getDirectoryHandle(name)
          )
          for await (const [partName, partHandle] of inside.entries()) {
            if (partHandle.kind !== 'file') continue
            const size = await sizeOf(
              /** @type {FileSystemFileHandle} */ (partHandle),
              state,
            )
            bytes += size
            if (partName.includes(CRSWAP)) {
              state.maxCrswapBytes = Math.max(state.maxCrswapBytes, size)
            } else {
              seen.partFiles.add(partName)
              partCount += 1
            }
          }
        }
        state.samples += 1
        state.peakBytes = Math.max(state.peakBytes, bytes)
        state.maxPartFiles = Math.max(state.maxPartFiles, partCount)
        state.partFiles = [...seen.partFiles].sort()
        state.partsDirectories = [...seen.partsDirectories].sort()
      } catch {
        // 例：下载结束、分块目录刚被删掉时列到了一半。记一次，这一趟作废
        state.errors += 1
      } finally {
        busy = false
      }
    }
    const timer = view.setInterval(() => {
      void tick()
    }, intervalMs)
    sampler = { timer, state }
    return intervalMs
  }

  /**
   * 一个文件的大小；读不了（例如交换文件正被流占着）在这份采样结果里记一次读不到，按 0 计。
   * 记到传进来的那份结果上而不是采样器当前的那份：停掉之后马上又起一个时，上一趟还没完的采样不会记到新的那份上。
   *
   * @param {FileSystemFileHandle} handle
   * @param {SamplerResult} result
   * @returns {Promise<number>}
   */
  async function sizeOf(handle, result) {
    try {
      return (await handle.getFile()).size
    } catch {
      result.errors += 1
      return 0
    }
  }

  /**
   * 停止采样，交出累计的结果；没有采样器在跑时给一份全零的。
   *
   * @returns {SamplerResult}
   */
  function stopSampler() {
    if (sampler === null) {
      return {
        samples: 0,
        peakBytes: 0,
        maxCrswapBytes: 0,
        partFiles: [],
        maxPartFiles: 0,
        partsDirectories: [],
        errors: 0,
      }
    }
    const { timer, state } = sampler
    view.clearInterval(timer)
    sampler = null
    return { ...state, partFiles: [...state.partFiles] }
  }

  /**
   * 清场：OPFS 根目录下的条目逐个删掉（`keep` 里的留下），IndexedDB 只清表，事件收集器清空，采样器与代点的暂停撤掉。
   * 返回删掉的条目数。
   *
   * @param {string[]} [keep]
   * @returns {Promise<number>}
   */
  async function reset(keep = []) {
    const root = await rootDirectory()
    /** @type {string[]} */
    const names = []
    for await (const [name] of root.entries()) {
      if (!keep.includes(name)) names.push(name)
    }
    for (const name of names) await removeEntry(name)
    await idbClear()
    events.length = 0
    pauseWhenFull = null
    stopSampler()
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
   * BH-19：这个任务一出 `loaded === fileSize` 的 `progress`（拼接刚起步）就替用户点暂停；只触发一次。
   * `null` 表示没有登记。
   * @type {string | null}
   */
  let pauseWhenFull = null

  /**
   * 登记代点的暂停。
   *
   * @param {string} id
   * @returns {boolean} 登记之前有没有别的登记（有就是脚本自己的问题）
   */
  function armPauseWhenFull(id) {
    const already = pauseWhenFull !== null
    pauseWhenFull = id
    return already
  }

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
          const task = /** @type {any} */ (payload)?.task
          if (
            type === 'progress' &&
            pauseWhenFull !== null &&
            /** @type {any} */ (payload)?.id === pauseWhenFull &&
            task != null &&
            task.loaded === task.fileSize
          ) {
            const id = pauseWhenFull
            pauseWhenFull = null
            // 不等它：`paused` 照常由收集器收到，脚本在等那个事件
            Promise.resolve(manager.pause(id)).catch(() => {})
          }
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
    partsDirectoryNames,
    partsFiles,
    seedPartsSubdir,
    removePartsSubdir,
    removePartsDirectory,
    damageParts,
    startSampler,
    stopSampler,
    armPauseWhenFull,
    reset,
  }
}

/**
 * 注入页面的脚本：上面那个函数的源码在严格模式下立即执行一次。它是数据（一个字符串），不碰浏览器；
 * `tests/check-browser.test.js` 据此断言里面没有 `deleteDatabase(`。
 */
export const PAGE_BRIDGE = `(() => { 'use strict'; return (${pageBridge})() })()`

/**
 * 采样器的累计结果，`stopSampler()` 交出去的就是它的普通数据副本。
 *
 * @typedef {object} SamplerResult
 * @property {number} samples 采样次数
 * @property {number} peakBytes 根目录与各分块目录里文件总大小的峰值
 * @property {number} maxCrswapBytes 见到的最大的交换文件
 * @property {string[]} partFiles 见过的分块文件（去重、升序）
 * @property {number} maxPartFiles 同一时刻分块文件数的最大值
 * @property {string[]} partsDirectories 见过的分块目录（去重、升序）
 * @property {number} errors 读不到的条目数（交换文件被流占着时可能读不了）
 */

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
/** 中速场景停下来的时候：已保存的字节到了这么多 */
const STOP_AT = 50 * MiB
/**
 * 单文件直写的中速场景（BH-15 至 BH-17）的提交间隔，地址栏参数 `commitIntervalBytes`：一批 25 MiB，每批末都提交，
 * 暂停、刷新、取消的时候都有已提交的范围
 */
const COMMIT_EVERY = 20 * MiB
/**
 * 1200 MiB 的演示文件：BH-2 不限速下载它，留下的那一个文件 BH-19 接着用。中间各场景清场时都留着它
 * （`--quick` 下没有 BH-2，由 BH-19 自己先下载一遍）。
 */
const BIG = Object.freeze({ file: 'demo-1200MiB.bin', size: 1200 * MiB })
/** 分块文件的名字：窗口按 `chunkSize` 切，第 k 个窗口写进 `part-<k>` */
const partFile = (/** @type {number} */ k) => `part-${k}`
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
  /** 等一个 1200 MiB 的下载结束 */
  big: 5 * 60 * 1000,
})
/** 一个场景全部步骤的时间上限；超过了就放弃，之后的步骤不再碰页面。要下 1200 MiB 的场景（BH-2、BH-19）用自己的 */
const SCENARIO_TIMEOUT_MS = 5 * 60 * 1000
/** BH-2（三遍 1200 MiB）、BH-19（一遍再加拼接）的时间上限 */
const BIG_SCENARIO_TIMEOUT_MS = 12 * 60 * 1000

/** 四个结局事件 */
const ENDING_TYPES = new Set(['completed', 'paused', 'cancelled', 'error'])

/**
 * 场景：`{ id, title, run }`，数组顺序即编号顺序。
 *
 * @typedef {object} Scenario
 * @property {string} id
 * @property {string} title
 * @property {(h: Harness) => Promise<void>} run 断言不成立时抛 `CheckFailure`
 * @property {number} [timeoutMs] 这个场景自己的时间上限；没给时是 `SCENARIO_TIMEOUT_MS`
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
 * @property {(search?: string, options?: { keep?: string[] }) => Promise<void>} begin 场景的第一步：打开带参数的示例页、清场（OPFS 根目录的两个选择器落下的条目
 *   ——`keep` 里的留下，缺省留下 BH-19 要用的那个 1200 MiB 文件——与 IndexedDB 的两个表）、刷新、等页面可用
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
 * 等一个任务快照上的一个计数（`loaded` 或 `savedSize`）到 `bytes`：到了给那一个进度事件；先出了结局
 * （下载结束了、被暂停了）就给结局事件，由调用方断言。只轮询事件收集器，不睡固定时间。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {'loaded' | 'savedSize'} field
 * @param {number} bytes
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitTaskBytes(
  h,
  id,
  field,
  bytes,
  { after = 0, timeoutMs = WAIT.loaded } = {},
) {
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
          Number(event.payload.task?.[field] ?? 0) >= bytes
        ) {
          return event
        }
      }
      return false
    },
    { timeoutMs, label: `the ${field} of ${id} to reach ${bytes}` },
  )
}

/**
 * 等一个任务的 `loaded` 到 `bytes`。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number} bytes
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitLoaded(h, id, bytes, options = {}) {
  return waitTaskBytes(h, id, 'loaded', bytes, options)
}

/**
 * 等一个任务的 `savedSize` 到 `bytes`（已经提交、刷新或崩溃之后不会丢的字节）。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number} bytes
 * @param {{ after?: number, timeoutMs?: number }} [options]
 * @returns {Promise<PageEvent>}
 */
function waitSaved(h, id, bytes, options = {}) {
  return waitTaskBytes(h, id, 'savedSize', bytes, options)
}

/**
 * 某个任务从 `after` 起收到的全部事件，按到达顺序。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number} [after]
 * @returns {Promise<PageEvent[]>}
 */
async function eventsOf(h, id, after = 0) {
  guard(h)
  const events = /** @type {PageEvent[]} */ (await h.bridge('since', after))
  failOnWorkerError(events)
  return events.filter((event) => event.payload?.id === id)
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
 * 任务行上点「覆盖并重试」（上次启动撞上了同名文件时才有的按钮），等这个任务重新 `started`。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @returns {Promise<Record<string, any>>} `started` 的载荷
 */
async function overwriteFromRow(h, fileName) {
  guard(h)
  const after = await h.eventsLength()
  // 撞上同名文件那一行回到「未开始」，按钮这时才换过来
  await waitUntil(
    () =>
      h.page.evaluate(
        `(() => { const row = [...document.querySelectorAll('#tasks li.task')].find((li) => li.querySelector('.name')?.textContent === ${JSON.stringify(fileName)}); const button = row && row.querySelector('button.overwrite'); return Boolean(button && !button.hidden && !button.disabled) })()`,
      ),
    {
      timeoutMs: WAIT.start,
      label: `the overwrite button on the row of ${fileName}`,
    },
  )
  await h.page.clickRowButton(fileName, 'overwrite')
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
 * 任务行上点「取消」，在确认框里点「删除文件并取消」，等 `cancelled`，返回它的载荷 `{ id, fileRemoved, partsRemoved? }`。
 * 确认框打开之后、确认之前先调一次 `beforeConfirm`（读它的文案用）。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @param {{ beforeConfirm?: () => Promise<void> }} [options]
 * @returns {Promise<Record<string, any>>}
 */
async function cancelFromRow(h, fileName, { beforeConfirm } = {}) {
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
  await beforeConfirm?.()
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
 * 拿到 `savedSize` 到了 `bytes`（缺省 `STOP_AT`）的那个进度事件；先出了结局就当场失败。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number} [bytes]
 * @returns {Promise<PageEvent>}
 */
async function reachStopAt(h, id, bytes = STOP_AT) {
  const event = await waitSaved(h, id, bytes)
  expect(
    event.type === 'progress',
    `${id} ${event.type === 'completed' ? 'finished' : `ended with ${event.type}`} before it could be stopped at ${bytes} saved bytes`,
  )
  return event
}

/**
 * 断言一个快照的写入方式与落盘机制。
 *
 * @param {unknown} task 事件里的 `task`
 * @param {unknown} writeMode
 * @param {unknown} directLayout
 * @throws {CheckFailure}
 */
function expectWriting(task, writeMode, directLayout) {
  expect(
    task !== null && typeof task === 'object',
    'the event carries no task snapshot',
  )
  const snapshot = /** @type {Record<string, any>} */ (task)
  expectEqual(snapshot.writeMode, writeMode, 'task.writeMode')
  expectEqual(snapshot.directLayout, directLayout, 'task.directLayout')
}

/**
 * 断言 OPFS 根目录里没有分块目录。
 *
 * @param {Harness} h
 * @param {string} label
 */
async function expectNoPartsDirectory(h, label) {
  const names = /** @type {string[]} */ (await h.bridge('partsDirectoryNames'))
  expect(
    names.length === 0,
    `${label}: parts directories left in the OPFS root: ${names.join(', ')}`,
  )
}

/**
 * 等任务行出现并显示指定的状态文字。
 *
 * @param {Harness} h
 * @param {string} fileName
 * @param {string} status
 * @returns {Promise<string>}
 */
function waitRowStatus(h, fileName, status) {
  return waitUntil(
    async () => {
      const seen = await h.page.rowStatus(fileName)
      return seen === status ? seen : false
    },
    {
      timeoutMs: WAIT.start,
      label: `the task row of ${fileName} to be ${status}`,
    },
  )
}

/**
 * 停掉页面里的目录采样器，交出累计的结果（只记录不断言的数字）。
 *
 * @param {Harness} h
 * @returns {Promise<SamplerResult>}
 */
async function stopSampler(h) {
  guard(h)
  return /** @type {SamplerResult} */ (await h.bridge('stopSampler'))
}

/**
 * 一个任务从头到尾的事件里量出来的时间（页面里的毫秒）。`downloadMs` 从 `started` 到 `loaded` 第一次满；
 * `assembleMs` 从 `loaded` 满到 `completed`；`mergeMs` 是快照里 `mergedSize` 每一次变大所用的间隔——
 * 缓冲写盘在批末合并，上一次快照就是这一批最后一片落库时的那一个，所以这个间隔近似合并本身的耗时。
 *
 * @param {PageEvent[]} events
 * @param {number} size
 * @returns {{ downloadMs: number, assembleMs: number, mergeMs: number[] }}
 */
function timings(events, size) {
  const snapshots = events.filter(
    (event) => event.type === 'progress' || event.type === 'completed',
  )
  const started = events.find((event) => event.type === 'started')
  const full = snapshots.find(
    (event) => Number(event.payload.task?.loaded ?? 0) >= size,
  )
  const completed = snapshots.find((event) => event.type === 'completed')
  /** @type {number[]} */
  const mergeMs = []
  /** @type {PageEvent | null} */
  let previous = null
  for (const event of snapshots) {
    if (
      previous !== null &&
      Number(event.payload.task?.mergedSize) >
        Number(previous.payload.task?.mergedSize)
    ) {
      mergeMs.push(Math.round(event.at - previous.at))
    }
    previous = event
  }
  return {
    downloadMs: started && full ? Math.round(full.at - started.at) : -1,
    assembleMs: full && completed ? Math.round(completed.at - full.at) : -1,
    mergeMs,
  }
}

/**
 * 一个任务的事件里量出来的提交（只记录不断言的数字）。快照里 `savedSize` 每一次变大是一次提交（`commits`）；
 * `reopenMs` 是每次提交到下一批的第一片到达之间的间隔（页面里的毫秒）：单文件直写在这两者之间要把流关掉、再重开，
 * 重开要把文件里已有的内容复制一遍，所以这个间隔就是重开的耗时加上下一批第一片下完的时间。收尾时的最后一次提交
 * 之后没有下一批，不在 `reopenMs` 里。
 *
 * 导出只为测试。
 *
 * @param {PageEvent[]} events
 * @returns {{ commits: number, reopenMs: number[] }}
 */
export function commitTimings(events) {
  const snapshots = events.filter(
    (event) => event.type === 'progress' || event.type === 'completed',
  )
  let commits = 0
  /** @type {number[]} */
  const reopenMs = []
  /** @type {PageEvent | null} 刚提交过、还没等到下一批的那一个 */
  let commit = null
  /** @type {PageEvent | null} */
  let previous = null
  for (const event of snapshots) {
    const saved = Number(event.payload.task?.savedSize ?? 0)
    const loaded = Number(event.payload.task?.loaded ?? 0)
    if (previous !== null) {
      if (saved > Number(previous.payload.task?.savedSize ?? 0)) {
        commits += 1
        commit = event
      } else if (
        commit !== null &&
        loaded > Number(previous.payload.task?.loaded ?? 0)
      ) {
        reopenMs.push(Math.round(event.at - commit.at))
        commit = null
      }
    }
    previous = event
  }
  return { commits, reopenMs }
}

/**
 * 续传之后服务器收到的范围，按起点排好序的 `[start, end]`。
 *
 * @param {RequestRecord[]} requests
 * @returns {number[][]}
 */
function requestedRanges(requests) {
  return requests
    .map((request) => [request.start, request.end])
    .sort((/** @type {number[]} */ a, /** @type {number[]} */ b) => a[0] - b[0])
}

/**
 * 场景表，数组顺序即编号。
 *
 * 目录模式的任务按页面的默认走分块直写，断言 `task.writeMode === 'direct'`、`task.directLayout === 'chunked'`；
 * BH-6 是同一套流程勾上「用缓冲写盘」的版本。另存为的任务拿不到目录句柄，走单文件直写，断言 `'direct'` / `'single-file'`
 * （BH-2 第三遍、BH-7 第一遍、BH-13 的第二个任务、BH-14 另存为那一遍、BH-15 至 BH-17）；BH-18 是直接把 `fileHandle`
 * 交给 `start()` 的那一种，也是单文件直写。
 */
export const SCENARIOS = /** @type {Scenario[]} */ (
  Object.freeze([
    {
      id: 'BH-1',
      title: '不勾任何选项，下载 10 MiB',
      async run(h) {
        const name = 'demo-10MiB.bin'
        await h.begin()
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const ending = await waitEnding(h, name)
        expectEqual(ending.type, 'completed', 'the ending of the download')
        await assertFileOnDisk(h, name)
        const counts = await h.bridge('idbCounts')
        expectEqual(counts.chunks, 0, 'rows in the chunks table')
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-1')
      },
    },
    {
      id: 'BH-2',
      title:
        '下载 1200 MiB，不限速，三种写法各跑一遍：默认（分块直写）、勾「用缓冲写盘」、勾「另存为」（单文件直写，maxStallMs=5000）',
      timeoutMs: BIG_SCENARIO_TIMEOUT_MS,
      async run(h) {
        const name = BIG.file
        // 1200 MiB 按 50 MiB 一片是 24 个窗口，每个窗口一个分块文件
        const partNames = Array.from(
          { length: BIG.size / (50 * MiB) },
          (_, k) => partFile(k),
        ).sort()

        // 第一遍：不勾任何选项，分块直写
        await h.begin()
        await h.bridge('startSampler', 100)
        const directStarted = await startDownload(h, name)
        expectWriting(directStarted.task, 'direct', 'chunked')
        const directEnding = await waitEnding(h, name, {
          timeoutMs: WAIT.big,
        })
        const direct = await stopSampler(h)
        expectEqual(
          directEnding.type,
          'completed',
          'the ending of the chunked direct download',
        )
        await assertFileOnDisk(h, name)
        expect(
          direct.partFiles.length === partNames.length,
          `chunked direct writing created ${direct.partFiles.length} part files, expected ${partNames.length}`,
        )
        expect(
          direct.partFiles.join(' ') === partNames.join(' '),
          `the part files created: ${direct.partFiles.join(' ')}`,
        )
        const directTiming = timings(await eventsOf(h, name), BIG.size)
        h.measure('direct.partFiles', direct.partFiles.length)
        h.measure('direct.downloadMs', directTiming.downloadMs)
        h.measure('direct.assembleMs', directTiming.assembleMs)
        h.measure('direct.crswapMaxBytes', direct.maxCrswapBytes)
        h.measure('direct.dirPeakBytes', direct.peakBytes)
        h.measure('direct.samples', direct.samples)

        // 第二遍：勾「用缓冲写盘」。上一遍留下的目标文件先删掉（同一个名字会撞上 ERR_FILE_EXISTS）
        await h.bridge('removeEntry', name)
        await h.bridge('resetEvents')
        await h.page.setCheckbox('opt-buffered', true)
        await h.bridge('startSampler', 100)
        const bufferedStarted = await startDownload(h, name)
        expectWriting(bufferedStarted.task, 'buffered', null)
        const bufferedEnding = await waitEnding(h, name, {
          timeoutMs: WAIT.big,
        })
        const buffered = await stopSampler(h)
        expectEqual(
          bufferedEnding.type,
          'completed',
          'the ending of the buffered download',
        )
        await assertFileOnDisk(h, name)
        expect(
          buffered.partsDirectories.length === 0,
          'buffered writing created a parts directory',
        )
        const bufferedTiming = timings(await eventsOf(h, name), BIG.size)
        h.measure('buffered.downloadMs', bufferedTiming.downloadMs)
        h.measure('buffered.mergeMs', bufferedTiming.mergeMs.join('/'))
        h.measure('buffered.crswapMaxBytes', buffered.maxCrswapBytes)
        h.measure('buffered.dirPeakBytes', buffered.peakBytes)
        h.measure('buffered.samples', buffered.samples)

        // 第三遍：勾「另存为」，单文件直写。地址栏带 maxStallMs=5000，这一遍的停滞预算是 5 秒；提交间隔用页面的默认 300 MiB。
        // 地址栏参数要重新打开页面才生效；上一遍留下的目标文件一并清掉，这一遍从没有文件开始
        await h.begin('maxStallMs=5000', { keep: [] })
        await h.page.setCheckbox('opt-save-as', true)
        await h.bridge('startSampler', 100)
        const singleStarted = await startDownload(h, name)
        expectWriting(singleStarted.task, 'direct', 'single-file')
        const singleEnding = await waitEnding(h, name, {
          timeoutMs: WAIT.big,
        })
        const single = await stopSampler(h)
        expectEqual(
          singleEnding.type,
          'completed',
          'the ending of the single-file download',
        )
        await assertFileOnDisk(h, name)
        expect(
          single.partsDirectories.length === 0,
          'single-file direct writing created a parts directory',
        )
        // 只记录不断言：提交次数、每次提交到下一批第一片到达之间的耗时（重开的耗时加上那一片下完的时间，是重开耗时的
        // 上界）、.crswap 最大大小、目录里文件总大小的峰值。
        // 最长的一次重开与这一遍的停滞预算并排印出来：重开成功会刷新 lastProgressAt，不算停滞，那一条由 Node 测试
        // （假时钟）确定地断言；真实浏览器里只量出耗时，结局是 completed 就是没被当成停滞
        const singleEvents = await eventsOf(h, name)
        const singleTiming = timings(singleEvents, BIG.size)
        const commits = commitTimings(singleEvents)
        const stallBudgetMs = /** @type {number} */ (
          pageDefaults('maxStallMs=5000').defaults.maxStallMs
        )
        h.measure('single.commits', commits.commits)
        h.measure('single.reopenMs', commits.reopenMs.join('/'))
        h.measure('single.maxReopenMs', Math.max(...commits.reopenMs))
        h.measure('single.stallBudgetMs', stallBudgetMs)
        h.measure('single.downloadMs', singleTiming.downloadMs)
        h.measure('single.crswapMaxBytes', single.maxCrswapBytes)
        h.measure('single.dirPeakBytes', single.peakBytes)
        h.measure('single.samples', single.samples)
        // 目标文件留着：BH-19 要用
      },
    },
    {
      id: 'BH-3',
      title: '中速 200 MiB，已保存到 50 MiB 时暂停，再继续',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const reached = await reachStopAt(h, name)
        await h.screenshot()
        const paused = await pauseFromRow(h, name)
        expectEqual(paused.reason, 'user', 'the reason of the pause')
        expectWriting(paused.task, 'direct', 'chunked')
        expectEqual(
          paused.task.savedSize,
          paused.task.loaded,
          'savedSize at the pause',
        )
        // 已经提交的窗口都在分块目录里有自己的分块文件
        const committed = Math.floor(paused.task.mergedSize / MEDIUM.chunk)
        const partsNames = /** @type {string[]} */ (
          await h.bridge('partsDirectoryNames')
        )
        expectEqual(partsNames.length, 1, 'parts directories at the pause')
        const files = /** @type {{ name: string, size: number }[]} */ (
          await h.bridge('partsFiles', partsNames[0])
        )
        expect(
          files.length >= committed,
          `only ${files.length} part files for ${committed} committed windows`,
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-3')
        // 已经提交的连续前缀不再要
        expectNoRerequest(h, h.requests.after(mark), [
          { id: name, start: 0, end: paused.task.mergedSize - 1 },
        ])
        h.measure('loadedAtPause', reached.payload.task.loaded)
        h.measure('savedSizeAtPause', paused.task.savedSize)
        h.measure('mergedSizeAtPause', paused.task.mergedSize)
        h.measure('partFilesAtPause', files.length)
      },
    },
    {
      id: 'BH-4',
      title: '中速 200 MiB，已保存到 50 MiB 时刷新页面，再继续',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const reached = await reachStopAt(h, name)
        const mergedBefore = Number(reached.payload.task.mergedSize)
        await h.page.reload()
        await h.page.ready()
        // 页面可用（文件列表出来）时 `listTasks()` 未必已经把任务行恢复出来：等到这一行出现为止
        await waitRowStatus(h, name, '已暂停')
        // 只记录不断言：刷新后目录里有没有残留的 .crswap
        const entries = /** @type {{ name: string }[]} */ (
          await h.bridge('entryInfo')
        )
        h.measure(
          'crswapEntriesAfterReload',
          entries.filter((entry) => entry.name.includes('.crswap')).length,
        )
        // 分块目录与已经提交的窗口的分块文件原样留着
        const partsNames = /** @type {string[]} */ (
          await h.bridge('partsDirectoryNames')
        )
        expectEqual(partsNames.length, 1, 'parts directories after the reload')
        const files = /** @type {{ name: string, size: number }[]} */ (
          await h.bridge('partsFiles', partsNames[0])
        )
        expect(
          files.length >= Math.floor(mergedBefore / MEDIUM.chunk),
          `only ${files.length} part files survived the reload`,
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-4')
        expectNoRerequest(h, h.requests.after(mark), [
          { id: name, start: 0, end: mergedBefore - 1 },
        ])
        h.measure('loadedBeforeReload', reached.payload.task.loaded)
        h.measure('savedSizeBeforeReload', reached.payload.task.savedSize)
        h.measure('partFilesAfterReload', files.length)
      },
    },
    {
      id: 'BH-5',
      title: '中速 200 MiB，下载途中取消并确认',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        await waitLoaded(h, name, 1)
        const cancelled = await cancelFromRow(h, name)
        expectEqual(cancelled.fileRemoved, true, 'fileRemoved')
        expectEqual(cancelled.partsRemoved, true, 'partsRemoved')
        expectEqual(
          await h.bridge('fileSize', name),
          -1,
          `the size of ${name} on disk`,
        )
        await expectNoPartsDirectory(h, 'BH-5')
        await assertNoRecord(h, name)
        const counts = await h.bridge('idbCounts')
        expectEqual(counts.chunks, 0, 'rows in the chunks table')
      },
    },
    {
      id: 'BH-6',
      title:
        '勾「用缓冲写盘」：中速 200 MiB，下载期间 IndexedDB 的 chunks 表里有分片，下完 sha-256 一致',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        await h.page.setCheckbox('opt-buffered', true)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'buffered', null)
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
        // 缓冲写盘的 savedSize 恒等于 loaded
        for (const event of await eventsOf(h, name)) {
          const task = event.payload.task
          if (task === undefined) continue
          expect(
            task.savedSize === task.loaded,
            `${event.type} event: savedSize ${task.savedSize} != loaded ${task.loaded}`,
          )
        }
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-6')
      },
    },
    {
      id: 'BH-7',
      title: '勾「另存为」下载 10 MiB；再同时勾「用缓冲写盘」下载一遍',
      async run(h) {
        const name = 'demo-10MiB.bin'
        await h.begin()
        await h.page.setCheckbox('opt-save-as', true)
        // 第一遍：只勾「另存为」，拿不到目录句柄，是单文件直写
        const first = await startDownload(h, name)
        expectWriting(first.task, 'direct', 'single-file')
        const firstEnding = await waitEnding(h, name)
        expectEqual(
          firstEnding.type,
          'completed',
          'the ending of the save-as download',
        )
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-7 (save-as)')
        // 只记位置不存分片：全程 chunks 表是空的
        expectEqual(
          (await h.bridge('idbCounts')).chunks,
          0,
          'rows in the chunks table',
        )
        // 第二遍：再勾上「用缓冲写盘」。上一遍的文件删掉，同一个名字才不会撞上
        await h.bridge('removeEntry', name)
        await h.bridge('resetEvents')
        await h.page.setCheckbox('opt-buffered', true)
        const second = await startDownload(h, name)
        expectWriting(second.task, 'buffered', null)
        const secondEnding = await waitEnding(h, name)
        expectEqual(
          secondEnding.type,
          'completed',
          'the ending of the buffered save-as download',
        )
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-7 (buffered save-as)')
      },
    },
    {
      id: 'BH-8',
      title: '分块直写：maxRange=10485760，200 MiB，窗口按分片大小算',
      async run(h) {
        const name = MEDIUM.file
        const MAX_RANGE = 10 * MiB
        // 每个响应 20 MiB/s，截短之后的一个要传 0.5 秒：不限速时 10 MiB 在本机几毫秒就发完，
        // 请求在服务器那边一个接一个，在途请求数永远是 1，数不出并行
        const THROTTLE = 20 * MiB
        await h.begin(`maxRange=${MAX_RANGE}&throttle=${THROTTLE}`)
        const mark = h.requests.mark()
        await h.bridge('startSampler', 5)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const ending = await waitEnding(h, name)
        const sample = await stopSampler(h)
        expectEqual(ending.type, 'completed', 'the ending of the download')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-8')
        // 服务器把每个响应截到 10 MiB 以内；窗口仍按 50 MiB 的分片算，200 MiB 是 4 个
        const served = h.requests.after(mark)
        expect(
          served.length > 0 &&
            served.every(
              (request) => request.end - request.start + 1 <= MAX_RANGE,
            ),
          'the server sent more than maxRange in one response',
        )
        expect(
          sample.partFiles.join(' ') === 'part-0 part-1 part-2 part-3',
          `the part files created: ${sample.partFiles.join(' ')}`,
        )
        expectEqual(
          h.inFlight.peak(),
          5,
          'the peak number of downloads in flight',
        )
        h.measure('responses', served.length)
        h.measure('samples', sample.samples)
        h.measure('maxPartFilesSeen', sample.maxPartFiles)
      },
    },
    {
      id: 'BH-9',
      title: '分块直写：authFailFrom=52428800，200 MiB，401 暂停后去掉参数继续',
      async run(h) {
        const name = MEDIUM.file
        const size = demoFile(name).size
        const CHUNK = 50 * MiB
        await h.begin(`authFailFrom=${CHUNK}`)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const paused = await waitEnding(h, name)
        expectEqual(paused.type, 'paused', 'the ending of the first run')
        expectEqual(paused.payload.reason, 'error', 'the reason of the pause')
        const error = paused.payload.error ?? {}
        expectEqual(error.code, 'ERR_HTTP', 'the error code of the pause')
        expectEqual(error.httpStatus, 401, 'the HTTP status of the pause')
        expectWriting(paused.payload.task, 'direct', 'chunked')
        // 401 不中止已经在下载的分片：第一片下完并提交之后才暂停
        expectEqual(paused.payload.task.loaded, CHUNK, 'loaded at the pause')
        expectEqual(
          paused.payload.task.savedSize,
          CHUNK,
          'savedSize at the pause',
        )
        // 去掉参数：页面重新打开（地址栏上没有故障参数了），从任务行点「继续」
        await h.page.navigate(h.pageUrl(''))
        await h.page.ready()
        await waitRowStatus(h, name, '已暂停')
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-9')
        // 续传只请求 401 的那三片
        const ranges = requestedRanges(h.requests.after(mark))
        expect(
          JSON.stringify(ranges) ===
            JSON.stringify([
              [CHUNK, 2 * CHUNK - 1],
              [2 * CHUNK, 3 * CHUNK - 1],
              [3 * CHUNK, size - 1],
            ]),
          `the ranges requested after the resume: ${JSON.stringify(ranges)}`,
        )
      },
    },
    {
      id: 'BH-10',
      title:
        '分块直写：中速 200 MiB，暂停后删掉 part-0、把 part-1 截短一半，继续时只重下这两个窗口',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(MEDIUM.search)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        await reachStopAt(h, name)
        const paused = await pauseFromRow(h, name)
        expectEqual(paused.reason, 'user', 'the reason of the pause')
        expectEqual(
          paused.task.savedSize,
          paused.task.loaded,
          'savedSize at the pause',
        )
        expect(
          paused.task.mergedSize >= STOP_AT,
          `mergedSize at the pause is ${paused.task.mergedSize}, expected at least ${STOP_AT}`,
        )
        // 像另一个程序那样改动分块文件
        const damage = await h.bridge('damageParts', {
          remove: [partFile(0)],
          truncate: { [partFile(1)]: 0.5 },
        })
        expectEqual(
          damage.removed.join(','),
          partFile(0),
          'the part file removed',
        )
        expectEqual(
          damage.truncated[0]?.after,
          MEDIUM.chunk / 2,
          'the size of the truncated part file',
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-10')
        // 窗口 0、1 的范围被重新请求；从窗口 2 到暂停时已提交的最后一个窗口都没有；再往后的本来就要下
        const afterResume = h.requests.after(mark)
        const ranges = requestedRanges(afterResume)
        expect(
          JSON.stringify(ranges.slice(0, 2)) ===
            JSON.stringify([
              [0, MEDIUM.chunk - 1],
              [MEDIUM.chunk, 2 * MEDIUM.chunk - 1],
            ]),
          `the ranges requested after the resume: ${JSON.stringify(ranges)}`,
        )
        expectNoRerequest(h, afterResume.slice(2), [
          {
            id: name,
            start: 2 * MEDIUM.chunk,
            end: paused.task.mergedSize - 1,
          },
        ])
        const rest = ranges.slice(2)
        expect(
          rest.length > 0 &&
            rest[0][0] === paused.task.mergedSize &&
            rest[rest.length - 1][1] === demoFile(name).size - 1,
          `the ranges requested after the resume: ${JSON.stringify(ranges)}`,
        )
        h.measure('savedSizeAtPause', paused.task.savedSize)
        h.measure('requestsAfterResume', ranges.length)
      },
    },
    {
      id: 'BH-11',
      title: '分块直写：failRange=2，200 MiB，停滞暂停后去掉参数继续',
      async run(h) {
        const name = MEDIUM.file
        const CHUNK = 50 * MiB
        // 地址栏上没有 maxStallMs：用的是页面的默认。看门狗每 WATCHDOG_INTERVAL_MS 一拍，预算用尽之后
        // 最多再等一拍才中止；再留 1 秒给收尾与事件传递
        const stallBudgetMs = /** @type {number} */ (
          pageDefaults('').defaults.maxStallMs
        )
        const pauseLimitMs =
          stallBudgetMs + CONSTANTS.WATCHDOG_INTERVAL_MS + 1000
        await h.begin('failRange=2')
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const paused = await waitEnding(h, name)
        expectEqual(paused.type, 'paused', 'the ending of the first run')
        expectEqual(paused.payload.reason, 'error', 'the reason of the pause')
        const error = paused.payload.error ?? {}
        expectEqual(
          error.code,
          'ERR_CHUNK_FAILED',
          'the error code of the pause',
        )
        expectEqual(error.httpStatus, 500, 'the HTTP status of the pause')
        expectWriting(paused.payload.task, 'direct', 'chunked')
        expectEqual(
          paused.payload.task.savedSize,
          paused.payload.task.loaded,
          'savedSize at the pause',
        )
        const events = await eventsOf(h, name)
        // 停滞预算之内就暂停了：从最后一个进度快照到暂停
        const lastProgress = events
          .filter((event) => event.type === 'progress')
          .at(-1)
        const quietMs = lastProgress
          ? Math.round(paused.at - lastProgress.at)
          : -1
        expect(
          quietMs > 0 && quietMs <= pauseLimitMs,
          `the pause came ${quietMs} ms after the last progress, outside the stall budget of ${stallBudgetMs} ms`,
        )
        // 只记录不断言：全程 loaded − savedSize 的最大值
        h.measure(
          'maxUnsavedBytes',
          Math.max(
            0,
            ...events.map((event) =>
              event.payload.task
                ? Number(event.payload.task.loaded) -
                  Number(event.payload.task.savedSize)
                : 0,
            ),
          ),
        )
        h.measure('quietMs', quietMs)
        h.measure('stallBudgetMs', stallBudgetMs)
        h.measure('savedSizeAtPause', paused.payload.task.savedSize)
        // 去掉参数：页面重新打开（地址栏上没有故障参数了），从任务行点「继续」
        await h.page.navigate(h.pageUrl(''))
        await h.page.ready()
        await waitRowStatus(h, name, '已暂停')
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-11')
        // 续传只请求一直失败的那一片
        const ranges = requestedRanges(h.requests.after(mark))
        expect(
          JSON.stringify(ranges) ===
            JSON.stringify([[2 * CHUNK, 3 * CHUNK - 1]]),
          `the ranges requested after the resume: ${JSON.stringify(ranges)}`,
        )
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
        await h.bridge('startSampler', 20)
        // 页面在点「下载」的那一刻读选项：第一个任务点了、等到它 started，再勾「另存为」点第二个
        await h.page.setCheckbox('opt-save-as', false)
        const firstStarted = await startDownload(h, first)
        expectWriting(firstStarted.task, 'direct', 'chunked')
        await h.page.setCheckbox('opt-save-as', true)
        const secondStarted = await startDownload(h, second)
        expectWriting(secondStarted.task, 'direct', 'single-file')
        const endings = await Promise.all([
          waitEnding(h, first),
          waitEnding(h, second),
        ])
        const sample = await stopSampler(h)
        expectEqual(endings[0].type, 'completed', `the ending of ${first}`)
        expectEqual(endings[1].type, 'completed', `the ending of ${second}`)
        await assertFileOnDisk(h, first)
        await assertFileOnDisk(h, second)
        // 第一个任务的分块目录结束时不存在；第二个任务全程没有分块目录
        // （采样器见过的分块目录只有第一个任务的）
        await expectNoPartsDirectory(h, 'BH-13')
        expect(
          sample.partsDirectories.length === 1 &&
            sample.partsDirectories.every((partsName) =>
              partsName.startsWith(`${first}.`),
            ),
          `the parts directories seen while the two downloads were running: ${sample.partsDirectories.join(', ')}`,
        )
        h.measure('inFlightPeak', h.inFlight.peak())
        h.measure('samples', sample.samples)
      },
    },
    {
      id: 'BH-14',
      title: '0 字节文件：目录模式与「另存为」各下载一遍',
      async run(h) {
        const name = 'demo-0MiB.bin'
        await h.begin()
        // 目录模式那一遍是分块直写，另存为那一遍是单文件直写
        for (const saveAs of [false, true]) {
          const kind = saveAs ? 'save-as' : 'directory'
          await h.page.setCheckbox('opt-save-as', saveAs)
          const started = await startDownload(h, name)
          expectWriting(
            started.task,
            'direct',
            saveAs ? 'single-file' : 'chunked',
          )
          const ending = await waitEnding(h, name)
          expectEqual(
            ending.type,
            'completed',
            `the ending of the ${kind} download`,
          )
          await assertFileOnDisk(h, name)
          await assertNoRecord(h, name)
          await expectNoPartsDirectory(h, `BH-14 (${kind})`)
          // 下一遍从头来：文件删掉
          await h.bridge('removeEntry', name)
        }
      },
    },
    {
      id: 'BH-15',
      title:
        '单文件直写：勾「另存为」，中速 200 MiB，每 20 MiB 提交，已保存到 25 MiB 时暂停，再继续',
      async run(h) {
        const name = MEDIUM.file
        const stopAt = 25 * MiB
        await h.begin(`${MEDIUM.search}&commitIntervalBytes=${COMMIT_EVERY}`)
        await h.page.setCheckbox('opt-save-as', true)
        // 全程盯着根目录：单文件直写不建分块目录
        await h.bridge('startSampler', 50)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'single-file')
        const reached = await reachStopAt(h, name, stopAt)
        // 下载期间读一次库：只记位置不存分片
        expectEqual(
          (await h.bridge('idbCounts')).chunks,
          0,
          'rows in the chunks table while the download is running',
        )
        const paused = await pauseFromRow(h, name)
        expectEqual(paused.reason, 'user', 'the reason of the pause')
        expectWriting(paused.task, 'direct', 'single-file')
        expectEqual(
          paused.task.savedSize,
          paused.task.loaded,
          'savedSize at the pause',
        )
        expect(
          paused.task.mergedSize >= stopAt,
          `mergedSize at the pause is ${paused.task.mergedSize}, expected at least ${stopAt}`,
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-15')
        // 已经提交的范围不再要
        expectNoRerequest(h, h.requests.after(mark), [
          { id: name, start: 0, end: paused.task.mergedSize - 1 },
        ])
        const sample = await stopSampler(h)
        expect(
          sample.partsDirectories.length === 0,
          'a parts directory was seen while the download ran',
        )
        expectEqual(
          (await h.bridge('idbCounts')).chunks,
          0,
          'rows in the chunks table',
        )
        h.measure('loadedAtPause', reached.payload.task.loaded)
        h.measure('savedSizeAtPause', paused.task.savedSize)
        h.measure('mergedSizeAtPause', paused.task.mergedSize)
        h.measure('maxCrswapBytes', sample.maxCrswapBytes)
      },
    },
    {
      id: 'BH-16',
      title:
        '单文件直写：勾「另存为」，中速 200 MiB，每 20 MiB 提交，已保存到 50 MiB 时刷新页面，再继续',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(`${MEDIUM.search}&commitIntervalBytes=${COMMIT_EVERY}`)
        await h.page.setCheckbox('opt-save-as', true)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'single-file')
        const reached = await reachStopAt(h, name)
        const mergedBefore = Number(reached.payload.task.mergedSize)
        // 只记录不断言：刷新前的提交次数、每次提交到下一批第一片到达之间的耗时（限速下主要是那一片的下载时间）
        const before = commitTimings(await eventsOf(h, name))
        h.measure('commitsBeforeReload', before.commits)
        h.measure('reopenMsBeforeReload', before.reopenMs.join('/'))
        await h.page.reload()
        await h.page.ready()
        // 页面可用（文件列表出来）时 `listTasks()` 未必已经把任务行恢复出来：等到这一行出现为止
        await waitRowStatus(h, name, '已暂停')
        // 只记录不断言：刷新后目标文件旁边有没有残留的 .crswap、有多大。刷新那一刻下一批的流多半正开着（重开时先把
        // 文件里已有的内容复制进交换文件），残留的那一个就有已提交的那么多；继续并完成之后再数一次，看它还在不在
        const isSwap = (/** @type {{ name: string }} */ entry) =>
          entry.name.includes('.crswap')
        const afterReload =
          /** @type {{ name: string; size: number | null }[]} */ (
            await h.bridge('entryInfo')
          )
        const swaps = afterReload.filter(isSwap)
        h.measure('crswapEntriesAfterReload', swaps.length)
        h.measure(
          'crswapBytesAfterReload',
          swaps.map((entry) => entry.size).join('/'),
        )
        // 已提交的字节在目标文件里，刷新之后原样留着；没提交的那一批只在交换文件里，不再算数
        expectEqual(
          await h.bridge('fileSize', name),
          mergedBefore,
          `the size of ${name} after the reload`,
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-16')
        expectNoRerequest(h, h.requests.after(mark), [
          { id: name, start: 0, end: mergedBefore - 1 },
        ])
        const afterResume =
          /** @type {{ name: string; size: number | null }[]} */ (
            await h.bridge('entryInfo')
          )
        h.measure('crswapEntriesAfterResume', afterResume.filter(isSwap).length)
        h.measure('loadedBeforeReload', reached.payload.task.loaded)
        h.measure('savedSizeBeforeReload', reached.payload.task.savedSize)
        h.measure('mergedSizeBeforeReload', mergedBefore)
      },
    },
    {
      id: 'BH-17',
      title:
        '单文件直写：勾「另存为」，中速 200 MiB，每 20 MiB 提交，第一次提交之后取消并确认',
      async run(h) {
        const name = MEDIUM.file
        await h.begin(`${MEDIUM.search}&commitIntervalBytes=${COMMIT_EVERY}`)
        await h.page.setCheckbox('opt-save-as', true)
        const started = await startDownload(h, name)
        expectWriting(started.task, 'direct', 'single-file')
        // 等到第一次提交：有过提交，文件里的内容才是本库写的，owned 才是真
        const reached = await reachStopAt(h, name, 1)
        // 任务行上确认之后，页面调的是 manager.cancel(id)：把它的应答留下来（应答不进事件收集器）
        await h.page.evaluate(`(() => {
          const check = window.__check
          const cancel = check.manager.cancel.bind(check.manager)
          check.cancelReplies = []
          check.manager.cancel = async (...args) => {
            const reply = await cancel(...args)
            check.cancelReplies.push(reply)
            return reply
          }
        })()`)
        const cancelled = await cancelFromRow(h, name)
        expectEqual(cancelled.fileRemoved, true, 'fileRemoved')
        expect(
          !('partsRemoved' in cancelled),
          'the cancelled event carries partsRemoved',
        )
        const replies = /** @type {Record<string, unknown>[]} */ (
          await h.page.evaluate('window.__check.cancelReplies')
        )
        expectEqual(replies.length, 1, 'cancel() calls made by the page')
        expectEqual(
          replies[0]?.fileRemoved,
          true,
          'fileRemoved in the reply of cancel()',
        )
        expect(
          replies[0] !== undefined && !('partsRemoved' in replies[0]),
          'the reply of cancel() carries partsRemoved',
        )
        expectEqual(
          await h.bridge('fileSize', name),
          -1,
          `the size of ${name} on disk`,
        )
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-17')
        h.measure('savedSizeAtCancel', reached.payload.task.savedSize)
        h.measure('loadedAtCancel', reached.payload.task.loaded)
      },
    },
    {
      id: 'BH-18',
      title:
        '单文件直写：不经页面按钮，直接把 fileHandle 交给 start()（不给 directoryHandle），10 MiB',
      async run(h) {
        const name = 'demo-10MiB.bin'
        const file = demoFile(name)
        await h.begin()
        // 在页面里于 OPFS 根目录新建目标文件，把它的句柄直接交给 start()：不弹选择器，也不给 directoryHandle
        const after = await h.eventsLength()
        const started = await h.page.evaluate(`(async () => {
          const root = await navigator.storage.getDirectory()
          const fileHandle = await root.getFileHandle(${JSON.stringify(name)}, { create: true })
          return window.__dlManager.start({
            id: ${JSON.stringify(name)},
            url: ${JSON.stringify(h.downloadUrl(name))},
            fileName: ${JSON.stringify(name)},
            fileSize: ${file.size},
            headers: ${JSON.stringify(AUTH_HEADERS)},
            fileHandle,
          })
        })()`)
        expectWriting(started, 'direct', 'single-file')
        const startedEvent = await waitForEvent(h, name, 'started', {
          after,
          timeoutMs: WAIT.start,
        })
        expectWriting(startedEvent.payload.task, 'direct', 'single-file')
        const ending = await waitEnding(h, name)
        expectEqual(ending.type, 'completed', 'the ending of the download')
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-18')
      },
    },
    {
      id: 'BH-19',
      title:
        '目录里已有下完的 1200 MiB 文件，覆盖重试时拼接途中暂停：listTasks() 不当残留，继续后不发请求',
      timeoutMs: BIG_SCENARIO_TIMEOUT_MS,
      async run(h) {
        const name = BIG.file
        await h.begin()
        // 目录里留着下载完的 1200 MiB 文件（BH-2 跑完留下来的就是）；--quick 下没有 BH-2，这里不限速先下一遍
        if ((await h.bridge('fileSize', name)) !== BIG.size) {
          await startDownload(h, name)
          const prepared = await waitEnding(h, name, {
            timeoutMs: WAIT.big,
          })
          expectEqual(
            prepared.type,
            'completed',
            'the ending of the download that puts the file there',
          )
          await assertFileOnDisk(h, name)
        }
        // 不勾任何选项再下载同一个文件：撞上同名文件，任务行的按钮换成「覆盖并重试」
        await h.page.clickDownload(name)
        // 拼接刚起步（loaded 满了的那一刻）就替用户点暂停
        const alreadyArmed = await h.bridge('armPauseWhenFull', name)
        expectEqual(alreadyArmed, false, 'a pause was already armed')
        const after = await h.eventsLength()
        const overwriteAt = Date.now()
        const started = await overwriteFromRow(h, name)
        expectWriting(started.task, 'direct', 'chunked')
        const paused = await waitForEvent(h, name, 'paused', {
          after,
          timeoutMs: WAIT.big,
        })
        h.measure('overwriteToPauseMs', Date.now() - overwriteAt)
        expectEqual(paused.payload.reason, 'user', 'the reason of the pause')
        expectWriting(paused.payload.task, 'direct', 'chunked')
        expectEqual(paused.payload.task.loaded, BIG.size, 'loaded at the pause')
        expectEqual(
          paused.payload.task.savedSize,
          BIG.size,
          'savedSize at the pause',
        )
        // 范围齐了、拼接没做成：listTasks() 不把它当残留——记录、分块目录都在，目标文件还是原来那一个
        const tasks = await h.page.evaluate(
          'window.__check.manager.listTasks()',
        )
        const listed = tasks.find(
          (/** @type {{ id: string }} */ task) => task.id === name,
        )
        expect(
          listed !== undefined,
          'the paused task is no longer listed by listTasks()',
        )
        expectEqual(listed?.assembled, false, 'assembled of the listed task')
        expectEqual(
          (await h.bridge('partsDirectoryNames')).length,
          1,
          'parts directories at the pause',
        )
        expectEqual(
          await h.bridge('fileSize', name),
          BIG.size,
          `the size of ${name} on disk`,
        )
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        expectEqual(
          h.requests.after(mark).length,
          0,
          'requests the server received after the resume',
        )
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-19')
      },
    },
    {
      id: 'BH-20',
      title:
        '中速 200 MiB，分块目录删不掉时以 completed 结束、记录保留：缺省取消删掉完整的文件，removeFile: false 保留它，继续只清理分块目录',
      async run(h) {
        const name = MEDIUM.file
        const size = demoFile(name).size
        const WHOLE_NOTE =
          '文件已完整，点『继续』只清理分块目录（不需要网络）；『取消』会连同文件一起删除'
        /**
         * 下载到已保存 50 MiB，在本任务的分块目录里种一个带文件的子目录，等它以 completed 结束：
         * 记录与分块目录都还在。然后刷新页面，等任务行恢复成「已暂停」。
         */
        const completeWithLeftover = async () => {
          await h.begin(MEDIUM.search, { keep: [] })
          const started = await startDownload(h, name)
          expectWriting(started.task, 'direct', 'chunked')
          await waitSaved(h, name, STOP_AT)
          const seeded = await h.bridge('seedPartsSubdir')
          const ending = await waitEnding(h, name)
          expectEqual(ending.type, 'completed', 'the ending of the download')
          await assertFileOnDisk(h, name)
          // completed 之后记录还在：分块目录没删干净，不算残留
          const tasks = await h.page.evaluate(
            'window.__check.manager.listTasks()',
          )
          const listed = tasks.find(
            (/** @type {{ id: string }} */ task) => task.id === name,
          )
          expect(
            listed !== undefined,
            'the task is no longer listed after it completed with its parts directory left behind',
          )
          expectEqual(listed?.assembled, true, 'assembled of the listed task')
          expectEqual(listed?.loaded, size, 'loaded of the listed task')
          expectEqual(listed?.savedSize, size, 'savedSize of the listed task')
          // 分块目录还在：分块文件已经删了，只剩种下的子目录
          const partsNames = /** @type {string[]} */ (
            await h.bridge('partsDirectoryNames')
          )
          expectEqual(
            partsNames.join(','),
            seeded.parts,
            'parts directories after the download',
          )
          const left = /** @type {unknown[]} */ (
            await h.bridge('partsFiles', seeded.parts)
          )
          expectEqual(left.length, 0, 'files left in the parts directory')
          // 刷新页面：这一行是「已暂停」，附注说明文件已完整
          await h.page.reload()
          await h.page.ready()
          await waitRowStatus(h, name, '已暂停')
          const note = await waitUntil(() => h.page.rowNote(name), {
            timeoutMs: WAIT.start,
            label: `the note on the task row of ${name}`,
          })
          expectEqual(
            note,
            WHOLE_NOTE,
            'the note on the task row after the reload',
          )
        }
        /**
         * 前两遍取消之后记录已删，没人再清分块目录：脚本自己清掉种下的子目录与剩下的空分块目录，
         * 核对根目录里没有 .parts 结尾的条目。
         *
         * @param {number} pass
         */
        const cleanUpParts = async (pass) => {
          const left = /** @type {string[]} */ (
            await h.bridge('removePartsDirectory')
          )
          expectEqual(
            left.join(','),
            '',
            `parts directories left after the clean-up of pass ${pass}`,
          )
          await expectNoPartsDirectory(h, `BH-20 (pass ${pass})`)
        }

        // 第一遍：页面上的「取消」。确认框的文案对这种任务要属实
        await completeWithLeftover()
        let consequence = ''
        const firstCancelled = await cancelFromRow(h, name, {
          beforeConfirm: async () => {
            consequence = await h.page.dialogConsequence()
          },
        })
        expect(
          consequence.includes('会删除已经下载完整的文件'),
          `the cancel dialog says: ${show(consequence)}`,
        )
        expect(
          !consequence.includes('未完成'),
          `the cancel dialog says: ${show(consequence)}`,
        )
        expectEqual(
          firstCancelled.fileRemoved,
          true,
          'fileRemoved of the cancel from the page',
        )
        expectEqual(
          firstCancelled.partsRemoved,
          false,
          'partsRemoved of the cancel from the page',
        )
        expectEqual(
          await h.bridge('fileSize', name),
          -1,
          `the size of ${name} on disk`,
        )
        await assertNoRecord(h, name)
        // 分块目录还在（库删不掉它）；任务行如实说它没有删除
        expectEqual(
          (await h.bridge('partsDirectoryNames')).length,
          1,
          'parts directories after the cancel',
        )
        expectEqual(
          await h.page.rowNote(name),
          '分块目录没有删除',
          'the note on the task row after the cancel',
        )
        await cleanUpParts(1)

        // 第二遍：不经页面的按钮（示例页没有「取消但保留文件」的入口），脚本直接调 cancel(id, { removeFile: false })
        await completeWithLeftover()
        const reply = await h.page.evaluate(
          `window.__check.manager.cancel(${JSON.stringify(name)}, { removeFile: false })`,
        )
        expectEqual(
          reply.fileRemoved,
          false,
          'fileRemoved in the reply of cancel()',
        )
        expectEqual(
          reply.partsRemoved,
          false,
          'partsRemoved in the reply of cancel()',
        )
        const cancelled = (await eventsOf(h, name))
          .filter((event) => event.type === 'cancelled')
          .at(-1)
        expect(
          cancelled !== undefined,
          'no cancelled event for the cancel() from the script',
        )
        expectEqual(
          cancelled?.payload.fileRemoved,
          false,
          'fileRemoved in the cancelled event',
        )
        expectEqual(
          cancelled?.payload.partsRemoved,
          false,
          'partsRemoved in the cancelled event',
        )
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        expectEqual(
          (await h.bridge('partsDirectoryNames')).length,
          1,
          'parts directories after the cancel',
        )
        expectEqual(
          await h.page.rowNote(name),
          '未完成的文件没有删除；分块目录没有删除',
          'the note on the task row after the cancel',
        )
        await cleanUpParts(2)

        // 第三遍：脚本先删掉自己种下的子目录，再点「继续」：只清理分块目录，不发请求
        await completeWithLeftover()
        await h.bridge('removePartsSubdir')
        const mark = h.requests.mark()
        const ending = await resumeFromRow(h, name)
        expectEqual(ending.type, 'completed', 'the ending after the resume')
        expectEqual(
          h.requests.after(mark).length,
          0,
          'requests the server received after the resume',
        )
        await assertFileOnDisk(h, name)
        await assertNoRecord(h, name)
        await expectNoPartsDirectory(h, 'BH-20 (pass 3)')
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
      // 每一项有上限：页面卡死、目标崩了的时候，不能让收现场把检查挂住
      const value = await withTimeout(
        Promise.resolve().then(probe),
        STATE_PROBE_TIMEOUT_MS,
        'no answer',
      )
      parts.push(`${label}: ${JSON.stringify(value)}`)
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
 * 此刻在跑的那个场景：编号、标题、开始的时间、到那时量到的数字。总时限到了的时候，报告要说出它跑到了哪儿。
 * 没有场景在跑时是 `null`。
 *
 * @typedef {object} RunningScenario
 * @property {string} id
 * @property {string} title
 * @property {number} startedAt
 * @property {Map<string, string | number>} measured
 */

/** @type {RunningScenario | null} */
let runningScenario = null

/**
 * 总时限到了：把跑到一半的那个场景与还没轮到的都写成结果（`abandoned`、`not-run`），报告与注解里才看得见每个场景的进度。
 *
 * @param {Scenario[]} scenarios 场景表里要跑的
 * @param {ScenarioResult[]} done 已经跑完的
 * @param {RunningScenario | null} running 此刻在跑的
 * @param {number} now
 * @returns {ScenarioResult[]}
 */
export function unfinishedResults(scenarios, done, running, now) {
  const finished = new Set(done.map((result) => result.id))
  /** @type {ScenarioResult[]} */
  const rest = []
  for (const scenario of scenarios) {
    if (finished.has(scenario.id)) continue
    const midFlight = running !== null && running.id === scenario.id
    rest.push({
      id: scenario.id,
      title: scenario.title,
      ok: false,
      status: midFlight ? 'abandoned' : 'not-run',
      error: midFlight
        ? `abandoned after ${((now - running.startedAt) / 1000).toFixed(1)} s: the check ran out of its budget`
        : 'not run: the check ran out of its budget before it started',
      notes: midFlight
        ? [...running.measured].map(
            ([name, value]) => `${name}=${String(value)}`,
          )
        : [],
      elapsedMs: midFlight ? now - running.startedAt : 0,
    })
  }
  return rest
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
  const flight = { id: scenario.id, title: scenario.title, startedAt, measured }
  runningScenario = flight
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
    begin: async (search = '', { keep = [BIG.file] } = {}) => {
      guard(h)
      await setup.page.navigate(h.pageUrl(search))
      await setup.page.ready()
      await h.bridge('reset', keep)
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
    // 上限按场景自己的来（BH-2、BH-19 要下 1200 MiB）。超时之后它的步骤可能还在跑：之后每一步一碰页面就停
    const limit = scenario.timeoutMs ?? SCENARIO_TIMEOUT_MS
    await withTimeout(
      scenario.run(h),
      limit,
      `the scenario exceeded ${limit} ms`,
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
  if (runningScenario === flight) runningScenario = null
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
    const reason = `check-browser needs Node 22 or newer (it uses the global WebSocket); this is Node ${process.version}`
    console.error(reason)
    annotate({ results: [], elapsedMs: 0, exitCode: 2, reason })
    return 2
  }
  const chrome = findChrome()
  if (!chrome.ok) {
    const reason = `check-browser cannot find a browser: ${chrome.reason}. Install Google Chrome or Chromium, or set CHROME_BIN to its executable.`
    console.error(reason)
    annotate({ results: [], elapsedMs: 0, exitCode: 2, reason })
    return 2
  }
  /** @type {number} */
  let budgetMs
  try {
    budgetMs = budgetFromEnv()
  } catch (error) {
    console.error(describeError(error))
    return 2
  }

  const requests = createRequestLog()
  const demo = createDemoServer({ port: 0, log: requests.log })
  const inFlight = trackInFlight(demo.server)
  await demo.listen()
  const address = demo.server.address()
  const origin = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`
  const startedAt = Date.now()
  /** @type {ScenarioResult[]} */
  const results = []
  /** @type {Browser | null} */
  let browser = null
  /** 先关浏览器、再关演示服务器；浏览器没起来时只剩后一件 */
  let closeBrowser = false
  const cleanUp = async () => {
    /** @type {string[]} */
    const failures = []
    /**
     * 一件一件收，各有上限：一件收不了不挡另一件。CI 上那次挂住的 30 分钟就是这里——浏览器那一件抛了错，
     * 后面的演示服务器没有关，它监听的端口让进程永远退不出去
     *
     * @param {string} label
     * @param {() => Promise<unknown>} action
     */
    const attempt = async (label, action) => {
      try {
        await withTimeout(
          action(),
          CLEANUP_TIMEOUT_MS,
          `${label} did not finish`,
        )
      } catch (error) {
        failures.push(describeError(error))
      }
    }
    if (closeBrowser) {
      await attempt(
        'closing the browser',
        () => browser?.close() ?? Promise.resolve(),
      )
    }
    await attempt('closing the demo server', () => demo.close())
    if (failures.length > 0) throw new Error(failures.join('; '))
  }
  /** 收到终止信号：先收场再退出，不留 Chrome */
  const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
    void cleanUp().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  /**
   * 没料到的异常（例如某个没等到 promise 的拒绝）：照样先收场，再以 1 退出，不留 Chrome；CI 上把到那时为止的结果打成注解
   *
   * @param {unknown} error
   */
  const onFatal = (error) => {
    const reason = `check-browser failed: ${describeError(error)}`
    console.error(reason)
    annotate({
      results,
      elapsedMs: Date.now() - startedAt,
      exitCode: 1,
      reason,
    })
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
  /** @type {string | undefined} 收场没收干净的原因 */
  let cleanupFailure
  /** 总时限到了：带着已有的结果收场 */
  let budgetExceeded = false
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
      let screenshotTaken = false
      /**
       * 总时限：到了就记下时刻，下面与它赛跑的那一段不再等场景。
       *
       * @type {Promise<number>}
       */
      const budget = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(Date.now()), budgetMs)
        // 不挡着进程：场景都跑完、收完场之后进程自己退出
        timer.unref()
      })
      /** 总时限到了之后才跑完的场景不再记：报告里已经把它记成跑到一半了 */
      let stopped = false
      const runAll = async () => {
        for (const scenario of scenarios) {
          console.log(`${scenario.id}  ${scenario.title}`)
          const run = await runScenario(scenario, {
            page,
            browser: /** @type {Browser} */ (browser),
            origin,
            requests,
            inFlight,
            screenshotPath: parsed.options.screenshot,
          })
          if (stopped) return
          screenshotTaken = screenshotTaken || run.screenshotTaken
          results.push(run.result)
        }
      }
      // 跑输的那一头（还在跑的场景）之后自己停下：收场时浏览器一关，它等着的应答就以错误结束
      const finished = await Promise.race([
        runAll().then(
          () => true,
          () => true,
        ),
        budget.then(() => false),
      ])
      if (!finished) {
        budgetExceeded = true
        stopped = true
        console.error(
          `check-browser ran out of its budget of ${budgetMs} ms: stopping with the results it has`,
        )
        results.push(
          ...unfinishedResults(scenarios, results, runningScenario, Date.now()),
        )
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
      code = finished && results.every((result) => result.ok) ? 0 : 1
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
    code = 1
  }
  annotate({
    results,
    elapsedMs: Date.now() - startedAt,
    exitCode: code,
    reason: cleanupFailure,
    budgetExceeded,
    browser: browser?.version,
  })
  return code
}

/** 只有作为主模块运行时才执行命令行逻辑 */
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    const reason = `check-browser failed: ${describeError(error)}`
    console.error(reason)
    annotate({ results: [], elapsedMs: 0, exitCode: 1, reason })
    return 1
  })
  // 安全网：收场之后事件循环应该已经空了，进程自己退出。万一还留着句柄（哪一步没收干净），不让进程无声地
  // 挂到 CI 的作业超时：几秒之后带着说明强制退出。这个定时器本身不挡着进程退出
  const stray = setTimeout(() => {
    console.error(
      `check-browser is still running ${STRAY_EXIT_MS / 1000} s after it finished: a handle was left behind, exiting now`,
    )
    process.exit(process.exitCode || 1)
  }, STRAY_EXIT_MS)
  stray.unref()
}
