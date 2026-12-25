import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { DownloadError } from '../src/errors.js'
import {
  createDownloadManager,
  isSupported,
  partsDirectoryName,
} from '../src/manager.js'
import {
  driveToError,
  driveToValue,
  expectDownloadError,
  track,
} from './helpers/expect.js'
import { createFakeClock } from './helpers/fake-clock.js'
import { contentOf, createFakeServer } from './helpers/fake-fetch.js'
import {
  createFakeDirectory,
  createFakeFile,
  createFakePickers,
} from './helpers/fake-fs.js'
import { createFakeLocks } from './helpers/fake-locks.js'
import { createMemoryStore } from './helpers/memory-store.js'
import {
  createFakeWorkerPool,
  createInProcessWorker,
} from './helpers/fake-worker.js'

/** manager 选项里的请求超时（毫秒）。定时器来自假时钟，所以超时只在 `clock.advance()` 时发生 */
const TIMEOUT = 1000

/**
 * `env.crypto.randomUUID()` 的替身给出的 uuid：每次都是同一串，分块目录的名字因此可以断言
 * （去掉连字符后的前 8 位是 `12345678`）。
 */
const UUID = '12345678-1234-4abc-8def-0123456789ab'

/** 确定性的 `crypto` 替身，装到 `env.crypto` 上 */
const FAKE_CRYPTO = { randomUUID: () => UUID }

/** 分块目录名字里由 `UUID` 得来的那一段 */
const UUID_TAG = '12345678'

/** 主线程对外的七个事件 */
const EVENTS = [
  'started',
  'progress',
  'completed',
  'paused',
  'cancelled',
  'error',
  'workererror',
]

/** 一条任务快照，形状与 Worker 的 `toTaskInfo()` 一致 */
const TASK = {
  id: 'task-1',
  fileName: 'demo.bin',
  fileSize: null,
  chunkSize: 50 * 1024 * 1024,
  mergedSize: 0,
  bufferedSize: 0,
  loaded: 0,
  createdAt: 1,
  updatedAt: 2,
}

/**
 * 一份齐全的能力表：`isSupported()` 的五个条件都满足。
 *
 * @returns {any}
 */
function fullEnv() {
  return {
    FileSystemFileHandle: class {},
    showDirectoryPicker() {},
    showSaveFilePicker() {},
    Worker: class {},
    indexedDB: {},
    AbortSignal: { any() {} },
  }
}

/**
 * 一套测试装置：假时钟、共用脚本的假 Worker 池、假 console，以及建在它们上面的 manager。
 * 定时器取自假时钟，没有应答的请求不会拖住进程。
 *
 * `writeMode` 缺省是 `'buffered'`：第一期的用例守的是缓冲写盘的行为不变（架构 5.3），而库的缺省自 T5 起是
 * `'direct'`——目录模式的任务会多建一个分块目录，`start` 消息多出写入方式的字段。直接写盘的用例显式传 `writeMode`；
 * 要测库自己的缺省时传 `writeMode: undefined`。
 *
 * @param {any} [options] 透给 `createDownloadManager()`；`createWorker`、`requestTimeoutMs`、`env` 由装置给出
 */
function createHarness(options = {}) {
  const clock = createFakeClock()
  const pool = createFakeWorkerPool()
  /** @type {any[][]} 假 console 收到的每一次调用 */
  const logs = []
  /** @type {string[]} 时间线：文件系统与选择器的调用顺序 */
  const timeline = []
  const pickers = createFakePickers({ log: timeline })
  /** @type {any} */
  const env = {
    setTimeout: clock.setTimer,
    clearTimeout: clock.clearTimer,
    console: {
      log: (/** @type {any[]} */ ...args) => {
        logs.push(args)
      },
      error: (/** @type {any[]} */ ...args) => {
        logs.push(args)
      },
    },
    // 能力探测要的五项都给上，个别用例再摘掉
    FileSystemFileHandle: class {},
    showDirectoryPicker: pickers.showDirectoryPicker,
    showSaveFilePicker: pickers.showSaveFilePicker,
    Worker: class {},
    indexedDB: {},
    AbortSignal: { any() {} },
    crypto: FAKE_CRYPTO,
  }
  const manager = createDownloadManager({
    createWorker: pool.createWorker,
    requestTimeoutMs: TIMEOUT,
    env,
    writeMode: 'buffered',
    ...options,
  })
  // 缺省的脚本：没有记录，新任务一启动就进入运行
  pool.script.get = () => ({ task: null, chunks: [] })
  pool.script.start = (/** @type {any} */ message) => ({
    task: { ...TASK, id: message.task.id, fileName: message.task.fileName },
    resumed: false,
    reset: false,
  })
  return {
    manager,
    clock,
    pool,
    logs,
    env,
    pickers,
    timeline,
    /** 最新的 Worker 实例 */
    worker: () => pool.workers[pool.workers.length - 1],
  }
}

/**
 * 断言一个被 `track()` 跟踪的在途请求已经以指定错误码的 `DownloadError` reject。
 * 不靠 `await promise`：请求若没有按预期被 reject，这里立刻失败，而不是等到测试超时。
 *
 * @param {{ settled: boolean, reason?: unknown }} outcome
 * @param {string} code
 */
function assertRejected(outcome, code) {
  assert.equal(outcome.settled, true, 'the request should have settled')
  assert.ok(
    outcome.reason instanceof DownloadError,
    `expected a DownloadError, got ${String(outcome.reason)}`,
  )
  assert.equal(outcome.reason.code, code)
}

/**
 * 订阅全部七个事件，按到达顺序记成 `[事件名, 载荷]`。
 *
 * @param {import('../src/types.js').DownloadManager} manager
 */
function collect(manager) {
  /** @type {[string, any][]} */
  const seen = []
  for (const name of EVENTS) {
    manager.on(
      /** @type {keyof import('../src/types.js').DownloadEventMap} */ (name),
      (payload) => {
        seen.push([name, payload])
      },
    )
  }
  /** @param {string} event */
  const of = (event) =>
    seen.filter(([name]) => name === event).map(([, payload]) => payload)
  return { seen, of }
}

describe('createDownloadManager', () => {
  test('throws a TypeError when createWorker is missing or not a function', () => {
    const invalid = /** @type {any[]} */ ([
      undefined,
      {},
      { createWorker: 'worker.js' },
    ])
    for (const options of invalid) {
      assert.throws(
        () => createDownloadManager(options),
        (/** @type {any} */ error) =>
          error instanceof TypeError && /createWorker/.test(error.message),
      )
    }
  })

  test('throws a TypeError for options of the wrong type', () => {
    const createWorker = createFakeWorkerPool().createWorker
    /** @type {[any, string][]} 每一项是「选项」与它应该在报错里点名的名字 */
    const cases = [
      [{ createWorker, pickDirectory: 'picker' }, 'pickDirectory'],
      [{ createWorker, pickerMode: 'window' }, 'pickerMode'],
      [{ createWorker, defaults: 5 }, 'defaults'],
      [{ createWorker, defaults: null }, 'defaults'],
      [{ createWorker, defaults: [] }, 'defaults'],
      [{ createWorker, requestTimeoutMs: -1 }, 'requestTimeoutMs'],
      [{ createWorker, requestTimeoutMs: Infinity }, 'requestTimeoutMs'],
      [{ createWorker, requestTimeoutMs: '30000' }, 'requestTimeoutMs'],
    ]
    for (const [options, name] of cases) {
      assert.throws(
        () => createDownloadManager(options),
        (/** @type {any} */ error) =>
          error instanceof TypeError && error.message.includes(name),
        `${name} should be validated`,
      )
    }
  })

  test('creates the Worker on demand, exactly once', async () => {
    // TC-143 ②
    const h = createHarness()
    h.pool.script.list = () => []
    h.pool.script.get = () => ({ task: null, chunks: [] })
    assert.equal(h.pool.workers.length, 0)

    await h.manager.listTasks()
    assert.equal(h.pool.workers.length, 1)

    await h.manager.listTasks()
    await h.manager.getTask('task-1')
    assert.equal(h.pool.workers.length, 1)
  })

  test('exposes the defaults as given, or an empty object', () => {
    const withDefaults = createHarness({
      defaults: { chunkSize: 10, parallel: 2 },
    })
    assert.deepEqual(withDefaults.manager.defaults, {
      chunkSize: 10,
      parallel: 2,
    })
    assert.deepEqual(createHarness().manager.defaults, {})
  })
})

describe('listTasks and getTask', () => {
  test('sends list and resolves with the task list', async () => {
    const h = createHarness()
    // Worker 的 list 本来不带句柄；带了也一律剥离
    h.pool.script.list = () => [{ ...TASK, fileHandle: {}, owned: true }]
    assert.deepEqual(await h.manager.listTasks(), [TASK])
    assert.deepEqual(h.worker().sent, [{ type: 'list', requestId: 1 }])
  })

  test('getTask sends the id, passes the sizes through and strips fileHandle and owned', async () => {
    // TC-172
    const h = createHarness()
    h.pool.script.get = () => ({
      task: {
        ...TASK,
        fileSize: 3,
        mergedSize: 100,
        bufferedSize: 250,
        loaded: 350,
        updatedAt: 99,
        fileHandle: { name: 'demo.bin' },
        owned: true,
      },
      chunks: [{ start: 100, end: 349, updatedAt: 99 }],
    })
    assert.deepEqual(await h.manager.getTask('task-1'), {
      ...TASK,
      fileSize: 3,
      mergedSize: 100,
      bufferedSize: 250,
      loaded: 350,
      updatedAt: 99,
    })
    assert.deepEqual(h.worker().sent, [
      { type: 'get', requestId: 1, id: 'task-1' },
    ])

    // `fileSize` 未知时 `null` 原样透传
    h.pool.script.get = () => ({
      task: { ...TASK, fileHandle: { name: 'demo.bin' }, owned: false },
      chunks: [],
    })
    assert.deepEqual(await h.manager.getTask('task-1'), TASK)
  })

  test('resolves null for an id without a record', async () => {
    const h = createHarness()
    h.pool.script.get = () => ({ task: null, chunks: [] })
    assert.equal(await h.manager.getTask('missing'), null)
  })

  test('rejects with the error the worker replied', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.get = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    const error = await expectDownloadError(
      h.manager.getTask('task-1'),
      'ERR_STORAGE',
    )
    assert.equal(error.message, 'quota exceeded')
    // workererror 只留给 ERR_PROTOCOL 应答和崩溃
    assert.deepEqual(seen, [])
  })

  test('keeps concurrent requests apart', async () => {
    const h = createHarness()
    h.pool.script.list = () => [TASK]
    h.pool.script.get = () => ({
      task: { ...TASK, mergedSize: 40, fileHandle: {}, owned: false },
      chunks: [],
    })
    const [tasks, task] = await Promise.all([
      h.manager.listTasks(),
      h.manager.getTask('task-1'),
    ])
    assert.deepEqual(tasks, [TASK])
    assert.equal(task?.mergedSize, 40)
    assert.deepEqual(
      h.worker().sent.map((message) => [message.type, message.requestId]),
      [
        ['list', 1],
        ['get', 2],
      ],
    )
  })

  test('rejects ERR_PROTOCOL when a reply does not have the agreed shape', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => ({ tasks: [TASK] })
    await expectDownloadError(h.manager.listTasks(), 'ERR_PROTOCOL')
    h.pool.script.get = () => ({ task: 5, chunks: [] })
    await expectDownloadError(h.manager.getTask('task-1'), 'ERR_PROTOCOL')
    h.pool.script.get = () => ({ task: null })
    await expectDownloadError(h.manager.getTask('task-1'), 'ERR_PROTOCOL')
    assert.deepEqual(seen, [])
  })
})

describe('request timeouts', () => {
  test('rejects a request without a reply with ERR_TIMEOUT after requestTimeoutMs', async () => {
    // TC-167 ① 的超时部分：此时能发出的请求是 listTasks()
    const h = createHarness()
    h.pool.script.list = 'hang'
    await driveToError(h.clock, h.manager.listTasks(), 'ERR_TIMEOUT', 100, 20)
    assert.equal(h.clock.now(), TIMEOUT)
  })

  test('does not time out before requestTimeoutMs', async () => {
    const h = createHarness()
    h.pool.script.list = 'hang'
    const outcome = track(h.manager.listTasks())
    await h.clock.advance(TIMEOUT - 1)
    assert.equal(outcome.settled, false)
    await h.clock.advance(1)
    assert.equal(outcome.settled, true)
    assert.ok(outcome.reason instanceof DownloadError)
    assert.equal(outcome.reason.code, 'ERR_TIMEOUT')
  })

  test('has no timeout when requestTimeoutMs is 0', async () => {
    const h = createHarness({ requestTimeoutMs: 0 })
    h.pool.script.list = 'hang'
    const outcome = track(h.manager.listTasks())
    await h.clock.advance(10 * TIMEOUT)
    assert.equal(outcome.settled, false)
    h.worker().reply(1, { ok: true, result: [TASK] })
    await h.clock.flush()
    assert.deepEqual(outcome.value, [TASK])
  })

  test('ignores a late reply to a timed-out request', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = 'hang'
    await driveToError(h.clock, h.manager.listTasks(), 'ERR_TIMEOUT', 100, 20)
    h.worker().reply(1, { ok: true, result: [TASK] })
    await h.clock.flush()
    assert.deepEqual(seen, [])

    // 超时的登记留着，不影响后面的请求
    h.pool.script.list = () => []
    assert.deepEqual(await h.manager.listTasks(), [])
    assert.equal(h.worker().sentOf('list')[1].requestId, 2)
    assert.equal(h.clock.timerCount, 0)
  })

  test('ignores a forged start reply that has no context', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.worker().reply(7, {
      ok: true,
      result: { task: TASK, resumed: false, reset: false },
    })
    h.worker().reply(7, { ok: false, error: new DownloadError('ERR_STORAGE') })
    await h.clock.flush()
    // 没有任何 start 登记过上下文：没有 started、没有 workererror
    assert.deepEqual(seen, [])
  })
})

describe('event forwarding', () => {
  test('forwards the five worker events with their payloads', async () => {
    // TC-162 ① 的转发部分
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    const worker = h.worker()
    worker.event('progress', { id: 'task-1', task: TASK })
    worker.event('completed', { id: 'task-1', task: TASK })
    worker.event('paused', {
      id: 'task-1',
      task: TASK,
      reason: 'error',
      error: { code: 'ERR_HTTP', message: '401', httpStatus: 401 },
    })
    worker.event('paused', { id: 'task-1', task: TASK, reason: 'user' })
    worker.event('cancelled', { id: 'task-1', fileRemoved: true })
    worker.event('error', {
      id: 'task-1',
      error: { code: 'ERR_SIZE_UNKNOWN', message: 'no size' },
    })
    await h.clock.flush()

    assert.deepEqual(
      seen.map(([name]) => name),
      ['progress', 'completed', 'paused', 'paused', 'cancelled', 'error'],
    )
    assert.deepEqual(seen[0], ['progress', { id: 'task-1', task: TASK }])
    assert.deepEqual(seen[1], ['completed', { id: 'task-1', task: TASK }])
    const failed = seen[2][1]
    assert.equal(failed.id, 'task-1')
    assert.equal(failed.task, TASK)
    assert.equal(failed.reason, 'error')
    assert.ok(failed.error instanceof DownloadError)
    assert.equal(failed.error.code, 'ERR_HTTP')
    assert.equal(failed.error.httpStatus, 401)
    assert.deepEqual(seen[3], [
      'paused',
      { id: 'task-1', task: TASK, reason: 'user' },
    ])
    assert.deepEqual(seen[4], [
      'cancelled',
      { id: 'task-1', fileRemoved: true },
    ])
    assert.deepEqual(
      seen
        .slice(5)
        .map(([name, payload]) => [name, payload.id, payload.error.code]),
      [['error', 'task-1', 'ERR_SIZE_UNKNOWN']],
    )
    assert.equal('task' in seen[5][1], false)
  })

  test('fills in the task of a paused event that carries none with the snapshot it remembers', async () => {
    // 审查 R7 的细节 2：运行以取消结束、清理连记录都没读到时，Worker 补发的 paused 不带 task；
    // 对使用方 task 仍然必有，取 manager 记住的最近一次快照（与 destroy()、handleCrash() 同一个做法）
    const h = createHarness()
    const { of } = collect(h.manager)
    // 一次 progress 都没收到过：用启动时应答里的那一份
    await running(h)
    const atStart = { ...TASK, id: 'task-1', fileName: 'demo.bin' }
    h.worker().event('paused', {
      id: 'task-1',
      reason: 'error',
      error: { code: 'ERR_STORAGE', message: 'cleanup failed' },
    })
    await h.clock.flush()
    assert.deepEqual(
      of('paused').map((payload) => [
        payload.id,
        payload.task,
        payload.reason,
        payload.error instanceof DownloadError,
        payload.error?.code,
      ]),
      [['task-1', atStart, 'error', true, 'ERR_STORAGE']],
    )

    // 收到过 progress：用最近的那一份。终态事件照旧把任务移出运行集合，所以同一 id 能再次启动
    await running(h)
    const latest = { ...TASK, mergedSize: 5, bufferedSize: 5, loaded: 5 }
    h.worker().event('progress', { id: 'task-1', task: latest })
    h.worker().event('paused', {
      id: 'task-1',
      reason: 'error',
      error: { code: 'ERR_STORAGE', message: 'cleanup failed' },
    })
    await h.clock.flush()
    assert.equal(of('progress').length, 1)
    assert.deepEqual(
      of('paused')
        .slice(1)
        .map((payload) => [payload.id, payload.task]),
      [['task-1', latest]],
    )
    await running(h)
    assert.equal(startMessages(h).length, 3)

    // 带 task 的 paused 不受影响，Worker 给什么就转发什么
    h.worker().event('paused', { id: 'task-1', task: TASK, reason: 'user' })
    await h.clock.flush()
    assert.deepEqual(of('paused')[2], {
      id: 'task-1',
      task: TASK,
      reason: 'user',
    })
    assert.equal(of('paused').length, 3)
  })

  test('forwards an error event that carries a snapshot', async () => {
    const h = createHarness()
    const { of } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.worker().event('error', {
      id: 'task-1',
      task: TASK,
      error: { code: 'ERR_INCOMPLETE', message: 'incomplete' },
    })
    await h.clock.flush()
    assert.equal(of('error')[0].task, TASK)
  })

  test('ignores messages that are not worker events', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    let unknownEvents = 0
    h.manager.on(/** @type {any} */ ('unknown'), () => {
      unknownEvents += 1
    })
    h.pool.script.list = () => []
    await h.manager.listTasks()
    const worker = h.worker()
    for (const data of [
      undefined,
      null,
      'text',
      42,
      {},
      { type: 'unknown', id: 'task-1' },
      { type: 'progress' },
    ]) {
      worker.emit(data)
    }
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.equal(unknownEvents, 0)
  })

  test('delivers in registration order and keeps going when a listener throws', async () => {
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    /** @type {string[]} */
    const calls = []
    h.manager.on('progress', () => {
      calls.push('first')
      throw new Error('listener failed')
    })
    h.manager.on('progress', () => {
      calls.push('second')
    })
    h.worker().event('progress', { id: 'task-1', task: TASK })
    assert.deepEqual(calls, ['first', 'second'])
    assert.equal(h.logs.length, 1)
    assert.ok(h.logs[0][0] instanceof Error)
    assert.equal(h.logs[0][0].message, 'listener failed')
  })

  test('stops delivering after the listener unsubscribes', async () => {
    // TC-173 ①
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    /** @type {any[]} */
    const received = []
    const off = h.manager.on('progress', (payload) => {
      received.push(payload)
    })
    h.worker().event('progress', { id: 'task-1', task: TASK })
    off()
    off()
    h.worker().event('progress', { id: 'task-1', task: TASK })
    assert.equal(received.length, 1)
  })
})

describe('ERR_PROTOCOL replies', () => {
  test('rejects the matching request and emits one workererror', async () => {
    // TC-162 ②
    const h = createHarness()
    const { of } = collect(h.manager)
    h.pool.script.list = () => {
      throw new DownloadError('ERR_PROTOCOL', 'unknown message type')
    }
    const error = await expectDownloadError(
      h.manager.listTasks(),
      'ERR_PROTOCOL',
    )
    assert.equal(error.message, 'unknown message type')
    assert.equal(of('workererror').length, 1)
    assert.equal(of('workererror')[0].error.code, 'ERR_PROTOCOL')
    assert.equal(of('workererror')[0].error.message, 'unknown message type')
  })

  test('emits one workererror for an ERR_PROTOCOL reply that matches no request', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.worker().reply(999, {
      ok: false,
      error: new DownloadError('ERR_PROTOCOL'),
    })
    await h.clock.flush()
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.error.code]),
      [['workererror', 'ERR_PROTOCOL']],
    )
  })

  test('emits one workererror when an ERR_PROTOCOL reply arrives after a timeout', async () => {
    const h = createHarness()
    const { of } = collect(h.manager)
    h.pool.script.list = 'hang'
    await driveToError(h.clock, h.manager.listTasks(), 'ERR_TIMEOUT', 100, 20)
    h.worker().reply(1, { ok: false, error: new DownloadError('ERR_PROTOCOL') })
    await h.clock.flush()
    assert.equal(of('workererror').length, 1)
    assert.equal(of('workererror')[0].error.code, 'ERR_PROTOCOL')
  })
})

