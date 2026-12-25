import 'fake-indexeddb/auto'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { IDBFactory } from 'fake-indexeddb'
import { CONSTANTS } from '../src/defaults.js'
import { DownloadError } from '../src/errors.js'
import { createCore } from '../src/worker/core.js'
import { bootstrap, install } from '../src/worker/index.js'
import { openDatabase, createStore } from '../src/worker/storage.js'
import { createFakeClock } from './helpers/fake-clock.js'
import { contentOf, createFakeServer, hang } from './helpers/fake-fetch.js'
import { createFakeFile } from './helpers/fake-fs.js'
import { createFakeLocks } from './helpers/fake-locks.js'
import { createMemoryStore } from './helpers/memory-store.js'

/** @typedef {import('../src/types.js').Store} Store */
/** @typedef {import('../src/types.js').StoreChanges} StoreChanges */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {import('../src/worker/index.js').WorkerEnv} WorkerEnv */

/**
 * 假的 Worker 全局：`addEventListener`/`removeEventListener` 记下监听，`dispatch(type, init)` 派发一个带
 * `preventDefault` 的事件并把它返回，`postMessage` 把消息按顺序收进 `posted`。
 *
 * @typedef {object} FakeTarget
 * @property {any[]} posted 经 `postMessage` 发出的全部消息
 * @property {((message: any) => void) | null} onPost 每发出一条消息时同步调用一次
 * @property {(type: string, listener: (event: any) => void) => void} addEventListener
 * @property {(type: string, listener: (event: any) => void) => void} removeEventListener
 * @property {(message: any) => void} postMessage
 * @property {(type: string) => number} listenerCount 某种事件上挂着的监听数
 * @property {(type: string, init?: Record<string, unknown>) => any} dispatch
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = pathToFileURL(path.join(REPO, 'src/worker/index.js')).href
/** 入口挂的四个监听 */
const LISTENED = ['message', 'error', 'messageerror', 'unhandledrejection']
/** 任务锁在 Web Locks 里的名字 */
const lockName = (/** @type {string} */ id) => `${CONSTANTS.LOCK_PREFIX}${id}`
/** 用例里的运行参数：一片 1000 字节、并发 1、区间内不重试、不主动触发阈值合并 */
const RUN = {
  chunkSize: 1000,
  parallel: 1,
  maxRetries: 0,
  retryDelayMs: 0,
  idleTimeoutMs: 60000,
  mergeThresholdBytes: 1 << 30,
  maxStallMs: 300000,
}
/** 请求发出后一直不回响应头，直到 `signal` 中止 */
const HANGING_FETCH = (/** @type {any} */ input, /** @type {any} */ init) =>
  hang(init.signal)

/**
 * 假的 Worker 全局。
 *
 * @returns {FakeTarget}
 */
function createFakeTarget() {
  /** @type {Map<string, Set<(event: any) => void>>} */
  const listeners = new Map()
  /** @type {FakeTarget} */
  const target = {
    posted: [],
    onPost: null,
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)?.add(listener)
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener)
    },
    postMessage: (message) => {
      target.posted.push(message)
      target.onPost?.(message)
    },
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
    dispatch: (type, init = {}) => {
      const event = {
        type,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true
        },
        ...init,
      }
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event)
      }
      return event
    },
  }
  return target
}

/**
 * 让事件循环跑几轮，直到 `done()` 返回真值（并返回它）。超过轮数上限就以断言失败收场，不让用例挂住。
 *
 * @param {() => any} done
 * @param {string} label
 * @returns {Promise<any>}
 */
