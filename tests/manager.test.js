import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { DownloadError } from '../src/errors.js'
import { createDownloadManager, isSupported } from '../src/manager.js'
import { driveToError, expectDownloadError, track } from './helpers/expect.js'
import { createFakeClock } from './helpers/fake-clock.js'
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
  }
  const manager = createDownloadManager({
    createWorker: pool.createWorker,
    requestTimeoutMs: TIMEOUT,
    env,
    ...options,
  })
  return {
    manager,
    clock,
    pool,
    logs,
    env,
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
    h.pool.script.get = () => ({ task: { ...TASK, owned: false }, chunks: [] })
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
      task: { ...TASK, mergedSize: 40 },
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