describe('a crashing worker', () => {
  test('onerror emits workererror, rejects in-flight requests, terminates once and rebuilds', async () => {
    // TC-168：`worker.onerror` 这条来源
    const h = createHarness()
    const { of, seen } = collect(h.manager)
    h.pool.script.list = 'hang'
    h.pool.script.get = () => ({ task: null, chunks: [] })
    const pending = track(h.manager.listTasks())
    const first = h.pool.workers[0]

    first.error(new Error('Failed to load module script'))
    await h.clock.flush()
    assertRejected(pending, 'ERR_WORKER')

    assert.equal(of('workererror').length, 1)
    const failure = of('workererror')[0].error
    assert.ok(failure instanceof DownloadError)
    assert.equal(failure.code, 'ERR_WORKER')
    assert.equal(failure.message, 'Failed to load module script')
    assert.ok(failure.cause instanceof Error)
    assert.equal(first.terminateCount, 1)
    assert.equal(h.clock.timerCount, 0)

    // 下次调用重建新的 Worker；不重发任何命令
    assert.equal(await h.manager.getTask('task-1'), null)
    assert.equal(h.pool.workers.length, 2)
    assert.deepEqual(
      h.pool.workers[1].sent.map((message) => [
        message.type,
        message.requestId,
      ]),
      [['get', 2]],
    )
    assert.equal(seen.length, 1)
  })

  test('a crash notice takes the same path, carrying the error from the notice', async () => {
    // TC-168：`crash` 通知这条来源
    const h = createHarness()
    const { of } = collect(h.manager)
    h.pool.script.list = 'hang'
    const pending = track(h.manager.listTasks())
    const first = h.pool.workers[0]

    first.crash(new DownloadError('ERR_PROTOCOL', 'messageerror'), ['task-1'])
    await h.clock.flush()
    assertRejected(pending, 'ERR_WORKER')

    assert.equal(of('workererror').length, 1)
    assert.equal(of('workererror')[0].error.code, 'ERR_PROTOCOL')
    assert.equal(of('workererror')[0].error.message, 'messageerror')
    assert.equal(first.terminateCount, 1)
  })

  test('a request issued from a workererror listener is not swept up by the crash', async () => {
    // 引用置空之后监听里已经在用重建的 Worker：它发出的请求不属于这次崩溃
    const h = createHarness()
    h.pool.script.list = 'hang'
    h.pool.script.get = () => ({ task: null, chunks: [] })
    const pending = track(h.manager.listTasks())
    /** @type {Promise<unknown>[]} */
    const issued = []
    h.manager.on('workererror', () => {
      issued.push(h.manager.getTask('task-1'))
    })
    h.pool.workers[0].error(new Error('boom'))
    await h.clock.flush()
    assertRejected(pending, 'ERR_WORKER')
    assert.equal(issued.length, 1)
    assert.equal(await issued[0], null)
    assert.equal(h.pool.workers.length, 2)
    assert.equal(h.pool.workers[0].terminateCount, 1)
    assert.deepEqual(
      h.pool.workers[1].sent.map((message) => message.type),
      ['get'],
    )
  })

  test('an error event with only a message yields ERR_WORKER carrying that message', async () => {
    const h = createHarness()
    const { of } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.worker().error(undefined, 'Script error')
    assert.equal(of('workererror')[0].error.code, 'ERR_WORKER')
    assert.equal(of('workererror')[0].error.message, 'Script error')
  })

  test('an error event followed by a crash notice is handled once', async () => {
    // TC-169 ①
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    seen.length = 0
    const first = h.pool.workers[0]
    first.error(new Error('first'))
    first.crash(new Error('second'))
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.error.message]),
      [['workererror', 'first']],
    )
    assert.equal(first.terminateCount, 1)
  })

  test('a crash notice followed by an error event is handled once', async () => {
    // TC-169 ②
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    seen.length = 0
    const first = h.pool.workers[0]
    first.crash(new Error('first'))
    first.error(new Error('second'))
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.error.message]),
      [['workererror', 'first']],
    )
    assert.equal(first.terminateCount, 1)
  })

  test('messages from the terminated instance are ignored', async () => {
    // TC-169 ③：旧实例的事件在 terminate 之后到达，没有事件、不再 terminate、不触发重建
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = 'hang'
    const pending = track(h.manager.listTasks())
    const first = h.pool.workers[0]
    first.crash(new Error('crashed'))
    await h.clock.flush()
    assertRejected(pending, 'ERR_WORKER')
    seen.length = 0

    first.reply(1, { ok: false, error: new DownloadError('ERR_STORAGE') })
    first.reply(1, {
      ok: true,
      result: { task: TASK, resumed: false, reset: false },
    })
    first.event('progress', { id: 'task-1', task: TASK })
    first.event('error', {
      id: 'task-1',
      error: { code: 'ERR_INCOMPLETE', message: '' },
    })
    first.crash(new Error('again'))
    first.error(new Error('again'))
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.equal(first.terminateCount, 1)
    assert.equal(h.pool.workers.length, 1)

    // 重建之后旧实例再发东西：新实例不能被连累
    h.pool.script.get = () => ({ task: null, chunks: [] })
    assert.equal(await h.manager.getTask('task-1'), null)
    const second = h.pool.workers[1]
    first.error(new Error('late error'))
    first.crash(new Error('late crash'))
    first.reply(2, { ok: false, error: new DownloadError('ERR_PROTOCOL') })
    first.event('completed', { id: 'task-1', task: TASK })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.equal(second.terminateCount, 0)
    assert.equal(h.pool.workers.length, 2)
  })

  test('a createWorker() that throws rejects the call with ERR_WORKER and is retried next time', async () => {
    let attempts = 0
    const h = createHarness({
      createWorker: () => {
        attempts += 1
        throw new Error('no worker here')
      },
    })
    const error = await expectDownloadError(h.manager.listTasks(), 'ERR_WORKER')
    assert.equal(error.message, 'no worker here')
    assert.ok(error.cause instanceof Error)
    await expectDownloadError(h.manager.getTask('task-1'), 'ERR_WORKER')
    assert.equal(attempts, 2)
    assert.equal(h.clock.timerCount, 0)
  })

  test('a createWorker() that returns something else rejects with ERR_WORKER', async () => {
    const h = createHarness({ createWorker: () => ({ postMessage() {} }) })
    const error = await expectDownloadError(h.manager.listTasks(), 'ERR_WORKER')
    assert.match(error.message, /must return a Worker/)
  })

  test('a message that cannot be posted rejects the request and leaves no pending entry', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = 'hang'
    await driveToError(h.clock, h.manager.listTasks(), 'ERR_TIMEOUT', 100, 20)
    const cloneError = Object.assign(new Error('could not be cloned'), {
      name: 'DataCloneError',
    })
    h.worker().postMessageError = cloneError
    const error = await expectDownloadError(
      h.manager.getTask('task-1'),
      'ERR_INVALID_TASK',
    )
    assert.match(error.message, /structured-cloned/)
    assert.equal(h.clock.timerCount, 0)

    h.worker().postMessageError = new Error('worker is dead')
    await expectDownloadError(h.manager.getTask('task-1'), 'ERR_WORKER')

    h.worker().postMessageError = null
    h.pool.script.get = () => ({ task: null, chunks: [] })
    assert.equal(await h.manager.getTask('task-1'), null)
    assert.deepEqual(seen, [])
  })
})

describe('destroy()', () => {
  test('rejects in-flight requests with ERR_DESTROYED, terminates the worker and sends nothing', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = 'hang'
    const pending = track(h.manager.listTasks())
    h.manager.destroy()
    await h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assert.equal(h.worker().terminateCount, 1)
    assert.equal(h.worker().sent.length, 1)
    assert.equal(h.clock.timerCount, 0)
    assert.deepEqual(seen, [])
  })

  test('later calls reject with ERR_DESTROYED and create no worker', async () => {
    // TC-170：之后所有方法 reject ERR_DESTROYED
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.manager.destroy()
    await expectDownloadError(h.manager.listTasks(), 'ERR_DESTROYED')
    await expectDownloadError(h.manager.getTask('task-1'), 'ERR_DESTROYED')
    assert.equal(h.pool.workers.length, 1)
    assert.equal(h.worker().sent.length, 1)
    assert.equal(h.clock.timerCount, 0)
  })

  test('is idempotent and needs no worker', () => {
    const h = createHarness()
    h.manager.destroy()
    h.manager.destroy()
    assert.equal(h.pool.workers.length, 0)
  })

  test('stops delivering events', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.list = () => []
    await h.manager.listTasks()
    h.manager.destroy()
    h.worker().event('progress', { id: 'task-1', task: TASK })
    h.worker().crash(new Error('too late'))
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.equal(h.worker().terminateCount, 1)
  })
})

describe('debug logging', () => {
  test('logs sent and received messages when debug is true', async () => {
    // TC-173 ②
    const h = createHarness({ debug: true })
    h.pool.script.list = () => []
    await h.manager.listTasks()
    assert.deepEqual(h.logs, [
      ['[any-dl]', '→', { type: 'list', requestId: 1 }],
      ['[any-dl]', '←', { type: 'reply', requestId: 1, ok: true, result: [] }],
    ])
  })

  test('logs nothing when debug is false', async () => {
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    assert.deepEqual(h.logs, [])
  })

  test('redacts the url query and the header values before logging a start message', async () => {
    // 审查 R3：调试输出会进截图、录屏和 issue。地址常带签名，请求头常带 Authorization
    const h = createHarness({ debug: true })
    await h.manager.start(
      newTask(newFile(h), {
        url: 'https://example.com/demo.bin?token=s3cret#frag',
        headers: { Authorization: 'Bearer s3cret', 'X-Trace': 'trace-me' },
      }),
    )
    // 发给 Worker 的消息原样
    const [sent] = startMessages(h)
    assert.ok(sent)
    assert.equal(
      sent.task.url,
      'https://example.com/demo.bin?token=s3cret#frag',
    )
    assert.deepEqual(sent.task.headers, {
      Authorization: 'Bearer s3cret',
      'X-Trace': 'trace-me',
    })

    /** 发出的 `start` 消息在日志里的那几份 */
    const loggedStarts = () =>
      h.logs
        .filter(([, arrow]) => arrow === '→')
        .map(([, , message]) => message)
        .filter((message) => message.type === 'start')
    // 日志里的那一份只有两处不同：查询串与片段换成占位符，请求头的值换成占位符
    assert.deepEqual(loggedStarts(), [
      {
        type: 'start',
        requestId: sent.requestId,
        task: {
          ...sent.task,
          url: 'https://example.com/demo.bin?<redacted>',
          headers: { Authorization: '<redacted>', 'X-Trace': '<redacted>' },
        },
        defaults: h.manager.defaults,
      },
    ])
    // 整段日志里没有凭证
    const dump = JSON.stringify(h.logs)
    assert.equal(dump.includes('s3cret'), false)
    assert.equal(dump.includes('trace-me'), false)

    // 没有查询串的地址原样打印；没给请求头时日志里也没有这一项
    await h.manager.start(
      newTask(newFile(h), {
        id: 'task-2',
        url: 'https://example.com/plain.bin',
      }),
    )
    assert.equal(loggedStarts().length, 2)
    const second = loggedStarts()[1]
    assert.ok(second)
    assert.equal(second.task.url, 'https://example.com/plain.bin')
    assert.equal('headers' in second.task, false)
  })
})

describe('isSupported', () => {
  test('returns true when every capability is present', () => {
    assert.equal(isSupported(fullEnv()), true)
  })

  test('returns false when any one capability is missing', () => {
    // TC-171 的能力探测部分
    for (const key of ['FileSystemFileHandle', 'Worker', 'indexedDB']) {
      const env = /** @type {any} */ ({ ...fullEnv() })
      delete env[key]
      assert.equal(isSupported(env), false, `missing ${key}`)
    }
    const withoutAny = /** @type {any} */ ({ ...fullEnv(), AbortSignal: {} })
    assert.equal(isSupported(withoutAny), false, 'missing AbortSignal.any')
    // 两个选择器有其一即可，所以只有两个都缺才算缺
    const withoutPickers = /** @type {any} */ ({ ...fullEnv() })
    delete withoutPickers.showDirectoryPicker
    delete withoutPickers.showSaveFilePicker
    assert.equal(isSupported(withoutPickers), false, 'missing both pickers')
  })

  test('accepts either picker', () => {
    const onlyDirectory = /** @type {any} */ ({ ...fullEnv() })
    delete onlyDirectory.showSaveFilePicker
    assert.equal(isSupported(onlyDirectory), true)
    const onlySaveFile = /** @type {any} */ ({ ...fullEnv() })
    delete onlySaveFile.showDirectoryPicker
    assert.equal(isSupported(onlySaveFile), true)
  })

  test('checks the global object by default', () => {
    // Node 没有 File System Access API
    assert.equal(isSupported(), false)
  })
})

/* ------------------------------ T11：start 与 resume ------------------------------ */

/** 任务描述里的下载地址（假的，测试里不发请求） */
const URL_ = 'https://example.com/demo.bin'

/**
 * `createHarness()` 的返回值。
 *
 * @typedef {ReturnType<typeof createHarness>} Harness
 */

/** `start` 成功的应答：任务带着 `id` 进入运行 */
function startedReply(
  /** @type {string} */ id,
  /** @type {{ resumed?: boolean, reset?: boolean }} */ flags = {},
) {
  return {
    task: { ...TASK, id },
    resumed: flags?.resumed === true,
    reset: flags?.reset === true,
  }
}

/** 一个还不存在的目标文件（所以它的内容归本库所有） */
function newFile(
  /** @type {Harness} */ h,
  /** @type {Parameters<typeof createFakeFile>[0]} */ options = {},
) {
  return /** @type {any} */ (
    createFakeFile({ exists: false, log: h.timeline, ...options })
  )
}

/** 一个已经存在的目标文件（内容不是本库写的） */
function existingFile(
  /** @type {Harness} */ h,
  /** @type {Parameters<typeof createFakeFile>[0]} */ options = {},
) {
  return /** @type {any} */ (
    createFakeFile({ exists: true, log: h.timeline, ...options })
  )
}

/** 一个保存目录 */
function newDirectory(
  /** @type {Harness} */ h,
  /** @type {Parameters<typeof createFakeDirectory>[0]} */ options = {},
) {
  return /** @type {any} */ (
    createFakeDirectory({ log: h.timeline, ...options })
  )
}

/**
 * 一条新任务的描述：目标文件由 `task.fileHandle` 直指，不弹任何选择器。
 *
 * @param {any} file
 * @param {Record<string, any>} [fields]
 * @returns {any}
 */
function newTask(
  /** @type {any} */ file,
  /** @type {Record<string, any>} */ fields = {},
) {
  return {
    id: 'task-1',
    url: URL_,
    fileName: 'demo.bin',
    fileHandle: file.handle,
    ...fields,
  }
}

/**
 * 一条走目录模式的新任务描述。
 *
 * @param {Record<string, any>} [fields]
 * @returns {any}
 */
function directoryTask(/** @type {Record<string, any>} */ fields = {}) {
  return { id: 'task-1', url: URL_, fileName: 'demo.bin', ...fields }
}

/**
 * 一条走另存为的新任务描述。
 *
 * @param {Record<string, any>} [fields]
 * @returns {any}
 */
function saveFileTask(/** @type {Record<string, any>} */ fields = {}) {
  return { ...directoryTask(), pickerMode: 'save-file', ...fields }
}

/** 让 Worker 报告一条记录：句柄是 `file.handle` */
function storeRecord(
  /** @type {Harness} */ h,
  /** @type {any} */ file,
  /** @type {Record<string, any>} */ fields = {},
) {
  h.pool.script.get = () => ({
    task: { ...TASK, fileHandle: file.handle, owned: true, ...fields },
    chunks: [],
  })
}

/** Worker 收到的全部 `start` 命令 */
function startMessages(/** @type {Harness} */ h) {
  return h.pool.workers.flatMap((worker) => worker.sentOf('start'))
}

/**
 * 某个假对象上的方法调用序列，每一项是 `[方法名, 参数]`。
 *
 * @param {any} fake
 * @returns {[string, any[]][]}
 */
function callsOf(fake) {
  return fake.calls.map((/** @type {any} */ call) => [call.method, call.args])
}

describe('start() · entry checks', () => {
  test('rejects ERR_NOT_SUPPORTED before touching anything when a capability is missing', async () => {
    // TC-171 的 start() 那一半
    const h = createHarness()
    h.env.AbortSignal = {}
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_NOT_SUPPORTED',
    )
    assert.equal(h.pool.workers.length, 0)
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('rejects ERR_INVALID_TASK for a bad task description, before any side effect', async () => {
    const h = createHarness()
    const good = newTask(newFile(h))
    const bad = /** @type {any[]} */ ([
      undefined,
      null,
      'task',
      {},
      { ...good, id: '' },
      { ...good, id: 7 },
      { ...good, url: '' },
      { ...good, url: undefined },
      { ...good, fileSize: -1 },
      { ...good, fileSize: 1.5 },
      { ...good, pickerMode: 'window' },
      { ...good, headers: 'x-auth: 1' },
      { ...good, credentials: 'cache' },
      { ...good, fileHandle: {} },
      { ...good, fileHandle: undefined, directoryHandle: {} },
    ])
    for (const task of bad) {
      await expectDownloadError(h.manager.start(task), 'ERR_INVALID_TASK')
    }
    assert.equal(h.pool.workers.length, 0)
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('rejects invalid run options before any side effect', async () => {
    // TC-160
    const h = createHarness()
    const file = newFile(h)
    for (const fields of [
      { chunkSize: 0 },
      { parallel: -1 },
      { maxRetries: 1.5 },
    ]) {
      const error = await expectDownloadError(
        h.manager.start(newTask(file, fields)),
        'ERR_INVALID_TASK',
      )
      assert.match(error.message, new RegExp(Object.keys(fields)[0]))
    }
    // 入口校验也先于 defaults 的非法值
    const broken = createHarness({ defaults: { parallel: 0 } })
    await expectDownloadError(
      broken.manager.start(newTask(newFile(broken))),
      'ERR_INVALID_TASK',
    )
    assert.equal(broken.pool.workers.length, 0)
    assert.deepEqual(h.timeline, [])
    assert.equal(h.pool.workers.length, 0)
  })

  test('rejects ERR_ALREADY_RUNNING for an id that is running', async () => {
    const h = createHarness()
    await h.manager.start(newTask(newFile(h)))
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_ALREADY_RUNNING',
    )
    assert.equal(startMessages(h).length, 1)
  })

  test('a starting task blocks a second start of the same id before any file is touched', async () => {
    // TC-152：不是看到占位文件之后的 ERR_FILE_EXISTS
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = 'hang'
    const task = directoryTask()
    const first = track(h.manager.start(task))
    await h.clock.flush()
    assert.equal(first.settled, false)
    await expectDownloadError(h.manager.start(task), 'ERR_ALREADY_RUNNING')
    assert.deepEqual(callsOf(dir), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['getFileHandle', ['demo.bin']],
      ['getFileHandle', ['demo.bin', { create: true }]],
    ])
    assert.equal(startMessages(h).length, 1)
  })
})

describe('start() · where the file comes from', () => {
  test('prefers the handle stored in the record, without looking at fileName or task.fileHandle', async () => {
    // TC-144：有记录
    const h = createHarness()
    const stored = newFile(h, { permission: 'prompt' })
    const ignored = newFile(h, { name: 'other.bin' })
    storeRecord(h, stored, { owned: false })
    const task = await h.manager.start(
      newTask(ignored, { fileName: 'not/used.bin' }),
    )
    assert.deepEqual(task, { ...TASK, fileName: 'not/used.bin' })
    const { task: sent } = startMessages(h)[0]
    assert.equal(sent.fileHandle, stored.handle)
    assert.equal(sent.owned, false)
    // 使用方的原始字段原样下发，文件名也由 Worker 忽略
    assert.equal(sent.fileName, 'not/used.bin')
    assert.deepEqual(callsOf(stored), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['requestPermission', [{ mode: 'readwrite' }]],
    ])
    assert.deepEqual(ignored.log(), [])
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('uses task.fileHandle directly and owns the file only while it does not exist', async () => {
    // TC-144：task.fileHandle
    const h = createHarness()
    const fresh = newFile(h)
    await h.manager.start(newTask(fresh))
    assert.equal(startMessages(h)[0].task.fileHandle, fresh.handle)
    assert.equal(startMessages(h)[0].task.owned, true)
    const existing = existingFile(h, { name: 'existing.bin', content: 'old' })
    await h.manager.start(
      newTask(existing, { id: 'task-2', fileName: 'existing.bin' }),
    )
    assert.equal(startMessages(h)[1].task.owned, false)
    assert.deepEqual(fresh.log(), ['getFile'])
    // task-2 还与 task-1 的句柄比较了一次
    assert.deepEqual(existing.log(), ['getFile', 'isSameEntry'])
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('directory mode asks showDirectoryPicker, then creates the file and owns it', async () => {
    // TC-144：目录模式；TC-147 ③
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask())
    assert.deepEqual(h.pickers.directoryCalls, [[{ mode: 'readwrite' }]])
    assert.equal(
      startMessages(h)[0].task.fileHandle,
      dir.file('demo.bin').handle,
    )
    assert.equal(startMessages(h)[0].task.owned, true)
    assert.deepEqual(dir.file('demo.bin').log(), [])
    // 先拿权限，再碰目录
    assert.deepEqual(callsOf(dir), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['getFileHandle', ['demo.bin']],
      ['getFileHandle', ['demo.bin', { create: true }]],
    ])
  })

  test('directory mode uses task.directoryHandle without any picker', async () => {
    // TC-148 ③
    const h = createHarness()
    const dir = newDirectory(h)
    await h.manager.start(directoryTask({ directoryHandle: dir.handle }))
    assert.equal(
      startMessages(h)[0].task.fileHandle,
      dir.file('demo.bin').handle,
    )
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
    // 自己拿着目录句柄时走目录模式，不看 pickerMode
    await h.manager.start(
      directoryTask({
        id: 'task-2',
        directoryHandle: dir.handle,
        pickerMode: 'save-file',
        fileName: 'second.bin',
      }),
    )
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('save-file mode asks showSaveFilePicker for the suggested name', async () => {
    // TC-144：另存为
    const h = createHarness()
    const file = newFile(h)
    h.pickers.file = file.handle
    await h.manager.start(saveFileTask())
    assert.deepEqual(h.pickers.fileCalls, [[{ suggestedName: 'demo.bin' }]])
    assert.equal(startMessages(h)[0].task.fileHandle, file.handle)
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(callsOf(file), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['getFile', []],
    ])
  })

  test('the pickerMode of the task overrides the one of the manager', async () => {
    // TC-148 ②
    const h = createHarness({ pickerMode: 'save-file' })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask({ pickerMode: 'directory' }))
    assert.equal(h.pickers.directoryCalls.length, 1)
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('a custom pickDirectory replaces the default picker', async () => {
    // TC-148 ①
    const dir = newDirectory(createHarness())
    /** @type {string[]} */
    const calls = []
    const h = createHarness({
      pickDirectory: () => {
        calls.push('pickDirectory')
        return Promise.resolve(dir.handle)
      },
    })
    await h.manager.start(directoryTask())
    assert.deepEqual(calls, ['pickDirectory'])
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.equal(
      startMessages(h)[0].task.fileHandle,
      dir.file('demo.bin').handle,
    )
  })

  test('a picker function that does not exist is ERR_NOT_SUPPORTED', async () => {
    const h = createHarness()
    // 只剩另存为，能力检查仍通过
    delete h.env.showDirectoryPicker
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_NOT_SUPPORTED',
    )
    h.env.showDirectoryPicker = h.pickers.showDirectoryPicker
    delete h.env.showSaveFilePicker
    await expectDownloadError(
      h.manager.start(saveFileTask()),
      'ERR_NOT_SUPPORTED',
    )
    assert.equal(startMessages(h).length, 0)
  })

  test('a custom picker that returns no handle is ERR_NOT_SUPPORTED', async () => {
    const h = createHarness({ pickDirectory: () => Promise.resolve(null) })
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_NOT_SUPPORTED',
    )
  })
})

describe('start() · a new file', () => {
  test('rejects an invalid fileName for a new task before any picker opens', async () => {
    // TC-145
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    for (const fileName of [undefined, '', 'a/b', 'a\\b', '.', '..']) {
      await expectDownloadError(
        h.manager.start(directoryTask({ fileName })),
        'ERR_INVALID_TASK',
      )
    }
    // 直接给句柄的新任务也要有文件名：记录里要存它
    await expectDownloadError(
      h.manager.start(newTask(newFile(h), { fileName: undefined })),
      'ERR_INVALID_TASK',
    )
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
    assert.deepEqual(dir.log(), [])
    assert.equal(startMessages(h).length, 0)
  })

  test('maps getFileHandle failures: TypeError to ERR_INVALID_TASK, NotAllowedError to ERR_PERMISSION_DENIED', async () => {
    // TC-146：两种情况下占位文件都没有被创建
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    dir.fail.getFileHandle = new TypeError('Name must not contain "/"')
    const invalid = await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_INVALID_TASK',
    )
    assert.ok(invalid.cause instanceof TypeError)
    delete dir.fail.getFileHandle
    dir.fail.getFileHandle = new DOMException(
      'Permission denied',
      'NotAllowedError',
    )
    const denied = await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_PERMISSION_DENIED',
    )
    assert.ok(denied.cause instanceof DOMException)
    assert.equal(dir.files.size, 0)
    const probes = callsOf(dir).filter(([method]) => method === 'getFileHandle')
    assert.deepEqual(probes, [
      ['getFileHandle', ['demo.bin']],
      ['getFileHandle', ['demo.bin']],
    ])
  })

  test('maps a failure of the creating getFileHandle the same way', async () => {
    // TC-146
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    dir.failWhen = (
      /** @type {string} */ _method,
      /** @type {any[]} */ args,
    ) =>
      args[1]?.create
        ? new DOMException(
            'Read-only file system',
            'NoModificationAllowedError',
          )
        : undefined
    const error = await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_PERMISSION_DENIED',
    )
    assert.ok(error.cause instanceof DOMException)
    assert.equal(startMessages(h).length, 0)
  })

  test('an existing file without overwrite is ERR_FILE_EXISTS and is left alone', async () => {
    // TC-147 ①
    const h = createHarness()
    const dir = newDirectory(h, {
      files: [{ name: 'demo.bin', content: 'old' }],
    })
    h.pickers.directory = dir.handle
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_FILE_EXISTS',
    )
    assert.equal(startMessages(h).length, 0)
    assert.deepEqual(dir.file('demo.bin').log(), [])
    assert.equal(new TextDecoder().decode(dir.file('demo.bin').content), 'old')
  })

  test('overwrite: true takes the existing file and does not own it', async () => {
    // TC-147 ②
    const h = createHarness()
    const dir = newDirectory(h, {
      files: [{ name: 'demo.bin', content: 'old' }],
    })
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask({ overwrite: true }))
    assert.equal(
      startMessages(h)[0].task.fileHandle,
      dir.file('demo.bin').handle,
    )
    assert.equal(startMessages(h)[0].task.owned, false)
    assert.deepEqual(callsOf(dir).slice(1), [['getFileHandle', ['demo.bin']]])
  })

  test('save-file mode takes whatever the user confirmed, whatever already exists', async () => {
    // TC-147 ④⑤⑥：同名由浏览器与用户确认，库不做 ERR_FILE_EXISTS 检查
    const h = createHarness()
    const existing = existingFile(h, { content: 'old' })
    h.pickers.file = existing.handle
    await h.manager.start(saveFileTask({ id: 'A' }))
    assert.equal(startMessages(h)[0].task.owned, false)
    h.worker().event('completed', { id: 'A', task: TASK })
    // 再次保存同名：放行
    await h.manager.start(saveFileTask({ id: 'B' }))
    assert.equal(startMessages(h)[1].task.owned, false)
    h.worker().event('completed', { id: 'B', task: TASK })
    const fresh = newFile(h)
    h.pickers.file = fresh.handle
    await h.manager.start(saveFileTask({ id: 'C' }))
    assert.equal(startMessages(h)[2].task.owned, true)
    assert.equal(h.pickers.fileCalls.length, 3)
  })
})