async function until(done, label) {
  for (let round = 0; round < 5000; round++) {
    const value = done()
    if (value) return value
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail(`gave up waiting for ${label}`)
}

const replies = (/** @type {any[]} */ posted) =>
  posted.filter((message) => message.type === 'reply')
const crashes = (/** @type {any[]} */ posted) =>
  posted.filter((message) => message.type === 'crash')
/** Worker 事件：既不是应答也不是崩溃通知的消息 */
const events = (/** @type {any[]} */ posted) =>
  posted.filter(
    (message) => message.type !== 'reply' && message.type !== 'crash',
  )
const typesOf = (/** @type {any[]} */ posted) =>
  posted.map((message) => message.type)

/**
 * 走 `bootstrap()` 的路径装起一个 Worker：一个全新的假 IndexedDB、假锁（`locks: null` 表示没有 Web Locks）、
 * 假 `fetch`，时钟与定时器取自假时钟，看门狗和空闲超时因此不会真的计时。
 *
 * 经由这条路径写进记录的文件句柄只能是纯数据（真的 `structuredClone` 不接受函数），
 * 所以这些用例都停在合并写盘之前；要跑到写盘的用例用 `bootWithCore()`。
 *
 * @param {{ fetch?: any, locks?: any, clock?: ReturnType<typeof createFakeClock> }} [options]
 */
async function boot(options = {}) {
  const { fetch: fetchImpl, locks, clock = createFakeClock() } = options
  const fake = createFakeLocks()
  const target = createFakeTarget()
  /** @type {WorkerEnv} */
  const env = {
    indexedDB: new IDBFactory(),
    navigator: locks === null ? undefined : { locks: locks ?? fake.locks },
    fetch: fetchImpl ?? HANGING_FETCH,
    postMessage: (message) => target.postMessage(message),
    performance: { now: clock.now },
    setTimeout: clock.setTimer,
    clearTimeout: clock.clearTimer,
  }
  const corePromise = bootstrap(env)
  const uninstall = install(corePromise, target)
  const core = await corePromise
  return {
    env,
    indexedDB: /** @type {IDBFactory} */ (env.indexedDB),
    target,
    core,
    uninstall,
    clock,
    locks: fake,
    posted: target.posted,
    send: (/** @type {any} */ data) => {
      target.dispatch('message', { data })
    },
  }
}

/**
 * 不经 `bootstrap()`，用测试自己造的核心装一个 Worker：内存 store 里的句柄可以带方法，
 * 任务可以跑到合并写盘之后。
 *
 * @param {{ store?: Store, locks?: any, fetch?: any }} [options]
 */
function bootWithCore(options = {}) {
  const {
    store = createMemoryStore().store,
    locks = createFakeLocks().locks,
    fetch: fetchImpl,
  } = options
  const clock = createFakeClock()
  const target = createFakeTarget()
  const core = createCore({
    store,
    locks,
    fetchImpl: fetchImpl ?? HANGING_FETCH,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    post: (message) => target.postMessage(message),
  })
  const uninstall = install(Promise.resolve(core), target)
  return {
    target,
    core,
    uninstall,
    clock,
    posted: target.posted,
    send: (/** @type {any} */ data) => {
      target.dispatch('message', { data })
    },
  }
}

/** 一条 `start` 命令：任务 3000 字节、大小已知，句柄是纯数据 */
function startMessage(
  /** @type {number} */ requestId,
  /** @type {string} */ id = 'A',
) {
  return {
    type: 'start',
    requestId,
    task: {
      id,
      url: `https://example.test/${id}`,
      fileName: `${id}.bin`,
      fileSize: 3000,
      fileHandle: { kind: 'file', name: `${id}.bin` },
    },
    defaults: RUN,
  }
}

/**
 * 发一条命令，等它的应答。
 *
 * @param {Awaited<ReturnType<typeof boot>> | ReturnType<typeof bootWithCore>} h
 * @param {any} message
 */
function command(h, message) {
  h.send(message)
  return until(
    () =>
      h.posted.find(
        (posted) =>
          posted.type === 'reply' && posted.requestId === message.requestId,
      ),
    `the reply to ${message.type} #${message.requestId}`,
  )
}

/**
 * 另开一个连接往库里放一条记录，模拟上一次运行留下的现场。
 *
 * @param {Awaited<ReturnType<typeof boot>>} h
 * @param {Partial<TaskRecord>} [fields]
 * @param {StoreChanges['putChunks']} [chunks]
 */
async function seed(h, fields = {}, chunks) {
  const db = await openDatabase(h.indexedDB)
  try {
    const store = createStore(db)
    await store.apply({
      putTask: /** @type {TaskRecord} */ ({
        version: 1,
        id: 'A',
        fileName: 'A.bin',
        fileSize: 3000,
        chunkSize: 1000,
        fileHandle: /** @type {any} */ ({ kind: 'file', name: 'A.bin' }),
        owned: false,
        mergedSize: 0,
        createdAt: 0,
        updatedAt: 0,
        ...fields,
      }),
      ...(chunks ? { putChunks: chunks } : {}),
    })
  } finally {
    db.close()
  }
}

/**
 * 把入口模块当作模块 Worker 加载一次：临时给出 `globalThis.self`；带查询串的 `import` 让模块重新求值
 * （模块尾部的自举只在被当作 Worker 加载时执行）。
 *
 * @param {any} self
 * @param {string} tag
 */
async function loadAsWorker(self, tag) {
  const globals = /** @type {any} */ (globalThis)
  const had = Object.hasOwn(globals, 'self')
  const previous = globals.self
  globals.self = self
  try {
    await import(`${ENTRY}?load=${tag}`)
  } finally {
    if (had) globals.self = previous
    else delete globals.self
  }
}

/**
 * 在子进程里把入口挂到一个真实的 `EventTarget` 上（Node 的 `globalThis` 不是 `EventTarget`）：
 * 消息是真实的 `MessageEvent`；Node 报告的每个未处理的 rejection 都被转成 `unhandledrejection` 事件派发到它上面，
 * 这正是浏览器里 Worker 全局做的事。子进程把自己收到的每条消息打成一行 JSON，最后再打一行 `{ reported }`，
 * 列出运行时报告过的未处理的 rejection。
 *
 * @param {{ fetch: string, until: string, then: string }} script `fetch` 与 `then` 是子进程里求值的源码
 * @returns {{ status: number, stderr: string, messages: any[], reported: string[] }}
 */
function runOnRealTarget(script) {
  const source = `
import 'fake-indexeddb/auto'
import { bootstrap, install } from ${JSON.stringify(ENTRY)}
const posted = []
const post = (message) => { posted.push(message); console.log(JSON.stringify(message)) }
const target = new EventTarget()
target.postMessage = post
const env = { indexedDB: globalThis.indexedDB, navigator: undefined, fetch: ${script.fetch}, postMessage: post, performance, setTimeout, clearTimeout }
install(bootstrap(env), target)
const reported = []
process.on('unhandledRejection', (reason) => {
  reported.push(String(reason?.message ?? reason))
  target.dispatchEvent(Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason }))
})
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
target.dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(startMessage(1))} }))
for (let i = 0; i < 100 && !posted.some((message) => message.type === ${JSON.stringify(script.until)}); i++) await settle()
${script.then}
for (let i = 0; i < 5; i++) await settle()
console.log(JSON.stringify({ reported }))
process.exit(0)
`
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { encoding: 'utf8', timeout: 15000 },
  )
  /** @type {any[]} 每行一个 JSON 对象 */
  const lines = child.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
  return {
    status: /** @type {number} */ (child.status),
    stderr: child.stderr,
    messages: lines.filter((line) => line.type !== undefined),
    reported: lines.find((line) => line.reported)?.reported ?? [],
  }
}

