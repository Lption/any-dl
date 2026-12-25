import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeClock } from './helpers/fake-clock.js'
import { catchDownloadError, expectDownloadError } from './helpers/expect.js'
import {
  DownloadError,
  ERROR_CODES,
  isDownloadError,
  toDownloadError,
} from '../src/errors.js'
import { CONSTANTS, DEFAULTS, resolveRunOptions } from '../src/defaults.js'
import {
  COMMANDS,
  TERMINAL_EVENTS,
  WORKER_EVENTS,
  createRequestTracker,
  deserializeError,
  isCommand,
  serializeError,
} from '../src/protocol.js'
import { createEmitter } from '../src/emitter.js'

/** @typedef {import('../src/types.js').ReplyMessage} ReplyMessage */
/** @typedef {import('../src/types.js').RunOptions} RunOptions */
/** @typedef {import('../src/types.js').RunOptionDefaults} RunOptionDefaults */

describe('ERROR_CODES', () => {
  // TC-019
  it('lists exactly the 22 codes of the error model, frozen', () => {
    const expected = [
      'ERR_NOT_SUPPORTED',
      'ERR_INVALID_TASK',
      'ERR_PICKER_ABORTED',
      'ERR_PERMISSION_DENIED',
      'ERR_FILE_EXISTS',
      'ERR_FILE_IN_USE',
      'ERR_ALREADY_RUNNING',
      'ERR_TASK_NOT_FOUND',
      'ERR_DESTROYED',
      'ERR_WORKER',
      'ERR_TIMEOUT',
      'ERR_STORAGE',
      'ERR_RANGE_NOT_SUPPORTED',
      'ERR_SIZE_MISMATCH',
      'ERR_SIZE_UNKNOWN',
      'ERR_BAD_RESPONSE',
      'ERR_HTTP',
      'ERR_CHUNK_FAILED',
      'ERR_WRITE_FAILED',
      'ERR_FILE_CHANGED',
      'ERR_INCOMPLETE',
      'ERR_PROTOCOL',
    ]
    assert.deepEqual(Object.keys(ERROR_CODES), expected)
    assert.deepEqual(Object.values(ERROR_CODES), expected)
    assert.ok(Object.isFrozen(ERROR_CODES))
  })
})