describe('start() · permissions', () => {
  test('a cached directory without permission rejects before any file is created', async () => {
    // TC-149：权限检查先于占位文件的创建，目录里没有多出任何东西
    const h = createHarness()
    const dir = newDirectory(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    await expectDownloadError(
      h.manager.start(directoryTask({ directoryHandle: dir.handle })),
      'ERR_PERMISSION_DENIED',
    )
    assert.deepEqual(dir.log(), ['queryPermission', 'requestPermission'])
    assert.equal(dir.files.size, 0)
    assert.equal(startMessages(h).length, 0)
  })

  test('queries and requests always with mode readwrite, on directories and on files', async () => {
    // TC-150：按规范 mode 缺省是 read，查到的是只读授权
    const h = createHarness()
    const dir = newDirectory(h, { permission: 'prompt' })
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask())
    const stored = newFile(h, { permission: 'prompt' })
    storeRecord(h, stored)
    await h.manager.start({ id: 'task-2', url: URL_ })
    const asked = [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['requestPermission', [{ mode: 'readwrite' }]],
    ]
    assert.deepEqual(callsOf(dir).slice(0, 2), asked)
    assert.deepEqual(callsOf(stored).slice(0, 2), asked)
    // 已经授予时只查，不申请
    const granted = newFile(h)
    storeRecord(h, granted)
    await h.manager.start({ id: 'task-3', url: URL_ })
    // task-3 与另外两个任务的句柄各比较了一次
    assert.deepEqual(granted.log(), [
      'queryPermission',
      'isSameEntry',
      'isSameEntry',
    ])
  })

  test('a closed picker is ERR_PICKER_ABORTED, a denied permission is ERR_PERMISSION_DENIED', async () => {
    // TC-151
    const h = createHarness()
    const task = directoryTask()
    h.pickers.directory = new DOMException(
      'The user aborted a request.',
      'AbortError',
    )
    const aborted = await expectDownloadError(
      h.manager.start(task),
      'ERR_PICKER_ABORTED',
    )
    assert.ok(aborted.cause instanceof DOMException)
    // 选择器的其它异常一律按权限处理，带 cause
    h.pickers.directory = new Error('The picker failed')
    const failed = await expectDownloadError(
      h.manager.start(task),
      'ERR_PERMISSION_DENIED',
    )
    assert.equal(/** @type {any} */ (failed.cause).message, 'The picker failed')

    const dir = newDirectory(h, {
      permission: 'prompt',
      requestOutcome: 'denied',
    })
    h.pickers.directory = dir.handle
    await expectDownloadError(h.manager.start(task), 'ERR_PERMISSION_DENIED')
    // 用户在权限框里选了「只读」：申请之后读写仍未授予
    dir.requestOutcome = 'prompt'
    await expectDownloadError(h.manager.start(task), 'ERR_PERMISSION_DENIED')
    // 申请本身抛错：不是之后才报 ERR_WRITE_FAILED
    dir.permission.readwrite = 'prompt'
    dir.fail.requestPermission = new DOMException('Denied', 'SecurityError')
    const thrown = await expectDownloadError(
      h.manager.start(task),
      'ERR_PERMISSION_DENIED',
    )
    assert.ok(thrown.cause instanceof DOMException)

    h.pickers.file = new DOMException(
      'The user aborted a request.',
      'AbortError',
    )
    await expectDownloadError(
      h.manager.start(saveFileTask()),
      'ERR_PICKER_ABORTED',
    )
  })

  test('a file handle without permission methods is used without a check', async () => {
    // 没有 queryPermission / requestPermission 的浏览器：无从检查，放行
    const h = createHarness()
    const bare = {
      kind: 'file',
      name: 'bare.bin',
      getFile: () => Promise.resolve(new File([], 'bare.bin')),
      isSameEntry: () => Promise.resolve(false),
    }
    // 直给的 task.fileHandle 本来就不查权限
    assert.deepEqual(await h.manager.start(newTask({ handle: bare })), TASK)
    // 记录里的句柄要查，但没有可查的方法：放行
    storeRecord(h, { handle: bare })
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id, { resumed: true })
    await h.manager.start({ id: 'task-2', url: URL_ })
    assert.equal(startMessages(h)[1].task.fileHandle, bare)
    const onlyQuery = {
      ...bare,
      queryPermission: () => Promise.resolve('prompt'),
    }
    storeRecord(h, { handle: onlyQuery })
    // 只能查、不能申请，而查到的不是授予：拒绝
    await expectDownloadError(
      h.manager.start({ id: 'task-3', url: URL_ }),
      'ERR_PERMISSION_DENIED',
    )
  })
})

describe('start() · the target file in use', () => {
  test('a file that another running task writes is ERR_FILE_IN_USE', async () => {
    // TC-153
    const h = createHarness()
    const shared = newFile(h)
    await h.manager.start(newTask(shared, { id: 'A' }))
    await expectDownloadError(
      h.manager.start(newTask(shared, { id: 'B' })),
      'ERR_FILE_IN_USE',
    )
    assert.equal(startMessages(h).length, 1)
    assert.equal(
      shared
        .log()
        .filter((/** @type {string} */ method) => method === 'isSameEntry')
        .length,
      1,
    )
    // 不是自己创建的文件，不删
    assert.equal(shared.log().includes('remove'), false)
  })

  test('ERR_FILE_IN_USE also covers a starting task and a directory entry', async () => {
    const h = createHarness()
    // 启动中的任务：应答还没到，句柄已经登记
    h.pool.script.start = 'hang'
    const shared = newFile(h)
    const a = track(h.manager.start(newTask(shared, { id: 'A' })))
    await h.clock.flush()
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id)
    await expectDownloadError(
      h.manager.start(newTask(shared, { id: 'B' })),
      'ERR_FILE_IN_USE',
    )

    // 目录里的同名条目：即使 overwrite 也拒绝
    const dir = newDirectory(h)
    await h.manager.start(
      directoryTask({ id: 'C', directoryHandle: dir.handle }),
    )
    await expectDownloadError(
      h.manager.start(
        directoryTask({
          id: 'D',
          directoryHandle: dir.handle,
          overwrite: true,
        }),
      ),
      'ERR_FILE_IN_USE',
    )
    // 自己再次启动不与自己比较
    assert.equal(a.settled, false)
  })
})

describe('start() · failures after the placeholder exists', () => {
  test('removes the placeholder it created when a later step fails', async () => {
    // TC-154 ①：刚创建的占位文件正是另一个启动中任务手里的句柄
    const h = createHarness()
    const stale = newFile(h)
    h.pool.script.start = 'hang'
    const a = track(h.manager.start(newTask(stale, { id: 'A' })))
    await h.clock.flush()
    const dir = newDirectory(h)
    dir.onCreate = () => stale
    await expectDownloadError(
      h.manager.start(directoryTask({ id: 'B', directoryHandle: dir.handle })),
      'ERR_FILE_IN_USE',
    )
    assert.deepEqual(stale.log(), ['getFile', 'isSameEntry', 'remove'])
    assert.equal(stale.exists, false)
    assert.equal(a.settled, false)
  })

  test('removes the placeholder when prepare answers with an error', async () => {
    // TC-154 ②
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_STORAGE')
    assert.equal(dir.file('demo.bin').exists, false)
    assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
    // 失败之后同一个 id 可以再启动
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_STORAGE')
    assert.equal(
      dir
        .file('demo.bin')
        .log()
        .filter((/** @type {string} */ m) => m === 'remove').length,
      2,
    )
  })

  test('removes the placeholder when the worker fails before answering', async () => {
    // TC-154 ③：Worker 加载失败
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.worker().onMessage = (/** @type {any} */ message) => {
      if (message.type === 'start') {
        h.worker().error(new Error('Failed to load module script'))
      }
    }
    const { of } = collect(h.manager)
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_WORKER')
    // 在途请求一律以 ERR_WORKER reject；原因在 workererror 里
    assert.equal(
      of('workererror')[0].error.message,
      'Failed to load module script',
    )
    assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
    assert.equal(h.worker().terminateCount, 1)
  })

  test('a live success reply of the wrong shape is ERR_PROTOCOL and cleans up', async () => {
    const h = createHarness()
    const { of } = collect(h.manager)
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = () => ({ nope: true })
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_PROTOCOL')
    assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
    assert.equal(of('started').length, 0)
  })

  test('a stray success reply after a failed start does not start the task', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE')
    }
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_STORAGE',
    )
    const requestId = startMessages(h)[0].requestId
    h.worker().reply(requestId, { ok: true, result: startedReply('task-1') })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    // 也没有留在运行集合里
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id)
    await h.manager.start(newTask(newFile(h)))
    assert.equal(startMessages(h).length, 2)
  })

  test('removes the placeholder when the worker answers ERR_ALREADY_RUNNING', async () => {
    // 另一个标签页正在跑这个任务
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = () => {
      throw new DownloadError('ERR_ALREADY_RUNNING')
    }
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_ALREADY_RUNNING',
    )
    assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
  })

  test('a failed start releases its claim on the target file', async () => {
    const h = createHarness()
    const shared = newFile(h)
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    await expectDownloadError(
      h.manager.start(newTask(shared, { id: 'A' })),
      'ERR_STORAGE',
    )
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id)
    // A 没有留在「运行中或启动中」的集合里：另一个任务可以用同一个文件
    await h.manager.start(newTask(shared, { id: 'B' }))
    assert.equal(startMessages(h).length, 2)
  })

  test('never removes a file it did not create', async () => {
    const h = createHarness()
    const existing = existingFile(h, { content: 'old' })
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    await expectDownloadError(h.manager.start(newTask(existing)), 'ERR_STORAGE')
    assert.deepEqual(existing.log(), ['getFile'])
    assert.equal(new TextDecoder().decode(existing.content), 'old')
  })
})

describe('start() and destroy()', () => {
  test('a start() waiting for its reply rejects ERR_DESTROYED and removes the placeholder', async () => {
    // TC-170：启动中的 start()
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = 'hang'
    const pending = track(h.manager.start(directoryTask()))
    await h.clock.flush()
    assert.equal(dir.file('demo.bin').exists, true)
    h.manager.destroy()
    await h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
    assert.equal(h.clock.timerCount, 0)
  })

  test('a start() waiting for a permission prompt rejects ERR_DESTROYED without touching the directory', async () => {
    const h = createHarness()
    const dir = newDirectory(h, { permission: 'prompt' })
    h.pickers.directory = dir.handle
    const prompt = dir.hold('requestPermission')
    const pending = track(h.manager.start(directoryTask()))
    await prompt.entered
    h.manager.destroy()
    prompt.release()
    await h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assert.deepEqual(dir.log(), ['queryPermission', 'requestPermission'])
    assert.equal(startMessages(h).length, 0)
  })

  test('a start() waiting for a picker rejects ERR_DESTROYED without touching the directory', async () => {
    const h = createHarness()
    const dir = newDirectory(h)
    /** @type {(handle: any) => void} */
    let choose = () => {}
    h.pickers.directory = new Promise((resolve) => {
      choose = resolve
    })
    const pending = track(h.manager.start(directoryTask()))
    await h.clock.flush()
    h.manager.destroy()
    choose(dir.handle)
    await h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assert.deepEqual(dir.log(), [])

    // 另存为的选择器也一样：拿到句柄之后不再查权限、不申请
    const late = createHarness()
    const file = newFile(late)
    /** @type {(handle: any) => void} */
    let pick = () => {}
    late.pickers.file = new Promise((resolve) => {
      pick = resolve
    })
    const saving = track(late.manager.start(saveFileTask()))
    await late.clock.flush()
    late.manager.destroy()
    pick(file.handle)
    await late.clock.flush()
    assertRejected(saving, 'ERR_DESTROYED')
    assert.deepEqual(file.log(), [])
  })

  test('a start() waiting for its record rejects ERR_DESTROYED before any picker', async () => {
    const h = createHarness()
    h.pool.script.get = 'hang'
    const pending = track(h.manager.start(directoryTask()))
    await h.clock.flush()
    h.manager.destroy()
    await h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assert.deepEqual(h.pickers.directoryCalls, [])
  })
})

describe('late start replies', () => {
  /** 让一次 `start()` 超时：占位文件已创建、占位文件保留，返回那次 `start` 的结局 */
  async function timeOut(/** @type {Harness} */ h) {
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    h.pool.script.start = 'hang'
    const pending = track(h.manager.start(directoryTask()))
    for (let steps = 0; !pending.settled && steps < 20; steps++) {
      await h.clock.advance(100)
    }
    assert.equal(pending.settled, true)
    assert.ok(pending.reason instanceof DownloadError)
    assert.equal(pending.reason.code, 'ERR_TIMEOUT')
    return {
      dir,
      placeholder: /** @type {any} */ (dir.file('demo.bin')),
      error: pending.reason,
    }
  }

  test('keeps the placeholder when the start reply times out', async () => {
    // TC-155
    const h = createHarness()
    const { placeholder, error } = await timeOut(h)
    assert.equal(error.code, 'ERR_TIMEOUT')
    assert.deepEqual(placeholder.log(), [])
    assert.equal(placeholder.exists, true)
  })

  test('a late success reply still lets the task start', async () => {
    // TC-157；T10 并入：迟到的 start 应答仍加入运行集合并发 started
    const h = createHarness()
    const { seen } = collect(h.manager)
    const { dir } = await timeOut(h)
    seen.length = 0
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: true,
      result: startedReply('task-1', { resumed: true }),
    })
    assert.deepEqual(seen, [
      [
        'started',
        {
          id: 'task-1',
          task: { ...TASK, id: 'task-1' },
          resumed: true,
          reset: false,
        },
      ],
    ])
    assert.equal(dir.file('demo.bin').log().includes('remove'), false)
    // 任务在运行集合里
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_ALREADY_RUNNING',
    )
    assert.equal(startMessages(h).length, 1)
    // 目标文件也重新被它占着：另一个任务即使 overwrite 也不能用
    await expectDownloadError(
      h.manager.start(directoryTask({ id: 'B', overwrite: true })),
      'ERR_FILE_IN_USE',
    )
    // 同一条应答再来一次：上下文已处理过，没有动作
    seen.length = 0
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: true,
      result: startedReply('task-1'),
    })
    assert.deepEqual(seen, [])
  })

  test('a late error reply removes the placeholder and reports one workererror', async () => {
    // TC-156
    const h = createHarness()
    const { seen } = collect(h.manager)
    const { placeholder } = await timeOut(h)
    seen.length = 0
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE', 'quota exceeded'),
    })
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE', 'quota exceeded'),
    })
    assert.deepEqual(placeholder.log(), ['remove'])
    assert.deepEqual(
      seen.map(([name, payload]) => [
        name,
        payload.error.code,
        payload.error.message,
      ]),
      [['workererror', 'ERR_STORAGE', 'quota exceeded']],
    )
    // 任务没有进入运行集合：同一个 id 可以再启动
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id)
    await h.manager.start(directoryTask())
    assert.equal(startMessages(h).length, 2)
  })

  test('a late success reply of the wrong shape is reported as ERR_PROTOCOL and cleaned up', async () => {
    const h = createHarness()
    const { of } = collect(h.manager)
    const { placeholder } = await timeOut(h)
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: true,
      result: { nope: true },
    })
    assert.deepEqual(placeholder.log(), ['remove'])
    assert.equal(of('workererror')[0].error.code, 'ERR_PROTOCOL')
    assert.equal(of('started').length, 0)
  })

  test('a late reply after a crash does nothing', async () => {
    // TC-158；T10 并入：崩溃时不 remove()
    const h = createHarness()
    const { seen } = collect(h.manager)
    const { placeholder } = await timeOut(h)
    const first = h.worker()
    first.crash(new Error('boom'))
    seen.length = 0
    // 已终止的实例迟到的事件一律丢弃：没有 remove()、没有事件
    first.reply(startMessages(h)[0].requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE'),
    })
    first.reply(startMessages(h)[0].requestId, {
      ok: true,
      result: startedReply('task-1'),
    })
    // 重建之后同一条迟到应答到达新实例：上下文已被 handleCrash 清空，同样没有动作
    h.pool.script.list = () => []
    await h.manager.listTasks()
    const requestId = startMessages(h)[0].requestId
    h.worker().reply(requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE'),
    })
    h.worker().reply(requestId, { ok: true, result: startedReply('task-1') })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.deepEqual(placeholder.log(), [])
    assert.equal(placeholder.exists, true)
  })

  test('a late reply after destroy() does nothing', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    const { placeholder } = await timeOut(h)
    h.manager.destroy()
    const requestId = startMessages(h)[0].requestId
    h.worker().reply(requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE'),
    })
    h.worker().reply(requestId, { ok: true, result: startedReply('task-1') })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    assert.deepEqual(placeholder.log(), [])
  })
})

describe('the start message', () => {
  test("is { task, defaults } with the caller's original run options, from start() and from resume()", async () => {
    // TC-159
    const h = createHarness({ defaults: { chunkSize: 10, parallel: 2 } })
    const file = newFile(h)
    await h.manager.start(newTask(file, { chunkSize: 10, maxRetries: 0 }))
    const first = startMessages(h)[0]
    assert.equal(first.type, 'start')
    assert.deepEqual(Object.keys(first).sort(), [
      'defaults',
      'requestId',
      'task',
      'type',
    ])
    assert.deepEqual(first.task, {
      id: 'task-1',
      url: URL_,
      fileName: 'demo.bin',
      fileHandle: file.handle,
      chunkSize: 10,
      maxRetries: 0,
      owned: true,
      // 新任务的写入方式由 manager 定下后随消息下发（这套装置选的是缓冲写盘）
      writeMode: 'buffered',
    })
    // 未传的运行参数没有键
    for (const key of [
      'parallel',
      'retryDelayMs',
      'idleTimeoutMs',
      'mergeThresholdBytes',
      'maxStallMs',
    ]) {
      assert.equal(key in first.task, false)
    }
    assert.deepEqual(first.defaults, { chunkSize: 10, parallel: 2 })
    assert.equal(first.defaults, h.manager.defaults)

    h.worker().event('completed', { id: 'task-1', task: TASK })
    storeRecord(h, file, { owned: false })
    await h.manager.resume('task-1', {
      url: `${URL_}?again`,
      headers: { authorization: 'Bearer x' },
      credentials: 'include',
      fileSize: 3,
    })
    const second = startMessages(h)[1]
    assert.deepEqual(second.task, {
      id: 'task-1',
      url: `${URL_}?again`,
      headers: { authorization: 'Bearer x' },
      credentials: 'include',
      fileSize: 3,
      fileHandle: file.handle,
      owned: false,
    })
    assert.equal('chunkSize' in second.task, false)
    assert.deepEqual(second.defaults, first.defaults)
  })

  test('resolves with the snapshot of the reply and emits started with the flags of the reply', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id, { resumed: true, reset: true })
    const task = await h.manager.start(newTask(newFile(h)))
    assert.deepEqual(task, TASK)
    assert.deepEqual(seen, [
      ['started', { id: 'task-1', task: TASK, resumed: true, reset: true }],
    ])
  })
})

describe('resume()', () => {
  test('resume without a url is ERR_INVALID_TASK, before anything else', async () => {
    // TC-161 ①
    const h = createHarness()
    for (const opts of [undefined, {}, { url: '' }, { url: 7 }]) {
      await expectDownloadError(
        h.manager.resume('task-1', /** @type {any} */ (opts)),
        'ERR_INVALID_TASK',
      )
    }
    assert.equal(h.pool.workers.length, 0)
    assert.deepEqual(h.pickers.directoryCalls, [])
  })

  test('resume without a record is ERR_TASK_NOT_FOUND, after reading the record and before any picker', async () => {
    // TC-161 ②
    const h = createHarness()
    await expectDownloadError(
      h.manager.resume('missing', { url: URL_ }),
      'ERR_TASK_NOT_FOUND',
    )
    assert.equal(h.worker().sentOf('get')[0].id, 'missing')
    assert.equal(startMessages(h).length, 0)
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
  })

  test('resume of a record whose permission lapsed asks for it, then sends start with the stored handle', async () => {
    // TC-161 ③
    const h = createHarness()
    const stored = newFile(h, {
      content: 'half',
      permission: { readwrite: 'prompt' },
    })
    storeRecord(h, stored, { owned: true })
    h.pool.script.start = (/** @type {any} */ message) =>
      startedReply(message.task.id, { resumed: true })
    const { seen } = collect(h.manager)
    await h.manager.resume('task-1', { url: URL_, fileSize: null })
    assert.deepEqual(callsOf(stored), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['requestPermission', [{ mode: 'readwrite' }]],
    ])
    // 传 null 的 fileSize 表示仍未知：不下发这个键
    assert.deepEqual(startMessages(h)[0].task, {
      id: 'task-1',
      url: URL_,
      fileHandle: stored.handle,
      owned: true,
    })
    assert.equal(seen[0][1].resumed, true)
  })

  test('resume whose permission is refused rejects ERR_PERMISSION_DENIED without sending start', async () => {
    const h = createHarness()
    const stored = newFile(h, {
      content: 'half',
      permission: 'prompt',
      requestOutcome: 'denied',
    })
    storeRecord(h, stored)
    await expectDownloadError(
      h.manager.resume('task-1', { url: URL_ }),
      'ERR_PERMISSION_DENIED',
    )
    assert.equal(startMessages(h).length, 0)
    // 记录保留，之后权限恢复可以再续传
    stored.requestOutcome = 'granted'
    await h.manager.resume('task-1', { url: URL_ })
    assert.equal(startMessages(h).length, 1)
  })

  test('a record reply without a file handle is ERR_PROTOCOL', async () => {
    const h = createHarness()
    h.pool.script.get = () => ({ task: { ...TASK, owned: true }, chunks: [] })
    await expectDownloadError(
      h.manager.resume('task-1', { url: URL_ }),
      'ERR_PROTOCOL',
    )
    assert.equal(startMessages(h).length, 0)
  })

  test('resume reports ERR_ALREADY_RUNNING while the task runs', async () => {
    const h = createHarness()
    const stored = newFile(h, { content: 'half' })
    storeRecord(h, stored)
    await h.manager.resume('task-1', { url: URL_ })
    await expectDownloadError(
      h.manager.resume('task-1', { url: URL_ }),
      'ERR_ALREADY_RUNNING',
    )
  })
})