describe('bootstrap', () => {
  // TC-134 的装配部分
  it('assembles the core from env: the clock, fetch, locks and the outbound channel all come from it', async () => {
    const clock = createFakeClock()
    await clock.advance(5000)
    const server = createFakeServer(contentOf(3000))
    const h = await boot({ fetch: server.fetch, clock })

    const reply = await command(h, startMessage(1))

    assert.equal(reply.ok, true)
    // 记录建立的时刻取自 env 的时钟
    assert.equal(reply.result.task.createdAt, 5000)
    // 请求经 env 的 fetch 发出；任务锁经 env.navigator.locks 取
    await until(() => server.requests.length > 0, 'the first request')
    assert.deepEqual(h.locks.requests, [{ name: lockName('A'), granted: true }])
    // 应答与事件都经 env.postMessage 送出
    await until(() => events(h.posted).length > 0, 'the initial progress event')
    assert.deepEqual(typesOf(events(h.posted)), ['progress'])
    assert.equal(crashes(h.posted).length, 0)
  })

  it('works without Web Locks when env has no navigator', async () => {
    const h = await boot({ locks: null })

    const reply = await command(h, startMessage(1))

    assert.equal(reply.ok, true)
    await command(h, { type: 'pause', requestId: 2, id: 'A' })
    assert.deepEqual(typesOf(events(h.posted)), ['progress', 'paused'])
  })
})