describe('DownloadError', () => {
  // TC-020
  it('falls back to an English default message when none is given', () => {
    for (const code of Object.values(ERROR_CODES)) {
      const error = new DownloadError(code)
      assert.equal(error.code, code)
      assert.ok(error.message.length > 0)
      assert.notEqual(error.message, code)
      assert.doesNotMatch(error.message, /[\u4e00-\u9fff]/)
    }
  })

  // TC-033：两条文案的含义随直接写盘扩大，错误码不新增（上面仍是 22 个）
  it('mentions in two default messages what direct writing added to them', () => {
    assert.match(
      new DownloadError('ERR_WRITE_FAILED').message,
      /does not have the expected size after the final write/,
    )
    assert.match(
      new DownloadError('ERR_FILE_CHANGED').message,
      /part file was truncated or removed repeatedly/,
    )
  })

  it('keeps a custom message and every detail it is given', () => {
    const cause = new Error('root cause')
    const error = new DownloadError('ERR_SIZE_MISMATCH', 'size differs', {
      httpStatus: 206,
      expectedSize: 10,
      actualSize: 9,
      cause,
    })
    assert.ok(error instanceof Error)
    assert.equal(error.name, 'DownloadError')
    assert.equal(error.code, 'ERR_SIZE_MISMATCH')
    assert.equal(error.message, 'size differs')
    assert.equal(error.httpStatus, 206)
    assert.equal(error.expectedSize, 10)
    assert.equal(error.actualSize, 9)
    assert.equal(error.cause, cause)
  })

  it('leaves the optional details absent when they are not given', () => {
    const error = new DownloadError('ERR_HTTP', 'nope')
    assert.equal('httpStatus' in error, false)
    assert.equal('expectedSize' in error, false)
    assert.equal('actualSize' in error, false)
    assert.equal('cause' in error, false)
  })

  it('is recognised by isDownloadError; other values are not', () => {
    assert.equal(isDownloadError(new DownloadError('ERR_HTTP')), true)
    assert.equal(
      isDownloadError(new DownloadError('ERR_HTTP', 'x', { httpStatus: 401 })),
      true,
    )
    const foreigners = [
      new Error('ERR_HTTP'),
      new TypeError('ERR_HTTP'),
      new DOMException('ERR_HTTP'),
      'ERR_HTTP',
      { code: 'ERR_HTTP', name: 'DownloadError' },
      null,
      undefined,
      0,
    ]
    for (const value of foreigners) assert.equal(isDownloadError(value), false)
  })

  it('toDownloadError wraps a foreign error with the fallback code and keeps it as cause', () => {
    const original = new Error('x')
    const wrapped = toDownloadError(original)
    assert.ok(wrapped instanceof DownloadError)
    assert.equal(wrapped.code, 'ERR_WORKER')
    assert.equal(wrapped.message, 'x')
    assert.equal(wrapped.cause, original)

    const withCode = toDownloadError(new TypeError('y'), 'ERR_STORAGE')
    assert.equal(withCode.code, 'ERR_STORAGE')
    assert.equal(withCode.message, 'y')
  })

  it('toDownloadError passes a DownloadError through untouched', () => {
    const own = new DownloadError('ERR_TIMEOUT', 'late', { httpStatus: 500 })
    assert.equal(toDownloadError(own), own)
    assert.equal(toDownloadError(own, 'ERR_STORAGE'), own)
  })

  it('toDownloadError fills in the default message for values without one', () => {
    const fallback = new DownloadError('ERR_WORKER').message
    for (const value of [undefined, null, 42, {}]) {
      const wrapped = toDownloadError(value)
      assert.equal(wrapped.code, 'ERR_WORKER')
      assert.equal(wrapped.message, fallback)
      assert.equal(wrapped.cause, value)
    }
    assert.equal(toDownloadError('boom').message, 'boom')
    assert.equal(toDownloadError('').message, fallback)
  })
})

describe('serializeError / deserializeError', () => {
  // TC-021
  it('round-trips the five fields a worker may send, and nothing else', () => {
    const original = new DownloadError('ERR_SIZE_MISMATCH', 'differs', {
      httpStatus: 206,
      expectedSize: 10,
      actualSize: 9,
      cause: new Error('stays on this side of the thread'),
    })
    const data = serializeError(original)
    assert.deepEqual(data, {
      code: 'ERR_SIZE_MISMATCH',
      message: 'differs',
      httpStatus: 206,
      expectedSize: 10,
      actualSize: 9,
    })
    assert.deepEqual(Object.keys(data), [
      'code',
      'message',
      'httpStatus',
      'expectedSize',
      'actualSize',
    ])

    const restored = deserializeError(structuredClone(data))
    assert.ok(restored instanceof DownloadError)
    assert.equal(restored.code, original.code)
    assert.equal(restored.message, original.message)
    assert.equal(restored.httpStatus, 206)
    assert.equal(restored.expectedSize, 10)
    assert.equal(restored.actualSize, 9)
    assert.equal('cause' in restored, false)
  })

  it('leaves optional fields out when they are undefined', () => {
    const data = serializeError(
      new DownloadError('ERR_INVALID_TASK', 'bad', { httpStatus: undefined }),
    )
    assert.deepEqual(data, { code: 'ERR_INVALID_TASK', message: 'bad' })
  })

  it('normalises a foreign error as ERR_WORKER instead of throwing', () => {
    assert.deepEqual(serializeError(new Error('x')), {
      code: 'ERR_WORKER',
      message: 'x',
    })
  })

  it('turns malformed data into ERR_PROTOCOL instead of throwing', () => {
    const malformed = [
      undefined,
      null,
      'ERR_HTTP',
      { code: 1, message: 'x' },
      { code: 'ERR_HTTP' },
      { code: 'ERR_HTTP', message: 'x', httpStatus: '500' },
      { code: 'ERR_HTTP', message: 'x', expectedSize: null },
    ]
    for (const data of malformed) {
      const error = deserializeError(data)
      assert.ok(error instanceof DownloadError)
      assert.equal(error.code, 'ERR_PROTOCOL')
    }
  })
})