describe('tasks through the manager', () => {
  // T10 的验收点里并入 T11 的几处：驱动一次完整任务、started 先于第一个 progress、终态事件移出运行集合、
  // 运行中任务收到 paused(ERR_WORKER)、运行中任务收到 paused(reason: 'user')、崩溃时不 remove()

  test('drives tasks through all seven events, with started before the first progress', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    // 应答之后 Worker 紧接着发事件。每条消息各占一个微任务，与真实 Worker 的「每条 postMessage 一个任务」等价
    h.pool.script.start = (/** @type {any} */ message) => {
      const id = message.task.id
      const task = { ...TASK, id, fileName: `${id}.bin` }
      queueMicrotask(() => {
        const later = { ...task, mergedSize: 5, loaded: 50 }
        if (id === 'A') {
          h.worker().event('progress', { id, task: later })
          h.worker().event('completed', { id, task: later })
        } else if (id === 'B') {
          h.worker().event('progress', { id, task: later })
          h.worker().event('paused', { id, task: later, reason: 'user' })
        } else if (id === 'C') {
          h.worker().event('cancelled', { id, fileRemoved: true })
        } else {
          h.worker().event('error', {
            id,
            task,
            error: {
              code: 'ERR_SIZE_UNKNOWN',
              message: 'The file size could not be determined',
            },
          })
        }
      })
      return { task, resumed: id === 'B', reset: id === 'C' }
    }
    for (const id of ['A', 'B', 'C', 'D']) {
      await h.manager.start(
        newTask(newFile(h, { name: `${id}.bin` }), {
          id,
          fileName: `${id}.bin`,
        }),
      )
    }
    await h.clock.flush()
    h.worker().crash(new Error('the worker state machine is out of control'))
    assert.deepEqual(
      seen.map(([name, payload]) => [
        name,
        payload.id ?? null,
        payload.reason ?? null,
      ]),
      [
        ['started', 'A', null],
        ['progress', 'A', null],
        ['completed', 'A', null],
        ['started', 'B', null],
        ['progress', 'B', null],
        ['paused', 'B', 'user'],
        ['started', 'C', null],
        ['cancelled', 'C', null],
        ['started', 'D', null],
        ['error', 'D', null],
        ['workererror', null, null],
      ],
    )
    assert.deepEqual(seen[1], [
      'progress',
      {
        id: 'A',
        task: {
          ...TASK,
          id: 'A',
          fileName: 'A.bin',
          mergedSize: 5,
          loaded: 50,
        },
      },
    ])
    assert.deepEqual(seen[5], [
      'paused',
      {
        id: 'B',
        task: {
          ...TASK,
          id: 'B',
          fileName: 'B.bin',
          mergedSize: 5,
          loaded: 50,
        },
        reason: 'user',
      },
    ])
    assert.deepEqual(seen[7], ['cancelled', { id: 'C', fileRemoved: true }])
    assert.equal(seen[9][1].error.code, 'ERR_SIZE_UNKNOWN')
    assert.deepEqual(seen[9][1].task, seen[8][1].task)
    assert.ok(seen[10][1].error instanceof DownloadError)
    // started 带着应答里的两个来源标记
    assert.deepEqual(
      seen
        .filter(([name]) => name === 'started')
        .map(([, payload]) => [payload.id, payload.resumed, payload.reset]),
      [
        ['A', false, false],
        ['B', true, false],
        ['C', false, true],
        ['D', false, false],
      ],
    )
  })

  test('emits started even when the next worker message arrives in the same turn as the reply', async () => {
    // 不依赖消息的调度：应答到达的那一刻任务就进入运行
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.start = (/** @type {any} */ message) => {
      const worker = h.worker()
      worker.reply(message.requestId, {
        ok: true,
        result: startedReply('task-1'),
      })
      worker.event('progress', { id: 'task-1', task: TASK })
      return 'hang'
    }
    await h.manager.start(newTask(newFile(h)))
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.id]),
      [
        ['started', 'task-1'],
        ['progress', 'task-1'],
      ],
    )
  })

  test('a terminal event takes the task out of the running set', async () => {
    /** @type {[string, Record<string, any>][]} */
    const terminals = [
      ['completed', { task: TASK }],
      ['paused', { task: TASK, reason: 'user' }],
      ['cancelled', { fileRemoved: true }],
      ['error', { error: { code: 'ERR_INCOMPLETE', message: '' } }],
    ]
    for (const [type, fields] of terminals) {
      const event = { id: 'task-1', ...fields }
      // 运行集合里已经没有它：之后崩溃也不会再为它发 paused
      const crashed = createHarness()
      const { seen } = collect(crashed.manager)
      await crashed.manager.start(newTask(newFile(crashed)))
      crashed.worker().event(/** @type {string} */ (type), event)
      seen.length = 0
      crashed.worker().crash(new Error('boom'))
      assert.deepEqual(
        seen.map(([name]) => name),
        ['workererror'],
        `${type} should free the id`,
      )
      // 同一个 id 可以再启动，目标文件也随之释放
      const restarted = createHarness()
      const shared = newFile(restarted)
      await restarted.manager.start(newTask(shared))
      await expectDownloadError(
        restarted.manager.start(newTask(shared)),
        'ERR_ALREADY_RUNNING',
      )
      restarted.worker().event(/** @type {string} */ (type), event)
      await restarted.manager.start(newTask(shared, { id: 'task-2' }))
      restarted.worker().event(/** @type {string} */ (type), {
        id: 'task-2',
        ...fields,
      })
      await restarted.manager.start(newTask(shared))
      assert.equal(
        startMessages(restarted).length,
        3,
        `${type} should free the id`,
      )
    }
  })

  test('a crash pauses every running task once, with ERR_WORKER and the latest snapshot', async () => {
    // T10 并入：运行中任务收到 paused(ERR_WORKER)；每个运行中任务只有一个 paused
    const h = createHarness()
    const { seen } = collect(h.manager)
    await h.manager.start(
      newTask(newFile(h, { name: 'A.bin' }), { id: 'A', fileName: 'A.bin' }),
    )
    await h.manager.start(
      newTask(newFile(h, { name: 'B.bin' }), { id: 'B', fileName: 'B.bin' }),
    )
    const latest = {
      ...TASK,
      id: 'A',
      fileName: 'A.bin',
      mergedSize: 40,
      loaded: 40,
    }
    h.worker().event('progress', { id: 'A', task: latest })
    seen.length = 0
    h.worker().crash(new Error('boom'))
    // 同一实例随后而来的通知与事件不再重复处理
    h.worker().error(new Error('again'))
    h.worker().crash(new Error('again'))
    assert.deepEqual(
      seen.map(([name, payload]) => [
        name,
        payload.id,
        payload.task,
        payload.reason,
        payload.error?.code,
      ]),
      [
        ['workererror', undefined, undefined, undefined, 'ERR_WORKER'],
        ['paused', 'A', latest, 'error', 'ERR_WORKER'],
        [
          'paused',
          'B',
          { ...TASK, id: 'B', fileName: 'B.bin' },
          'error',
          'ERR_WORKER',
        ],
      ],
    )
    assert.ok(seen[1][1].error instanceof DownloadError)
    // 运行集合已清空：同一个 id 可以重新启动，由重建的 Worker 接住
    await h.manager.start(
      newTask(newFile(h, { name: 'A.bin' }), { id: 'A', fileName: 'A.bin' }),
    )
    assert.equal(h.pool.workers.length, 2)
  })

  test('a crash leaves the placeholder of a running task alone', async () => {
    // 占位文件不在这里删：记录还在，之后 cancel() 按 owned 处理
    const h = createHarness()
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask())
    h.worker().crash(new Error('boom'))
    assert.equal(dir.file('demo.bin').exists, true)
    assert.deepEqual(dir.file('demo.bin').log(), [])
  })

  test('destroy() pauses running tasks as user, once each, and clears the running set', async () => {
    // T10 并入：运行中任务收到 paused(reason: 'user')；TC-170
    const h = createHarness()
    const { seen } = collect(h.manager)
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask({ id: 'A', fileName: 'a.bin' }))
    await h.manager.start(directoryTask({ id: 'B', fileName: 'b.bin' }))
    const latest = {
      ...TASK,
      id: 'A',
      fileName: 'a.bin',
      mergedSize: 40,
      loaded: 40,
    }
    h.worker().event('progress', { id: 'A', task: latest })
    seen.length = 0
    h.manager.destroy()
    h.manager.destroy()
    assert.deepEqual(
      seen.map(([name, payload]) => [
        name,
        payload.id,
        payload.task,
        payload.reason,
        'error' in payload,
      ]),
      [
        ['paused', 'A', latest, 'user', false],
        ['paused', 'B', { ...TASK, id: 'B', fileName: 'b.bin' }, 'user', false],
      ],
    )
    // 记录保留：没有向 Worker 发任何清理命令，文件也都在
    assert.deepEqual(h.worker().sentOf('cancel'), [])
    assert.equal(dir.file('a.bin').exists, true)
    assert.equal(dir.file('b.bin').exists, true)
  })
})

/* ------------------------------ T12：pause 与 cancel ------------------------------ */

/** 让一个任务进入运行集合：`get` 报告没有记录，`start` 立即应答 */
async function running(
  /** @type {Harness} */ h,
  /** @type {Record<string, any>} */ fields = {},
) {
  await h.manager.start(newTask(newFile(h), fields))
}

describe('pause()', () => {
  test('sends pause with the id and resolves with the snapshot, or null without a record', async () => {
    // TC-163 ④：未运行的任务直接给当前快照，没有记录给 null
    const h = createHarness()
    const snapshot = { ...TASK, mergedSize: 5, loaded: 5 }
    // Worker 的 pause 应答本来不带句柄；带了也一律剥离
    h.pool.script.pause = () => ({
      task: { ...snapshot, fileHandle: {}, owned: true },
    })
    assert.deepEqual(await h.manager.pause('task-1'), snapshot)
    h.pool.script.pause = () => ({ task: null })
    assert.equal(await h.manager.pause('missing'), null)
    assert.deepEqual(
      h
        .worker()
        .sent.map((message) => [message.type, message.requestId, message.id]),
      [
        ['pause', 1, 'task-1'],
        ['pause', 2, 'missing'],
      ],
    )
  })

  test('resolves only when the reply arrives, after the terminal event of the run', async () => {
    // 应答时机；TC-163 ③：等到 paused 结束 → 当前快照
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    h.pool.script.pause = 'hang'
    const pausing = h.manager.pause('task-1')
    const outcome = track(pausing)
    await h.clock.flush()
    assert.equal(outcome.settled, false, 'pause() waits for the worker')
    const snapshot = { ...TASK, mergedSize: 5, loaded: 5 }
    /** paused 到达时 pause() 是否已经 resolve */
    let settledWhenPaused = true
    h.manager.on('paused', () => {
      settledWhenPaused = outcome.settled
    })
    const [{ requestId }] = h.worker().sentOf('pause')
    // Worker 先发终态事件，再应答
    h.worker().event('paused', { id: 'task-1', task: snapshot, reason: 'user' })
    h.worker().reply(requestId, { ok: true, result: { task: snapshot } })
    assert.deepEqual(await pausing, snapshot)
    assert.equal(settledWhenPaused, false)
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.id]),
      [
        ['started', 'task-1'],
        ['paused', 'task-1'],
      ],
    )
  })

  test('resolves with the final snapshot when the run completes first; completed is emitted once', async () => {
    // TC-163 ①
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    const final = { ...TASK, fileSize: 4096, mergedSize: 4096, loaded: 4096 }
    h.pool.script.pause = (/** @type {any} */ message) => {
      h.worker().event('completed', { id: message.id, task: final })
      return { task: final, outcome: 'completed' }
    }
    assert.deepEqual(await h.manager.pause('task-1'), final)
    assert.equal(final.loaded, final.fileSize)
    // completed 是这次运行唯一的终态事件：应答里的 outcome 不会再引出第二个
    assert.deepEqual(
      seen.map(([name]) => name),
      ['started', 'completed'],
    )
  })

  test('resolves null when the run is cancelled first', async () => {
    // TC-163 ②
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    h.pool.script.pause = (/** @type {any} */ message) => {
      h.worker().event('cancelled', { id: message.id, fileRemoved: true })
      return { task: null }
    }
    assert.equal(await h.manager.pause('task-1'), null)
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.id]),
      [
        ['started', 'task-1'],
        ['cancelled', 'task-1'],
      ],
    )
  })

  test('lets a started listener pause the task it is told about', async () => {
    // 发 started 之前先移出启动中集合：监听里对它调 pause() 不会被当成启动中
    const h = createHarness()
    const snapshot = { ...TASK, mergedSize: 1, loaded: 1 }
    h.pool.script.pause = () => ({ task: snapshot })
    /** @type {{ settled: boolean, value?: any, reason?: unknown }} */
    let outcome = { settled: false }
    h.manager.on('started', (payload) => {
      outcome = track(h.manager.pause(payload.id))
    })
    await running(h)
    // pause 的应答在 start 的应答之后一个微任务
    await h.clock.flush()
    assert.equal(outcome.settled, true)
    assert.equal(outcome.reason, undefined)
    assert.deepEqual(outcome.value, snapshot)
    assert.equal(h.worker().sentOf('pause').length, 1)
  })

  test("rejects with the worker's ERR_ALREADY_RUNNING as is", async () => {
    // TC-166 ①：任务正在另一个标签页里运行
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    seen.length = 0
    h.pool.script.pause = () => {
      throw new DownloadError(
        'ERR_ALREADY_RUNNING',
        'Task task-1 is already running in another tab',
      )
    }
    const error = await expectDownloadError(
      h.manager.pause('task-1'),
      'ERR_ALREADY_RUNNING',
    )
    assert.equal(error.message, 'Task task-1 is already running in another tab')
    assert.deepEqual(seen, [])
    // pause() 不动运行集合：本管理器仍认为它在运行，同一个 id 的 start() 照旧被挡住
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_ALREADY_RUNNING',
    )
  })

  test('rejects ERR_TIMEOUT when the worker never answers, and drops the late reply', async () => {
    // TC-167 ①
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    seen.length = 0
    h.pool.script.pause = 'hang'
    await driveToError(
      h.clock,
      h.manager.pause('task-1'),
      'ERR_TIMEOUT',
      100,
      20,
    )
    assert.equal(h.clock.now(), TIMEOUT)
    // 迟到的应答以事件为准：丢弃，不改任何状态、不发任何事件
    const [{ requestId }] = h.worker().sentOf('pause')
    h.worker().reply(requestId, { ok: true, result: { task: TASK } })
    h.worker().reply(requestId, {
      ok: false,
      error: { code: 'ERR_ALREADY_RUNNING', message: '' },
    })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    // 超时不移出运行集合：任务仍在里面，同一个 id 的 start() 被挡住；终态事件到达才移出
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_ALREADY_RUNNING',
    )
    h.worker().event('paused', { id: 'task-1', task: TASK, reason: 'user' })
    await running(h)
    assert.equal(startMessages(h).length, 2)
  })

  test('rejects ERR_PROTOCOL when the reply does not have the agreed shape', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    for (const result of [
      {},
      { task: 5 },
      { task: TASK, outcome: 'cancelled' },
    ]) {
      h.pool.script.pause = () => result
      await expectDownloadError(h.manager.pause('task-1'), 'ERR_PROTOCOL')
    }
    assert.deepEqual(seen, [])
  })

  test('rejects ERR_DESTROYED after destroy(), without touching the worker', async () => {
    const h = createHarness()
    h.manager.destroy()
    await expectDownloadError(h.manager.pause('task-1'), 'ERR_DESTROYED')
    await expectDownloadError(h.manager.cancel('task-1'), 'ERR_DESTROYED')
    assert.equal(h.pool.workers.length, 0)
  })
})

describe('cancel()', () => {
  test("sends removeFile = the record's owned unless told otherwise", async () => {
    // TC-164 ①
    const h = createHarness()
    h.pool.script.cancel = (/** @type {any} */ message) => ({
      fileRemoved: message.removeFile,
    })
    /** @type {any[]} */
    const files = []
    for (const owned of [true, false]) {
      const file = newFile(h)
      files.push(file)
      storeRecord(h, file, { owned })
      assert.deepEqual(await h.manager.cancel('task-1'), {
        fileRemoved: owned,
      })
    }
    // 没有记录：缺省不删；使用方明确要删时照样照办，没有记录也就不涉及权限
    h.pool.script.get = () => ({ task: null, chunks: [] })
    assert.deepEqual(await h.manager.cancel('missing'), { fileRemoved: false })
    assert.deepEqual(await h.manager.cancel('missing', { removeFile: true }), {
      fileRemoved: true,
    })
    assert.deepEqual(
      h
        .worker()
        .sentOf('cancel')
        .map((message) => [message.id, message.removeFile]),
      [
        ['task-1', true],
        ['task-1', false],
        ['missing', false],
        ['missing', true],
      ],
    )
    // 删文件是 Worker 的事：主线程只确认权限，不碰文件。权限已授予时连申请都不发
    assert.deepEqual(
      files.map((file) => file.log()),
      [['queryPermission'], []],
    )
  })

  test('degrades to fileRemoved: false, without rejecting, when the permission is refused', async () => {
    // TC-164 ②
    const h = createHarness()
    h.pool.script.cancel = (/** @type {any} */ message) => ({
      fileRemoved: message.removeFile,
    })
    // 用户在权限框里拒绝
    const refused = newFile(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    storeRecord(h, refused, { owned: true })
    assert.deepEqual(await h.manager.cancel('task-1'), { fileRemoved: false })
    // 没有用户手势：requestPermission() 直接抛错
    const gestureless = newFile(h, { permission: { readwrite: 'prompt' } })
    storeRecord(h, gestureless, { owned: true })
    gestureless.fail.requestPermission = new DOMException(
      'Permission request blocked: no user activation',
      'NotAllowedError',
    )
    assert.deepEqual(await h.manager.cancel('task-1'), { fileRemoved: false })
    for (const file of [refused, gestureless]) {
      assert.deepEqual(callsOf(file), [
        ['queryPermission', [{ mode: 'readwrite' }]],
        ['requestPermission', [{ mode: 'readwrite' }]],
      ])
    }
    assert.deepEqual(
      h
        .worker()
        .sentOf('cancel')
        .map((message) => message.removeFile),
      [false, false],
    )
  })

  test('passes removeFile through, and leaves the file alone when told not to remove it', async () => {
    // TC-164 ③
    const h = createHarness()
    h.pool.script.cancel = (/** @type {any} */ message) => ({
      fileRemoved: message.removeFile,
    })
    const kept = newFile(h, { permission: { readwrite: 'prompt' } })
    storeRecord(h, kept, { owned: true })
    assert.deepEqual(await h.manager.cancel('task-1', { removeFile: false }), {
      fileRemoved: false,
    })
    // 不删文件的取消不需要权限：没有查询，更没有申请；文件不被碰
    assert.deepEqual(kept.log(), [])
    // 使用方明确要删：记录的 owned 为假也删
    const foreign = existingFile(h)
    storeRecord(h, foreign, { owned: false })
    await h.manager.cancel('task-1', { removeFile: true })
    assert.deepEqual(foreign.log(), ['queryPermission'])
    // 每次 cancel 之前先有一条读记录的 get
    assert.deepEqual(h.worker().sentOf('cancel'), [
      { type: 'cancel', requestId: 2, id: 'task-1', removeFile: false },
      { type: 'cancel', requestId: 4, id: 'task-1', removeFile: true },
    ])
  })

  test('passes the reply through, outcome included', async () => {
    // TC-164 ④：outcome 只在运行以 completed 结束时出现
    const h = createHarness()
    h.pool.script.cancel = () => ({ fileRemoved: false, outcome: 'completed' })
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: false,
      outcome: 'completed',
    })
    h.pool.script.cancel = () => ({ fileRemoved: true })
    const result = await h.manager.cancel('task-1')
    assert.deepEqual(result, { fileRemoved: true })
    assert.equal('outcome' in result, false)
  })

  test('resolves only once the worker has cleaned up; cancelled arrives first', async () => {
    // 应答时机：清理完成（应答到达）才 resolve，事件先于它
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    h.pool.script.cancel = 'hang'
    const cancelling = h.manager.cancel('task-1')
    const outcome = track(cancelling)
    await h.clock.flush()
    assert.equal(outcome.settled, false, 'cancel() waits for the worker')
    /** cancelled 到达时 cancel() 是否已经 resolve */
    let settledWhenCancelled = true
    h.manager.on('cancelled', () => {
      settledWhenCancelled = outcome.settled
    })
    const [{ requestId }] = h.worker().sentOf('cancel')
    h.worker().event('cancelled', { id: 'task-1', fileRemoved: true })
    h.worker().reply(requestId, { ok: true, result: { fileRemoved: true } })
    assert.deepEqual(await cancelling, { fileRemoved: true })
    assert.equal(settledWhenCancelled, false)
    assert.deepEqual(
      seen.map(([name, payload]) => [name, payload.id, payload.fileRemoved]),
      [
        ['started', 'task-1', undefined],
        ['cancelled', 'task-1', true],
      ],
    )
  })

  test('reject ERR_ALREADY_RUNNING for a task that is still starting, without asking the worker', async () => {
    // TC-165：pause() 与 cancel()
    const h = createHarness()
    const { seen } = collect(h.manager)
    h.pool.script.start = 'hang'
    const starting = h.manager.start(newTask(newFile(h)))
    track(starting)
    await h.clock.flush()
    // 不靠 await：这两个请求若被转发给 Worker，脚本不会应答，那样要等到测试超时才发现
    const pausing = track(h.manager.pause('task-1'))
    const cancelling = track(h.manager.cancel('task-1'))
    await h.clock.flush()
    assertRejected(pausing, 'ERR_ALREADY_RUNNING')
    assertRejected(cancelling, 'ERR_ALREADY_RUNNING')
    // cancel() 没有为了读记录而先发 get
    assert.deepEqual(
      h.worker().sent.map((message) => message.type),
      ['get', 'start'],
    )
    assert.deepEqual(seen, [])
    // 启动完成之后两个方法都放行
    const [{ requestId }] = h.worker().sentOf('start')
    h.worker().reply(requestId, { ok: true, result: startedReply('task-1') })
    await starting
    h.pool.script.pause = () => ({ task: TASK })
    h.pool.script.cancel = () => ({ fileRemoved: false })
    assert.deepEqual(await h.manager.pause('task-1'), TASK)
    assert.deepEqual(await h.manager.cancel('task-1'), { fileRemoved: false })
  })

  test("rejects with the worker's ERR_ALREADY_RUNNING, emits no cancelled and forgets the id", async () => {
    // TC-166 ②：Worker 侧的运行已结束、终态事件还在路上，另一个标签页接手了这个任务
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    seen.length = 0
    h.pool.script.cancel = () => {
      throw new DownloadError(
        'ERR_ALREADY_RUNNING',
        'Task task-1 is already running in another tab',
      )
    }
    const error = await expectDownloadError(
      h.manager.cancel('task-1'),
      'ERR_ALREADY_RUNNING',
    )
    assert.equal(error.message, 'Task task-1 is already running in another tab')
    assert.deepEqual(seen, [])
    // 运行集合里已经没有它：之后同一 id 的 start() 不被挡住
    await running(h)
    assert.equal(startMessages(h).length, 2)
    // getTask 仍可用：没有留下幽灵条目
    storeRecord(h, newFile(h), { owned: false })
    assert.deepEqual(await h.manager.getTask('task-1'), TASK)

    // id 不在运行集合里时同样原样 reject
    const idle = createHarness()
    const quiet = collect(idle.manager)
    idle.pool.script.cancel = () => {
      throw new DownloadError(
        'ERR_ALREADY_RUNNING',
        'Task X is already running in another tab',
      )
    }
    await expectDownloadError(idle.manager.cancel('X'), 'ERR_ALREADY_RUNNING')
    assert.deepEqual(quiet.seen, [])
  })

  test("rejects with the worker's ERR_STORAGE from cleanup, emits no cancelled and forgets the id", async () => {
    // 审查 R2：Worker 侧的运行已经结束，清理时读记录或删记录落库失败。Worker 回复 ERR_STORAGE、
    // 不发 cancelled；manager 仍要把 id 移出运行集合，否则它被当成一直在运行
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    seen.length = 0
    h.pool.script.cancel = () => {
      throw new DownloadError('ERR_STORAGE', 'Injected failure on apply #7')
    }
    const error = await expectDownloadError(
      h.manager.cancel('task-1'),
      'ERR_STORAGE',
    )
    assert.equal(error.message, 'Injected failure on apply #7')
    assert.deepEqual(seen, [])
    // 运行集合里已经没有它：之后同一 id 的 start() 不被挡住
    await running(h)
    assert.equal(startMessages(h).length, 2)

    // id 不在运行集合里时同样原样 reject
    const idle = createHarness()
    const quiet = collect(idle.manager)
    idle.pool.script.cancel = () => {
      throw new DownloadError('ERR_STORAGE', 'Injected failure on apply #1')
    }
    await expectDownloadError(idle.manager.cancel('X'), 'ERR_STORAGE')
    assert.deepEqual(quiet.seen, [])
  })

  test('rejects ERR_TIMEOUT when the worker never answers, and keeps the task where it is', async () => {
    // TC-167 ① 的 cancel() 一半：超时之后清理未必没做，以事件为准；迟到的应答丢弃
    const h = createHarness()
    const { seen } = collect(h.manager)
    await running(h)
    seen.length = 0
    h.pool.script.cancel = 'hang'
    await driveToError(
      h.clock,
      h.manager.cancel('task-1'),
      'ERR_TIMEOUT',
      100,
      20,
    )
    assert.equal(h.clock.now(), TIMEOUT)
    const [{ requestId }] = h.worker().sentOf('cancel')
    h.worker().reply(requestId, { ok: true, result: { fileRemoved: true } })
    h.worker().reply(requestId, {
      ok: false,
      error: { code: 'ERR_ALREADY_RUNNING', message: '' },
    })
    await h.clock.flush()
    assert.deepEqual(seen, [])
    // 只有 ERR_ALREADY_RUNNING、ERR_STORAGE 的应答才动运行集合：超时的任务仍在里面，同一个 id 的
    // start() 被挡住（清理未必没做，以事件为准）
    await expectDownloadError(
      h.manager.start(newTask(newFile(h))),
      'ERR_ALREADY_RUNNING',
    )
    // 终态事件到达才移出
    h.worker().event('cancelled', { id: 'task-1', fileRemoved: true })
    await running(h)
    assert.equal(startMessages(h).length, 2)
  })

  test('rejects ERR_PROTOCOL when the reply does not have the agreed shape', async () => {
    const h = createHarness()
    const { seen } = collect(h.manager)
    for (const result of [
      {},
      { fileRemoved: 'yes' },
      { fileRemoved: true, outcome: 'cancelled' },
    ]) {
      h.pool.script.cancel = () => result
      await expectDownloadError(h.manager.cancel('task-1'), 'ERR_PROTOCOL')
    }
    assert.deepEqual(seen, [])
  })

  test('rejects ERR_INVALID_TASK for options of the wrong type, before the worker is involved', async () => {
    const h = createHarness()
    /** @type {[any, string][]} 每一项是「选项」与它应该在报错里点名的名字 */
    const cases = [
      [{ removeFile: 'yes' }, 'removeFile'],
      [{ removeFile: 0 }, 'removeFile'],
      [true, 'options'],
      [null, 'options'],
    ]
    // 不靠 await：选项若被放过，cancel 会被转发给 Worker，脚本不应答，那样要等到测试超时才发现
    for (const [options, name] of cases) {
      const outcome = track(
        h.manager.cancel('task-1', /** @type {any} */ (options)),
      )
      await h.clock.flush()
      assertRejected(outcome, 'ERR_INVALID_TASK')
      const reason = /** @type {DownloadError} */ (outcome.reason)
      assert.ok(reason.message.includes(name))
    }
    assert.equal(h.pool.workers.length, 0)
  })
})