describe('install · messages', () => {
  // TC-134
  it('pairs every command with a reply that carries the same requestId', async () => {
    const h = await boot()

    const start = await command(h, startMessage(1))
    assert.equal(start.type, 'reply')
    assert.equal(start.ok, true)
    assert.deepEqual(start.result, {
      task: {
        id: 'A',
        fileName: 'A.bin',
        fileSize: 3000,
        chunkSize: 1000,
        mergedSize: 0,
        bufferedSize: 0,
        loaded: 0,
        savedSize: 0,
        writeMode: 'buffered',
        directLayout: null,
        assembled: false,
        createdAt: 0,
        updatedAt: 0,
      },
      resumed: false,
      reset: false,
    })

    // 运行中：第一个请求挂在在途，pause 中止它
    const pause = await command(h, { type: 'pause', requestId: 2, id: 'A' })
    assert.equal(pause.ok, true)
    assert.equal(pause.result.task.id, 'A')
    // 在途请求的空闲超时和看门狗的定时器都经 env 挂上，批结束后都清掉了
    assert.equal(h.clock.timerCount, 0)

    // 未运行但有记录：cancel 清理。句柄是纯数据、没有 remove，所以文件没有删
    const cancel = await command(h, {
      type: 'cancel',
      requestId: 3,
      id: 'A',
      removeFile: true,
    })
    assert.equal(cancel.ok, true)
    assert.deepEqual(cancel.result, { fileRemoved: false })

    const list = await command(h, { type: 'list', requestId: 4 })
    assert.deepEqual(list.result, [])
    const get = await command(h, { type: 'get', requestId: 5, id: 'A' })
    assert.deepEqual(get.result, { task: null, chunks: [] })

    assert.deepEqual(
      replies(h.posted).map((message) => [message.requestId, message.ok]),
      [
        [1, true],
        [2, true],
        [3, true],
        [4, true],
        [5, true],
      ],
    )
    // 运行中的任务以 paused 结束，cancel 另发一条 cancelled；没有任何崩溃通知
    assert.deepEqual(typesOf(events(h.posted)), [
      'progress',
      'paused',
      'cancelled',
    ])
    assert.equal(crashes(h.posted).length, 0)
  })

  // TC-135
  it('answers an unknown type with ERR_PROTOCOL, with or without a requestId', async () => {
    const h = await boot()

    const withId = await command(h, { type: 'unknown', requestId: 7 })
    assert.equal(withId.ok, false)
    assert.equal(withId.error.code, 'ERR_PROTOCOL')
    assert.equal(withId.requestId, 7)

    h.send({ type: 'unknown' })
    const withoutId = await until(
      () => replies(h.posted).find((message) => message.requestId === null),
      'the reply that carries no requestId',
    )
    assert.equal(withoutId.ok, false)
    assert.equal(withoutId.error.code, 'ERR_PROTOCOL')
  })

  it('queues the messages that arrive before the core is ready and handles them in order', async () => {
    const target = createFakeTarget()
    const memory = createMemoryStore()
    /** @type {(core: any) => void} */
    let handOver = () => {}
    const pending = new Promise((resolve) => {
      handOver = resolve
    })
    const uninstall = install(/** @type {Promise<any>} */ (pending), target)

    target.dispatch('message', { data: { type: 'list', requestId: 1 } })
    target.dispatch('message', { data: { type: 'get', requestId: 2, id: 'A' } })
    target.dispatch('message', { data: { type: 'list', requestId: 3 } })
    await new Promise((resolve) => setImmediate(resolve))
    // 核心还没就绪：什么都没有发出去
    assert.deepEqual(target.posted, [])

    handOver(
      createCore({
        store: memory.store,
        post: (message) => target.postMessage(message),
      }),
    )
    const handled = await until(
      () => replies(target.posted).length === 3 && replies(target.posted),
      'the three replies',
    )
    assert.deepEqual(
      handled.map((/** @type {any} */ message) => message.requestId),
      [1, 2, 3],
    )
    uninstall()
  })

  it('ignores messages once the core has failed to bootstrap, after one crash notice', async () => {
    const target = createFakeTarget()

    install(
      Promise.reject(
        new DownloadError('ERR_STORAGE', 'IndexedDB is not available'),
      ),
      target,
    )
    await new Promise((resolve) => setImmediate(resolve))
    target.dispatch('message', { data: { type: 'list', requestId: 1 } })
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepEqual(target.posted, [
      {
        type: 'crash',
        ids: [],
        error: { code: 'ERR_STORAGE', message: 'IndexedDB is not available' },
      },
    ])
  })

  it('uninstall removes the four listeners', async () => {
    const h = await boot()
    assert.deepEqual(
      LISTENED.map((type) => h.target.listenerCount(type)),
      [1, 1, 1, 1],
    )

    h.uninstall()
    const before = h.posted.length
    h.send({ type: 'list', requestId: 1 })
    h.target.dispatch('error', { error: new Error('nobody is listening') })
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepEqual(
      LISTENED.map((type) => h.target.listenerCount(type)),
      [0, 0, 0, 0],
    )
    assert.equal(h.posted.length, before)
  })
})

