import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'

import { DownloadError } from '../src/errors.js'
import {
  PAGE_BRIDGE,
  SCENARIOS,
  UNCOVERED,
  createRequestLog,
  findChrome,
  formatReport,
  pageBridge,
  parseArgs,
  parseRequestLine,
  selectScenarios,
  trackInFlight,
} from '../scripts/check-browser.mjs'

/** 仓库根目录：命令行实测在它下面跑 */
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
/** 当前 Node 的主版本号：脚本要求 22 及以上，低于它时命令行先因为版本以 2 退出 */
const NODE_MAJOR = Number(process.versions.node.split('.')[0])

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
    test('has the eight scenarios of this step, in order, each with { id, title, run }', () => {
      // T1：BH-3 至 BH-7、BH-12 至 BH-14 的缓冲写盘版本（T6 补到 16 个，T10 补到 20 个）
      assert.deepEqual(
        SCENARIOS.map((scenario) => scenario.id),
        ['BH-3', 'BH-4', 'BH-5', 'BH-6', 'BH-7', 'BH-12', 'BH-13', 'BH-14'],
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
      // BH-2 还不在表里（T6 才加）：这时什么都不跳过；加进来之后只有它被跳过
      assert.deepEqual(
        skipped,
        SCENARIOS.map((scenario) => scenario.id).filter((id) => id === 'BH-2'),
      )
      // 不带 --quick 时一个不少
      assert.equal(selectScenarios().length, SCENARIOS.length)
      assert.equal(selectScenarios({ quick: false }).length, SCENARIOS.length)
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
      for (const name of [
        'sha256Of',
        'sha256',
        'fileSize',
        'entryInfo',
        'removeEntry',
        'idbCounts',
        'idbChunkRanges',
        'idbClear',
        'findPartsDirectory',
        'seedPartsSubdir',
        'removePartsSubdir',
        'reset',
        'since',
        'resetEvents',
        'hasManager',
      ]) {
        assert.equal(typeof check[name], 'function', name)
      }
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

  describe('the command line', () => {
    /** 一个不存在的浏览器路径：命令行测试无论走到哪一步都不该真的起浏览器 */
    const noBrowser = { CHROME_BIN: join(tmpdir(), 'no-such-browser') }

    /**
     * @param {string[]} args
     * @param {NodeJS.ProcessEnv} env
     */
    const run = (args, env) =>
      spawnSync(process.execPath, ['scripts/check-browser.mjs', ...args], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        encoding: 'utf8',
      })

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
  })
})