/* ------------- T5、T9（第二期）：选写入方式 -------------- */

/** `demo.bin` 的分块目录在测试里的名字：文件名的前缀、确定性 uuid 的那 8 位、后缀 */
const PARTS = `demo.bin.${UUID_TAG}.parts`

/**
 * 让 Worker 报告一条分块直写的记录：目标文件是 `file`，分块目录在 `dir` 里。
 *
 * @param {Harness} h
 * @param {any} file
 * @param {any} dir
 * @param {Record<string, any>} [fields]
 */
function storeChunkedRecord(h, file, dir, fields = {}) {
  h.pool.script.get = () => ({
    task: {
      ...TASK,
      fileHandle: file.handle,
      owned: true,
      writeMode: 'direct',
      directLayout: 'chunked',
      directoryHandle: dir.handle,
      partsName: PARTS,
      ...fields,
    },
    chunks: [],
  })
}

/**
 * 让 `cancel` 的假应答照消息回话：分块直写的记录多带 `partsRemoved`，其余记录不带。
 *
 * @param {Harness} h
 */
function echoCancel(h) {
  h.pool.script.cancel = (/** @type {any} */ message) =>
    message.removeParts === undefined
      ? { fileRemoved: message.removeFile }
      : {
          fileRemoved: message.removeFile,
          partsRemoved: message.removeParts,
        }
}

/**
 * 把两个句柄上的权限调用按先后记进同一份日志，每一项是 `<句柄>:<方法>`，用来断言「先目录、后文件」。
 * 句柄自己的调用日志照旧。
 *
 * `linked` 为真时模拟方案 3.6 说的浏览器行为：目录句柄拿到读写授权之后，里面的文件句柄一查就是已授予——
 * 目录的 `requestPermission()` 有什么结果，文件句柄的权限状态就跟着变成什么。
 *
 * @param {any} dir
 * @param {any} file
 * @param {{ linked?: boolean }} [options]
 * @returns {string[]}
 */
function permissionLog(dir, file, { linked = false } = {}) {
  /** @type {string[]} */
  const log = []
  const handles = /** @type {[string, any][]} */ ([
    ['dir', dir],
    ['file', file],
  ])
  for (const [name, fake] of handles) {
    for (const method of ['queryPermission', 'requestPermission']) {
      const original = fake.handle[method]
      fake.handle[method] = (/** @type {any[]} */ ...args) => {
        log.push(`${name}:${method}`)
        const outcome = original(...args)
        if (linked && name === 'dir' && method === 'requestPermission') {
          return outcome.then((/** @type {PermissionState} */ state) => {
            file.permission.readwrite = state
            return state
          })
        }
        return outcome
      }
    }
  }
  return log
}

/** `cancel` 消息里本任务关心的两项 */
function cancelRequests(/** @type {Harness} */ h) {
  return h
    .worker()
    .sentOf('cancel')
    .map((/** @type {any} */ message) => [
      message.removeFile,
      message.removeParts,
    ])
}

describe('createDownloadManager() · the writeMode option', () => {
  test("writeMode must be 'direct' or 'buffered', like pickerMode", () => {
    // TC-166 ②：与 pickerMode 同一个做法，构造时抛 TypeError
    for (const value of ['weird', '', 'DIRECT', null, 0, true, {}]) {
      assert.throws(
        () => createHarness({ writeMode: value }),
        (/** @type {any} */ error) =>
          error instanceof TypeError && error.message.includes('writeMode'),
        String(value),
      )
    }
    // 两个取值与不传都合法
    for (const value of ['direct', 'buffered', undefined]) {
      assert.ok(createHarness({ writeMode: value }).manager)
    }
  })
})

describe('start() · the writing mode of a new task', () => {
  test('directory mode with nothing passed is chunked direct writing: the parts directory is created after the placeholder, before the message', async () => {
    // TC-160：装置传 `writeMode: undefined`，测的是库自己的缺省
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    const starting = h.manager.start(directoryTask())
    /** @type {string[] | null} `start` 消息到达 Worker 那一刻的时间线 */
    let atMessage = null
    h.worker().onMessage = (/** @type {any} */ message) => {
      if (message.type === 'start') atMessage = [...h.timeline]
    }
    await starting
    const { task: sent } = startMessages(h)[0]
    assert.deepEqual(
      [sent.writeMode, sent.directLayout, sent.directoryHandle, sent.partsName],
      ['direct', 'chunked', dir.handle, PARTS],
    )
    // 使用方的原始字段，加上 manager 算出的五项，没有别的键
    assert.deepEqual(Object.keys(sent).sort(), [
      'directLayout',
      'directoryHandle',
      'fileHandle',
      'fileName',
      'id',
      'owned',
      'partsName',
      'url',
      'writeMode',
    ])
    assert.equal(sent.fileHandle, dir.file('demo.bin').handle)
    assert.equal(sent.owned, true)
    // 先权限，再占位文件，再分块目录；都在消息出门之前
    assert.deepEqual(atMessage, [
      'picker:directory',
      'fs:queryPermission',
      'fs:getFileHandle',
      'fs:getFileHandle',
      'fs:getDirectoryHandle',
    ])
    assert.deepEqual(callsOf(dir).at(-1), [
      'getDirectoryHandle',
      [PARTS, { create: true }],
    ])
    assert.deepEqual([...dir.directories.keys()], [PARTS])
    assert.deepEqual(h.pickers.fileCalls, [])
    assert.deepEqual(dir.file('demo.bin').log(), [])
  })

  test('a fileName of 100 Chinese characters is not refused: the parts directory takes a 48-byte prefix of it', async () => {
    // TC-179 ②
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    const fileName = '汉'.repeat(100)
    await h.manager.start(directoryTask({ fileName }))
    const { partsName } = startMessages(h)[0].task
    assert.equal(partsName, `${'汉'.repeat(16)}.${UUID_TAG}.parts`)
    assert.ok(
      new TextEncoder().encode(partsName).byteLength <= 63,
      'the name fits in 63 bytes',
    )
    assert.equal(dir.file(fileName).exists, true)
    assert.deepEqual([...dir.directories.keys()], [partsName])
  })

  test('a task that gives both handles is chunked direct writing in that directory, after the directory permission is confirmed', async () => {
    // TC-163：目标文件按 fileHandle 取，落盘机制按「拿得到目录句柄」算
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    const file = newFile(h)
    const starting = h.manager.start(
      newTask(file, { directoryHandle: dir.handle }),
    )
    /** @type {string[] | null} */
    let atMessage = null
    h.worker().onMessage = (/** @type {any} */ message) => {
      if (message.type === 'start') atMessage = [...h.timeline]
    }
    await starting
    const { task: sent } = startMessages(h)[0]
    assert.deepEqual(
      [
        sent.fileHandle,
        sent.owned,
        sent.writeMode,
        sent.directLayout,
        sent.directoryHandle,
        sent.partsName,
      ],
      [file.handle, true, 'direct', 'chunked', dir.handle, PARTS],
    )
    // 目录里没有建目标文件，只多了分块目录
    assert.equal(dir.files.size, 0)
    assert.deepEqual([...dir.directories.keys()], [PARTS])
    // 这一支 resolveFileHandle() 没有确认过目录的权限：建目录之前先确认
    assert.deepEqual(callsOf(dir), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['getDirectoryHandle', [PARTS, { create: true }]],
    ])
    assert.deepEqual(atMessage, [
      'fs:getFile',
      'fs:queryPermission',
      'fs:getDirectoryHandle',
    ])
    assert.deepEqual(h.pickers.directoryCalls, [])

    // 目录权限被拒：ERR_PERMISSION_DENIED，不建目录、不发消息
    const denied = newDirectory(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    await expectDownloadError(
      h.manager.start(
        newTask(newFile(h), { id: 'task-2', directoryHandle: denied.handle }),
      ),
      'ERR_PERMISSION_DENIED',
    )
    assert.deepEqual(denied.log(), ['queryPermission', 'requestPermission'])
    assert.equal(denied.directories.size, 0)
    // 申请本身抛错：同样 ERR_PERMISSION_DENIED，带 cause
    const thrown = newDirectory(h, {
      permission: { readwrite: 'prompt' },
    })
    thrown.fail.requestPermission = new DOMException('Denied', 'SecurityError')
    const error = await expectDownloadError(
      h.manager.start(
        newTask(newFile(h), { id: 'task-3', directoryHandle: thrown.handle }),
      ),
      'ERR_PERMISSION_DENIED',
    )
    assert.ok(error.cause instanceof DOMException)
    assert.equal(thrown.directories.size, 0)
    assert.equal(startMessages(h).length, 1)
  })

  test("a manager created with writeMode: 'buffered' keeps new tasks on buffered writing", async () => {
    // TC-164：不建分块目录；消息带 writeMode，不带落盘机制与目录
    const h = createHarness({ writeMode: 'buffered' })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    await h.manager.start(directoryTask())
    const { task: sent } = startMessages(h)[0]
    assert.equal(sent.writeMode, 'buffered')
    assert.deepEqual(
      ['directLayout', 'directoryHandle', 'partsName'].map(
        (key) => key in sent,
      ),
      [false, false, false],
    )
    assert.deepEqual(
      callsOf(dir).map(([method]) => method),
      ['queryPermission', 'getFileHandle', 'getFileHandle'],
    )
    assert.equal(dir.directories.size, 0)
  })

  test('the writeMode of the task overrides the one of the manager, both ways', async () => {
    // TC-165
    const forced = createHarness({ writeMode: 'buffered' })
    const dir = newDirectory(forced)
    forced.pickers.directory = dir.handle
    await forced.manager.start(directoryTask({ writeMode: 'direct' }))
    const sent = startMessages(forced)[0].task
    assert.deepEqual(
      [sent.writeMode, sent.directLayout, sent.directoryHandle, sent.partsName],
      ['direct', 'chunked', dir.handle, PARTS],
    )
    assert.deepEqual([...dir.directories.keys()], [PARTS])

    const h = createHarness({ writeMode: undefined })
    const quiet = newDirectory(h)
    h.pickers.directory = quiet.handle
    await h.manager.start(directoryTask({ writeMode: 'buffered' }))
    const buffered = startMessages(h)[0].task
    assert.equal(buffered.writeMode, 'buffered')
    assert.equal('directLayout' in buffered, false)
    assert.equal(quiet.directories.size, 0)
  })

  test('a writeMode that is neither direct nor buffered is ERR_INVALID_TASK, before any side effect', async () => {
    // TC-166 ①
    const h = createHarness({ writeMode: undefined })
    const file = newFile(h)
    for (const value of ['weird', '', 'DIRECT', null, 0, true, {}]) {
      const error = await expectDownloadError(
        h.manager.start(newTask(file, { writeMode: value })),
        'ERR_INVALID_TASK',
      )
      assert.match(error.message, /writeMode/)
    }
    // 目录模式的任务同样在弹选择器之前被拦下
    await expectDownloadError(
      h.manager.start(directoryTask({ writeMode: 'weird' })),
      'ERR_INVALID_TASK',
    )
    assert.equal(h.pool.workers.length, 0)
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
    assert.deepEqual(h.timeline, [])
  })

  test('a task that only gives a fileHandle is single-file direct writing: nothing is created and no directory is sent', async () => {
    // TC-162：文件句柄拿不到所在目录，走单文件直写
    const h = createHarness({ writeMode: undefined })
    const file = newFile(h)
    await h.manager.start(newTask(file))
    const byHandle = startMessages(h)[0].task
    assert.deepEqual(
      [
        byHandle.writeMode,
        byHandle.directLayout,
        byHandle.fileHandle,
        byHandle.owned,
      ],
      ['direct', 'single-file', file.handle, true],
    )
    // 不带目录句柄、不带分块目录的名字；使用方的原始字段加上 manager 算出的四项，没有别的键
    assert.deepEqual(
      ['directoryHandle', 'partsName'].map((key) => key in byHandle),
      [false, false],
    )
    assert.deepEqual(Object.keys(byHandle).sort(), [
      'directLayout',
      'fileHandle',
      'fileName',
      'id',
      'owned',
      'url',
      'writeMode',
    ])
    // 不建任何东西：没有碰过任何目录，目标文件这时还不存在（内容到第一次提交才写进去）
    assert.deepEqual(h.pickers.directoryCalls, [])
    assert.deepEqual(h.pickers.fileCalls, [])
    assert.equal(file.exists, false)
    assert.deepEqual(
      h.timeline.filter((entry) => entry.includes('Directory')),
      [],
    )
  })

  test("save-as with nothing passed is single-file direct writing; an explicit 'direct' is accepted too", async () => {
    // TC-161：另存为拿不到目录句柄。第一批的临时规则（按缓冲写盘发出、显式 'direct' 报错）已经不在了
    const h = createHarness({ writeMode: undefined })
    const picked = newFile(h)
    h.pickers.file = picked.handle
    await h.manager.start(saveFileTask())
    const bySaveAs = startMessages(h)[0].task
    assert.deepEqual(
      [
        bySaveAs.writeMode,
        bySaveAs.directLayout,
        bySaveAs.fileHandle,
        bySaveAs.owned,
      ],
      ['direct', 'single-file', picked.handle, true],
    )
    assert.deepEqual(
      ['directLayout', 'directoryHandle', 'partsName'].map(
        (key) => key in bySaveAs,
      ),
      [true, false, false],
    )
    // 选择器照常弹，带建议的文件名；不建任何东西
    assert.deepEqual(h.pickers.fileCalls, [[{ suggestedName: 'demo.bin' }]])
    assert.equal(picked.exists, false)
    assert.deepEqual(
      h.timeline.filter((entry) => entry.includes('Directory')),
      [],
    )
    h.worker().event('completed', { id: 'task-1', task: TASK })

    // 显式要求 'direct'：不再是 ERR_INVALID_TASK，同样是单文件直写
    h.pickers.file = newFile(h).handle
    await h.manager.start(saveFileTask({ id: 'task-2', writeMode: 'direct' }))
    const explicit = startMessages(h)[1].task
    assert.deepEqual(
      [explicit.writeMode, explicit.directLayout],
      ['direct', 'single-file'],
    )
    assert.equal(h.pickers.fileCalls.length, 2)
    assert.equal(startMessages(h).length, 2)
  })

  test("without a directory handle the manager option and the task decide the same way: 'buffered' stays buffered, 'direct' is single-file", async () => {
    // 管理器选项与任务覆盖（方案 3.6），拿不到目录句柄的形状
    const forced = createHarness({ writeMode: 'buffered' })
    await forced.manager.start(
      newTask(newFile(forced), { writeMode: 'direct' }),
    )
    const overridden = startMessages(forced)[0].task
    assert.deepEqual(
      [overridden.writeMode, overridden.directLayout],
      ['direct', 'single-file'],
    )

    const h = createHarness({ writeMode: undefined })
    await h.manager.start(newTask(newFile(h), { writeMode: 'buffered' }))
    const buffered = startMessages(h)[0].task
    assert.deepEqual(
      [
        buffered.writeMode,
        'directLayout' in buffered,
        'directoryHandle' in buffered,
        'partsName' in buffered,
      ],
      ['buffered', false, false, false],
    )

    // 管理器选项显式写成 'direct'：与不传一样是单文件直写
    const direct = createHarness({ writeMode: 'direct' })
    const quiet = newFile(direct)
    await direct.manager.start(newTask(quiet))
    assert.deepEqual(
      [startMessages(direct)[0].task.directLayout, quiet.exists],
      ['single-file', false],
    )
  })

  test('commitIntervalBytes reaches the worker as given, through the task and through manager.defaults', async () => {
    // TC-184：管理器只校验、不替使用方填默认值
    const h = createHarness({
      writeMode: undefined,
      defaults: { commitIntervalBytes: 4096 },
    })
    const file = newFile(h)
    await h.manager.start(newTask(file, { commitIntervalBytes: 2048 }))
    h.worker().event('completed', { id: 'task-1', task: TASK })
    // 任务不带：消息里没有这个键，`defaults` 原样
    await h.manager.start(newTask(file, { id: 'task-2' }))
    const [first, second] = startMessages(h)
    assert.deepEqual(
      [first.task.commitIntervalBytes, first.defaults],
      [2048, { commitIntervalBytes: 4096 }],
    )
    assert.deepEqual(
      ['commitIntervalBytes' in second.task, second.defaults],
      [false, { commitIntervalBytes: 4096 }],
    )
    // 任务里带了非法值：ERR_INVALID_TASK，不发消息
    for (const value of [0, -1, 1.5, 'x']) {
      const error = await expectDownloadError(
        h.manager.start(
          newTask(file, { id: 'task-3', commitIntervalBytes: value }),
        ),
        'ERR_INVALID_TASK',
      )
      assert.match(error.message, /commitIntervalBytes/)
    }
    assert.equal(startMessages(h).length, 2)
    // `manager.defaults` 里带了非法值：同样在 start() 一开始被拦下
    const broken = createHarness({ defaults: { commitIntervalBytes: 0 } })
    await expectDownloadError(
      broken.manager.start(newTask(newFile(broken))),
      'ERR_INVALID_TASK',
    )
    assert.equal(startMessages(broken).length, 0)
  })

  test('with a record nothing is decided again: the writeMode of the caller goes as given, nothing else is added', async () => {
    // TC-167 的假 Worker 那一半（与记录不同时 Worker 的拒绝见联调）
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    dir.addDirectory(PARTS)
    const file = newFile(h, { content: 'half' })
    storeChunkedRecord(h, file, dir)
    await h.manager.start({ id: 'task-1', url: URL_ })
    h.worker().event('completed', { id: 'task-1', task: TASK })
    await h.manager.start({ id: 'task-1', url: URL_, writeMode: 'buffered' })
    // 不给就没有这个键；给了原样下发，不替它填默认值。落盘机制的三个键都不补回去
    assert.deepEqual(
      startMessages(h).map((message) => message.task),
      [
        { id: 'task-1', url: URL_, fileHandle: file.handle, owned: true },
        {
          id: 'task-1',
          url: URL_,
          fileHandle: file.handle,
          owned: true,
          writeMode: 'buffered',
        },
      ],
    )
    // 续传不建新的分块目录；目录句柄只确认权限
    assert.deepEqual(dir.log(), ['queryPermission', 'queryPermission'])
    assert.deepEqual([...dir.directories.keys()], [PARTS])

    // 缓冲写盘的记录：管理器的缺省是 'direct'，也不会替它改成直接写盘
    const plain = createHarness({ writeMode: undefined })
    const stored = newFile(plain, { content: 'half' })
    storeRecord(plain, stored)
    await plain.manager.start({ id: 'task-1', url: URL_ })
    assert.deepEqual(startMessages(plain)[0].task, {
      id: 'task-1',
      url: URL_,
      fileHandle: stored.handle,
      owned: true,
    })
  })
})

