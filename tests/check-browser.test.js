import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, before, describe, test } from 'node:test'

import { CONSTANTS } from '../src/defaults.js'
import { DownloadError } from '../src/errors.js'
import {
  DEFAULT_BUDGET_MS,
  PAGE_BRIDGE,
  SCENARIOS,
  UNCOVERED,
  budgetFromEnv,
  chromeArgs,
  ciAnnotations,
  commitTimings,
  connectCdp,
  createRequestLog,
  fetchJson,
  findChrome,
  formatReport,
  groupAlive,
  livingGroupMembers,
  pageBridge,
  parseArgs,
  parseProcStat,
  parseRequestLine,
  selectScenarios,
  statusOf,
  trackInFlight,
  unfinishedResults,
  waitUntilGone,
} from '../scripts/check-browser.mjs'

/** 仓库根目录：命令行实测在它下面跑 */
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
/** 当前 Node 的主版本号：脚本要求 22 及以上，低于它时命令行先因为版本以 2 退出 */
const NODE_MAJOR = Number(process.versions.node.split('.')[0])
/** @typedef {import('../scripts/check-browser.mjs').Scenario} Scenario */
/** @typedef {import('../scripts/check-browser.mjs').ScenarioResult} ScenarioResult */
/** 仓库里 `src/defaults.js` 的地址：页面桥在页面里按 `/src/defaults.js` 导入它，测试传这个（`file:` 地址） */
const DEFAULTS_URL = pathToFileURL(join(REPO_ROOT, 'src/defaults.js')).href