describe('createRequestTracker', () => {
  const TIMEOUT = 1000

  function setup(timeoutMs = TIMEOUT) {
    const clock = createFakeClock()
    const tracker = createRequestTracker({
      timeoutMs,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })
    return { clock, tracker }
  }

  // TC-022
  it('resolves with the result and clears the timer on a normal reply', async () => {
    const { clock, tracker } = setup()
    const { requestId, promise } = tracker.issue('list')
    assert.equal(tracker.size, 1)
    assert.equal(clock.timerCount, 1)

    const result = [{ id: 'a' }]
    const matched = tracker.settle({
      type: 'reply',
      requestId,
      ok: true,
      result,
    })
    assert.equal(matched, true)

    assert.equal(await promise, result)
    assert.equal(tracker.size, 0)
    assert.equal(clock.timerCount, 0)
    assert.equal(
      tracker.settle({ type: 'reply', requestId, ok: true, result }),
      false,
    )
  })

  it('rejects with the deserialized DownloadError on an error reply', async () => {
    const { tracker } = setup()
    const { requestId, promise } = tracker.issue('get')
    tracker.settle({
      type: 'reply',
      requestId,
      ok: false,
      error: { code: 'ERR_TASK_NOT_FOUND', message: 'no record' },
    })
    const error = await expectDownloadError(promise, 'ERR_TASK_NOT_FOUND')
    assert.equal(error.message, 'no record')
    assert.equal(tracker.size, 0)
  })

  it('ignores replies that match no pending request', () => {
    const { tracker } = setup()
    tracker.issue('list')
    const unknown = tracker.settle({ type: 'reply', requestId: 999, ok: true })
    const unaddressed = tracker.settle({
      type: 'reply',
      requestId: null,
      ok: false,
      error: { code: 'ERR_PROTOCOL', message: 'unknown type' },
    })
    assert.equal(unknown, false)
    assert.equal(unaddressed, false)
    assert.equal(tracker.size, 1)
  })

  it('rejects with ERR_TIMEOUT at the deadline but keeps the registration', async () => {
    const { clock, tracker } = setup()
    const { promise } = tracker.issue('pause')
    /** @type {string | null} */
    let settled = null
    promise.then(
      () => (settled = 'resolved'),
      () => (settled = 'rejected'),
    )

    await clock.advance(TIMEOUT - 1)
    assert.equal(settled, null)
    assert.equal(tracker.size, 1)

    await clock.advance(1)
    await expectDownloadError(promise, 'ERR_TIMEOUT')
    assert.equal(settled, 'rejected')
    assert.equal(tracker.size, 1)
    assert.equal(clock.timerCount, 0)
  })

  it('hands a late reply to onLateReply with the original request type, then forgets it', async () => {
    const { clock, tracker } = setup()
    const { requestId, promise } = tracker.issue('get')
    // 先挂好处理器再推进时间：超时的 reject 发生在 advance() 期间
    const timedOut = expectDownloadError(promise, 'ERR_TIMEOUT')
    await clock.advance(TIMEOUT)
    await timedOut

    /** @type {[string, unknown][]} */
    const late = []
    tracker.onLateReply = (type, reply) => late.push([type, reply])
    /** @type {ReplyMessage} */
    const reply = {
      type: 'reply',
      requestId,
      ok: true,
      result: { task: null, chunks: [] },
    }
    assert.equal(tracker.settle(reply), true)

    assert.deepEqual(late, [['get', reply]])
    assert.equal(tracker.size, 0)
    assert.equal(tracker.settle(reply), false)
    assert.deepEqual(late, [['get', reply]])
  })

  it('drops a late reply silently when onLateReply is not set', async () => {
    const { clock, tracker } = setup()
    const { requestId, promise } = tracker.issue('start')
    const timedOut = expectDownloadError(promise, 'ERR_TIMEOUT')
    await clock.advance(TIMEOUT)
    await timedOut

    assert.equal(tracker.onLateReply, null)
    assert.equal(
      tracker.settle({ type: 'reply', requestId, ok: true, result: {} }),
      true,
    )
    assert.equal(tracker.size, 0)
  })

  it('rejectAll fails every in-flight request with the given error', async () => {
    const { clock, tracker } = setup()
    const first = tracker.issue('list')
    const second = tracker.issue('get')
    const third = tracker.issue('start')
    assert.equal(clock.timerCount, 3)
    const outcomes = [first, second, third].map(({ promise }) =>
      promise.then(
        () => null,
        (e) => e,
      ),
    )

    const error = new DownloadError('ERR_WORKER', 'worker is gone')
    tracker.rejectAll(error)

    assert.equal(tracker.size, 0)
    assert.equal(clock.timerCount, 0)
    for (const outcome of outcomes) assert.equal(await outcome, error)
  })

  it('rejectAll also drops registrations that already timed out', async () => {
    const { clock, tracker } = setup()
    const timedOut = tracker.issue('list')
    const timedOutError = expectDownloadError(timedOut.promise, 'ERR_TIMEOUT')
    await clock.advance(TIMEOUT)
    await timedOutError
    const inFlight = tracker.issue('start')
    assert.equal(tracker.size, 2)

    /** @type {[string, unknown][]} */
    const late = []
    tracker.onLateReply = (type, reply) => late.push([type, reply])
    const inFlightError = expectDownloadError(inFlight.promise, 'ERR_DESTROYED')
    tracker.rejectAll(new DownloadError('ERR_DESTROYED'))

    assert.equal(tracker.size, 0)
    assert.equal(clock.timerCount, 0)
    await inFlightError
    assert.equal(
      tracker.settle({
        type: 'reply',
        requestId: timedOut.requestId,
        ok: true,
      }),
      false,
    )
    assert.equal(
      tracker.settle({
        type: 'reply',
        requestId: inFlight.requestId,
        ok: true,
      }),
      false,
    )
    assert.deepEqual(late, [])
  })

  it('never times out when timeoutMs is not a positive number', async () => {
    const { clock, tracker } = setup(0)
    tracker.issue('list')
    assert.equal(clock.timerCount, 0)
    await clock.advance(1e9)
    assert.equal(tracker.size, 1)
  })
})