describe('start() · the permissions of a stored record', () => {
  test('a chunked direct record: the directory is asked before the file; once it is granted the file needs no second prompt', async () => {
    // TC-168、TC-169。变异：把 resolveFileHandle() 里两次确认的顺序对调，这条失败
    for (const linked of [false, true]) {
      const h = createHarness({ writeMode: undefined })
      const dir = newDirectory(h, { permission: { readwrite: 'prompt' } })
      const file = newFile(h, {
        content: 'half',
        permission: { readwrite: 'prompt' },
      })
      storeChunkedRecord(h, file, dir)
      const log = permissionLog(dir, file, { linked })
      await h.manager.start({ id: 'task-1', url: URL_ })
      // 目录的 requestPermission 排在文件的任何权限调用之前
      const firstFileCall = log.findIndex((entry) => entry.startsWith('file:'))
      assert.ok(log.indexOf('dir:requestPermission') < firstFileCall)
      const expected = [
        'dir:queryPermission',
        'dir:requestPermission',
        'file:queryPermission',
      ]
      if (!linked) expected.push('file:requestPermission')
      assert.deepEqual(log, expected)
      assert.equal(startMessages(h)[0].task.fileHandle, file.handle)
    }
  })

  test('a chunked direct record whose directory is refused: ERR_PERMISSION_DENIED before the file handle is touched', async () => {
    // TC-168
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    const file = newFile(h, { content: 'half', permission: 'prompt' })
    storeChunkedRecord(h, file, dir)
    const log = permissionLog(dir, file)
    await expectDownloadError(
      h.manager.start({ id: 'task-1', url: URL_ }),
      'ERR_PERMISSION_DENIED',
    )
    assert.deepEqual(log, ['dir:queryPermission', 'dir:requestPermission'])
    assert.deepEqual(file.log(), [])
    assert.equal(startMessages(h).length, 0)
    // 权限恢复之后可以续传
    dir.requestOutcome = 'granted'
    await h.manager.start({ id: 'task-1', url: URL_ })
    assert.equal(startMessages(h).length, 1)
    assert.deepEqual(log.slice(4), [
      'file:queryPermission',
      'file:requestPermission',
    ])
  })

  test('a buffered record and a single-file record: only the file handle is confirmed, whatever else the record carries', async () => {
    // TC-170
    for (const fields of [
      { writeMode: 'buffered', directLayout: null },
      { writeMode: 'direct', directLayout: 'single-file' },
    ]) {
      const h = createHarness({ writeMode: undefined })
      const dir = newDirectory(h, { permission: 'prompt' })
      const file = newFile(h, { content: 'half', permission: 'prompt' })
      // 记录上即使带着目录句柄也不看
      storeRecord(h, file, {
        owned: true,
        directoryHandle: dir.handle,
        partsName: PARTS,
        ...fields,
      })
      await h.manager.start({ id: 'task-1', url: URL_ })
      assert.deepEqual(dir.log(), [])
      assert.deepEqual(callsOf(file), [
        ['queryPermission', [{ mode: 'readwrite' }]],
        ['requestPermission', [{ mode: 'readwrite' }]],
      ])
      const { task: sent } = startMessages(h)[0]
      assert.deepEqual(
        [
          sent.fileHandle,
          'directLayout' in sent,
          'directoryHandle' in sent,
          'partsName' in sent,
        ],
        [file.handle, false, false, false],
      )
    }
  })
})

describe('start() · the parts directory of a start that fails', () => {
  /** 目录模式、库的缺省（分块直写）的一套装置，选择器给出 `dir` */
  function chunked() {
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    return { h, dir }
  }
  /** 占位文件与分块目录都清掉了 */
  function assertNothingLeft(/** @type {any} */ dir) {
    const placeholder = dir.file('demo.bin')
    assert.equal(placeholder.exists, false)
    // 同一个目录里第二次启动拿到的还是同一个假文件对象，日志是累加的：只看最后一次
    assert.deepEqual(placeholder.log().at(-1), 'remove')
    assert.deepEqual(callsOf(dir).at(-1), ['removeEntry', [PARTS]])
    assert.equal(dir.directories.size, 0)
  }

  test('an error answer of the worker removes the empty parts directory together with the placeholder', async () => {
    // TC-171：prepare 的错误应答
    const { h, dir } = chunked()
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_STORAGE')
    assertNothingLeft(dir)
    // 失败之后同一个 id 可以再启动：又建了一个分块目录，又清掉
    await expectDownloadError(h.manager.start(directoryTask()), 'ERR_STORAGE')
    assertNothingLeft(dir)
    assert.equal(
      dir
        .log()
        .filter((/** @type {string} */ method) => method === 'removeEntry')
        .length,
      2,
    )
  })

  test('removes both when the worker fails to load, when it crashes, and when the manager is destroyed', async () => {
    // TC-171：Worker 加载失败（error 事件 → handleCrash）、crash 通知、destroy()
    const load = chunked()
    load.h.pool.script.list = () => []
    await load.h.manager.listTasks()
    load.h.worker().onMessage = (/** @type {any} */ message) => {
      if (message.type === 'start') {
        load.h.worker().error(new Error('Failed to load module script'))
      }
    }
    await expectDownloadError(
      load.h.manager.start(directoryTask()),
      'ERR_WORKER',
    )
    assertNothingLeft(load.dir)

    const crash = chunked()
    crash.h.pool.script.start = 'hang'
    const waiting = track(crash.h.manager.start(directoryTask()))
    await crash.h.clock.flush()
    // 分块目录与占位文件确实都建出来了，消息也发了
    assert.deepEqual([...crash.dir.directories.keys()], [PARTS])
    assert.equal(crash.dir.file('demo.bin').exists, true)
    assert.equal(startMessages(crash.h).length, 1)
    crash.h.worker().crash(new Error('boom'))
    await crash.h.clock.flush()
    assertRejected(waiting, 'ERR_WORKER')
    assertNothingLeft(crash.dir)

    const destroy = chunked()
    destroy.h.pool.script.start = 'hang'
    const pending = track(destroy.h.manager.start(directoryTask()))
    await destroy.h.clock.flush()
    assert.deepEqual([...destroy.dir.directories.keys()], [PARTS])
    destroy.h.manager.destroy()
    await destroy.h.clock.flush()
    assertRejected(pending, 'ERR_DESTROYED')
    assertNothingLeft(destroy.dir)
  })

  test('a reply of the wrong shape is ERR_PROTOCOL and removes both; a postMessage failure removes both', async () => {
    const shaped = chunked()
    shaped.h.pool.script.start = () => ({ nope: true })
    await expectDownloadError(
      shaped.h.manager.start(directoryTask()),
      'ERR_PROTOCOL',
    )
    assertNothingLeft(shaped.dir)

    // 载荷发不出去（例如 headers 里带了函数）：这条请求立刻失败，照样清理。
    // `get` 已经发出去了（Worker 就是它建出来的）；之后的 postMessage 一律抛 DataCloneError
    const clone = chunked()
    const pending = track(clone.h.manager.start(directoryTask()))
    clone.h.worker().postMessageError = new DOMException(
      'could not be cloned',
      'DataCloneError',
    )
    await clone.h.clock.flush()
    assertRejected(pending, 'ERR_INVALID_TASK')
    // 归类成使用方的任务描述有问题；原始异常不随应答传回，所以只看文案
    assert.match(
      /** @type {DownloadError} */ (pending.reason).message,
      /structured-cloned/,
    )
    assert.equal(startMessages(clone.h).length, 0)
    assertNothingLeft(clone.dir)
  })

  test('ERR_FILE_IN_USE comes before any parts directory is created', async () => {
    // TC-171 的 ERR_FILE_IN_USE：另一个启动中的任务手里正是刚建出来的占位文件
    const h = createHarness({ writeMode: undefined })
    const stale = newFile(h)
    h.pool.script.start = 'hang'
    const a = track(h.manager.start(newTask(stale, { id: 'A' })))
    await h.clock.flush()
    const dir = newDirectory(h)
    dir.onCreate = () => stale
    // 不靠 await：冲突检查若被放过，B 的 start() 照常发出去并挂在脚本上，那样要等到测试超时才发现
    const b = track(
      h.manager.start(directoryTask({ id: 'B', directoryHandle: dir.handle })),
    )
    await h.clock.flush()
    assertRejected(b, 'ERR_FILE_IN_USE')
    assert.deepEqual(stale.log(), ['getFile', 'isSameEntry', 'remove'])
    assert.equal(stale.exists, false)
    // 分块目录在句柄冲突检查之后才建：这时还没有建，目录里也没有多出任何东西
    assert.deepEqual(
      callsOf(dir).map(([method]) => method),
      ['queryPermission', 'getFileHandle', 'getFileHandle'],
    )
    assert.equal(dir.directories.size, 0)
    assert.equal(a.settled, false)
  })

  test('cleanup does not depend on createdNow: a file taken with overwrite and a file given by handle both lose the empty parts directory', async () => {
    // TC-172：这两类任务的 createdNow 是假，原文件不删
    const h = createHarness({ writeMode: undefined })
    h.pool.script.start = () => {
      throw new DownloadError('ERR_STORAGE', 'quota exceeded')
    }
    // overwrite: true：拿到的是目录里原有的文件
    const dir = newDirectory(h, {
      files: [{ name: 'demo.bin', content: 'old' }],
    })
    h.pickers.directory = dir.handle
    await expectDownloadError(
      h.manager.start(directoryTask({ overwrite: true })),
      'ERR_STORAGE',
    )
    // 原文件不动：只有定 owned 时读了一次，没有 remove
    assert.deepEqual(dir.file('demo.bin').log(), ['getFile'])
    assert.equal(new TextDecoder().decode(dir.file('demo.bin').content), 'old')
    assert.deepEqual(callsOf(dir).at(-1), ['removeEntry', [PARTS]])
    assert.equal(dir.directories.size, 0)

    // 同时给两个句柄：目标文件是使用方给的
    const kept = existingFile(h, { content: 'old' })
    const target = newDirectory(h)
    await expectDownloadError(
      h.manager.start(
        newTask(kept, { id: 'task-2', directoryHandle: target.handle }),
      ),
      'ERR_STORAGE',
    )
    assert.deepEqual(kept.log(), ['getFile'])
    assert.equal(new TextDecoder().decode(kept.content), 'old')
    assert.deepEqual(callsOf(target).at(-1), ['removeEntry', [PARTS]])
    assert.equal(target.directories.size, 0)
  })

  test('a failure of getDirectoryHandle for the parts directory is classified like openInDirectory, and leaves nothing behind', async () => {
    // TC-173
    /** @type {[unknown, string][]} 每一项是「注入的异常」与它对应的错误码 */
    const cases = [
      [new TypeError('Name must not contain "/"'), 'ERR_INVALID_TASK'],
      [
        new DOMException('Permission denied', 'NotAllowedError'),
        'ERR_PERMISSION_DENIED',
      ],
      [
        new DOMException('Read-only file system', 'NoModificationAllowedError'),
        'ERR_PERMISSION_DENIED',
      ],
      [
        new DOMException('The user aborted a request.', 'AbortError'),
        'ERR_PICKER_ABORTED',
      ],
    ]
    for (const [failure, code] of cases) {
      const h = createHarness({ writeMode: undefined })
      const dir = newDirectory(h)
      h.pickers.directory = dir.handle
      dir.failWhen = (/** @type {string} */ method) =>
        method === 'getDirectoryHandle'
          ? /** @type {Error} */ (failure)
          : undefined
      const error = await expectDownloadError(
        h.manager.start(directoryTask()),
        code,
      )
      assert.equal(error.cause, failure)
      assert.equal(startMessages(h).length, 0)
      // 占位文件删掉了；分块目录没有建出来，也就没有 removeEntry
      assert.deepEqual(
        callsOf(dir).map(([method]) => method),
        [
          'queryPermission',
          'getFileHandle',
          'getFileHandle',
          'getDirectoryHandle',
        ],
      )
      assert.deepEqual(dir.file('demo.bin').log(), ['remove'])
      assert.equal(dir.directories.size, 0)
    }
  })

  test('the uuid comes from env.crypto, or else from the global crypto; without randomUUID it is ERR_NOT_SUPPORTED', async () => {
    // TC-179 ④ 的末句
    const h = createHarness({ writeMode: undefined })
    const dir = newDirectory(h)
    h.pickers.directory = dir.handle
    delete h.env.crypto
    await h.manager.start(directoryTask())
    const { partsName } = startMessages(h)[0].task
    assert.match(partsName, /^demo\.bin\.[0-9a-f]{8}\.parts$/)
    assert.deepEqual([...dir.directories.keys()], [partsName])
    h.worker().event('completed', { id: 'task-1', task: TASK })
    // 上一个任务下完之后目标文件由使用方删掉了，同一个名字可以再启动
    dir.file('demo.bin').exists = false

    // 环境里的 crypto 没有 randomUUID：不建目录，占位文件照删，不发消息
    h.env.crypto = {}
    await expectDownloadError(
      h.manager.start(directoryTask()),
      'ERR_NOT_SUPPORTED',
    )
    assert.deepEqual([...dir.directories.keys()], [partsName])
    assert.equal(dir.file('demo.bin').exists, false)
    assert.equal(startMessages(h).length, 1)
  })

  test('keeps the parts directory, like the placeholder, when the reply times out; a late error reply removes both', async () => {
    // TC-171：ERR_TIMEOUT 不清理（迟到的应答仍可能让任务启动）
    const { h, dir } = chunked()
    h.pool.script.start = 'hang'
    const pending = track(h.manager.start(directoryTask()))
    for (let steps = 0; !pending.settled && steps < 20; steps++) {
      await h.clock.advance(100)
    }
    assertRejected(pending, 'ERR_TIMEOUT')
    assert.deepEqual([...dir.directories.keys()], [PARTS])
    assert.equal(dir.file('demo.bin').exists, true)
    assert.equal(dir.log().includes('removeEntry'), false)

    // 迟到的错误应答：两个都清掉
    const [{ requestId }] = startMessages(h)
    h.worker().reply(requestId, {
      ok: false,
      error: new DownloadError('ERR_STORAGE'),
    })
    await h.clock.flush()
    assertNothingLeft(dir)
  })

  test('a late success reply lets the task start and leaves the parts directory alone', async () => {
    const { h, dir } = chunked()
    h.pool.script.start = 'hang'
    const pending = track(h.manager.start(directoryTask()))
    for (let steps = 0; !pending.settled && steps < 20; steps++) {
      await h.clock.advance(100)
    }
    const { seen } = collect(h.manager)
    seen.length = 0
    h.worker().reply(startMessages(h)[0].requestId, {
      ok: true,
      result: startedReply('task-1', { resumed: true }),
    })
    assert.equal(seen[0][0], 'started')
    assert.deepEqual([...dir.directories.keys()], [PARTS])
    assert.equal(dir.file('demo.bin').exists, true)
    assert.equal(dir.log().includes('removeEntry'), false)
  })
})

describe('cancel() · the parts directory', () => {
  test('a chunked direct record gets removeParts under the three forms of cancel; other records never do', async () => {
    // TC-174
    /** @type {[string, Record<string, any>][]} */
    const layouts = [
      ['chunked', { writeMode: 'direct', directLayout: 'chunked' }],
      ['single-file', { writeMode: 'direct', directLayout: 'single-file' }],
      ['buffered', { writeMode: 'buffered', directLayout: null }],
      ['a record without the new fields', {}],
    ]
    /** @type {[string, { removeFile: boolean } | undefined][]} */
    const forms = [
      ['no options', undefined],
      ['removeFile: true', { removeFile: true }],
      ['removeFile: false', { removeFile: false }],
    ]
    for (const [layout, fields] of layouts) {
      for (const owned of [true, false]) {
        for (const [form, options] of forms) {
          const h = createHarness()
          const file = newFile(h)
          // 记录上带着目录句柄与分块目录名：是不是分块直写只看 directLayout
          const dir = newDirectory(h)
          h.pool.script.get = () => ({
            task: {
              ...TASK,
              fileHandle: file.handle,
              owned,
              directoryHandle: dir.handle,
              partsName: PARTS,
              ...fields,
            },
            chunks: [],
          })
          echoCancel(h)
          const reply = await h.manager.cancel('task-1', options)
          // 缺省等于记录的 owned；只有分块直写的记录带 removeParts
          const removeFile = options === undefined ? owned : options.removeFile
          assert.deepEqual(
            cancelRequests(h),
            [[removeFile, layout === 'chunked' ? true : undefined]],
            `${layout}, owned ${owned}, ${form}`,
          )
          assert.deepEqual(
            reply,
            layout === 'chunked'
              ? { fileRemoved: removeFile, partsRemoved: true }
              : { fileRemoved: removeFile },
          )
        }
      }
    }
  })

  test('when the directory permission cannot be had, the parts directory is kept and reported as kept, without rejecting', async () => {
    // TC-175：① 用户拒绝 ② 没有用户手势 ③ removeFile: false 时照样先确认目录
    const h = createHarness()
    echoCancel(h)
    // ① 用户在权限框里拒绝：分块目录不删，目标文件照删
    const refused = newDirectory(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    storeChunkedRecord(h, newFile(h), refused, { owned: true })
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: true,
      partsRemoved: false,
    })
    assert.deepEqual(callsOf(refused), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['requestPermission', [{ mode: 'readwrite' }]],
    ])
    // ② 没有用户手势：requestPermission() 直接抛错
    const gestureless = newDirectory(h, {
      permission: { readwrite: 'prompt' },
    })
    gestureless.fail.requestPermission = new DOMException(
      'Permission request blocked: no user activation',
      'NotAllowedError',
    )
    storeChunkedRecord(h, newFile(h), gestureless, { owned: true })
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: true,
      partsRemoved: false,
    })
    // ③ removeFile: false：只确认目录，分块目录照删，文件不被碰
    const quiet = newDirectory(h, { permission: { readwrite: 'prompt' } })
    const kept = newFile(h)
    storeChunkedRecord(h, kept, quiet, { owned: true })
    assert.deepEqual(await h.manager.cancel('task-1', { removeFile: false }), {
      fileRemoved: false,
      partsRemoved: true,
    })
    assert.deepEqual(callsOf(quiet), [
      ['queryPermission', [{ mode: 'readwrite' }]],
      ['requestPermission', [{ mode: 'readwrite' }]],
    ])
    assert.deepEqual(kept.log(), [])
    assert.deepEqual(cancelRequests(h), [
      [true, false],
      [true, false],
      [false, true],
    ])
  })

  test('cancel confirms the directory before the file, and only the directory when the file stays', async () => {
    // TC-176 ①②。变异：把 cancel() 里两次确认的顺序对调，这条失败
    for (const linked of [false, true]) {
      const h = createHarness()
      echoCancel(h)
      const dir = newDirectory(h, { permission: { readwrite: 'prompt' } })
      const file = newFile(h, { permission: { readwrite: 'prompt' } })
      storeChunkedRecord(h, file, dir)
      const log = permissionLog(dir, file, { linked })
      assert.deepEqual(await h.manager.cancel('task-1'), {
        fileRemoved: true,
        partsRemoved: true,
      })
      const expected = [
        'dir:queryPermission',
        'dir:requestPermission',
        'file:queryPermission',
      ]
      if (!linked) expected.push('file:requestPermission')
      assert.deepEqual(log, expected)
    }
    // ② removeFile: false：只有目录那一次
    const h = createHarness()
    echoCancel(h)
    const dir = newDirectory(h, { permission: { readwrite: 'prompt' } })
    const file = newFile(h, { permission: { readwrite: 'prompt' } })
    storeChunkedRecord(h, file, dir)
    const log = permissionLog(dir, file)
    assert.deepEqual(await h.manager.cancel('task-1', { removeFile: false }), {
      fileRemoved: false,
      partsRemoved: true,
    })
    assert.deepEqual(log, ['dir:queryPermission', 'dir:requestPermission'])
  })

  test('a refused directory does not stop the file permission from being confirmed: the file goes, the parts stay', async () => {
    // TC-176 ③
    const h = createHarness()
    echoCancel(h)
    const dir = newDirectory(h, {
      permission: { readwrite: 'prompt' },
      requestOutcome: 'denied',
    })
    const file = newFile(h, { permission: { readwrite: 'prompt' } })
    storeChunkedRecord(h, file, dir, { owned: true })
    const log = permissionLog(dir, file)
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: true,
      partsRemoved: false,
    })
    assert.deepEqual(log, [
      'dir:queryPermission',
      'dir:requestPermission',
      'file:queryPermission',
      'file:requestPermission',
    ])
  })

  test('a cancel the worker answers with ERR_ALREADY_RUNNING had confirmed both permissions first, the directory first', async () => {
    // TC-177：任务在另一个标签页里运行
    const h = createHarness()
    const dir = newDirectory(h, { permission: { readwrite: 'prompt' } })
    const file = newFile(h, { permission: { readwrite: 'prompt' } })
    storeChunkedRecord(h, file, dir)
    const log = permissionLog(dir, file)
    h.pool.script.cancel = () => {
      throw new DownloadError(
        'ERR_ALREADY_RUNNING',
        'Task task-1 is already running in another tab',
      )
    }
    await expectDownloadError(h.manager.cancel('task-1'), 'ERR_ALREADY_RUNNING')
    assert.deepEqual(log, [
      'dir:queryPermission',
      'dir:requestPermission',
      'file:queryPermission',
      'file:requestPermission',
    ])
    assert.deepEqual(cancelRequests(h), [[true, true]])
  })

  test('the reply may carry partsRemoved, which must be a boolean; it is passed through', async () => {
    // TC-178
    const h = createHarness()
    h.pool.script.cancel = () => ({ fileRemoved: true, partsRemoved: false })
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: true,
      partsRemoved: false,
    })
    h.pool.script.cancel = () => ({
      fileRemoved: false,
      outcome: 'completed',
      partsRemoved: true,
    })
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: false,
      outcome: 'completed',
      partsRemoved: true,
    })
    // 可以缺省：返回值里也没有这个键
    h.pool.script.cancel = () => ({ fileRemoved: true })
    const reply = await h.manager.cancel('task-1')
    assert.deepEqual(reply, { fileRemoved: true })
    assert.equal('partsRemoved' in reply, false)
    // 不是布尔值：按协议错误处理
    for (const partsRemoved of ['x', 'true', 0, null, {}]) {
      h.pool.script.cancel = () => ({ fileRemoved: true, partsRemoved })
      await expectDownloadError(h.manager.cancel('task-1'), 'ERR_PROTOCOL')
    }
  })

  test('a record whose file is complete: removeFile defaults to true and both permissions are confirmed; with removeFile: false only the directory', async () => {
    // TC-181：带 assembled 标记的分块直写记录，owned 为真
    const h = createHarness()
    echoCancel(h)
    const dir = newDirectory(h, { permission: { readwrite: 'prompt' } })
    const file = newFile(h, { permission: { readwrite: 'prompt' } })
    storeChunkedRecord(h, file, dir, {
      owned: true,
      fileSize: 10,
      loaded: 10,
      mergedSize: 10,
      savedSize: 10,
      assembled: true,
    })
    const log = permissionLog(dir, file)
    // ① 不传选项：文件已完整也照 owned 删，先目录后文件
    assert.deepEqual(await h.manager.cancel('task-1'), {
      fileRemoved: true,
      partsRemoved: true,
    })
    assert.deepEqual(log, [
      'dir:queryPermission',
      'dir:requestPermission',
      'file:queryPermission',
      'file:requestPermission',
    ])
    // ② removeFile: false：只确认目录
    dir.permission.readwrite = 'prompt'
    file.permission.readwrite = 'prompt'
    log.length = 0
    assert.deepEqual(await h.manager.cancel('task-1', { removeFile: false }), {
      fileRemoved: false,
      partsRemoved: true,
    })
    assert.deepEqual(log, ['dir:queryPermission', 'dir:requestPermission'])
    assert.deepEqual(cancelRequests(h), [
      [true, true],
      [false, true],
    ])
  })
})

describe('toPublicTask()', () => {
  test('getTask(), listTasks() and pause() pass the writing-mode fields through and strip the handles', async () => {
    // TC-180
    const h = createHarness()
    const detail = {
      ...TASK,
      fileHandle: newFile(h).handle,
      owned: true,
      writeMode: 'direct',
      directLayout: 'chunked',
      savedSize: 30,
      assembled: true,
      directoryHandle: newDirectory(h).handle,
      partsName: PARTS,
    }
    h.pool.script.get = () => ({ task: detail, chunks: [] })
    h.pool.script.list = () => [detail]
    h.pool.script.pause = () => ({ task: detail })
    const expected = {
      ...TASK,
      writeMode: 'direct',
      directLayout: 'chunked',
      savedSize: 30,
      assembled: true,
    }
    assert.deepEqual(await h.manager.getTask('task-1'), expected)
    assert.deepEqual(await h.manager.listTasks(), [expected])
    assert.deepEqual(await h.manager.pause('task-1'), expected)
  })
})