describe('scripts/check-browser.mjs (the parts that touch no browser)', () => {
  /** 放假的浏览器可执行文件的临时目录 */
  let binDir = ''

  /**
   * 在临时目录里放一个文件；`executable` 为真时给它可执行位。
   *
   * @param {string} name 相对临时目录的路径
   * @param {boolean} executable
   * @returns {string} 绝对路径
   */
  const put = (name, executable) => {
    const path = join(binDir, name)
    writeFileSync(path, '#!/bin/sh\n')
    chmodSync(path, executable ? 0o755 : 0o644)
    return path
  }

  before(() => {
    binDir = mkdtempSync(join(tmpdir(), 'any-dl-chrome-'))
  })

  after(() => {
    rmSync(binDir, { recursive: true, force: true })
  })

  describe('findChrome()', () => {
    test('CHROME_BIN points at an executable: that path is used', () => {
      const chrome = put('my-chrome', true)
      assert.deepEqual(findChrome({ env: { CHROME_BIN: chrome } }), {
        ok: true,
        path: chrome,
      })
    })

    test('CHROME_BIN points at something else: an error, never a silent fallback', () => {
      const missing = join(binDir, 'not-there')
      const lookup = findChrome({ env: { CHROME_BIN: missing } })
      assert.equal(lookup.ok, false)
      assert.match(
        lookup.ok ? '' : lookup.reason,
        /CHROME_BIN does not point to an executable file/,
      )
      // 指向一个没有可执行位的文件也不行
      const plain = put('plain.txt', false)
      assert.equal(findChrome({ env: { CHROME_BIN: plain } }).ok, false)
    })

    test('Linux: google-chrome, google-chrome-stable, chromium; the first executable wins', () => {
      const stable = put('google-chrome-stable', true)
      // 排在前面但不可执行的名字被跳过
      put('google-chrome', false)
      put('chromium', true)
      assert.deepEqual(
        findChrome({ env: { PATH: binDir }, platform: 'linux' }),
        { ok: true, path: stable },
      )
      // PATH 上什么都没有：报找不到，不静默通过
      assert.equal(
        findChrome({ env: { PATH: '' }, platform: 'linux' }).ok,
        false,
      )
    })

    test('Windows: the usual install locations, then PATH', () => {
      // 反斜杠在 POSIX 上是文件名里的普通字符：照脚本的拼法放一个同名文件
      const chrome = put('Google\\Chrome\\Application\\chrome.exe', true)
      assert.deepEqual(
        findChrome({
          env: { PROGRAMFILES: binDir, PATH: '' },
          platform: 'win32',
        }),
        { ok: true, path: chrome },
      )
      const onPath = put('chrome.exe', true)
      assert.deepEqual(
        findChrome({
          env: { PROGRAMFILES: join(binDir, 'elsewhere'), PATH: binDir },
          platform: 'win32',
        }),
        { ok: true, path: onPath },
      )
    })

    test('nothing found on some other platform: the lookup fails', () => {
      const lookup = findChrome({
        env: { CHROME_BIN: '', PATH: '' },
        platform: 'sunos',
      })
      assert.equal(lookup.ok, false)
      assert.match(
        lookup.ok ? '' : lookup.reason,
        /no Chrome or Chromium was found/,
      )
    })
  })

  describe('the scenario table', () => {
    test('has the twenty scenarios of this step, in order, each with { id, title, run }', () => {
      // T1：BH-3 至 BH-7、BH-12 至 BH-14 的缓冲写盘版本（8 个）→ T6：补上分块直写的，16 个 → T10：补上单文件直写的，20 个
      assert.deepEqual(
        SCENARIOS.map((scenario) => scenario.id),
        [
          'BH-1',
          'BH-2',
          'BH-3',
          'BH-4',
          'BH-5',
          'BH-6',
          'BH-7',
          'BH-8',
          'BH-9',
          'BH-10',
          'BH-11',
          'BH-12',
          'BH-13',
          'BH-14',
          'BH-15',
          'BH-16',
          'BH-17',
          'BH-18',
          'BH-19',
          'BH-20',
        ],
      )
      for (const scenario of SCENARIOS) {
        assert.equal(typeof scenario.id, 'string')
        assert.ok(scenario.title.length > 0, scenario.id)
        assert.equal(typeof scenario.run, 'function', scenario.id)
      }
    })

    test('--quick skips BH-2 and nothing else', () => {
      const quick = selectScenarios({ quick: true })
      const skipped = SCENARIOS.filter(
        (scenario) => !quick.includes(scenario),
      ).map((scenario) => scenario.id)
      // 只有 1200 MiB 的 BH-2 被跳过（TC-197：输出里没有 BH-2，其余的都在）
      assert.deepEqual(skipped, ['BH-2'])
      assert.equal(quick.length, SCENARIOS.length - 1)
      // 不带 --quick 时一个不少
      assert.equal(selectScenarios().length, SCENARIOS.length)
      assert.equal(selectScenarios({ quick: false }).length, SCENARIOS.length)
    })

    test('commitTimings(): commits are the jumps of savedSize, and a reopen lasts until the first byte of the next batch', () => {
      // BH-2 第三遍与 BH-16 只记录不断言的数字。`at` 是页面里的毫秒，`task` 是那一刻的快照
      /**
       * 一个带快照的事件
       *
       * @param {number} time
       * @param {number} loaded
       * @param {number} savedSize
       * @param {string} [type]
       */
      const at = (time, loaded, savedSize, type = 'progress') => ({
        type,
        at: time,
        payload: {
          id: 'A',
          task: { loaded, savedSize, mergedSize: savedSize },
        },
      })
      const events = [
        {
          type: 'started',
          at: 0,
          payload: { id: 'A', task: { loaded: 0, savedSize: 0 } },
        },
        at(100, 10, 0),
        at(200, 20, 0),
        // 批末提交
        at(300, 20, 20),
        // 一次没有推进的快照：重开的耗时仍然从提交那一刻量起
        at(500, 20, 20),
        // 下一批的第一片到了：这一次重开用了 600 ms
        at(900, 30, 20),
        at(1000, 40, 20),
        at(1100, 40, 40),
        at(2900, 50, 40),
        at(3000, 60, 40),
        // 收尾时的最后一次提交：之后没有下一批
        at(3100, 60, 60, 'completed'),
      ]
      assert.deepEqual(commitTimings(events), {
        commits: 3,
        reopenMs: [600, 1800],
      })
      // 一次提交都没有；一个事件都没有
      assert.deepEqual(commitTimings(events.slice(0, 3)), {
        commits: 0,
        reopenMs: [],
      })
      assert.deepEqual(commitTimings([]), { commits: 0, reopenMs: [] })
    })

    test('BH-2 and BH-19, which download 1200 MiB, get a time limit of their own', () => {
      // 其余场景共用一个上限（5 分钟）；这两个要下 1200 MiB，上限单独给、比共用的那个大
      const limits = SCENARIOS.filter(
        (scenario) => scenario.timeoutMs !== undefined,
      )
      assert.deepEqual(
        limits.map((scenario) => scenario.id),
        ['BH-2', 'BH-19'],
      )
      for (const scenario of limits) {
        assert.ok(
          /** @type {number} */ (scenario.timeoutMs) > 5 * 60 * 1000,
          scenario.id,
        )
      }
    })
  })

  describe('parseArgs()', () => {
    test('accepts --quick and --screenshot <path>, in either form and order', () => {
      assert.deepEqual(parseArgs([]), {
        ok: true,
        options: { quick: false, screenshot: undefined },
      })
      for (const argv of [
        ['--quick', '--screenshot', '/tmp/x.png'],
        ['--screenshot=/tmp/x.png', '--quick'],
      ]) {
        assert.deepEqual(parseArgs(argv), {
          ok: true,
          options: { quick: true, screenshot: '/tmp/x.png' },
        })
      }
      assert.deepEqual(parseArgs(['--screenshot', '/tmp/x.png']), {
        ok: true,
        options: { quick: false, screenshot: '/tmp/x.png' },
      })
    })

    test('rejects anything else with exit code 2', () => {
      for (const argv of [
        ['--bogus'],
        ['extra'],
        ['--screenshot'],
        ['--screenshot', '--quick'],
        ['--screenshot', ''],
        ['--screenshot', '/tmp/a.png', '--screenshot', '/tmp/b.png'],
      ]) {
        const parsed = parseArgs(argv)
        assert.equal(parsed.ok, false, argv.join(' '))
        if (!parsed.ok) {
          assert.equal(parsed.exitCode, 2, argv.join(' '))
          assert.ok(parsed.error.length > 0, argv.join(' '))
        }
      }
    })
  })

  describe('the report', () => {
    test('lists the eight things this check cannot reach, verbatim from the proposal', () => {
      assert.equal(UNCOVERED.length, 8)
      assert.match(
        UNCOVERED[0],
        /真实的目录选择框、权限框（含选「只读」）、另存为对话框/,
      )
      assert.match(
        UNCOVERED[7],
        /跨标签页的部分只覆盖「同一浏览器配置里的两个标签页」/,
      )
    })

    test('formatReport(): one line per scenario, a summary, then the uncovered list', () => {
      const report = formatReport({
        results: [
          {
            id: 'BH-3',
            title: 'first',
            ok: true,
            notes: ['a=1', 'b=2'],
            elapsedMs: 1500,
          },
          {
            id: 'BH-4',
            title: 'second',
            ok: false,
            error: 'the status is null',
            detail: 'page errors: []\ntask rows: []',
            notes: [],
            elapsedMs: 500,
          },
        ],
        elapsedMs: 2000,
      })
      const lines = report.split('\n')
      assert.match(
        lines[0],
        /^BH-3 {2}PASS {2}first {2}a=1；b=2 {2}\(1\.5 s\)$/,
      )
      assert.match(lines[1], /^BH-4 {2}FAIL {2}second {2}\(0\.5 s\)$/)
      assert.deepEqual(lines.slice(2, 5), [
        '      the status is null',
        '      page errors: []',
        '      task rows: []',
      ])
      assert.equal(lines[5], '')
      assert.equal(lines[6], '1 of 2 scenarios passed in 2.0 s')
      assert.equal(lines[7], '')
      assert.equal(lines[8], '未覆盖（本检查跑不到、如实列出的部分）：')
      assert.deepEqual(
        lines.slice(9),
        UNCOVERED.map((item) => `- ${item}`),
      )
    })
  })

  describe('the request log', () => {
    test("parses the demo server's range lines and ignores everything else", () => {
      assert.deepEqual(
        parseRequestLine(
          '206 demo-10MiB.bin bytes 0-1048575 of 10485760',
          3,
          7,
        ),
        {
          seq: 3,
          at: 7,
          status: 206,
          file: 'demo-10MiB.bin',
          start: 0,
          end: 1048575,
          size: 10485760,
          note: '',
          line: '206 demo-10MiB.bin bytes 0-1048575 of 10485760',
        },
      )
      assert.equal(
        parseRequestLine(
          '206 demo-10MiB.bin bytes 0-1048575 of 10485760 (stall)',
        )?.note,
        'stall',
      )
      for (const line of [
        '401 demo-10MiB.bin auth expired from byte 52428800',
        '500 demo-10MiB.bin chunk 2 (failRange)',
        '500 GET /api/download/x: boom',
        '',
      ]) {
        assert.equal(parseRequestLine(line), null, line)
      }
    })

    test('mark() and after() split the log into before and after a moment', () => {
      const log = createRequestLog()
      log.log('206 a.bin bytes 0-9 of 20')
      const mark = log.mark()
      log.log('206 a.bin bytes 10-19 of 20')
      log.log('401 a.bin auth expired from byte 1')
      assert.equal(log.all().length, 2)
      assert.deepEqual(
        log.after(mark).map((request) => request.start),
        [10],
      )
      assert.equal(log.after(mark)[0].seq, 1)
    })

    test('trackInFlight(): the peak number of concurrent download requests on the server', () => {
      const server = /** @type {any} */ (new EventEmitter())
      const inFlight = trackInFlight(server)
      const respond = (/** @type {string} */ url) => {
        const res = new EventEmitter()
        server.emit('request', { url }, res)
        return res
      }
      // 静态文件不算；下载请求从发出到 `close` 为止算在途
      respond('/src/index.js')
      const first = respond('/api/download/a.bin')
      const second = respond('/api/download/b.bin')
      assert.equal(inFlight.active(), 2)
      assert.equal(inFlight.peak(), 2)
      first.emit('close')
      respond('/api/download/c.bin')
      assert.equal(inFlight.active(), 2)
      assert.equal(inFlight.peak(), 2)
      second.emit('close')
      inFlight.resetPeak()
      assert.equal(inFlight.active(), 1)
      assert.equal(inFlight.peak(), 1)
    })
  })

  describe('the page bridge', () => {
    /**
     * 一个假的页面全局对象，装好页面桥。
     *
     * @returns {any}
     */
    const page = () => {
      /** @type {any} */
      const view = {}
      pageBridge(view)
      return view
    }

    test('is the source of pageBridge(), is valid strict-mode JavaScript, and never deletes the database', () => {
      // 场景清场只清表、不删库：删库会关掉 Worker 的连接且不会重开（架构 2.7、决策 27）
      assert.equal(PAGE_BRIDGE.includes('deleteDatabase('), false)
      assert.ok(PAGE_BRIDGE.includes('.clear()'), 'the two stores are cleared')
      // 文本能被解析：语法错只会在真实浏览器里才看得见，在这里先挡住
      assert.doesNotThrow(() => new Function(PAGE_BRIDGE))
      assert.ok(PAGE_BRIDGE.includes(pageBridge.toString()))
    })

    test('installs the two pickers and the helpers on the page global', async () => {
      const view = page()
      assert.equal(typeof view.showDirectoryPicker, 'function')
      assert.equal(typeof view.showSaveFilePicker, 'function')
      const check = view.__check
      // 多一个少一个都要在这里改：辅助函数是场景与页面之间唯一的接口
      assert.deepEqual(
        Object.keys(check).sort(),
        [
          'armPauseWhenFull',
          'constants',
          'damageParts',
          'entryInfo',
          'events',
          'fileSize',
          'hasManager',
          'idbChunkRanges',
          'idbClear',
          'idbCounts',
          'manager',
          'partsDirectoryNames',
          'partsFiles',
          'removeEntry',
          'removePartsDirectory',
          'removePartsSubdir',
          'reset',
          'resetEvents',
          'seedPartsSubdir',
          'sha256',
          'sha256Of',
          'since',
          'startSampler',
          'stopSampler',
        ].sort(),
      )
      // `events` 是数组，`manager` 是取值器（此时还没有 manager）：其余都是函数
      for (const name of Object.keys(check)) {
        if (name !== 'events' && name !== 'manager') {
          assert.equal(typeof check[name], 'function', name)
        }
      }
      assert.deepEqual(check.events, [])
      assert.equal(check.hasManager(), false)
      // 另存为的替换：在 OPFS 根目录里建出或取回同名文件；没有建议文件名就是类型错
      /** @type {unknown[][]} */
      const created = []
      const root = {
        async getFileHandle(
          /** @type {string} */ name,
          /** @type {unknown} */ options,
        ) {
          created.push([name, options])
          return { name }
        },
      }
      view.navigator = { storage: { getDirectory: async () => root } }
      assert.deepEqual(await view.showDirectoryPicker(), root)
      assert.deepEqual(
        await view.showSaveFilePicker({ suggestedName: 'a.bin' }),
        { name: 'a.bin' },
      )
      assert.deepEqual(created, [['a.bin', { create: true }]])
      await assert.rejects(view.showSaveFilePicker({}), {
        name: 'TypeError',
      })
    })

    test('subscribes to the seven manager events the moment the page assigns the manager', async () => {
      const view = page()
      /** @type {Record<string, (payload: unknown) => void>} */
      const listeners = {}
      const manager = {
        on(
          /** @type {string} */ type,
          /** @type {(payload: unknown) => void} */ listener,
        ) {
          listeners[type] = listener
        },
      }
      view.__dlManager = manager
      assert.equal(view.__check.hasManager(), true)
      assert.equal(view.__check.manager, manager)
      assert.deepEqual(Object.keys(listeners).sort(), [
        'cancelled',
        'completed',
        'error',
        'paused',
        'progress',
        'started',
        'workererror',
      ])
      // 载荷按值传回：错误对象只留几个字段
      listeners.paused({
        id: 'demo-10MiB.bin',
        task: { id: 'demo-10MiB.bin', loaded: 5 },
        reason: 'error',
        error: new DownloadError('ERR_HTTP', 'gone', { httpStatus: 401 }),
      })
      listeners.progress({
        id: 'demo-10MiB.bin',
        task: { id: 'demo-10MiB.bin', loaded: 10 },
      })
      const [first, second] = view.__check.since(0)
      assert.equal(first.type, 'paused')
      assert.equal(first.payload.reason, 'error')
      assert.equal(first.payload.task.loaded, 5)
      assert.deepEqual(first.payload.error, {
        name: 'DownloadError',
        code: 'ERR_HTTP',
        message: 'gone',
        httpStatus: 401,
        expectedSize: undefined,
        actualSize: undefined,
      })
      assert.equal(second.payload.task.loaded, 10)
      assert.deepEqual(
        view.__check.since(1).map(
          /** @type {(event: { type: string }) => string} */
          (event) => event.type,
        ),
        ['progress'],
      )
      view.__check.resetEvents()
      assert.equal(view.__check.since(0).length, 0)
    })

    test('sha256Of(): streamed and incremental, equal to node:crypto at every padding boundary', async () => {
      const { sha256Of } = page().__check
      for (const size of [
        0,
        1,
        3,
        55,
        56,
        57,
        63,
        64,
        65,
        119,
        120,
        128,
        1000,
        65536,
        65537,
        1048576 + 3,
      ]) {
        const data = randomBytes(size)
        assert.equal(
          await sha256Of(new Blob([data])),
          createHash('sha256').update(data).digest('hex'),
          `${size} bytes`,
        )
      }
    })
  })

  describe('the page bridge on a fake OPFS', () => {
    /**
     * 一个假的 OPFS：目录与文件都在内存里，句柄的形状与浏览器一致。文件句柄有 `getFile()`（给出 `Blob`）与
     * `createWritable()`——不带 `keepExistingData`：写入先落在草稿里，`close()` 时整体替换，`abort()` 不动；目录句柄有
     * `entries()`、`getDirectoryHandle(name, { create })`、`getFileHandle(name, { create })`、`removeEntry(name, { recursive })`。
     * 非空目录不递归删不掉（`InvalidModificationError`），与 `tests/helpers/fake-fs.js` 是同一条规则，BH-20 靠它。
     * 文件的内容是 `0, 1, 2, …`（按字节取模），核对「截短之后剩下的是开头那一段」用得上。
     *
     * @returns {any} `{ handle, add, mkdir, remove, read, paths }`：根目录句柄；放一个指定大小的文件；放一个目录；
     *   删掉一个条目；读出一个文件的内容（没有时 `undefined`）；按路径列出全部文件
     */
    const fakeOpfs = () => {
      /** @type {any} */
      const root = { kind: 'directory', entries: new Map() }
      const notFound = () => new DOMException('not found', 'NotFoundError')
      /** @type {(name: string, node: any) => any} */
      const toHandle = (name, node) => {
        if (node.kind === 'file') {
          return {
            kind: 'file',
            name,
            getFile: async () => {
              if (node.unreadable) throw new Error('busy')
              return new Blob([node.data])
            },
            createWritable: async () => {
              /** @type {Uint8Array[]} */
              const written = []
              return {
                write: async (/** @type {Uint8Array} */ data) => {
                  written.push(data.slice())
                },
                close: async () => {
                  const size = written.reduce(
                    (sum, part) => sum + part.length,
                    0,
                  )
                  const all = new Uint8Array(size)
                  let at = 0
                  for (const part of written) {
                    all.set(part, at)
                    at += part.length
                  }
                  node.data = all
                },
                abort: async () => {},
              }
            },
          }
        }
        return {
          kind: 'directory',
          name,
          async *entries() {
            for (const [child, entry] of node.entries) {
              yield [child, toHandle(child, entry)]
            }
          },
          getDirectoryHandle: async (
            /** @type {string} */ child,
            /** @type {{ create?: boolean } | undefined} */ options,
          ) => {
            const found = node.entries.get(child)
            if (found !== undefined && found.kind !== 'directory') {
              throw new DOMException('not a directory', 'TypeMismatchError')
            }
            if (found === undefined) {
              if (options?.create !== true) throw notFound()
              const created = { kind: 'directory', entries: new Map() }
              node.entries.set(child, created)
              return toHandle(child, created)
            }
            return toHandle(child, found)
          },
          getFileHandle: async (
            /** @type {string} */ child,
            /** @type {{ create?: boolean } | undefined} */ options,
          ) => {
            const found = node.entries.get(child)
            if (found !== undefined && found.kind !== 'file') {
              throw new DOMException('not a file', 'TypeMismatchError')
            }
            if (found === undefined) {
              if (options?.create !== true) throw notFound()
              const created = { kind: 'file', data: new Uint8Array() }
              node.entries.set(child, created)
              return toHandle(child, created)
            }
            return toHandle(child, found)
          },
          removeEntry: async (
            /** @type {string} */ child,
            /** @type {{ recursive?: boolean } | undefined} */ options,
          ) => {
            const found = node.entries.get(child)
            if (found === undefined) throw notFound()
            if (
              found.kind === 'directory' &&
              found.entries.size > 0 &&
              options?.recursive !== true
            ) {
              throw new DOMException('not empty', 'InvalidModificationError')
            }
            node.entries.delete(child)
          },
        }
      }
      /**
       * @param {string} path
       * @param {() => any} make
       */
      const place = (path, make) => {
        const parts = path.split('/')
        const name = /** @type {string} */ (parts.pop())
        let node = root
        for (const part of parts) {
          let next = node.entries.get(part)
          if (next === undefined) {
            next = { kind: 'directory', entries: new Map() }
            node.entries.set(part, next)
          }
          node = next
        }
        node.entries.set(name, make())
      }
      /**
       * @param {string} path
       * @returns {any}
       */
      const nodeAt = (path) => {
        let node = root
        for (const part of path.split('/')) {
          node = node.entries.get(part)
          if (node === undefined) break
        }
        return node
      }
      /**
       * @param {any} node
       * @param {string} prefix
       * @returns {string[]}
       */
      const walk = (node, prefix) =>
        [...node.entries]
          .flatMap(([name, entry]) =>
            entry.kind === 'directory'
              ? walk(entry, `${prefix}${name}/`)
              : [`${prefix}${name}`],
          )
          .sort()
      return {
        handle: toHandle('root', root),
        /**
         * @param {string} path
         * @param {number} size
         * @param {{ unreadable?: boolean }} [options]
         */
        add: (path, size, options) => {
          place(path, () => ({
            kind: 'file',
            data: Uint8Array.from({ length: size }, (_, k) => k % 251),
            unreadable: options?.unreadable === true,
          }))
        },
        /** @param {string} path */
        mkdir: (path) => {
          place(path, () => ({ kind: 'directory', entries: new Map() }))
        },
        /** @param {string} path */
        remove: (path) => {
          const parts = path.split('/')
          const name = /** @type {string} */ (parts.pop())
          /** @type {any} */
          let node = root
          for (const part of parts) node = node.entries.get(part)
          node.entries.delete(name)
        },
        /** @param {string} path */
        read: (path) => {
          const node = nodeAt(path)
          return node?.kind === 'file' ? node.data.slice() : undefined
        },
        paths: () => walk(root, ''),
      }
    }

    /**
     * 一个假的页面全局对象：装好页面桥，OPFS 根目录是 `opfs.handle`。
     *
     * @param {any} opfs
     * @returns {any}
     */
    const pageOn = (opfs) => {
      /** @type {any} */
      const view = {
        navigator: { storage: { getDirectory: async () => opfs.handle } },
      }
      pageBridge(view, DEFAULTS_URL)
      return view
    }

    /**
     * 一个假的 IndexedDB：只有库自己那一个，事务一开就完成；记下每个事务清了哪些表。
     *
     * @returns {{ api: any, cleared: string[] }}
     */
    const fakeIndexedDb = () => {
      /** @type {string[]} */
      const cleared = []
      const db = {
        close() {},
        transaction: () => {
          /** @type {any} */
          const tx = {
            objectStore: (/** @type {string} */ store) => ({
              clear: () => {
                cleared.push(store)
              },
            }),
          }
          Object.defineProperty(tx, 'oncomplete', {
            set: (/** @type {() => void} */ done) => {
              queueMicrotask(done)
            },
            get: () => undefined,
          })
          return tx
        },
      }
      return {
        cleared,
        api: {
          databases: async () => [{ name: CONSTANTS.DB_NAME }],
          open: () => {
            /** @type {any} */
            const request = {}
            queueMicrotask(() => {
              request.result = db
              request.onsuccess?.()
            })
            return request
          },
        },
      }
    }

    /**
     * 一个假的 manager：只记 `pause()` 被谁调过，事件监听器按类型交给测试去触发。
     *
     * @param {string[]} pauses
     * @returns {{ manager: any, listeners: Record<string, (payload: unknown) => void> }}
     */
    const fakeManager = (pauses) => {
      /** @type {Record<string, (payload: unknown) => void>} */
      const listeners = {}
      return {
        listeners,
        manager: {
          on: (
            /** @type {string} */ type,
            /** @type {(payload: unknown) => void} */ listener,
          ) => {
            listeners[type] = listener
          },
          pause: async (/** @type {string} */ id) => {
            pauses.push(id)
          },
        },
      }
    }

    test('partsDirectoryNames() and partsFiles(): directories ending with .parts, and only the files inside', async () => {
      const opfs = fakeOpfs()
      // 放的顺序与名字的顺序不一样：交出来的是排过序的
      opfs.add('b.2.parts/part-0', 5)
      opfs.add('a.1abcd1234.parts/part-1', 30)
      opfs.add('a.1abcd1234.parts/part-0', 20)
      opfs.mkdir('a.1abcd1234.parts/seeded-by-check')
      opfs.add('a.1abcd1234.parts/seeded-by-check/seed.bin', 3)
      opfs.add('notes.txt', 1)
      opfs.mkdir('plain')
      // 名字里有 .parts 但不是结尾：不算
      opfs.mkdir('c.3.parts.bak')
      opfs.add('d.4.parts/part-9', 1)
      const check = pageOn(opfs).__check
      assert.deepEqual(await check.partsDirectoryNames(), [
        'a.1abcd1234.parts',
        'b.2.parts',
        'd.4.parts',
      ])
      // 子目录不列；按名字排序
      assert.deepEqual(await check.partsFiles('a.1abcd1234.parts'), [
        { name: 'part-0', size: 20 },
        { name: 'part-1', size: 30 },
      ])
      assert.deepEqual(await check.partsFiles('b.2.parts'), [
        { name: 'part-0', size: 5 },
      ])
      // 一个都没有：空数组，不是错；要列的目录不在了才是错
      assert.deepEqual(
        await pageOn(fakeOpfs()).__check.partsDirectoryNames(),
        [],
      )
      await assert.rejects(check.partsFiles('gone.parts'), {
        name: 'NotFoundError',
      })
    })

    test('seedPartsSubdir() and removePartsDirectory(): what the library cannot remove, the script cleans up', async () => {
      const opfs = fakeOpfs()
      opfs.add('x.12345678.parts/part-0', 10)
      opfs.add('target.bin', 10)
      const check = pageOn(opfs).__check
      // 库删分块目录只删文件、不递归：种下一个带文件的子目录之后，不递归的 removeEntry() 必然失败
      assert.deepEqual(await check.seedPartsSubdir(), {
        parts: 'x.12345678.parts',
      })
      assert.deepEqual(opfs.paths(), [
        'target.bin',
        'x.12345678.parts/part-0',
        'x.12345678.parts/seeded-by-check/seed.bin',
      ])
      const partsDir = await opfs.handle.getDirectoryHandle('x.12345678.parts')
      await assert.rejects(partsDir.removeEntry('seeded-by-check'), {
        name: 'InvalidModificationError',
      })
      // 收尾：先清掉种下的子目录，再删分块目录；交出根目录里还剩的分块目录
      assert.deepEqual(await check.removePartsDirectory(), [])
      assert.deepEqual(opfs.paths(), ['target.bin'])
      // 已经没有了：什么都不做
      assert.deepEqual(await check.removePartsDirectory(), [])
      // 没有分块目录时还要种：脚本自己的问题，直接抛
      await assert.rejects(
        pageOn(fakeOpfs()).__check.seedPartsSubdir(),
        /no parts directory/,
      )
    })

    test('damageParts(): removes and truncates part files, and reports what it did', async () => {
      const parts = 'd.90abcdef.parts'
      const opfs = fakeOpfs()
      for (const k of [0, 1, 2]) opfs.add(`${parts}/part-${k}`, 1000)
      const check = pageOn(opfs).__check
      assert.deepEqual(
        await check.damageParts({
          remove: ['part-0'],
          truncate: { 'part-1': 0.5 },
        }),
        {
          removed: ['part-0'],
          truncated: [{ name: 'part-1', before: 1000, after: 500 }],
        },
      )
      assert.deepEqual(await check.partsFiles(parts), [
        { name: 'part-1', size: 500 },
        { name: 'part-2', size: 1000 },
      ])
      // 截短之后留下的是开头的那一段
      const head = opfs.read(`${parts}/part-1`)
      assert.equal(head.length, 500)
      assert.deepEqual(
        [...head],
        Array.from({ length: 500 }, (_, k) => k % 251),
      )
      // 两样都是可选的
      assert.deepEqual(await check.damageParts({}), {
        removed: [],
        truncated: [],
      })
      assert.deepEqual(await check.damageParts({ remove: ['part-2'] }), {
        removed: ['part-2'],
        truncated: [],
      })
      // 要动的文件不在了、分块目录不在了：直接抛，场景当场失败，不悄悄跳过
      await assert.rejects(check.damageParts({ remove: ['part-9'] }), {
        name: 'NotFoundError',
      })
      await assert.rejects(
        pageOn(fakeOpfs()).__check.damageParts({ remove: ['part-0'] }),
        /no parts directory/,
      )
    })

    test('startSampler()/stopSampler(): what the root and the parts directories held, added up until stopped', async () => {
      const opfs = fakeOpfs()
      opfs.add('target.bin', 100)
      opfs.add('u.11111111.parts/part-2', 5)
      opfs.add('u.11111111.parts/part-0', 10)
      opfs.add('u.11111111.parts/part-1', 20)
      const view = pageOn(opfs)
      /** @type {(() => void)[]} */
      const ticks = []
      let cleared = 0
      view.setInterval = (/** @type {() => void} */ tick) => {
        ticks.push(tick)
        return 7
      }
      view.clearInterval = () => {
        cleared += 1
      }
      const check = view.__check
      const EMPTY = {
        samples: 0,
        peakBytes: 0,
        maxCrswapBytes: 0,
        partFiles: [],
        maxPartFiles: 0,
        partsDirectories: [],
        errors: 0,
      }
      // 没有采样器在跑：给一份全零的
      assert.deepEqual(await check.stopSampler(), EMPTY)
      assert.equal(await check.startSampler(5), 5)
      /** 让采样器跑一趟：假的文件系统只在微任务里干活，等一小会儿就完 */
      const sampleOnce = async () => {
        ticks[ticks.length - 1]()
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      await sampleOnce()
      // 采样途中目录变了：目标文件没了、两个分块文件被删、来了一个交换文件、名字排在前面的第二个分块目录、
      // 一个与分块无关的目录。这一趟比上一趟小，分块文件也比上一趟少
      opfs.remove('target.bin')
      opfs.remove('u.11111111.parts/part-2')
      opfs.remove('u.11111111.parts/part-1')
      opfs.add('u.11111111.parts/.part-1.crswap', 40)
      opfs.add('t.00000000.parts/part-0', 5)
      opfs.add('plain/notes.txt', 1)
      await sampleOnce()
      // 采到两次；总大小与分块文件数取峰值（交换文件算在大小里，别的目录里的文件不算）；见过的分块文件、
      // 分块目录去重、升序；交换文件不算分块文件
      assert.deepEqual(await check.stopSampler(), {
        samples: 2,
        peakBytes: 135,
        maxCrswapBytes: 40,
        partFiles: ['part-0', 'part-1', 'part-2'],
        maxPartFiles: 3,
        partsDirectories: ['t.00000000.parts', 'u.11111111.parts'],
        errors: 0,
      })
      assert.equal(cleared, 1)
      assert.deepEqual(await check.stopSampler(), EMPTY)
      // 读不到大小的文件按 0 计、记一次读不到（交换文件被流占着时会这样）
      const busy = fakeOpfs()
      busy.add('a.parts/part-0', 10)
      busy.add('target.bin', 7, { unreadable: true })
      const busyView = pageOn(busy)
      busyView.setInterval = view.setInterval
      busyView.clearInterval = view.clearInterval
      await busyView.__check.startSampler(5)
      ticks[ticks.length - 1]()
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.deepEqual(await busyView.__check.stopSampler(), {
        ...EMPTY,
        samples: 1,
        peakBytes: 10,
        partFiles: ['part-0'],
        maxPartFiles: 1,
        partsDirectories: ['a.parts'],
        errors: 1,
      })
      // 整趟都列不了目录（下载刚结束、分块目录正被删掉）：这一趟作废，记一次，不算采样
      const gone = pageOn(fakeOpfs())
      gone.setInterval = view.setInterval
      gone.clearInterval = view.clearInterval
      gone.navigator.storage.getDirectory = async () => {
        throw new Error('gone')
      }
      await gone.__check.startSampler(5)
      ticks[ticks.length - 1]()
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.deepEqual(await gone.__check.stopSampler(), {
        ...EMPTY,
        errors: 1,
      })
    })

    test('armPauseWhenFull(): pauses that one task, once, at the progress that says loaded === fileSize', async () => {
      const view = pageOn(fakeOpfs())
      /** @type {string[]} */
      const pauses = []
      const { manager, listeners } = fakeManager(pauses)
      view.__dlManager = manager
      const check = view.__check
      // 登记之前有没有别的登记，如实告诉脚本
      assert.equal(check.armPauseWhenFull('a.bin'), false)
      assert.equal(check.armPauseWhenFull('a.bin'), true)
      check.resetEvents()
      /** @param {string} id @param {number} loaded @param {number} fileSize */
      const progress = (id, loaded, fileSize) => {
        listeners.progress({ id, task: { id, loaded, fileSize } })
      }
      progress('a.bin', 10, 100)
      progress('b.bin', 100, 100)
      listeners.completed({
        id: 'a.bin',
        task: { id: 'a.bin', loaded: 100, fileSize: 100 },
      })
      assert.deepEqual(pauses, [])
      // 满了：替用户点暂停；只点一次
      progress('a.bin', 100, 100)
      progress('a.bin', 100, 100)
      assert.deepEqual(pauses, ['a.bin'])
      // 上一次的登记已经用掉
      assert.equal(check.armPauseWhenFull('c.bin'), false)
      // pause() 拒绝（例如任务刚好结束了）：收集器不受影响，也不留下没人处理的拒绝
      manager.pause = async () => {
        throw new DownloadError('ERR_NOT_FOUND')
      }
      progress('c.bin', 5, 5)
      progress('c.bin', 5, 5)
      assert.equal(check.since(0).length, 7)
    })

    test('reset(keep): removes every other entry, clears the two tables, the collector and an armed pause', async () => {
      const opfs = fakeOpfs()
      opfs.add('demo-1200MiB.bin', 1200)
      opfs.add('demo-10MiB.bin', 10)
      opfs.add('x.12345678.parts/part-0', 5)
      opfs.mkdir('plain')
      const view = pageOn(opfs)
      const indexedDB = fakeIndexedDb()
      view.indexedDB = indexedDB.api
      /** @type {string[]} */
      const pauses = []
      const { manager, listeners } = fakeManager(pauses)
      view.__dlManager = manager
      const check = view.__check
      check.armPauseWhenFull('a.bin')
      // 还没满的进度：收集器记下事件，代点的暂停还登记着
      listeners.progress({
        id: 'a.bin',
        task: { id: 'a.bin', loaded: 1, fileSize: 2 },
      })
      assert.equal(check.since(0).length, 1)
      // `keep` 里的留下，其余的（文件、目录）删掉；返回删掉的个数
      assert.equal(await check.reset(['demo-1200MiB.bin']), 3)
      assert.deepEqual(opfs.paths(), ['demo-1200MiB.bin'])
      assert.deepEqual(indexedDB.cleared, ['tasks', 'chunks'])
      assert.equal(check.since(0).length, 0)
      // 代点的暂停随页面状态一起撤掉：之后满了也不点
      listeners.progress({
        id: 'a.bin',
        task: { id: 'a.bin', loaded: 2, fileSize: 2 },
      })
      assert.deepEqual(pauses, [])
      // 不给 `keep`：全删
      assert.equal(await check.reset(), 1)
      assert.deepEqual(opfs.paths(), [])
      assert.deepEqual(indexedDB.cleared, [
        'tasks',
        'chunks',
        'tasks',
        'chunks',
      ])
    })
  })

  describe('the browser process group', () => {
    test('chromeArgs(): no-sandbox and disable-dev-shm-usage go together, and only when asked', () => {
      const plain = chromeArgs('/tmp/profile', false)
      assert.ok(plain.includes('--headless=new'))
      assert.ok(plain.includes('--user-data-dir=/tmp/profile'))
      assert.equal(plain.includes('--no-sandbox'), false)
      assert.equal(plain.includes('--disable-dev-shm-usage'), false)
      assert.equal(plain.at(-1), 'about:blank')
      // CI 与容器里：两个一起加，各一次
      const ci = chromeArgs('/tmp/profile', true)
      assert.equal(ci.filter((arg) => arg === '--no-sandbox').length, 1)
      assert.equal(
        ci.filter((arg) => arg === '--disable-dev-shm-usage').length,
        1,
      )
      assert.equal(ci.at(-1), 'about:blank')
    })

    test('parseProcStat(): reads past a process name, and refuses what it cannot read', () => {
      // `/proc/<pid>/stat`：`pid (comm) state ppid pgrp …`
      assert.deepEqual(parseProcStat('128 (chromium) R 38 18 18 0 -1 …'), {
        state: 'R',
        pgrp: '18',
      })
      assert.deepEqual(
        parseProcStat('37 (Chrome (crashpad)) Z 1 18 18 0 -1 …'),
        { state: 'Z', pgrp: '18' },
      )
      assert.equal(parseProcStat('not a stat line'), null)
      assert.equal(parseProcStat('37 (chromium) Z'), null)
    })

    test('livingGroupMembers(): the living processes of the group, zombies left out', async () => {
      /** @type {Record<string, string>} */
      const stats = {
        1: '1 (systemd) S 0 1 1 0 …',
        // 主进程退出了、被托管给 PID 1 却没人收尸的辅助进程：僵尸，杀不掉，也不该算「还在」
        37: '37 (chrome_crashpad) Z 1 18 18 0 …',
        38: '38 (chrome_crashpad) S 1 18 18 0 …',
        60: '60 (chromium) R 37 18 18 0 …',
        61: '61 (chromium) R 37 99 99 0 …',
        // 列出来之后、读到之前就退出了：读不到
        62: '62 (chromium) R 37 18 18 0 …',
      }
      const listPids = async () => Object.keys(stats)
      const readStat = async (/** @type {string} */ pid) =>
        pid === '62' ? null : stats[pid]
      assert.deepEqual(await livingGroupMembers(18, listPids, readStat), [
        '38',
        '60',
      ])
      assert.deepEqual(await livingGroupMembers('18', listPids, readStat), [
        '38',
        '60',
      ])
      assert.deepEqual(await livingGroupMembers(99, listPids, readStat), ['61'])
      assert.deepEqual(await livingGroupMembers(7, listPids, readStat), [])
      // 没有 `/proc` 可列：当作没有
      assert.deepEqual(
        await livingGroupMembers(18, async () => [], readStat),
        [],
      )
    })

    test('groupAlive(): on macOS a group of only zombies (EPERM) counts as gone, like ESRCH; any other error is thrown', async () => {
      /** @type {[number, number | string | undefined][]} 收到的每一次提问：进程组号与信号 */
      const asked = []
      /**
       * 假的 `process.kill`：`answers` 是每次提问的回答，`null` 表示成功，其余是错误的 code
       *
       * @param {(NodeJS.ErrnoException['code'] | null)[]} answers
       * @returns {typeof process.kill}
       */
      const fakeKill =
        (...answers) =>
        (pid, signal) => {
          asked.push([pid, signal])
          const code = answers.shift()
          if (code == null) return true
          throw Object.assign(new Error(`kill ${code}`), { code })
        }
      const onMac = (
        /** @type {(NodeJS.ErrnoException['code'] | null)[]} */ ...answers
      ) => ({
        platform: /** @type {NodeJS.Platform} */ ('darwin'),
        kill: fakeKill(...answers),
      })
      // 组里还有活着的进程：问的是整个组（负的进程组号），信号 0 只探测
      assert.equal(await groupAlive(4242, onMac()), true)
      assert.deepEqual(asked, [[-4242, 0]])
      // 组已经不在了
      assert.equal(await groupAlive(4242, onMac('ESRCH')), false)
      // 组里只剩还没被收尸的僵尸（macOS 报 EPERM）：同样算不在了。
      // 从前它被当成错误抛出，一次全部通过的检查因此被报成「没收干净」
      assert.equal(await groupAlive(4242, onMac('EPERM')), false)
      // 收场里等进程组空掉的那一步遇到它：直接算空掉，不用等
      assert.equal(
        await waitUntilGone(() => groupAlive(4242, onMac('EPERM')), 5 * 1000),
        true,
      )
      // 别的错误照旧抛出，不混进「不在了」里
      await assert.rejects(groupAlive(4242, onMac('EINVAL')), {
        code: 'EINVAL',
      })
      // Linux 不问内核，看 `/proc`
      asked.length = 0
      assert.equal(
        await groupAlive(999999, {
          platform: 'linux',
          kill: fakeKill('EPERM'),
        }),
        false,
      )
      assert.deepEqual(asked, [])
    })

    test('waitUntilGone(): stops as soon as it is gone, and gives up at the limit', async () => {
      let checks = 0
      const soonGone = async () => {
        checks += 1
        return checks < 3
      }
      assert.equal(await waitUntilGone(soonGone, 5 * 1000), true)
      assert.equal(checks, 3)
      const started = Date.now()
      assert.equal(await waitUntilGone(() => true, 250), false)
      assert.ok(Date.now() - started >= 240, 'it waits for the whole limit')
      assert.equal(await waitUntilGone(() => false, 5 * 1000), true)
    })
  })

  describe('the DevTools connection', () => {
    /**
     * 起一个 TCP 服务器，连接来了交给 `onConnection`；`close()` 把它连同还连着的套接字一起收掉。
     *
     * @param {(socket: import('node:net').Socket) => void} onConnection
     */
    const listen = async (onConnection) => {
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set()
      const server = createServer((socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => {})
        onConnection(socket)
      })
      await new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve(undefined)),
      )
      return {
        port: /** @type {import('node:net').AddressInfo} */ (server.address())
          .port,
        close: () => {
          for (const socket of sockets) socket.destroy()
          return new Promise((resolve) =>
            server.close(() => resolve(undefined)),
          )
        },
      }
    }

    test('an endpoint that takes the connection but never answers is given up at the limit', async () => {
      const endpoint = await listen(() => {})
      try {
        const started = Date.now()
        await assert.rejects(
          fetchJson(endpoint.port, '/json/version', 200),
          /did not answer \/json\/version within 200 ms/,
        )
        assert.ok(Date.now() - started < 5 * 1000)
      } finally {
        await endpoint.close()
      }
    })

    test('an endpoint that answers is parsed as JSON; one that is not there is reported', async () => {
      const body = JSON.stringify({ port: 9222 })
      const endpoint = await listen((socket) => {
        socket.once('data', () =>
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          ),
        )
      })
      try {
        assert.deepEqual(
          await fetchJson(endpoint.port, '/json/version', 5 * 1000),
          { port: 9222 },
        )
      } finally {
        await endpoint.close()
      }
      await assert.rejects(
        fetchJson(endpoint.port, '/json/list', 5 * 1000),
        /is not reachable/,
      )
    })

    /**
     * 一个只会握手的 WebSocket 服务器：握手之后，文本帧交给 `onMessage(text, reply)`，要回什么由它用 `reply` 回。
     *
     * @param {(text: string, reply: (text: string) => void) => void} onMessage
     */
    const listenWebSocket = async (onMessage) =>
      listen((socket) => {
        /** @type {Buffer} */
        let buffer = Buffer.alloc(0)
        let upgraded = false
        socket.on('data', (/** @type {Buffer} */ chunk) => {
          buffer = Buffer.concat([buffer, chunk])
          if (!upgraded) {
            const end = buffer.indexOf('\r\n\r\n')
            if (end < 0) return
            const head = buffer.subarray(0, end).toString()
            buffer = buffer.subarray(end + 4)
            const key = /^sec-websocket-key: (.+)$/im.exec(head)?.[1].trim()
            const accept = createHash('sha1')
              .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
              .digest('base64')
            socket.write(
              `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
            )
            upgraded = true
          }
          // 客户端的帧都带掩码；这里的命令都是一帧不到 126 字节的文本帧
          while (buffer.length >= 2) {
            const opcode = buffer[0] & 0x0f
            const length = buffer[1] & 0x7f
            if (length >= 126 || buffer.length < 6 + length) return
            const mask = buffer.subarray(2, 6)
            const payload = Buffer.alloc(length)
            for (let i = 0; i < length; i += 1)
              payload[i] = buffer[6 + i] ^ mask[i % 4]
            buffer = buffer.subarray(6 + length)
            if (opcode === 0x1) {
              onMessage(payload.toString('utf8'), (text) => {
                const data = Buffer.from(text)
                const frame = Buffer.alloc(2 + data.length)
                frame[0] = 0x81
                frame[1] = data.length
                data.copy(frame, 2)
                socket.write(frame)
              })
            }
          }
        })
      })

    test('a connection whose handshake never completes is given up at the limit', async () => {
      const endpoint = await listen(() => {})
      try {
        const cdp = connectCdp(
          `ws://127.0.0.1:${endpoint.port}/devtools/browser/abc`,
          { openTimeoutMs: 200 },
        )
        await assert.rejects(cdp.opened, /did not open within 200 ms/)
        await assert.rejects(
          cdp.send('Browser.getVersion'),
          /did not open within 200 ms/,
        )
        cdp.close()
      } finally {
        await endpoint.close()
      }
    })

    test('a command whose answer never comes fails at the limit; the connection stays usable', async () => {
      const endpoint = await listenWebSocket((text, reply) => {
        const message = JSON.parse(text)
        if (message.method !== 'Never.answer') {
          reply(
            JSON.stringify({
              id: message.id,
              result: { echoed: message.method },
            }),
          )
        }
      })
      try {
        const cdp = connectCdp(
          `ws://127.0.0.1:${endpoint.port}/devtools/page/abc`,
          { commandTimeoutMs: 200 },
        )
        await cdp.opened
        await assert.rejects(cdp.send('Never.answer'), (error) => {
          const failure = /** @type {Error & { cdpCode?: number }} */ (error)
          assert.equal(failure.name, 'CdpError')
          assert.equal(failure.cdpCode, -1)
          assert.equal(
            failure.message,
            'Never.answer failed: no answer within 200 ms',
          )
          return true
        })
        // 超时的那一条没人认了；连接本身没有坏，后面的命令照常有应答
        assert.deepEqual(await cdp.send('Other.command'), {
          echoed: 'Other.command',
        })
        cdp.close()
      } finally {
        await endpoint.close()
      }
    })
  })

  describe('the time limit', () => {
    test('budgetFromEnv(): the default, an override, and a refusal of anything but a positive integer', () => {
      assert.equal(DEFAULT_BUDGET_MS, 12 * 60 * 1000)
      assert.equal(budgetFromEnv({}), DEFAULT_BUDGET_MS)
      assert.equal(
        budgetFromEnv({ CHECK_BROWSER_BUDGET_MS: '' }),
        DEFAULT_BUDGET_MS,
      )
      assert.equal(budgetFromEnv({ CHECK_BROWSER_BUDGET_MS: '45000' }), 45000)
      for (const bad of ['0', '-1', '1e5', '12 min', '99999999999999999999']) {
        assert.throws(
          () => budgetFromEnv({ CHECK_BROWSER_BUDGET_MS: bad }),
          /CHECK_BROWSER_BUDGET_MS must be a positive number of milliseconds/,
          bad,
        )
      }
    })

    test('unfinishedResults(): the scenario in flight is abandoned with what it measured, the rest are not run', () => {
      /** @type {Scenario[]} */
      const scenarios = ['A', 'B', 'C', 'D'].map((id) => ({
        id,
        title: `scenario ${id}`,
        run: async () => {},
      }))
      const done = [
        {
          id: 'A',
          title: 'scenario A',
          ok: true,
          notes: ['x=1'],
          elapsedMs: 10,
        },
      ]
      const running = {
        id: 'B',
        title: 'scenario B',
        startedAt: 1000,
        measured: new Map([['loadedAtPause', 52428800]]),
      }
      const rest = unfinishedResults(scenarios, done, running, 4000)
      assert.deepEqual(
        rest.map((result) => [result.id, result.status, result.ok]),
        [
          ['B', 'abandoned', false],
          ['C', 'not-run', false],
          ['D', 'not-run', false],
        ],
      )
      assert.equal(
        rest[0].error,
        'abandoned after 3.0 s: the check ran out of its budget',
      )
      assert.deepEqual(rest[0].notes, ['loadedAtPause=52428800'])
      assert.equal(rest[0].elapsedMs, 3000)
      assert.equal(
        rest[1].error,
        'not run: the check ran out of its budget before it started',
      )
      assert.deepEqual(rest[1].notes, [])
      assert.equal(rest[1].elapsedMs, 0)
      // 恰好卡在两个场景之间：都是没轮到
      assert.deepEqual(
        unfinishedResults(scenarios, done, null, 4000).map(
          (result) => result.status,
        ),
        ['not-run', 'not-run', 'not-run'],
      )
    })

    test('formatReport(): abandoned and not-run scenarios are named, and the summary counts them', () => {
      assert.equal(statusOf({ ok: true }), 'passed')
      assert.equal(statusOf({ ok: false }), 'failed')
      assert.equal(statusOf({ ok: false, status: 'not-run' }), 'not-run')
      const report = formatReport({
        results: [
          { id: 'BH-1', title: 'first', ok: true, notes: [], elapsedMs: 500 },
          {
            id: 'BH-2',
            title: 'second',
            ok: false,
            status: 'abandoned',
            error: 'abandoned after 60.0 s: the check ran out of its budget',
            notes: ['direct.partFiles=24'],
            elapsedMs: 60 * 1000,
          },
          {
            id: 'BH-3',
            title: 'third',
            ok: false,
            status: 'not-run',
            error: 'not run: the check ran out of its budget before it started',
            notes: [],
            elapsedMs: 0,
          },
        ],
        elapsedMs: 61 * 1000,
      })
      const lines = report.split('\n')
      assert.equal(lines[0], 'BH-1  PASS  first  (0.5 s)')
      assert.equal(
        lines[1],
        'BH-2  ABANDONED  second  direct.partFiles=24  (60.0 s)',
      )
      assert.equal(
        lines[2],
        '      abandoned after 60.0 s: the check ran out of its budget',
      )
      assert.equal(lines[3], 'BH-3  NOT RUN  third  (0.0 s)')
      assert.equal(
        lines[4],
        '      not run: the check ran out of its budget before it started',
      )
      assert.equal(lines[5], '')
      assert.equal(
        lines[6],
        '1 of 3 scenarios passed in 61.0 s (1 abandoned, 1 not run)',
      )
    })
  })

  describe('the CI annotations', () => {
    /**
     * 把注解消息里的转义还原。
     *
     * @param {string} command 一行工作流命令
     * @returns {string} 消息
     */
    const messageOf = (command) =>
      command
        .slice(command.indexOf('::', command.indexOf('::') + 2) + 2)
        .replaceAll('%0A', '\n')
        .replaceAll('%25', '%')

    /** 一个通过的场景 */
    const passed = (/** @type {string} */ id, /** @type {number} */ ms) => ({
      id,
      title: `scenario ${id}`,
      ok: true,
      notes: [],
      elapsedMs: ms,
    })

    test('all passed: one notice with every scenario, its seconds and what it measured', () => {
      const lines = ciAnnotations({
        results: [
          passed('BH-1', 400),
          {
            ...passed('BH-2', 50_800),
            notes: ['direct.partFiles=24', 'direct.assembleMs=788'],
          },
        ],
        elapsedMs: 287_600,
        exitCode: 0,
        browser: 'Chrome/159.0.8154.113',
      })
      assert.equal(lines.length, 1)
      assert.match(lines[0], /^::notice::/)
      assert.deepEqual(messageOf(lines[0]).split('\n'), [
        'check-browser passed: 2 of 2 scenarios passed in 287.6 s [Chrome/159.0.8154.113]',
        'BH-1 PASS 0.4 s',
        'BH-2 PASS 50.8 s | direct.partFiles=24，direct.assembleMs=788',
      ])
      // 消息里没有裸的换行：GitHub 按行读工作流命令
      assert.equal(lines[0].includes('\n'), false)
    })

    test('something did not pass: an error with the table, one error per scenario (at most 8), a warning for the budget', () => {
      /** @type {ScenarioResult[]} */
      const results = [
        passed('BH-1', 400),
        {
          id: 'BH-9',
          title: 'the 401 pause',
          ok: false,
          error: 'ERR_HTTP is 500, expected 401\nsecond line of the detail',
          notes: [],
          elapsedMs: 4400,
        },
        {
          id: 'BH-10',
          title: 'damaged part files',
          ok: false,
          status: 'not-run',
          error: 'not run: the check ran out of its budget before it started',
          notes: [],
          elapsedMs: 0,
        },
      ]
      const lines = ciAnnotations({
        results,
        elapsedMs: 5000,
        exitCode: 1,
        reason: 'Chrome (process group 20) is still running after the check',
        budgetExceeded: true,
      })
      assert.equal(
        lines[0].startsWith(
          '::error::check-browser failed: 1 of 3 scenarios passed in 5.0 s (ran out of its budget)',
        ),
        true,
      )
      assert.deepEqual(messageOf(lines[0]).split('\n').slice(1), [
        'BH-1 PASS 0.4 s',
        'BH-9 FAIL 4.4 s',
        // 多行的原因在表里只留第一行；逐场景那条里是全文
        '   ERR_HTTP is 500, expected 401',
        'BH-10 NOT RUN 0.0 s',
        '   not run: the check ran out of its budget before it started',
        'reason: Chrome (process group 20) is still running after the check',
      ])
      assert.equal(
        lines[1],
        '::warning::check-browser ran out of its budget: 1 of 3 scenarios passed; the table is in the error annotation',
      )
      assert.equal(
        lines[2],
        '::error title=BH-9 FAIL::the 401 pause%0AERR_HTTP is 500, expected 401%0Asecond line of the detail',
      )
      assert.equal(
        lines[3].startsWith(
          '::error title=BH-10 NOT RUN::damaged part files%0A',
        ),
        true,
      )
      assert.equal(lines.length, 4)
    })

    test('at most 8 errors per scenario, so that with the summary it stays under the 10 GitHub shows per step', () => {
      const results = Array.from({ length: 14 }, (_, k) => ({
        id: `BH-${k + 1}`,
        title: `scenario ${k + 1}`,
        ok: false,
        error: 'nope',
        notes: [],
        elapsedMs: 10,
      }))
      const lines = ciAnnotations({ results, elapsedMs: 100, exitCode: 1 })
      const errors = lines.filter((line) => line.startsWith('::error'))
      // 总结那条 + 逐场景 8 条；没排上的那 6 个在总结的表里
      assert.equal(errors.length, 9)
      assert.equal(
        lines.filter((l) => l.startsWith('::error title=')).length,
        8,
      )
      for (const result of results) {
        assert.ok(messageOf(lines[0]).includes(`${result.id} FAIL`), result.id)
      }
    })

    test('a long table drops what was measured first, and is clipped after that', () => {
      const big = (/** @type {number} */ k) => ({
        ...passed(`BH-${k}`, 1000),
        notes: [`${k}=${'x'.repeat(400)}`],
      })
      const lines = ciAnnotations({
        results: Array.from({ length: 16 }, (_, k) => big(k + 1)),
        elapsedMs: 1000,
        exitCode: 0,
      })
      assert.equal(lines.length, 1)
      assert.equal(messageOf(lines[0]).includes('xxxx'), false)
      const huge = ciAnnotations({
        // 200 个场景：去掉量到的数字之后每行仍有二十来个字符，还是超过上限
        results: Array.from({ length: 200 }, (_, k) => ({
          ...passed(`BH-${k + 1}`, 1000),
          notes: Array.from(
            { length: 40 },
            (_, n) => `m${n}=${'y'.repeat(200)}`,
          ),
        })),
        elapsedMs: 1000,
        exitCode: 1,
      })
      // 去掉量到的数字之后仍然太长：在转义之后的文本上截到上限，末尾另起一行写省略号
      assert.ok(huge[0].length <= '::error::'.length + 3000)
      assert.ok(huge[0].endsWith('%0A…'), huge[0].slice(-20))
    })

    test('could not run: a single error saying why', () => {
      assert.deepEqual(
        ciAnnotations({
          results: [],
          elapsedMs: 0,
          exitCode: 2,
          reason: 'check-browser cannot find a browser',
        }),
        [
          '::error::check-browser could not run: check-browser cannot find a browser',
        ],
      )
    })

    test('percent signs are escaped, in the summary and in the per-scenario errors', () => {
      const [summary, note] = ciAnnotations({
        results: [
          {
            id: 'BH-1',
            title: '100% sure',
            ok: false,
            error: 'progress is 50%, not 100%',
            notes: ['ratio=3%'],
            elapsedMs: 10,
          },
        ],
        elapsedMs: 10,
        exitCode: 1,
      })
      assert.equal(summary.includes('3%25'), true)
      // 没有不成对的 `%`：每一个后面都跟着两位十六进制
      assert.doesNotMatch(summary, /%(?![0-9A-F]{2})/)
      assert.equal(
        messageOf(summary).split('\n')[2],
        '   progress is 50%, not 100%',
      )
      assert.equal(messageOf(note), '100% sure\nprogress is 50%, not 100%')
    })
  })

  describe('the command line', () => {
    /** 一个不存在的浏览器路径：命令行测试无论走到哪一步都不该真的起浏览器 */
    const noBrowser = { CHROME_BIN: join(tmpdir(), 'no-such-browser') }

    /**
     * 在仓库根目录跑一遍脚本。子进程的环境以当前进程的为准，只是先去掉 `GITHUB_ACTIONS`：
     * 注解只在它等于 `'true'` 时打，而 CI 上跑 `npm test` 时它正设着。打不打注解由各条用例
     * 显式决定（测 CI 的行为就自己传 `'true'`），结果不看跑测试的环境。
     *
     * @param {string[]} args
     * @param {NodeJS.ProcessEnv} overrides 给脚本的环境变量，盖在当前进程的之上
     */
    const run = (args, overrides) => {
      const env = { ...process.env }
      delete env.GITHUB_ACTIONS
      return spawnSync(
        process.execPath,
        ['scripts/check-browser.mjs', ...args],
        { cwd: REPO_ROOT, env: { ...env, ...overrides }, encoding: 'utf8' },
      )
    }

    test('bad arguments: exit code 2 and a usage line, before anything is started', () => {
      const result = run(['--bogus'], noBrowser)
      assert.equal(result.status, 2)
      assert.match(result.stderr, /unknown argument: --bogus/)
      assert.match(result.stderr, /usage: node scripts\/check-browser\.mjs/)
    })

    test('cannot run (no browser, or Node below 22): exit code 2 saying why, never a silent pass', () => {
      const result = run([], noBrowser)
      assert.equal(result.status, 2, result.stderr)
      if (NODE_MAJOR >= 22) {
        // Node 22 及以上：轮不到看 Node 版本，卡在找不到浏览器，并提示设置 CHROME_BIN
        assert.match(result.stderr, /cannot find a browser/)
        assert.match(result.stderr, /CHROME_BIN/)
      } else {
        // Node 20：先卡在版本上（库的下限仍是 20.3，只有这个检查要 22）
        assert.match(result.stderr, /needs Node 22 or newer/)
      }
    })

    test('in GitHub Actions the outcome is repeated as an annotation; elsewhere nothing is', () => {
      // 注解命令只有 GitHub Actions 认：别处多打出 `::error::` 只是噪音。
      // 「别处」那一遍：跑测试的进程自己带着 GITHUB_ACTIONS=true 时也要什么都不打（CI 上跑 npm test 正是如此），
      // 所以先把它设上再跑，证明 run() 没有把它传下去；跑完恢复原样
      const outer = process.env.GITHUB_ACTIONS
      process.env.GITHUB_ACTIONS = 'true'
      /** @type {ReturnType<typeof run>} */
      let local
      try {
        local = run([], noBrowser)
      } finally {
        if (outer === undefined) {
          delete process.env.GITHUB_ACTIONS
        } else {
          process.env.GITHUB_ACTIONS = outer
        }
      }
      assert.equal(local.status, 2, local.stderr)
      assert.equal(local.stdout, '')
      const ci = run([], { ...noBrowser, GITHUB_ACTIONS: 'true' })
      assert.equal(ci.status, 2, ci.stderr)
      assert.match(ci.stdout, /^::error::check-browser could not run: /)
      assert.equal(
        ci.stdout.split('\n').filter((line) => line !== '').length,
        1,
      )
    })

    test('a bad CHECK_BROWSER_BUDGET_MS is refused with exit code 2, before anything is started', () => {
      // 顺序上浏览器在先：这里给一个「找得到」的假可执行文件，才能走到读预算那一步；它不是真的浏览器，
      // 起不来也只是以 2 退出，不会挂住（脚本起浏览器有自己的上限）
      const fake = put('not-really-chrome', true)
      const result = run([], {
        CHROME_BIN: fake,
        CHECK_BROWSER_BUDGET_MS: 'soon',
      })
      assert.equal(result.status, 2, result.stderr)
      assert.match(
        result.stderr,
        /CHECK_BROWSER_BUDGET_MS must be a positive number of milliseconds/,
      )
    })
  })
})