describe('defaults', () => {
  /** @type {(keyof RunOptions)[]} */
  const KEYS = [
    'chunkSize',
    'parallel',
    'maxRetries',
    'retryDelayMs',
    'idleTimeoutMs',
    'mergeThresholdBytes',
    'commitIntervalBytes',
    'maxStallMs',
  ]
  const RUN_DEFAULTS = {
    chunkSize: 52428800,
    parallel: 5,
    maxRetries: 3,
    retryDelayMs: 1000,
    idleTimeoutMs: 30000,
    mergeThresholdBytes: 1073741824,
    commitIntervalBytes: 1073741824,
    maxStallMs: 300000,
  }

  // TC-023
  it('exposes the documented default values', () => {
    assert.deepEqual(DEFAULTS, { ...RUN_DEFAULTS, requestTimeoutMs: 30000 })
    assert.ok(Object.isFrozen(DEFAULTS))
  })

  // TC-032
  it('exposes the fixed constants', () => {
    assert.deepEqual(CONSTANTS, {
      WATCHDOG_INTERVAL_MS: 1000,
      RETRY_BACKOFF_CAP_MS: 30000,
      MAX_RESETS: 2,
      DB_NAME: 'any-dl',
      DB_VERSION: 1,
      LOCK_PREFIX: 'any-dl:',
      // 8 MiB
      ASSEMBLY_READ_BYTES: 8388608,
      PARTS_PREFIX_MAX_BYTES: 48,
      PARTS_DIR_SUFFIX: '.parts',
      PART_FILE_PREFIX: 'part-',
    })
  })

  // TC-024
  it('falls back to DEFAULTS when nothing is given', () => {
    assert.deepEqual(resolveRunOptions(undefined, undefined), RUN_DEFAULTS)
    assert.deepEqual(resolveRunOptions({}, {}), RUN_DEFAULTS)
  })

  it('merges task > defaults > DEFAULTS for every run option', () => {
    const base = resolveRunOptions()
    for (const key of KEYS) {
      const fromTask = { [key]: base[key] + 1 }
      const fromDefaults = { [key]: base[key] + 2 }
      assert.deepEqual(resolveRunOptions(fromTask, fromDefaults), {
        ...base,
        [key]: base[key] + 1,
      })
      assert.deepEqual(resolveRunOptions({}, fromDefaults), {
        ...base,
        [key]: base[key] + 2,
      })
    }
  })

  it('treats null and undefined as not given', () => {
    const task = /** @type {any} */ ({ chunkSize: null, parallel: undefined })
    const resolved = resolveRunOptions(task, { chunkSize: 4096 })
    assert.equal(resolved.chunkSize, 4096)
    assert.equal(resolved.parallel, DEFAULTS.parallel)
  })

  it('reads only the eight run options and ignores everything else', () => {
    // 主线程就是这样调用的：把整个 task 传进来，只取其中的运行参数
    /** @type {import('../src/types.js').DownloadTask} */
    const task = {
      id: 'a',
      url: 'https://example.com/a.bin',
      fileName: 'a.bin',
      parallel: 2,
    }
    const defaults = /** @type {any} */ ({ maxRetries: 4, requestTimeoutMs: 5 })

    const resolved = resolveRunOptions(task, defaults)

    assert.deepEqual(Object.keys(resolved), KEYS)
    assert.equal(resolved.parallel, 2)
    assert.equal(resolved.maxRetries, 4)
  })

  it('accepts the zero values that are meaningful', () => {
    const resolved = resolveRunOptions({ maxRetries: 0, retryDelayMs: 0 })
    assert.equal(resolved.maxRetries, 0)
    assert.equal(resolved.retryDelayMs, 0)
  })

  it('rejects invalid values with ERR_INVALID_TASK', () => {
    /** @type {[string, any][]} */
    const invalid = [
      ['chunkSize', 0],
      ['chunkSize', -1],
      ['chunkSize', 1.5],
      ['chunkSize', '52428800'],
      ['chunkSize', NaN],
      ['chunkSize', Infinity],
      ['chunkSize', Number.MAX_SAFE_INTEGER + 1],
      ['parallel', 0],
      ['parallel', -1],
      ['maxRetries', 1.5],
      ['maxRetries', -1],
      ['retryDelayMs', -1],
      ['retryDelayMs', 0.5],
      ['idleTimeoutMs', 0],
      ['mergeThresholdBytes', 0],
      ['maxStallMs', 0],
    ]
    for (const [key, value] of invalid) {
      const error = catchDownloadError(
        () => resolveRunOptions({ [key]: value }),
        'ERR_INVALID_TASK',
      )
      assert.ok(error.message.includes(key), error.message)
    }
  })

  // TC-031
  it('validates commitIntervalBytes like every run option that must be a positive integer', () => {
    for (const value of [0, -1, 1.5, 'x', NaN]) {
      const error = catchDownloadError(
        () =>
          resolveRunOptions(
            /** @type {any} */ ({ commitIntervalBytes: value }),
          ),
        'ERR_INVALID_TASK',
      )
      assert.equal(
        error.message,
        `commitIntervalBytes must be a positive integer, got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`,
      )
    }
    // 正整数照常通过；合并顺序同别的运行参数：任务传入 > defaults > DEFAULTS
    assert.equal(
      resolveRunOptions(
        { commitIntervalBytes: 4096 },
        { commitIntervalBytes: 2048 },
      ).commitIntervalBytes,
      4096,
    )
    assert.equal(
      resolveRunOptions({}, { commitIntervalBytes: 2048 }).commitIntervalBytes,
      2048,
    )
    assert.equal(
      resolveRunOptions().commitIntervalBytes,
      DEFAULTS.commitIntervalBytes,
    )
  })

  it('also validates values that come from defaults', () => {
    catchDownloadError(
      () => resolveRunOptions({}, { parallel: -1 }),
      'ERR_INVALID_TASK',
    )
    catchDownloadError(
      () => resolveRunOptions({ chunkSize: 1024 }, { idleTimeoutMs: 0 }),
      'ERR_INVALID_TASK',
    )
  })

  it('names the offending option and value in the message', () => {
    const negative = catchDownloadError(
      () => resolveRunOptions({ parallel: -1 }),
      'ERR_INVALID_TASK',
    )
    assert.equal(
      negative.message,
      'parallel must be a positive integer, got -1',
    )
    const zero = catchDownloadError(
      () => resolveRunOptions({ maxRetries: -1 }),
      'ERR_INVALID_TASK',
    )
    assert.equal(
      zero.message,
      'maxRetries must be a non-negative integer, got -1',
    )
    const string = catchDownloadError(
      () => resolveRunOptions(/** @type {any} */ ({ chunkSize: '50' })),
      'ERR_INVALID_TASK',
    )
    assert.equal(
      string.message,
      'chunkSize must be a positive integer, got "50"',
    )
  })
})