describe('partsDirectoryName()', () => {
  test('is <prefix>.<8 hex digits>.parts; the prefix is at most 48 UTF-8 bytes and never splits a character', () => {
    // TC-179
    const bytes = (/** @type {string} */ text) =>
      new TextEncoder().encode(text).byteLength
    const uuid = '3b241101-e2bb-4255-8caf-4136c566a962'
    assert.equal(
      partsDirectoryName('demo.bin', uuid),
      'demo.bin.3b241101.parts',
    )
    // 取的是去掉连字符之后的前 8 位
    assert.equal(partsDirectoryName('x', UUID), `x.${UUID_TAG}.parts`)
    // 边界：恰好 48 字节整个留下，第 49 个字节不要
    const edge = `${'a'.repeat(48)}.3b241101.parts`
    assert.equal(partsDirectoryName('a'.repeat(48), uuid), edge)
    assert.equal(bytes(edge), 63)
    assert.equal(partsDirectoryName('a'.repeat(49), uuid), edge)
    // 2 字节的字符同理：46 个 a 加一个 é 恰好 48 字节；47 个 a 之后放不下，整个不要
    assert.equal(
      partsDirectoryName('a'.repeat(46) + 'é', uuid),
      `${'a'.repeat(46)}é.3b241101.parts`,
    )
    assert.equal(
      partsDirectoryName('a'.repeat(47) + 'é', uuid),
      `${'a'.repeat(47)}.3b241101.parts`,
    )
    // 100 个汉字：每个 3 字节，16 个恰好 48
    assert.equal(
      partsDirectoryName('汉'.repeat(100), uuid),
      `${'汉'.repeat(16)}.3b241101.parts`,
    )
    // 不切开一个字符：47 个 a 之后是一个 4 字节的 emoji，放不下就整个不要
    const emoji = `${'a'.repeat(47)}.3b241101.parts`
    assert.equal(partsDirectoryName('a'.repeat(47) + '😀' + 'b', uuid), emoji)
    assert.equal(
      partsDirectoryName('😀'.repeat(13), uuid),
      `${'😀'.repeat(12)}.3b241101.parts`,
    )
    // 整个名字不超过 63 字节，也不带路径分隔符
    for (const name of [
      '',
      'a',
      'a'.repeat(48),
      'a'.repeat(47) + 'é',
      '汉'.repeat(100),
      '😀'.repeat(13),
    ]) {
      const result = partsDirectoryName(name, uuid)
      assert.ok(bytes(result) <= 63, name)
      assert.ok(result.endsWith('.3b241101.parts'), result)
      assert.equal(/[/\\]/.test(result), false, result)
    }
  })
})

/* ------------------------- T12：manager 与真实 core 的进程内联调 ------------------------- */

/** @typedef {import('./helpers/fake-worker.js').FakeWorker} FakeWorker */

const MiB = 1024 * 1024
/** 联调用例的分片大小 */
const CHUNK = 10 * MiB
const TERMINALS = ['completed', 'paused', 'cancelled', 'error']
/** 联调里不让 manager 的请求超时掺和：一次运行要多久由假时钟决定 */
const NO_HURRY = 60 * 60 * 1000

/** 30 MiB 的确定性内容，只生成一次 */
let bigContent = /** @type {Uint8Array | null} */ (null)
function content30() {
  bigContent ??= contentOf(30 * MiB)
  return bigContent
}

/**
 * 进程内联调的装置：假时钟、内存 store、假锁，以及建在它们上面的任意多个 manager。
 * 每个 manager 的 `createWorker` 给它一个 `createInProcessWorker`，也就是一个真实的 core；
 * 它们共用同一个 store 与同一组锁，是「同一个页面里的几个 manager」的等价物。
 *
 * `writeMode` 缺省是 `'buffered'`，与 `createHarness()` 同一个约定：第一期的联调用例守的是缓冲写盘的行为不变
 * （架构 5.3），而库的缺省是 `'direct'`。直接写盘的用例显式传 `writeMode`；要测库自己的缺省时传 `writeMode: undefined`。
 *
 * @param {{ locks?: boolean, wrapStore?: (store: import('../src/types.js').Store) => import('../src/types.js').Store }} [options]
 *   `locks` 为假时 core 没有 Web Locks。`wrapStore` 给了时，交给 core 的是它包过一层的 store，用来按条件弄坏某个方法；
 *   `memory` 仍是原来那一个，断言照旧读它
 */
function createIntegration(options = {}) {
  const withLocks = options.locks ?? true
  const clock = createFakeClock()
  const memory = createMemoryStore()
  const store = options.wrapStore?.(memory.store) ?? memory.store
  const fakeLocks = createFakeLocks()
  /** @type {FakeWorker[]} 每个 manager 建出的进程内 Worker，按创建顺序 */
  const workers = []
  /** @type {import('./helpers/fake-fetch.js').FetchLike} */
  let fetchImpl = () =>
    Promise.reject(new TypeError('no server mounted in this test'))

  /** @param {Record<string, any>} [managerOptions] */
  const createManager = (managerOptions = {}) =>
    createDownloadManager({
      createWorker: () => {
        const worker = createInProcessWorker({
          store,
          locks: withLocks
            ? /** @type {LockManager} */ (/** @type {any} */ (fakeLocks.locks))
            : null,
          fetchImpl,
          clock,
        })
        workers.push(worker)
        return /** @type {any} */ (worker)
      },
      requestTimeoutMs: NO_HURRY,
      env: {
        ...fullEnv(),
        setTimeout: clock.setTimer,
        clearTimeout: clock.clearTimer,
        crypto: FAKE_CRYPTO,
      },
      writeMode: 'buffered',
      ...managerOptions,
    })

  return {
    clock,
    memory,
    locks: fakeLocks,
    workers,
    createManager,
    /**
     * 挂上服务器。返回的 `options` 就是服务器每次请求时读取的那份对象，测试可以中途改它。
     *
     * @param {Uint8Array} content
     * @param {import('./helpers/fake-fetch.js').FakeServerOptions} [serverOptions]
     */
    serve(content, serverOptions = {}) {
      const live = { ...serverOptions, clock }
      const server = createFakeServer(content, live)
      fetchImpl = server.fetch
      return { server, options: live }
    },
  }
}

/**
 * 反复推进假时钟，直到 `check()` 有结果。联调用例里用它等一次运行的终态事件。
 *
 * @template T
 * @param {ReturnType<typeof createFakeClock>} clock
 * @param {() => T | false | undefined | null} check
 * @param {number} [limit]
 * @returns {Promise<T>}
 */
async function until(clock, check, limit = 300) {
  for (let rounds = 0; ; rounds++) {
    const found = check()
    if (found !== undefined && found !== false && found !== null) {
      return found
    }
    assert.ok(rounds < limit, 'gave up waiting for a condition')
    await clock.advance(1000)
  }
}

/** 收到的终态事件，每一项是 `[事件名, 任务 id]` */
function terminalsOf(/** @type {ReturnType<typeof collect>} */ events) {
  return events.seen
    .filter(([name]) => TERMINALS.includes(name))
    .map(([name, payload]) => [name, payload.id])
}

/**
 * 服务器收到的全部 `Range`，每一项是 `[起点, 终点]`（闭区间），按起点与终点升序。
 *
 * @param {{ requests: any[] }} server
 */
function rangesOf(server) {
  return server.requests
    .map((request) => [request.start, request.end])
    .sort(
      (/** @type {number[]} */ a, /** @type {number[]} */ b) =>
        a[0] - b[0] || a[1] - b[1],
    )
}

/**
 * @param {Uint8Array} actual
 * @param {Uint8Array} expected
 */
function assertSameBytes(actual, expected) {
  assert.equal(actual.byteLength, expected.byteLength, 'the file size differs')
  for (let i = 0; i < expected.byteLength; i++) {
    if (actual[i] !== expected[i]) {
      assert.fail(`the file differs at byte ${i}`)
    }
  }
}

/** 全部 Worker 收到的 `start` 命令，按发出顺序 */
function startMessagesOf(
  /** @type {ReturnType<typeof createIntegration>} */ h,
) {
  return h.workers.flatMap((worker) => worker.sentOf('start'))
}

/**
 * 让 `manager` 上运行中的 `task-1` 在取消时清理落库失败：删记录那一次 `apply` 被注入失败，
 * `cancel()` 以 `ERR_STORAGE` 结束。调用方先保证其余分片都已落库，注入的那一次才是取消时的那一次。
 *
 * @param {ReturnType<typeof createIntegration>} h
 * @param {import('../src/types.js').DownloadManager} manager
 * @returns {Promise<DownloadError>}
 */
async function cancelWhileCleanupFails(h, manager) {
  h.memory.failApplies.add(h.memory.applies.length + 1)
  return driveToError(
    h.clock,
    manager.cancel('task-1', { removeFile: false }),
    'ERR_STORAGE',
  )
}

describe('manager × real core, in process', () => {
  test('resumes a task paused by a 401 with the chunk size it was created with', async () => {
    // TC-174
    const h = createIntegration()
    const content = content30()
    const { server, options } = h.serve(content, {
      failStarts: [CHUNK],
      failStatus: 401,
    })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)

    await manager.start(
      newTask(file, { fileSize: content.byteLength, chunkSize: CHUNK }),
    )
    // 第二片 401：同批其余两片下完之后暂停，带着 ERR_HTTP
    const paused = await until(h.clock, () => events.of('paused')[0])
    assert.equal(paused.reason, 'error')
    assert.ok(paused.error instanceof DownloadError)
    assert.equal(paused.error.code, 'ERR_HTTP')
    assert.equal(paused.error.httpStatus, 401)
    assert.deepEqual(
      [paused.task.mergedSize, paused.task.bufferedSize, paused.task.loaded],
      [0, 20 * MiB, 20 * MiB],
    )
    assert.equal((await manager.getTask('task-1'))?.chunkSize, CHUNK)

    options.failStarts = []
    await driveToValue(h.clock, manager.resume('task-1', { url: URL_ }))
    const completed = await until(h.clock, () => events.of('completed')[0])
    assert.equal(completed.task.loaded, content.byteLength)
    assert.deepEqual(
      events.of('started').map((payload) => [payload.resumed, payload.reset]),
      [
        [false, false],
        [true, false],
      ],
    )
    // 每次运行有且只有一个终态事件
    assert.deepEqual(terminalsOf(events), [
      ['paused', 'task-1'],
      ['completed', 'task-1'],
    ])

    // 全程的 Range 都按 10 MiB 分片：第一轮三片（10 MiB 起点的那片是 401），续传只补那一片
    assert.deepEqual(rangesOf(server), [
      [0, CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [2 * CHUNK, 3 * CHUNK - 1],
    ])

    // 第二条 start 消息的 task 没有 chunkSize：分片大小取自记录
    const starts = startMessagesOf(h)
    assert.equal(starts.length, 2)
    assert.equal(starts[0].task.chunkSize, CHUNK)
    assert.equal('chunkSize' in starts[1].task, false)
    assert.equal(starts[1].task.id, 'task-1')

    assertSameBytes(file.content, content)
    assert.deepEqual(await manager.listTasks(), [])
  })

  test('resumes on another manager with different defaults, still on the recorded chunk size', async () => {
    // TC-175
    const h = createIntegration()
    const content = content30()
    const { server, options } = h.serve(content, {
      failStarts: [CHUNK],
      failStatus: 401,
    })
    const file = createFakeFile({ exists: false })
    // 10 MiB 来自这个 manager 的 defaults，任务描述里没有
    const first = h.createManager({ defaults: { chunkSize: CHUNK } })
    const firstEvents = collect(first)

    await first.start(newTask(file, { fileSize: content.byteLength }))
    const paused = await until(h.clock, () => firstEvents.of('paused')[0])
    assert.equal(paused.error?.code, 'ERR_HTTP')
    assert.deepEqual(terminalsOf(firstEvents), [['paused', 'task-1']])
    assert.equal((await first.getTask('task-1'))?.chunkSize, CHUNK)

    // 换一个 defaults.chunkSize 不同的 manager 续传：记录值优先，defaults 只影响新任务
    options.failStarts = []
    const second = h.createManager({ defaults: { chunkSize: 20 * MiB } })
    const secondEvents = collect(second)
    const sentBefore = server.requests.length
    await driveToValue(h.clock, second.resume('task-1', { url: URL_ }))
    const completed = await until(
      h.clock,
      () => secondEvents.of('completed')[0],
    )
    assert.equal(completed.task.loaded, content.byteLength)
    assert.equal(secondEvents.of('started')[0].resumed, true)
    assert.deepEqual(terminalsOf(secondEvents), [['completed', 'task-1']])
    // 续传只补 401 的那一片，长度仍是 10 MiB，而不是新 manager 的 20 MiB
    assert.deepEqual(
      server.requests
        .slice(sentBefore)
        .map((request) => [request.start, request.end]),
      [[CHUNK, 2 * CHUNK - 1]],
    )
    assert.deepEqual(rangesOf(server), [
      [0, CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [2 * CHUNK, 3 * CHUNK - 1],
    ])
    // 两条 start 消息的 task 都不带 chunkSize：第一条的 10 MiB 来自 defaults，第二条什么都没带
    const starts = startMessagesOf(h)
    assert.equal(starts.length, 2)
    for (const start of starts) {
      assert.equal('chunkSize' in start.task, false)
    }
    assert.deepEqual(
      starts.map((start) => start.defaults.chunkSize),
      [CHUNK, 20 * MiB],
    )
    // 续传用的是记录里的句柄与 owned
    assert.deepEqual(
      [starts[1].task.fileHandle, starts[1].task.owned],
      [file.handle, true],
    )

    assertSameBytes(file.content, content)
    assert.deepEqual(await second.listTasks(), [])
  })

  test('pauses a running task, then resumes it to completion', async () => {
    // TC-163 ③ 的联调：等到运行以 paused 结束，给当前快照；记录保留，续传补齐剩下的部分
    const h = createIntegration()
    const content = contentOf(CHUNK)
    const { server, options } = h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)
    await manager.start(newTask(file, { fileSize: content.byteLength }))
    // 唯一的一片停在在途
    await until(h.clock, () => server.requests.length === 1)

    const snapshot = await driveToValue(h.clock, manager.pause('task-1'))
    const paused = await until(h.clock, () => events.of('paused')[0])
    assert.equal(paused.reason, 'user')
    assert.equal('error' in paused, false)
    assert.deepEqual(snapshot, paused.task)
    assert.ok(snapshot, 'a paused task still has a record')
    assert.deepEqual(
      [
        snapshot.loaded,
        snapshot.mergedSize,
        snapshot.bufferedSize,
        snapshot.fileSize,
      ],
      [0, 0, 0, CHUNK],
    )
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    // 记录保留：任务仍在未完成列表里，文件没被动过
    assert.deepEqual(await manager.listTasks(), [snapshot])
    assert.deepEqual(file.log(), ['getFile'])

    options.stallStarts = []
    await driveToValue(h.clock, manager.resume('task-1', { url: URL_ }))
    const completed = await until(h.clock, () => events.of('completed')[0])
    assert.equal(completed.task.loaded, CHUNK)
    assert.deepEqual(
      events.of('started').map((payload) => [payload.resumed, payload.reset]),
      [
        [false, false],
        [true, false],
      ],
    )
    assert.deepEqual(terminalsOf(events), [
      ['paused', 'task-1'],
      ['completed', 'task-1'],
    ])
    // 第一轮的请求随暂停中止，续传重发同一片
    assert.deepEqual(rangesOf(server), [
      [0, CHUNK - 1],
      [0, CHUNK - 1],
    ])
    assertSameBytes(file.content, content)
    assert.deepEqual(await manager.listTasks(), [])
  })

  test('cancels a running task without ever seeing ERR_ALREADY_RUNNING', async () => {
    // TC-176：运行中的取消不重新取锁
    const h = createIntegration()
    const content = content30()
    const { server } = h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)

    const task = newTask(file, {
      fileSize: content.byteLength,
      chunkSize: CHUNK,
    })
    await manager.start(task)
    // 任务确实在运行：三片请求发出（第一片停在在途），记录在库里
    await until(h.clock, () => server.requests.length === 3)
    assert.notEqual(await manager.getTask('task-1'), null)

    assert.deepEqual(await driveToValue(h.clock, manager.cancel('task-1')), {
      fileRemoved: true,
    })
    assert.deepEqual(events.of('cancelled'), [
      { id: 'task-1', fileRemoved: true },
    ])
    assert.deepEqual(terminalsOf(events), [['cancelled', 'task-1']])
    // 全程没有 ERR_ALREADY_RUNNING：没有 error 事件，也没有 workererror
    assert.deepEqual(events.of('error'), [])
    assert.deepEqual(events.of('workererror'), [])

    // 文件是本库的，删掉了；记录与分片也没了
    assert.deepEqual(file.log(), ['getFile', 'queryPermission', 'remove'])
    assert.equal(file.exists, false)
    assert.deepEqual(await manager.listTasks(), [])
    assert.equal(await manager.getTask('task-1'), null)
    assert.equal(await h.memory.store.getTask('task-1'), undefined)
    // id、文件与任务锁都空出来了：同一个任务可以立刻重新开始，再取消一次
    await driveToValue(h.clock, manager.start(task))
    await until(h.clock, () => server.requests.length === 6)
    assert.deepEqual(await driveToValue(h.clock, manager.cancel('task-1')), {
      fileRemoved: true,
    })
    assert.deepEqual(events.of('cancelled'), [
      { id: 'task-1', fileRemoved: true },
      { id: 'task-1', fileRemoved: true },
    ])
  })

  test('forgets a task whose cancel failed in cleanup, so nothing lingers as running', async () => {
    // 审查 R2 的联调：运行中的任务取消时，Worker 的清理落库失败 → 应答 ERR_STORAGE、不发 cancelled。
    // manager 仍要把 id 移出运行集合，否则同一 id 的 start() 被挡住、destroy() 发出不属实的 paused。
    // 审查 R7（用户裁决，做法一）：Worker 补发的 paused 是这次运行唯一的终态事件
    const h = createIntegration()
    const content = contentOf(2 * CHUNK)
    // 第一片一直停在在途，第二片正常下完
    const { server } = h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)
    const task = newTask(file, {
      fileSize: content.byteLength,
      chunkSize: CHUNK,
    })
    await manager.start(task)
    // 第二片已落库：之后除了取消时的清理，不再有落库
    await until(h.clock, () => h.memory.chunkStarts('task-1').length === 1)

    const error = await cancelWhileCleanupFails(h, manager)
    assert.match(error.message, /Injected failure on apply/)
    // Worker 没有发 cancelled；补发的 paused 带着落库的错误，是这次运行唯一的终态事件
    assert.deepEqual(events.of('cancelled'), [])
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    const paused = events.of('paused')[0]
    assert.ok(paused)
    assert.equal(paused.reason, 'error')
    assert.ok(paused.error instanceof DownloadError)
    assert.equal(paused.error.code, 'ERR_STORAGE')
    // 快照是清理失败之后还留在库里的那一份；记录与分片都还在
    assert.deepEqual(
      [paused.task.mergedSize, paused.task.bufferedSize, paused.task.loaded],
      [0, CHUNK, CHUNK],
    )
    assert.deepEqual(paused.task, events.of('progress').at(-1)?.task)
    assert.notEqual(h.memory.task('task-1'), undefined)
    assert.deepEqual(h.memory.chunkStarts('task-1'), [CHUNK])

    // 运行集合里已经没有它：同一 id 的 start() 不被挡住，按记录续传
    await driveToValue(h.clock, manager.start(task))
    assert.deepEqual(
      events.of('started').map((payload) => [payload.resumed, payload.reset]),
      [
        [false, false],
        [true, false],
      ],
    )
    // 续传只请求缺口那一片，它仍停在在途
    await until(h.clock, () => server.requests.length === 3)

    // 再失败一次，然后 destroy()：第二次运行同样以补发的 paused 结束，每次运行恰好一个终态事件；
    // 运行集合里没有它，destroy() 不再为它发 paused
    await cancelWhileCleanupFails(h, manager)
    manager.destroy()
    await h.clock.flush()
    assert.deepEqual(terminalsOf(events), [
      ['paused', 'task-1'],
      ['paused', 'task-1'],
    ])

    // 记录还在：再取消一次就能完成。这里换一个 manager，它读的是同一条记录
    const next = h.createManager()
    const nextEvents = collect(next)
    assert.deepEqual(await driveToValue(h.clock, next.cancel('task-1')), {
      fileRemoved: true,
    })
    assert.deepEqual(nextEvents.of('cancelled'), [
      { id: 'task-1', fileRemoved: true },
    ])
    assert.deepEqual(await next.listTasks(), [])
    assert.equal(await h.memory.store.getTask('task-1'), undefined)
  })

  test('fills in the task of the pause the worker posts after a failed cleanup with the snapshot it remembers', async () => {
    // 审查 R7 的细节 2：连记录都没读到时，Worker 补发的 paused 不带 task；manager 用最近一次快照补上
    /** 读记录是否失败 */
    let failReads = false
    const h = createIntegration({
      wrapStore: (store) => ({
        ...store,
        // manager 的 cancel() 在发命令之前自己先读一次记录：那一次在 cancel 命令发出之前，不受影响
        getTask: (/** @type {string} */ id) =>
          failReads &&
          h.workers.some((worker) => worker.sentOf('cancel').length > 0)
            ? Promise.reject(
                new DownloadError('ERR_STORAGE', 'Injected failure on getTask'),
              )
            : store.getTask(id),
      }),
    })
    const content = contentOf(2 * CHUNK)
    const { server } = h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)
    const task = newTask(file, {
      fileSize: content.byteLength,
      chunkSize: CHUNK,
    })
    await manager.start(task)
    await until(h.clock, () => h.memory.chunkStarts('task-1').length === 1)
    failReads = true

    const error = await driveToError(
      h.clock,
      manager.cancel('task-1', { removeFile: false }),
      'ERR_STORAGE',
    )
    assert.match(error.message, /Injected failure on getTask/)
    failReads = false

    // 这次运行唯一的终态事件是补发的 paused；task 是 manager 记住的最近一次快照
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    const paused = events.of('paused')[0]
    assert.ok(paused)
    assert.equal(paused.reason, 'error')
    assert.equal(paused.error?.code, 'ERR_STORAGE')
    assert.deepEqual(paused.task, events.of('progress').at(-1)?.task)
    assert.deepEqual(
      [paused.task.mergedSize, paused.task.bufferedSize, paused.task.loaded],
      [0, CHUNK, CHUNK],
    )

    // 记录还在，只是刚才读不回来：读取恢复之后，再取消一次就能完成
    assert.notEqual(h.memory.task('task-1'), undefined)
    assert.deepEqual(await driveToValue(h.clock, manager.cancel('task-1')), {
      fileRemoved: true,
    })
    assert.deepEqual(events.of('cancelled'), [
      { id: 'task-1', fileRemoved: true },
    ])
    // 第二条 cancelled 是取消操作的通知，不是哪次运行的终态事件
    assert.deepEqual(terminalsOf(events), [
      ['paused', 'task-1'],
      ['cancelled', 'task-1'],
    ])
    assert.deepEqual(await manager.listTasks(), [])
    assert.equal(server.requests.length, 2)
  })

  // 审查第 3 轮 N1（用户裁决，做法 (c)）：两条 cancel 在运行落定之前重叠到达时，补发只有一次，而且先于两个应答到达。
  // 认领不到补发的那条清理要等自己的回读结束才回复；分片读不回来（读要花一点时间，真实的 IndexedDB 就是这样）时
  // Worker 的事件不带 task，由 manager 用记住的最近一次快照补上——补发先到，快照还在。
  // 认领若放在回读之前，这条清理会立刻应答 ERR_STORAGE，cancel() 的 catch 把任务移出运行集合，补发就无从补 task。
  test('two overlapping cancels whose cleanup fails in storage: one paused with a task reaches the listener ahead of both ERR_STORAGE answers', async () => {
    const h = createIntegration({
      wrapStore: (store) => ({
        ...store,
        // cancel 命令发出之后，清理回读分片的那一次要到之后的任务才失败
        getChunks: (/** @type {string} */ id) =>
          h.workers.some((worker) => worker.sentOf('cancel').length > 0)
            ? /** @type {Promise<import('../src/types.js').ChunkRecord[]>} */ (
                new Promise((_, reject) =>
                  h.clock.setTimer(
                    () =>
                      reject(
                        new DownloadError(
                          'ERR_STORAGE',
                          'Injected failure on getChunks',
                        ),
                      ),
                    1000,
                  ),
                )
              )
            : store.getChunks(id),
      }),
    })
    const content = contentOf(2 * CHUNK)
    // 第一片一直停在在途，第二片正常下完
    h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    const manager = h.createManager()
    const events = collect(manager)
    /** 事件与两次 `cancel()` 的落定，按到达顺序 */
    const order = /** @type {string[]} */ ([])
    manager.on('paused', (payload) => {
      order.push(`paused ${'task' in payload ? 'with' : 'without'} a task`)
    })
    /** @type {(string | undefined)[]} */
    const outcomes = []
    /** @param {number} index 第几个 `cancel()`，从 0 数 */
    const settled = (index) => (/** @type {{ code?: string }} */ failure) => {
      outcomes[index] = failure.code ?? 'resolved'
      order.push(`cancel #${index + 1} ${failure.code ?? 'resolved'}`)
    }
    await manager.start(
      newTask(file, { fileSize: content.byteLength, chunkSize: CHUNK }),
    )
    // 第二片已落库：之后除了取消时的清理，不再有落库
    await until(h.clock, () => h.memory.chunkStarts('task-1').length === 1)
    // 接下来两次 apply 就是两条清理各自删记录的那一次：都失败
    h.memory.failApplies.add(h.memory.applies.length + 1)
    h.memory.failApplies.add(h.memory.applies.length + 2)

    // 两个 cancel() 都不等对方：两条 cancel 命令在运行落定之前先后到达 Worker
    manager.cancel('task-1', { removeFile: false }).then(undefined, settled(0))
    manager.cancel('task-1', { removeFile: false }).then(undefined, settled(1))
    await until(
      h.clock,
      () => outcomes[0] !== undefined && outcomes[1] !== undefined,
    )

    // 重叠成立：两条命令走的都是运行中的那条路径，都因清理落库失败而应答（迟到的第三条会走未运行的路径，
    // 那一次删记录成功，得到 cancelled）
    assert.deepEqual(outcomes, ['ERR_STORAGE', 'ERR_STORAGE'])
    assert.equal(
      h.workers.flatMap((worker) => worker.sentOf('cancel')).length,
      2,
    )
    // 补发恰好一条，是这次运行唯一的终态事件；两条清理都没有完成，记录还在
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    assert.deepEqual(events.of('cancelled'), [])
    assert.notEqual(h.memory.task('task-1'), undefined)
    // Worker 的事件不带 task（分片读不回来），manager 补上的是最近一次 progress 的快照
    const paused = events.of('paused')
    assert.equal(paused.length, 1)
    assert.equal(paused[0].reason, 'error')
    assert.ok(paused[0].error instanceof DownloadError)
    assert.equal(paused[0].error.code, 'ERR_STORAGE')
    assert.deepEqual(paused[0].task, events.of('progress').at(-1)?.task)
    // 补发先于两个应答到达监听器：晚于任何一个应答的话，那个应答已经让 manager 忘掉了快照
    assert.equal(order.length, 3)
    assert.equal(order[0], 'paused with a task')
    assert.deepEqual([...order.slice(1)].sort(), [
      'cancel #1 ERR_STORAGE',
      'cancel #2 ERR_STORAGE',
    ])
  })

  // 做法 (c) 接受的代价（用户裁决补的用例）：回读被挂住的那条清理在放行之前不应答，它的 cancel() 在主线程那边
  // 先以 ERR_TIMEOUT 结束；另一条清理的回读照常结束，它认领、补发、应答 ERR_STORAGE。补发仍然恰好一条、带 task。
  test('two overlapping cancels while one cleanup cannot read its chunks back: that cancel() ends with ERR_TIMEOUT, the other with ERR_STORAGE, and one paused with a task is still posted', async () => {
    /** 放行被挂住的那一次回读 */
    let open = () => {}
    /** 是否已经挂住过一次（只挂第一条清理的回读） */
    let hung = false
    const h = createIntegration({
      wrapStore: (store) => ({
        ...store,
        getChunks: (/** @type {string} */ id) => {
          if (!h.workers.some((worker) => worker.sentOf('cancel').length > 0)) {
            return store.getChunks(id)
          }
          if (!hung) {
            // 第一条清理的回读一直挂着，直到测试放行
            hung = true
            return /** @type {Promise<import('../src/types.js').ChunkRecord[]>} */ (
              new Promise((resolve, reject) => {
                open = () => store.getChunks(id).then(resolve, reject)
              })
            )
          }
          // 第二条清理的回读到之后的任务才失败
          return /** @type {Promise<import('../src/types.js').ChunkRecord[]>} */ (
            new Promise((_, reject) =>
              h.clock.setTimer(
                () =>
                  reject(
                    new DownloadError(
                      'ERR_STORAGE',
                      'Injected failure on getChunks',
                    ),
                  ),
                1000,
              ),
            )
          )
        },
      }),
    })
    const content = contentOf(2 * CHUNK)
    // 第一片一直停在在途，第二片正常下完
    h.serve(content, { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    // 请求超时调短：回读挂住的那条 cancel() 等不到应答，以 ERR_TIMEOUT 结束；另一条的应答在 1000 ms 之内到达
    const manager = h.createManager({ requestTimeoutMs: 5000 })
    const events = collect(manager)
    /** 事件与两次 `cancel()` 的落定，按到达顺序 */
    const order = /** @type {string[]} */ ([])
    manager.on('paused', (payload) => {
      order.push(`paused ${'task' in payload ? 'with' : 'without'} a task`)
    })
    /** @type {(string | undefined)[]} */
    const outcomes = []
    /** @param {number} index 第几个 `cancel()`，从 0 数 */
    const settled = (index) => (/** @type {{ code?: string }} */ failure) => {
      outcomes[index] = failure.code ?? 'resolved'
      order.push(`cancel #${index + 1} ${failure.code ?? 'resolved'}`)
    }
    await manager.start(
      newTask(file, { fileSize: content.byteLength, chunkSize: CHUNK }),
    )
    // 第二片已落库：之后除了取消时的清理，不再有落库
    await until(h.clock, () => h.memory.chunkStarts('task-1').length === 1)
    // 接下来两次 apply 就是两条清理各自删记录的那一次：都失败
    h.memory.failApplies.add(h.memory.applies.length + 1)
    h.memory.failApplies.add(h.memory.applies.length + 2)

    // 两个 cancel() 都不等对方：两条 cancel 命令在运行落定之前先后到达 Worker
    manager.cancel('task-1', { removeFile: false }).then(undefined, settled(0))
    manager.cancel('task-1', { removeFile: false }).then(undefined, settled(1))
    await until(
      h.clock,
      () => outcomes[0] !== undefined && outcomes[1] !== undefined,
    )

    // 一条 cancel() 等不到应答，以 ERR_TIMEOUT 结束；另一条 ERR_STORAGE。哪一条是哪一种取决于谁先读完分片，
    // 这里不断言；Worker 只收到两条 cancel（迟到的第三条会走未运行的路径并成功）
    assert.deepEqual([...outcomes].sort(), ['ERR_STORAGE', 'ERR_TIMEOUT'])
    assert.equal(
      h.workers.flatMap((worker) => worker.sentOf('cancel')).length,
      2,
    )
    // 补发仍然恰好一条，是这次运行唯一的终态事件；Worker 的事件不带 task，manager 补上最近一次 progress 的快照。
    // 它先于那条 ERR_STORAGE 的落定到达监听器
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    assert.deepEqual(events.of('cancelled'), [])
    const paused = events.of('paused')
    assert.equal(paused.length, 1)
    assert.equal(paused[0].reason, 'error')
    assert.ok(paused[0].error instanceof DownloadError)
    assert.equal(paused[0].error.code, 'ERR_STORAGE')
    assert.deepEqual(paused[0].task, events.of('progress').at(-1)?.task)
    assert.equal(order.length, 3)
    assert.equal(order[0], 'paused with a task')
    assert.notEqual(h.memory.task('task-1'), undefined)

    // 放行之后：被挂住的那条清理回读结束，认领不到，只补来一条迟到的应答；请求早已超时，应答被丢弃，
    // 事件与两个结局都不变
    open()
    await h.clock.flush()
    assert.deepEqual(terminalsOf(events), [['paused', 'task-1']])
    assert.deepEqual(events.of('cancelled'), [])
    assert.equal(order.length, 3)
    assert.deepEqual([...outcomes].sort(), ['ERR_STORAGE', 'ERR_TIMEOUT'])
  })

  test('rejects ERR_ALREADY_RUNNING for a task another manager of the page is running', async () => {
    // 架构 B6 / 2.5【修订】：另一个标签页正在运行 → Worker 的锁检查回复 ERR_ALREADY_RUNNING，原样 reject
    const h = createIntegration()
    const file = createFakeFile({ exists: false })
    const { server } = h.serve(contentOf(1000), { stallStarts: [0] })
    const owner = h.createManager()
    const other = h.createManager()
    const otherEvents = collect(other)
    await owner.start(newTask(file, { fileSize: 1000, chunkSize: 1000 }))
    // 唯一的一片停在在途：任务锁在 owner 的 Worker 手里
    await until(h.clock, () => server.requests.length === 1)

    const pausing = await expectDownloadError(
      other.pause('task-1'),
      'ERR_ALREADY_RUNNING',
    )
    const cancelling = await expectDownloadError(
      other.cancel('task-1'),
      'ERR_ALREADY_RUNNING',
    )
    assert.deepEqual(
      [pausing.message, cancelling.message],
      [
        'Task task-1 is already running in another tab',
        'Task task-1 is already running in another tab',
      ],
    )
    // 不发 cancelled，记录与文件都没动。cancel() 发消息之前按记录确认了一次权限（已授权，只是一次查询）
    assert.deepEqual(otherEvents.seen, [])
    assert.notEqual(await owner.getTask('task-1'), null)
    assert.deepEqual(file.log(), ['getFile', 'queryPermission'])

    // 运行它的那个 manager 取消之后，一切照常
    assert.deepEqual(await driveToValue(h.clock, owner.cancel('task-1')), {
      fileRemoved: true,
    })
    assert.deepEqual(await other.listTasks(), [])
  })

  test('answers pause with the snapshot instead when Web Locks are missing', async () => {
    // 没有锁就探测不到另一个标签页：pause() 退回「返回快照」（写进 README 的限制）
    const h = createIntegration({ locks: false })
    const file = createFakeFile({ exists: false })
    const { server } = h.serve(contentOf(1000), { stallStarts: [0] })
    const owner = h.createManager()
    const other = h.createManager()
    await owner.start(newTask(file, { fileSize: 1000, chunkSize: 1000 }))
    await until(h.clock, () => server.requests.length === 1)
    const snapshot = await driveToValue(h.clock, other.pause('task-1'))
    assert.deepEqual(snapshot, await owner.getTask('task-1'))
    await driveToValue(h.clock, owner.cancel('task-1'))
  })
})