describe('install · crash', () => {
  // TC-136
  it('turns an uncaught error into one crash notice listing the running tasks', async () => {
    const h = await boot()
    await command(h, startMessage(1))
    assert.deepEqual(h.core.getRunningIds(), ['A'])
    // 请求的空闲超时与这一批的看门狗各一个定时器，都挂在 env 的 setTimeout 上
    assert.ok(h.clock.timerCount >= 2)

    const first = h.target.dispatch('error', {
      message: 'boom',
      error: new TypeError('boom'),
    })

    assert.equal(first.defaultPrevented, true)
    assert.deepEqual(crashes(h.posted), [
      {
        type: 'crash',
        ids: ['A'],
        error: { code: 'ERR_WORKER', message: 'boom' },
      },
    ])

    // 之后再来的异常、未处理的 rejection 都不再发
    const second = h.target.dispatch('error', {
      message: 'again',
      error: new Error('again'),
    })
    const third = h.target.dispatch('unhandledrejection', { reason: 'later' })
    assert.equal(second.defaultPrevented, false)
    assert.equal(third.defaultPrevented, false)
    assert.equal(crashes(h.posted).length, 1)
  })

  it('keeps the code of a DownloadError reported by an error event', () => {
    const h = bootWithCore()

    h.target.dispatch('error', {
      error: new DownloadError('ERR_INCOMPLETE', 'half written'),
    })

    assert.deepEqual(h.posted, [
      {
        type: 'crash',
        ids: [],
        error: { code: 'ERR_INCOMPLETE', message: 'half written' },
      },
    ])
  })

  it('uses the message when an error event carries no error object', () => {
    const h = bootWithCore()

    h.target.dispatch('error', { message: 'only a description' })

    assert.deepEqual(h.posted, [
      {
        type: 'crash',
        ids: [],
        error: { code: 'ERR_WORKER', message: 'only a description' },
      },
    ])
  })

  it('turns an unhandled rejection into the same crash notice', () => {
    const h = bootWithCore()

    const event = h.target.dispatch('unhandledrejection', {
      reason: 'a promise was rejected with a string',
    })

    assert.equal(event.defaultPrevented, true)
    assert.deepEqual(h.posted, [
      {
        type: 'crash',
        ids: [],
        error: {
          code: 'ERR_WORKER',
          message: 'a promise was rejected with a string',
        },
      },
    ])
  })

  // TC-137
  it('turns messageerror into a crash notice with ERR_PROTOCOL, and a later error adds nothing', () => {
    const h = bootWithCore()

    const first = h.target.dispatch('messageerror')

    assert.equal(first.defaultPrevented, true)
    assert.equal(crashes(h.posted).length, 1)
    const notice = crashes(h.posted)[0]
    assert.deepEqual(notice.ids, [])
    assert.equal(notice.error.code, 'ERR_PROTOCOL')
    assert.match(notice.error.message, /could not be deserialized/)

    const second = h.target.dispatch('error', { error: new Error('after') })
    assert.equal(second.defaultPrevented, false)
    assert.equal(crashes(h.posted).length, 1)
  })
})