describe('createEmitter', () => {
  // TC-025
  it('delivers payloads synchronously in registration order and returns an unsubscribe function', () => {
    const emitter = createEmitter()
    /** @type {string[]} */
    const calls = []
    const unsubscribeFirst = emitter.on('tick', (payload) =>
      calls.push(`first:${String(payload)}`),
    )
    emitter.on('tick', (payload) => calls.push(`second:${String(payload)}`))

    emitter.emit('tick', 'a')
    assert.deepEqual(calls, ['first:a', 'second:a'])

    assert.equal(typeof unsubscribeFirst, 'function')
    unsubscribeFirst()
    emitter.emit('tick', 'b')
    assert.deepEqual(calls, ['first:a', 'second:a', 'second:b'])
  })

  it('off removes a listener and is harmless for unknown listeners or events', () => {
    const emitter = createEmitter()
    /** @type {number[]} */
    const seen = []
    const listener = (/** @type {unknown} */ payload) =>
      seen.push(Number(payload))
    emitter.on('tick', listener)
    emitter.off('tick', () => {})
    emitter.off('never-emitted', listener)
    emitter.off('tick', listener)
    emitter.emit('tick', 1)
    assert.deepEqual(seen, [])
  })

  it('does not let a throwing listener break the emit or reach the caller', () => {
    /** @type {unknown[]} */
    const reported = []
    const emitter = createEmitter({
      reportError: (error) => reported.push(error),
    })
    const failure = new Error('listener blew up')
    let reached = 0
    emitter.on('tick', () => {
      throw failure
    })
    emitter.on('tick', () => {
      reached += 1
    })

    assert.doesNotThrow(() => emitter.emit('tick'))
    assert.equal(reached, 1)
    assert.deepEqual(reported, [failure])
  })

  it('reports listener failures with console.error when no reportError is given', () => {
    const original = console.error
    /** @type {unknown[][]} */
    const printed = []
    console.error = (...args) => {
      printed.push(args)
    }
    const failure = new Error('x')
    try {
      const emitter = createEmitter()
      emitter.on('tick', () => {
        throw failure
      })
      emitter.emit('tick')
    } finally {
      console.error = original
    }
    assert.deepEqual(printed, [[failure]])
  })

  it('is not affected by listeners added or removed while an emit is in progress', () => {
    const emitter = createEmitter()
    /** @type {string[]} */
    const calls = []
    const late = () => calls.push('late')
    emitter.on('tick', () => {
      calls.push('first')
      emitter.on('tick', late)
      emitter.off('tick', second)
    })
    const second = () => calls.push('second')
    emitter.on('tick', second)

    emitter.emit('tick')
    assert.deepEqual(calls, ['first', 'second'])

    emitter.emit('tick')
    assert.deepEqual(calls, ['first', 'second', 'first', 'late'])
  })

  it('clear removes every listener', () => {
    const emitter = createEmitter()
    /** @type {number[]} */
    const seen = []
    emitter.on('tick', (payload) => seen.push(Number(payload)))
    emitter.on('tock', (payload) => seen.push(Number(payload)))

    emitter.clear()
    emitter.emit('tick', 1)
    emitter.emit('tock', 1)
    assert.deepEqual(seen, [])
  })

  it('treats emitting an event nobody listens to as a no-op', () => {
    const emitter = createEmitter()
    assert.doesNotThrow(() => emitter.emit('nobody-listens'))
  })
})