/* -------------- T5、T9（第二期）：写入方式经真实 core 的联调 -------------- */

describe('manager × real core, in process · writing modes', () => {
  /** 一条目录模式的任务：`demo.bin`，30 MiB，10 MiB 一片 */
  function directoryJob(/** @type {Uint8Array} */ content) {
    return {
      id: 'task-1',
      url: URL_,
      fileName: 'demo.bin',
      fileSize: content.byteLength,
      chunkSize: CHUNK,
    }
  }

  test('a directory-mode task runs from start to completed as chunked direct writing', async () => {
    // TC-182
    const h = createIntegration()
    const content = content30()
    const { server } = h.serve(content)
    const dir = /** @type {any} */ (createFakeDirectory())
    const manager = h.createManager({
      writeMode: undefined,
      pickDirectory: () => Promise.resolve(dir.handle),
    })
    const events = collect(manager)
    const first = await manager.start(directoryJob(content))
    assert.deepEqual(
      [first.writeMode, first.directLayout, first.assembled, first.savedSize],
      ['direct', 'chunked', false, 0],
    )
    const started = events.of('started')[0]
    assert.deepEqual(
      [started.task.writeMode, started.task.directLayout],
      ['direct', 'chunked'],
    )
    // 发给 Worker 的 start 消息；占位文件已建，分块目录建在它旁边
    const { task: sent } = startMessagesOf(h)[0]
    const partsName = sent.partsName
    assert.deepEqual(
      [
        sent.writeMode,
        sent.directLayout,
        sent.directoryHandle,
        typeof partsName,
      ],
      ['direct', 'chunked', dir.handle, 'string'],
    )
    assert.deepEqual(
      [
        dir.file('demo.bin').exists,
        dir.file('demo.bin').size,
        [...dir.directories.keys()],
      ],
      [true, 0, [partsName]],
    )

    const completed = await until(h.clock, () => events.of('completed')[0])
    const { task } = completed
    assert.deepEqual(
      [
        task.writeMode,
        task.directLayout,
        task.assembled,
        task.loaded,
        task.savedSize,
        task.mergedSize,
        task.bufferedSize,
      ],
      [
        'direct',
        'chunked',
        true,
        content.byteLength,
        content.byteLength,
        content.byteLength,
        0,
      ],
    )
    // 分块直写：chunks 表自始至终没有分片
    assert.deepEqual(h.memory.chunkStarts('task-1'), [])
    assert.equal(h.memory.putChunksBytes, 0)
    // 拼接完：目标文件内容正确，分块目录删干净，记录删掉，没有留下打开的流
    assertSameBytes(dir.file('demo.bin').content, content)
    assert.equal(dir.directories.size, 0)
    assert.equal(dir.openStreams(), 0)
    assert.equal(h.memory.task('task-1'), undefined)
    assert.deepEqual(await manager.listTasks(), [])
    assert.deepEqual(terminalsOf(events), [['completed', 'task-1']])
    assert.deepEqual(rangesOf(server), [
      [0, CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [2 * CHUNK, 3 * CHUNK - 1],
    ])
  })

  test('resuming a chunked direct task keeps the parts written before, refuses a different writeMode, and asks only for the rest', async () => {
    // TC-167（联调的那一半）
    const h = createIntegration()
    const content = content30()
    const { server, options } = h.serve(content, {
      failStarts: [CHUNK],
      failStatus: 401,
    })
    const dir = /** @type {any} */ (createFakeDirectory())
    const manager = h.createManager({
      writeMode: undefined,
      pickDirectory: () => Promise.resolve(dir.handle),
    })
    const events = collect(manager)
    await manager.start(directoryJob(content))
    const paused = await until(h.clock, () => events.of('paused')[0])
    assert.equal(paused.error.code, 'ERR_HTTP')
    // 两端的两片各写满一个窗口、已经提交；中间那一片是 401。目标文件还是空的占位文件
    assert.deepEqual(
      [
        paused.task.loaded,
        paused.task.savedSize,
        paused.task.mergedSize,
        paused.task.assembled,
      ],
      [2 * CHUNK, 2 * CHUNK, CHUNK, false],
    )
    const partsName = startMessagesOf(h)[0].task.partsName
    const parts = /** @type {any} */ (dir.dir(partsName))
    assert.ok(parts, 'the parts directory exists')
    assert.deepEqual([...parts.files.keys()].sort(), ['part-0', 'part-2'])
    assert.deepEqual(
      [parts.file('part-0').size, parts.file('part-2').size],
      [CHUNK, CHUNK],
    )
    assert.equal(dir.file('demo.bin').size, 0)
    assert.deepEqual(h.memory.chunkStarts('task-1'), [])
    // 对外的快照透出四个新字段，不带句柄与分块目录的名字
    const [listed] = await manager.listTasks()
    assert.ok(listed, 'the paused task is still listed')
    assert.deepEqual(
      [
        listed.writeMode,
        listed.directLayout,
        listed.savedSize,
        listed.assembled,
      ],
      ['direct', 'chunked', 2 * CHUNK, false],
    )
    assert.deepEqual(
      ['fileHandle', 'owned', 'directoryHandle', 'partsName'].filter(
        (key) => key in listed,
      ),
      [],
    )

    // 续传时给的 writeMode 与记录不同：Worker 回 ERR_INVALID_TASK，分块目录原样
    options.failStarts = []
    const before = server.requests.length
    await expectDownloadError(
      manager.start({ id: 'task-1', url: URL_, writeMode: 'buffered' }),
      'ERR_INVALID_TASK',
    )
    assert.equal(startMessagesOf(h).at(-1).task.writeMode, 'buffered')
    assert.deepEqual([...dir.directories.keys()], [partsName])
    // 不给 writeMode：消息里没有这个键，也不补落盘机制的键；只请求缺的那一片
    const resumed = await driveToValue(
      h.clock,
      manager.resume('task-1', { url: URL_ }),
    )
    assert.equal(resumed.writeMode, 'direct')
    const again = startMessagesOf(h).at(-1).task
    assert.deepEqual(
      ['writeMode', 'directLayout', 'directoryHandle', 'partsName'].map(
        (key) => key in again,
      ),
      [false, false, false, false],
    )
    const completed = await until(h.clock, () => events.of('completed')[0])
    assert.deepEqual(
      [
        completed.task.assembled,
        completed.task.loaded,
        completed.task.savedSize,
      ],
      [true, content.byteLength, content.byteLength],
    )
    assert.deepEqual(
      server.requests
        .slice(before)
        .map((request) => [request.start, request.end]),
      [[CHUNK, 2 * CHUNK - 1]],
    )
    assertSameBytes(dir.file('demo.bin').content, content)
    assert.equal(dir.directories.size, 0)
    assert.equal(dir.openStreams(), 0)
    assert.deepEqual(terminalsOf(events), [
      ['paused', 'task-1'],
      ['completed', 'task-1'],
    ])
  })

  test('cancelling a running chunked direct task removes the parts directory and says so', async () => {
    const h = createIntegration()
    const content = content30()
    h.serve(content, { stallStarts: [0] })
    const dir = /** @type {any} */ (createFakeDirectory())
    const manager = h.createManager({
      writeMode: undefined,
      pickDirectory: () => Promise.resolve(dir.handle),
    })
    const events = collect(manager)
    await manager.start(directoryJob(content))
    // 第一片停在在途，另外两片写满了各自的窗口
    await until(h.clock, () =>
      events.of('progress').some(({ task }) => task.savedSize === 2 * CHUNK),
    )
    assert.equal(dir.directories.size, 1)
    assert.deepEqual(await driveToValue(h.clock, manager.cancel('task-1')), {
      fileRemoved: true,
      partsRemoved: true,
    })
    assert.deepEqual(events.of('cancelled'), [
      { id: 'task-1', fileRemoved: true, partsRemoved: true },
    ])
    assert.deepEqual(
      [dir.file('demo.bin').exists, dir.directories.size, dir.openStreams()],
      [false, 0, 0],
    )
    assert.deepEqual(await manager.listTasks(), [])
    assert.deepEqual(terminalsOf(events), [['cancelled', 'task-1']])
  })

  test("a manager created with writeMode: 'buffered' keeps a directory-mode task on buffered writing", async () => {
    const h = createIntegration()
    const content = content30()
    h.serve(content)
    const dir = /** @type {any} */ (createFakeDirectory())
    const manager = h.createManager({
      writeMode: 'buffered',
      pickDirectory: () => Promise.resolve(dir.handle),
    })
    const events = collect(manager)
    const first = await manager.start(directoryJob(content))
    assert.deepEqual(
      [first.writeMode, first.directLayout, first.assembled],
      ['buffered', null, false],
    )
    await until(h.clock, () => events.of('completed')[0])
    assertSameBytes(dir.file('demo.bin').content, content)
    assert.equal(dir.directories.size, 0)
    assert.ok(h.memory.putChunksBytes > 0)
  })
  test('a task that only gives a fileHandle runs from start to completed as single-file direct writing', async () => {
    // TC-183
    const h = createIntegration()
    const content = content30()
    const { server } = h.serve(content)
    const file = /** @type {any} */ (createFakeFile({ exists: false }))
    const manager = h.createManager({ writeMode: undefined })
    const events = collect(manager)
    const first = await manager.start(
      newTask(file, { fileSize: content.byteLength, chunkSize: CHUNK }),
    )
    assert.deepEqual(
      [first.writeMode, first.directLayout, first.assembled, first.savedSize],
      ['direct', 'single-file', false, 0],
    )
    const started = events.of('started')[0]
    assert.deepEqual(
      [started.task.writeMode, started.task.directLayout],
      ['direct', 'single-file'],
    )
    // 发给 Worker 的 start 消息：带写入方式与落盘机制，不带目录句柄与分块目录的名字
    const { task: sent } = startMessagesOf(h)[0]
    assert.deepEqual(
      [
        sent.writeMode,
        sent.directLayout,
        'directoryHandle' in sent,
        'partsName' in sent,
      ],
      ['direct', 'single-file', false, false],
    )

    const completed = await until(h.clock, () => events.of('completed')[0])
    const { task } = completed
    assert.deepEqual(
      [
        task.writeMode,
        task.directLayout,
        task.assembled,
        task.loaded,
        task.savedSize,
        task.mergedSize,
        task.bufferedSize,
      ],
      [
        'direct',
        'single-file',
        false,
        content.byteLength,
        content.byteLength,
        content.byteLength,
        0,
      ],
    )
    // chunks 表自始至终没有分片
    assert.deepEqual(h.memory.chunkStarts('task-1'), [])
    assert.equal(h.memory.putChunksBytes, 0)
    // 目标文件内容正确，记录删掉，没有留下打开的流；没有分块目录可删
    assertSameBytes(file.content, content)
    assert.equal(file.openStreams, 0)
    assert.equal(h.memory.task('task-1'), undefined)
    assert.deepEqual(await manager.listTasks(), [])
    assert.deepEqual(terminalsOf(events), [['completed', 'task-1']])
    assert.deepEqual(rangesOf(server), [
      [0, CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [2 * CHUNK, 3 * CHUNK - 1],
    ])
  })

  test('a save-as task runs from start to completed as single-file direct writing too', async () => {
    // TC-161 的联调：文件句柄来自另存为的选择器，同样拿不到目录句柄
    const h = createIntegration()
    const content = content30()
    h.serve(content)
    const file = /** @type {any} */ (createFakeFile({ exists: false }))
    /** @type {any[][]} 另存为选择器收到的每一次调用 */
    const pickerCalls = []
    const manager = h.createManager({
      writeMode: undefined,
      env: {
        ...fullEnv(),
        showSaveFilePicker: (/** @type {any} */ options) => {
          pickerCalls.push([options])
          return file.handle
        },
        setTimeout: h.clock.setTimer,
        clearTimeout: h.clock.clearTimer,
        crypto: FAKE_CRYPTO,
      },
    })
    const events = collect(manager)
    const first = await manager.start({
      id: 'task-1',
      url: URL_,
      fileName: 'demo.bin',
      fileSize: content.byteLength,
      chunkSize: CHUNK,
      pickerMode: 'save-file',
    })
    assert.deepEqual(
      [first.writeMode, first.directLayout, first.assembled],
      ['direct', 'single-file', false],
    )
    // 选择器弹了一次，带建议的文件名；文件这时还不存在，内容将是本库写出来的，所以 owned 是真
    assert.deepEqual(pickerCalls, [[{ suggestedName: 'demo.bin' }]])
    assert.deepEqual(
      [startMessagesOf(h)[0].task.owned, file.exists],
      [true, false],
    )
    const completed = await until(h.clock, () => events.of('completed')[0])
    assert.deepEqual(
      [
        completed.task.writeMode,
        completed.task.directLayout,
        completed.task.savedSize,
        completed.task.mergedSize,
      ],
      ['direct', 'single-file', content.byteLength, content.byteLength],
    )
    assert.deepEqual(h.memory.chunkStarts('task-1'), [])
    assertSameBytes(file.content, content)
    assert.equal(file.openStreams, 0)
    assert.deepEqual(await manager.listTasks(), [])
    assert.deepEqual(terminalsOf(events), [['completed', 'task-1']])
  })
})