describe('tasks through the entry', () => {
  // TC-138
  it('start followed at once by pause: the start reply, then exactly one terminal event', async () => {
    let requests = 0
    const h = await boot({
      fetch: (/** @type {any} */ input, /** @type {any} */ init) => {
        requests++
        return hang(init.signal)
      },
    })

    // 两条命令接连到达：pause 在 start 的 prepare 还没做完时就被处理了
    h.send(startMessage(1))
    h.send({ type: 'pause', requestId: 2, id: 'A' })
    const both = await until(
      () => replies(h.posted).length === 2 && replies(h.posted),
      'both replies',
    )

    assert.deepEqual(
      both.map((/** @type {any} */ message) => [message.ok, message.requestId]),
      [
        [true, 1],
        [true, 2],
      ],
    )
    assert.deepEqual(
      h.posted.map((message) => [
        message.type,
        message.requestId ?? message.id ?? null,
      ]),
      [
        ['reply', 1],
        ['paused', 'A'],
        ['reply', 2],
      ],
    )
    assert.equal(events(h.posted)[0].reason, 'user')
    // run 没有启动：一个请求都没发
    assert.equal(requests, 0)
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-138
  it('start followed at once by cancel: the start reply, then the cancelled event and nothing else', async () => {
    const h = await boot()

    h.send(startMessage(1))
    h.send({ type: 'cancel', requestId: 2, id: 'A' })
    const both = await until(
      () => replies(h.posted).length === 2 && replies(h.posted),
      'both replies',
    )

    assert.deepEqual(
      both.map((/** @type {any} */ message) => [message.ok, message.requestId]),
      [
        [true, 1],
        [true, 2],
      ],
    )
    assert.deepEqual(events(h.posted), [
      { type: 'cancelled', id: 'A', fileRemoved: false },
    ])
    assert.deepEqual(both[1].result, { fileRemoved: false })
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  it('runs a task to completion through the entry', async () => {
    const content = contentOf(3000)
    const server = createFakeServer(content)
    const file = createFakeFile({ exists: false })
    const h = bootWithCore({ fetch: server.fetch })

    h.send({
      type: 'start',
      requestId: 1,
      task: {
        id: 'A',
        url: 'a',
        fileName: 'A.bin',
        fileSize: 3000,
        fileHandle: file.handle,
      },
      defaults: RUN,
    })
    const done = await until(
      () => h.posted.find((message) => message.type === 'completed'),
      'the completed event',
    )

    // 初始快照、三片落库、收尾合并各一次 progress，然后 completed
    assert.deepEqual(typesOf(events(h.posted)), [
      'progress',
      'progress',
      'progress',
      'progress',
      'progress',
      'completed',
    ])
    assert.deepEqual(done.task, {
      id: 'A',
      fileName: 'A.bin',
      fileSize: 3000,
      chunkSize: 1000,
      mergedSize: 3000,
      bufferedSize: 0,
      loaded: 3000,
      savedSize: 3000,
      writeMode: 'buffered',
      directLayout: null,
      assembled: false,
      createdAt: 0,
      updatedAt: 0,
    })
    assert.ok(Buffer.from(file.content).equals(Buffer.from(content)))
    assert.equal(replies(h.posted)[0].ok, true)
    assert.equal(crashes(h.posted).length, 0)
  })

  // 方案 3.12 表第六行：cancel 等到 done 为 completed 时不清理
  it('cancel waiting on a run that ends completed: replies outcome completed and cleans nothing', async () => {
    const content = contentOf(3000)
    const server = createFakeServer(content)
    const file = createFakeFile({ exists: false })
    // 把收尾合并停在 close() 上：运行已写满，但还没有结束
    const gate = file.hold('close')
    let atClose = false
    gate.entered.then(() => {
      atClose = true
    })
    const h = bootWithCore({ fetch: server.fetch })

    h.send({
      type: 'start',
      requestId: 1,
      task: {
        id: 'A',
        url: 'a',
        fileName: 'A.bin',
        fileSize: 3000,
        fileHandle: file.handle,
      },
      defaults: RUN,
    })
    await until(() => atClose, 'the final flush reaching close()')
    assert.deepEqual(h.core.getRunningIds(), ['A'])

    // cancel 到达时运行还在收尾：它等 done，而 done 会是 completed
    h.send({ type: 'cancel', requestId: 2, id: 'A', removeFile: true })
    await new Promise((resolve) => setImmediate(resolve))
    gate.release()
    const reply = await until(
      () => replies(h.posted).find((message) => message.requestId === 2),
      'the cancel reply',
    )

    assert.deepEqual(reply, {
      type: 'reply',
      requestId: 2,
      ok: true,
      result: { fileRemoved: false, outcome: 'completed' },
    })
    // 唯一的终态事件是 completed，没有 cancelled；文件完整，remove 没有被调用
    assert.deepEqual(
      events(h.posted)
        .filter((message) => message.type !== 'progress')
        .map((message) => message.type),
      ['completed'],
    )
    assert.equal(events(h.posted).at(-1).task.mergedSize, 3000)
    assert.equal(file.log().includes('remove'), false)
    assert.ok(Buffer.from(file.content).equals(Buffer.from(content)))
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-139
  it('withdraws the registration when prepare fails, and later commands still work', async () => {
    const h = await boot()
    // 上一轮留下的坏记录：分片的长度与它声明的范围不符
    await seed(h, {}, [
      {
        id: 'A',
        start: 0,
        end: 999,
        blob: new Blob([new Uint8Array(500)]),
        updatedAt: 0,
      },
    ])

    const start = await command(h, startMessage(1))

    assert.equal(start.ok, false)
    assert.equal(start.error.code, 'ERR_STORAGE')
    // 登记已撤销，锁也放掉了
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), false)

    // 之后的命令照常
    const list = await command(h, { type: 'list', requestId: 2 })
    assert.equal(list.ok, true)
    assert.equal(list.result.length, 1)
    const get = await command(h, { type: 'get', requestId: 3, id: 'A' })
    assert.equal(get.ok, true)
    assert.equal(crashes(h.posted).length, 0)
  })

  // TC-140 ①
  it('cancel of a task that is not running: refuses while another tab holds the lock and leaves the record alone', async () => {
    const h = await boot()
    await seed(h, { mergedSize: 1000 })
    // 另一个标签页正在运行它
    const letGo = h.locks.hold(lockName('A'))

    const reply = await command(h, {
      type: 'cancel',
      requestId: 1,
      id: 'A',
      removeFile: true,
    })

    assert.equal(reply.ok, false)
    assert.equal(reply.error.code, 'ERR_ALREADY_RUNNING')
    // 记录还在，也没有 cancelled 事件
    const get = await command(h, { type: 'get', requestId: 2, id: 'A' })
    assert.equal(get.result.task.mergedSize, 1000)
    assert.deepEqual(events(h.posted), [])
    assert.equal(h.locks.requests.at(-1)?.granted, false)
    letGo()
  })

  // TC-140 ① 的另一半：文件也没动。要看得见 remove 有没有被调用，句柄得带方法，所以用内存 store
  it('cancel refused by the lock does not touch the file either', async () => {
    const memory = createMemoryStore()
    const file = createFakeFile({ content: contentOf(1000) })
    await memory.store.apply({
      putTask: /** @type {TaskRecord} */ ({
        version: 1,
        id: 'A',
        fileName: 'A.bin',
        fileSize: 3000,
        chunkSize: 1000,
        fileHandle: /** @type {any} */ (file.handle),
        owned: true,
        mergedSize: 1000,
        createdAt: 0,
        updatedAt: 0,
      }),
    })
    const fake = createFakeLocks()
    const h = bootWithCore({ store: memory.store, locks: fake.locks })
    const letGo = fake.hold(lockName('A'))

    const reply = await command(h, {
      type: 'cancel',
      requestId: 1,
      id: 'A',
      removeFile: true,
    })

    assert.equal(reply.error.code, 'ERR_ALREADY_RUNNING')
    assert.deepEqual(file.log(), [])
    assert.equal(file.exists, true)
    assert.ok(await memory.store.getTask('A'))
    letGo()
  })

  // TC-140 ②
  it('cancel of a task that is not running: cleans up under the lock once it is available', async () => {
    const h = await boot()
    await seed(h, { mergedSize: 1000 })
    // 记下 cancelled 事件和 cancel 应答发出那一刻，锁是否还在手里
    /** @type {[string, boolean][]} */
    const heldWhen = []
    h.target.onPost = (message) => {
      if (message.type === 'cancelled' || message.type === 'reply') {
        heldWhen.push([message.type, h.locks.held(lockName('A'))])
      }
    }

    const reply = await command(h, {
      type: 'cancel',
      requestId: 1,
      id: 'A',
      removeFile: true,
    })

    assert.equal(reply.ok, true)
    // 清理期间锁没有释放；应答之后才空出来
    assert.deepEqual(heldWhen, [
      ['cancelled', true],
      ['reply', true],
    ])
    await until(() => !h.locks.held(lockName('A')), 'the lock being released')
    assert.deepEqual(events(h.posted), [
      { type: 'cancelled', id: 'A', fileRemoved: false },
    ])
    const get = await command(h, { type: 'get', requestId: 2, id: 'A' })
    assert.equal(get.result.task, null)
  })

  // TC-141
  it('a rejected cancel() wrapped in ignore() on the chunk path does not raise a crash notice', async () => {
    // 已知大小的任务收到 200：响应体不再需要，chunk.js 取消它；这个流的 cancel() 会 reject
    const failing = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              throw new Error('the stream is already errored')
            },
          }),
          { status: 200 },
        ),
      )
    const h = await boot({ fetch: failing })

    const start = await command(h, startMessage(1))

    assert.equal(start.ok, true)
    const terminal = await until(
      () => events(h.posted).find((message) => message.type === 'error'),
      'the error event',
    )
    assert.equal(terminal.error.code, 'ERR_RANGE_NOT_SUPPORTED')
    // 它经 ignore() 吞掉：没有未处理的 rejection，也就没有崩溃通知
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(crashes(h.posted), [])
  })
})