describe('protocol constants', () => {
  it('lists the five commands, the five worker events and the four terminal events', () => {
    assert.deepEqual(COMMANDS, ['start', 'pause', 'cancel', 'list', 'get'])
    assert.deepEqual(WORKER_EVENTS, [
      'progress',
      'completed',
      'paused',
      'cancelled',
      'error',
    ])
    assert.deepEqual(TERMINAL_EVENTS, [
      'completed',
      'paused',
      'cancelled',
      'error',
    ])
    assert.equal(WORKER_EVENTS.includes('progress'), true)
    assert.equal(
      TERMINAL_EVENTS.every((type) => WORKER_EVENTS.includes(type)),
      true,
    )
  })

  it('isCommand accepts the command names and nothing else', () => {
    for (const type of COMMANDS) assert.equal(isCommand(type), true)
    const others = ['reply', 'progress', '', 'Start', undefined, null, 1, {}]
    for (const type of others) assert.equal(isCommand(type), false)
  })
})

describe('fake clock (test helper)', () => {
  it('runs timers in time order, including those scheduled while advancing', async () => {
    const clock = createFakeClock()
    /** @type {string[]} */
    const log = []
    clock.setTimer(() => log.push('a@10'), 10)
    clock.setTimer(() => {
      log.push('b@5')
      clock.setTimer(() => log.push('b+3@8'), 3)
    }, 5)
    clock.setTimer(() => log.push('c@12'), 12)
    const cleared = clock.setTimer(() => log.push('cleared@6'), 6)
    clock.clearTimer(cleared)
    assert.equal(clock.timerCount, 3)
    assert.equal(clock.now(), 0)

    await clock.advance(10)
    assert.equal(clock.now(), 10)
    assert.deepEqual(log, ['b@5', 'b+3@8', 'a@10'])

    await clock.advance(2)
    assert.equal(clock.now(), 12)
    assert.deepEqual(log, ['b@5', 'b+3@8', 'a@10', 'c@12'])
    assert.equal(clock.timerCount, 0)
  })

  it('resolves sleep when its time comes and rejects it with the abort reason', async () => {
    const clock = createFakeClock()
    /** @type {string[]} */
    const log = []
    clock.sleep(4).then(() => log.push('slept 4'))
    clock.sleep(9).then(() => log.push('slept 9'))
    clock.setTimer(() => log.push('timer@6'), 6)
    const controller = new AbortController()
    const aborted = clock.sleep(20, controller.signal)
    controller.abort('pause')
    await assert.rejects(aborted, (reason) => reason === 'pause')
    assert.equal(clock.timerCount, 3)

    await clock.advance(9)
    assert.deepEqual(log, ['slept 4', 'timer@6', 'slept 9'])
    assert.equal(clock.timerCount, 0)
  })

  it('lets promise continuations queued by a timer run before the next timer fires', async () => {
    const clock = createFakeClock()
    /** @type {string[]} */
    const log = []
    clock.setTimer(() => {
      Promise.resolve().then(() => log.push('microtask from timer 1'))
      clock.setTimer(() => log.push('timer 2'), 0)
    }, 0)

    await clock.advance(0)
    assert.deepEqual(log, ['microtask from timer 1', 'timer 2'])
  })

  it('refuses to run backwards', async () => {
    const clock = createFakeClock()
    await assert.rejects(clock.advance(-1), RangeError)
    assert.equal(clock.now(), 0)
  })
})
