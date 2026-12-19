import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { DownloadError } from '../src/errors.js'
import { createDownloadManager, isSupported } from '../src/manager.js'
import { driveToError, expectDownloadError, track } from './helpers/expect.js'
import { createFakeClock } from './helpers/fake-clock.js'
import {
  createFakeDirectory,
  createFakeFile,
  createFakePickers,
} from './helpers/fake-fs.js'
import { createFakeWorkerPool } from './helpers/fake-worker.js'

/** manager 选项里的请求超时（毫秒）。定时器来自假时钟，所以超时只在 `clock.advance()` 时发生 */
const TIMEOUT = 1000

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
  }
  const manager = createDownloadManager({
    createWorker: pool.createWorker,
    requestTimeoutMs: TIMEOUT,
    env,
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
      ['[large-file-download-in-web]', '→', { type: 'list', requestId: 1 }],
      [
        '[large-file-download-in-web]',
        '←',
        { type: 'reply', requestId: 1, ok: true, result: [] },
      ],
    ])
  })

  test('logs nothing when debug is false', async () => {
    const h = createHarness()
    h.pool.script.list = () => []
    await h.manager.listTasks()
    assert.deepEqual(h.logs, [])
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