describe('the module tail', () => {
  it('bootstraps and installs itself when loaded as a module worker', async () => {
    const worker = createFakeTarget()
    Object.assign(worker, {
      indexedDB: new IDBFactory(),
      navigator: undefined,
      fetch: () => new Promise(() => {}),
      performance: { now: () => 0 },
      setTimeout: () => 0,
      clearTimeout: () => {},
    })

    await loadAsWorker(worker, 'ready')

    assert.deepEqual(
      LISTENED.map((type) => worker.listenerCount(type)),
      [1, 1, 1, 1],
    )
    worker.dispatch('message', { data: { type: 'list', requestId: 1 } })
    const reply = await until(
      () => replies(worker.posted)[0],
      'the reply to list',
    )
    assert.deepEqual(reply, {
      type: 'reply',
      requestId: 1,
      ok: true,
      result: [],
    })
    assert.deepEqual(crashes(worker.posted), [])
  })

  // TC-142：在子进程里加载，那里没有 IndexedDB。本进程要测 store，装了假的 IndexedDB
  it('posts a crash notice with no ids when the bootstrap fails while the module loads', () => {
    const source = `
const posted = []
globalThis.self = {
  addEventListener() {},
  removeEventListener() {},
  postMessage: (message) => posted.push(message),
}
await import(${JSON.stringify(ENTRY)})
await new Promise((resolve) => setImmediate(resolve))
console.log(JSON.stringify(posted))
`
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', source],
      { encoding: 'utf8', timeout: 15000 },
    )

    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), [
      {
        type: 'crash',
        ids: [],
        error: {
          code: 'ERR_STORAGE',
          message:
            'IndexedDB operation failed (Error: IndexedDB is not available in this context)',
        },
      },
    ])
  })
})

describe('a real event target (child process)', () => {
  // TC-136 的另一半：未处理的 rejection 由运行时报告出来，再派发到监听器上
  it('a real unhandled rejection becomes one crash notice', () => {
    const run = runOnRealTarget({
      fetch: '() => new Promise(() => {})',
      until: 'reply',
      then: "// 真正的未处理的 rejection：没有任何 catch 接它\nPromise.reject(new Error('state machine lost'))",
    })

    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(run.reported, ['state machine lost'])
    assert.deepEqual(typesOf(run.messages), ['reply', 'progress', 'crash'])
    assert.deepEqual(run.messages.at(-1), {
      type: 'crash',
      ids: ['A'],
      error: { code: 'ERR_WORKER', message: 'state machine lost' },
    })
  })

  // TC-141 的另一半
  it('an ignored rejection on the chunk path raises no crash notice on a real event target', () => {
    const run = runOnRealTarget({
      fetch:
        "() => Promise.resolve(new Response(new ReadableStream({ cancel() { throw new Error('the stream is already errored') } }), { status: 200 }))",
      until: 'error',
      then: '',
    })

    assert.equal(run.status, 0, run.stderr)
    // 运行时没有报告过任何未处理的 rejection
    assert.deepEqual(run.reported, [])
    assert.deepEqual(typesOf(run.messages), ['reply', 'progress', 'error'])
    assert.equal(run.messages.at(-1).error.code, 'ERR_RANGE_NOT_SUPPORTED')
  })
})
