import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONSTANTS } from '../src/defaults.js'
import { acceptChunk, createCore, prepare, run } from '../src/worker/core.js'
import { expectDownloadError } from './helpers/expect.js'
import { createFakeClock } from './helpers/fake-clock.js'
import {
  contentOf,
  createFakeServer,
  createScriptedFetch,
  respond,
} from './helpers/fake-fetch.js'
import { createFakeFile } from './helpers/fake-fs.js'
import { createFakeLocks } from './helpers/fake-locks.js'
import { createMemoryStore } from './helpers/memory-store.js'

/** @typedef {import('../src/types.js').Chunk} Chunk */
/** @typedef {import('../src/types.js').ChunkRecord} ChunkRecord */
/** @typedef {import('../src/types.js').ReplyMessage} ReplyMessage */
/** @typedef {import('../src/types.js').RequestMessage} RequestMessage */
/** @typedef {import('../src/types.js').RunContext} RunContext */
/** @typedef {import('../src/types.js').RunOptionDefaults} RunOptionDefaults */
/** @typedef {import('../src/types.js').RunOptions} RunOptions */
/** @typedef {import('../src/types.js').SerializedError} SerializedError */
/** @typedef {import('../src/types.js').StartTask} StartTask */
/** @typedef {import('../src/types.js').Store} Store */
/** @typedef {import('../src/types.js').TaskInfo} TaskInfo */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {import('../src/types.js').WorkerEventMessage} WorkerEventMessage */
/** @typedef {import('./helpers/fake-fetch.js').FakeRequest} FakeRequest */
/** @typedef {import('./helpers/fake-fetch.js').FakeServerOptions} FakeServerOptions */
/** @typedef {import('./helpers/fake-fetch.js').FetchLike} FetchLike */
/** @typedef {import('./helpers/fake-fetch.js').FetchStep} FetchStep */

/** `get` 应答的 `result` */
/** @typedef {{ task: any, chunks: { start: number, end: number, updatedAt: number }[] }} GetResult */
/** store 的四个方法名 */
/** @typedef {'getTask' | 'listTasks' | 'getChunks' | 'apply'} StoreMethod */

const MiB = 1024 * 1024
const TERMINAL = new Set(['completed', 'paused', 'cancelled', 'error'])
/** 测试里统一的运行参数：分片 1000 字节、每批 3 个、区间内最多再试 2 次、不主动触发阈值合并 */
const OPTIONS = /** @type {RunOptionDefaults} */ ({
  chunkSize: 1000,
  parallel: 3,
  maxRetries: 2,
  retryDelayMs: 1000,
  idleTimeoutMs: 30000,
  mergeThresholdBytes: 1 << 30,
  maxStallMs: 5 * 60 * 1000,
})
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 让微任务跑几轮 */
async function microtasks() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** 任务锁在 Web Locks 里的名字 */
const lockName = (/** @type {string} */ id) => `${CONSTANTS.LOCK_PREFIX}${id}`

/** 比较两段字节 */
function sameBytes(
  /** @type {Uint8Array} */ actual,
  /** @type {Uint8Array} */ expected,
) {
  assert.equal(actual.byteLength, expected.byteLength)
  assert.ok(
    Buffer.from(actual).equals(Buffer.from(expected)),
    'the bytes on disk differ from the expected content',
  )
}

/** 每个请求的 `[start, end]` */
function starts(/** @type {FakeRequest[]} */ requests) {
  return requests.map((request) => [request.start, request.end])
}

/** 一次运行到此刻为止的全部终态事件 */
function terminalsOf(/** @type {Harness} */ h, /** @type {string} */ id) {
  return h.events(id).filter((event) => TERMINAL.has(event.type))
}

/** 快照里与进度有关的四个字段 */
function progressOf(/** @type {TaskInfo | undefined} */ info) {
  assert.ok(info, 'the event was expected to carry a task snapshot')
  const { fileSize, mergedSize, bufferedSize, loaded } = info
  return { fileSize, mergedSize, bufferedSize, loaded }
}

/** 从对象里挑出几个字段 */
function pick(/** @type {any} */ object, /** @type {string[]} */ keys) {
  return Object.fromEntries(keys.map((key) => [key, object[key]]))
}

/**
 * 造一条发给 Worker 的 `start` 任务。
 *
 * @param {string} id
 * @param {{ url: string, fileSize?: number | null, fileHandle: any, chunkSize?: number, parallel?: number, owned?: boolean }} fields
 * @returns {StartTask}
 */
function task(id, { url, fileSize = null, fileHandle, ...rest }) {
  return /** @type {StartTask} */ ({
    id,
    url,
    fileName: `${id}.bin`,
    fileSize: fileSize ?? undefined,
    fileHandle,
    owned: true,
    ...rest,
  })
}

/**
 * 内存里的一条记录，不落库。
 *
 * @param {string} id
 * @param {Partial<TaskRecord>} [overrides]
 * @returns {TaskRecord}
 */
function newRecord(id, overrides) {
  return /** @type {TaskRecord} */ ({
    version: 1,
    id,
    fileName: `${id}.bin`,
    fileSize: null,
    chunkSize: 1000,
    fileHandle: {},
    owned: false,
    mergedSize: 0,
    createdAt: 1,
    updatedAt: 1,
    chunks: [],
    ...overrides,
  })
}

/**
 * 下载得到的一片：范围 `[start, start + length - 1]`。
 *
 * @param {number} start
 * @param {number} length
 * @param {number} [total]
 * @returns {Chunk}
 */
function chunk(start, length, total = 5000) {
  return {
    blob: new Blob(/** @type {BlobPart[]} */ ([contentOf(length)])),
    start,
    end: start + length - 1,
    total,
  }
}

/**
 * 一片已落库的分片记录：内容是确定性内容在 `[start, start + length)` 上的那一段。
 *
 * @param {number} start
 * @param {number} length
 * @param {number} [updatedAt]
 * @returns {ChunkRecord}
 */
function piece(start, length, updatedAt = 1) {
  const whole = contentOf(start + length)
  return {
    start,
    end: start + length - 1,
    blob: new Blob(/** @type {BlobPart[]} */ ([whole.subarray(start)])),
    updatedAt,
  }
}

/**
 * 往库里直接放一条记录和它的分片，相当于上一次运行留下的现场。
 *
 * @param {Harness} h
 * @param {{ id: string, fileSize: number | null, fileHandle?: any, chunkSize?: number, mergedSize?: number, owned?: boolean, updatedAt?: number, chunks?: ChunkRecord[] }} fields
 */
async function seed(h, fields) {
  const { id, fileHandle, chunks = [], ...rest } = fields
  await h.memory.store.apply({
    putTask: {
      ...newRecord(id),
      fileHandle,
      createdAt: 1,
      updatedAt: 1,
      owned: true,
      ...rest,
    },
    putChunks: chunks.map((stored) => ({ id, ...stored })),
  })
}

/**
 * 一套被测现场：内存 store、假锁、假时钟，以及一个 `createCore()`。
 * `fetchImpl` 按 URL 分派给各个假服务器；`posted` 是 Worker 发出的全部应答与事件。
 *
 * @typedef {object} Harness
 * @property {ReturnType<typeof createCore>} core
 * @property {ReturnType<typeof createFakeClock>} clock
 * @property {ReturnType<typeof createMemoryStore>} memory
 * @property {ReturnType<typeof createFakeLocks>} locks
 * @property {Store} store 交给 `createCore` 的 store，可以挂住或弄坏某个方法
 * @property {FetchLike} fetch 交给 `createCore` 的 `fetchImpl`
 * @property {string[]} timeline 文件系统调用与落库的先后顺序（`store:apply`、`fs:close`……）
 * @property {(ReplyMessage | WorkerEventMessage)[]} posted
 * @property {(watcher: (message: ReplyMessage | WorkerEventMessage) => void) => void} watch 每条消息发出时同步调用
 * @property {(url: string, content: Uint8Array, options?: FakeServerOptions) => { fetch: FetchLike, requests: FakeRequest[] }} serve
 * @property {(url: string, fetch: FetchLike) => void} mount
 * @property {(message: Omit<RequestMessage, 'requestId'>) => number} send
 * @property {(requestId: number) => Promise<ReplyMessage>} replyTo
 * @property {(startTask: StartTask, defaults?: RunOptionDefaults) => Promise<ReplyMessage>} start
 * @property {(id: string) => Promise<WorkerEventMessage>} terminal 这次运行到此刻为止的第一个终态事件
 * @property {(id: string, type?: string) => WorkerEventMessage[]} events
 * @property {<T>(check: () => T | false | undefined | null, limit?: number) => Promise<T>} until 反复推进假时间，直到 `check` 返回真值
 * @property {(method: StoreMethod, matches?: (arg: any) => boolean) => () => void} holdStore 挂住某个方法的下一次（满足 `matches` 的）调用，返回放行函数
 * @property {(method: StoreMethod, error: Error) => void} breakStore 让某个方法从此抛出 `error`
 */

/**
 * @param {{ locks?: boolean }} [options] `locks` 为假时模拟没有 Web Locks 的环境
 * @returns {Harness}
 */
function createHarness({ locks = true } = {}) {
  const clock = createFakeClock()
  /** @type {string[]} */
  const timeline = []
  const memory = createMemoryStore({ log: timeline })
  const fakeLocks = createFakeLocks()
  /** @type {(ReplyMessage | WorkerEventMessage)[]} */
  const posted = []
  /** @type {((message: ReplyMessage | WorkerEventMessage) => void)[]} */
  const watchers = []
  /** @type {Map<string, FetchLike>} */
  const servers = new Map()
  let nextRequestId = 1

  /** @type {Partial<Record<StoreMethod, { promise: Promise<void>, matches: (arg: any) => boolean }>>} */
  const waits = {}
  /** @type {Partial<Record<StoreMethod, Error>>} */
  const broken = {}

  /**
   * store 的每个方法都从这里过：先等挂住它的门，再按注入出错。
   *
   * @template T
   * @param {StoreMethod} method
   * @param {any} arg 方法的第一个参数
   * @param {() => Promise<T>} body
   * @returns {Promise<T>}
   */
  async function through(method, arg, body) {
    const wait = waits[method]
    if (wait && wait.matches(arg)) {
      delete waits[method]
      await wait.promise
    }
    if (broken[method]) throw broken[method]
    return body()
  }

  /** @type {Store} */
  const store = {
    getTask: (id) => through('getTask', id, () => memory.store.getTask(id)),
    listTasks: () =>
      through('listTasks', undefined, () => memory.store.listTasks()),
    getChunks: (id) =>
      through('getChunks', id, () => memory.store.getChunks(id)),
    apply: (changes) =>
      through('apply', changes, () => memory.store.apply(changes)),
  }

  /** @type {FetchLike} */
  const fetch = (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const server = servers.get(url)
    if (!server) {
      return Promise.reject(new TypeError(`fake fetch: no server for ${url}`))
    }
    return server(input, init)
  }

  const core = createCore({
    store,
    locks: locks ? /** @type {LockManager} */ (fakeLocks.locks) : null,
    fetchImpl: fetch,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    post: (message) => {
      const item = /** @type {ReplyMessage | WorkerEventMessage} */ (message)
      posted.push(item)
      for (const watcher of watchers) watcher(item)
    },
  })

  /**
   * @template T
   * @param {() => T | false | undefined | null} check
   * @param {number} [limit]
   * @returns {Promise<T>}
   */
  async function until(check, limit = 300) {
    for (let rounds = 0; ; rounds++) {
      const found = check()
      if (found !== undefined && found !== false && found !== null) {
        return found
      }
      assert.ok(rounds < limit, 'core test: gave up waiting for a condition')
      await clock.advance(1000)
    }
  }

  /** @param {Omit<RequestMessage, 'requestId'>} message */
  const send = (message) => {
    const requestId = nextRequestId++
    core.handleMessage({ ...message, requestId })
    return requestId
  }

  /** @param {number} requestId */
  const replyTo = (requestId) =>
    until(() => {
      const message = posted.find(
        (item) => item.type === 'reply' && item.requestId === requestId,
      )
      return message?.type === 'reply' ? message : undefined
    })

  return {
    core,
    clock,
    memory,
    locks: fakeLocks,
    store,
    fetch,
    timeline,
    posted,
    watch: (watcher) => watchers.push(watcher),
    serve: (url, content, options = {}) => {
      const server = createFakeServer(content, { ...options, clock })
      servers.set(url, server.fetch)
      return server
    },
    mount: (url, fetchImpl) => servers.set(url, fetchImpl),
    send,
    replyTo,
    start: (startTask, defaults = OPTIONS) =>
      replyTo(send({ type: 'start', task: startTask, defaults })),
    terminal: (id) =>
      until(() => {
        const message = posted.find(
          (item) =>
            item.type !== 'reply' && item.id === id && TERMINAL.has(item.type),
        )
        return message && message.type !== 'reply' ? message : undefined
      }),
    events: (id, type) =>
      posted.flatMap((message) =>
        message.type !== 'reply' &&
        message.id === id &&
        (type === undefined || message.type === type)
          ? [message]
          : [],
      ),
    until,
    holdStore: (method, matches = () => true) => {
      let open = () => {}
      const promise = new Promise((resolve) => {
        open = () => resolve(undefined)
      })
      waits[method] = { promise, matches }
      return open
    },
    breakStore: (method, error) => {
      broken[method] = error
    },
  }
}

/** 某条应答是否已经发出 */
function replyPosted(
  /** @type {Harness} */ h,
  /** @type {number} */ requestId,
) {
  return h.posted.some(
    (message) => message.type === 'reply' && message.requestId === requestId,
  )
}

/**
 * 在某条应答发出的那一刻取一份现场。
 *
 * @template T
 * @param {Harness} h
 * @param {number} requestId
 * @param {() => T} probe
 * @returns {{ value: T | undefined }}
 */
function captureAtReply(h, requestId, probe) {
  /** @type {{ value: T | undefined }} */
  const box = { value: undefined }
  h.watch((message) => {
    if (message.type === 'reply' && message.requestId === requestId) {
      box.value = probe()
    }
  })
  return box
}

/**
 * 断言应答成功，取出它的 `result`（类型由调用方按命令自己认定）。
 *
 * @param {ReplyMessage} reply
 * @returns {any}
 */
function resultOf(reply) {
  assert.equal(
    reply.ok,
    true,
    `expected a successful reply, got ${JSON.stringify(reply.error)}`,
  )
  return reply.result
}

/**
 * 断言应答失败，取出它的错误。
 *
 * @param {ReplyMessage} reply
 * @param {string} code
 * @returns {SerializedError}
 */
function errorOf(reply, code) {
  assert.equal(reply.ok, false, 'expected an error reply')
  assert.ok(reply.error, 'an error reply carries its error')
  assert.equal(reply.error.code, code)
  return reply.error
}

/**
 * 直接调用 `run()` 用的上下文：事件收进 `events`，请求走假服务器。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {string} url 假服务器上的地址
 * @param {Partial<RunOptions>} [options]
 */
function contextFor(h, id, url, options = {}) {
  /** @type {WorkerEventMessage[]} */
  const events = []
  const ctx = /** @type {RunContext} */ ({
    id,
    url,
    headers: undefined,
    credentials: undefined,
    ...OPTIONS,
    ...options,
    store: h.store,
    now: h.clock.now,
    sleep: h.clock.sleep,
    setTimer: h.clock.setTimer,
    clearTimer: h.clock.clearTimer,
    fetchImpl: h.fetch,
    emit: (type, extra = {}) => {
      events.push(/** @type {WorkerEventMessage} */ ({ type, id, ...extra }))
    },
  })
  return { ctx, events }
}

/** 没有中止过的信号 */
const neverAborted = () => new AbortController().signal

/**
 * 子进程里跑的探针，两个场景：
 * 1. `post` 在初始 `progress` 上抛错：`run` 一启动就 reject。
 * 2. `post` 在 `paused` 事件上抛错，而此时 `pause` 与 `cancel` 正在等这次运行的 `done`。
 *
 * `run` reject 之后 `handleMessage` 故意把错误留成未处理的 rejection，交给入口发 crash 通知；
 * 而 `node:test` 把未处理的 rejection 判为失败（挂了监听器也一样），所以只能在子进程里验证。
 */
const CRASH_PROBE = `
import { createCore } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src/worker/core.js')).href)}
import { CONSTANTS } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src/defaults.js')).href)}
import { createFakeFile } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'tests/helpers/fake-fs.js')).href)}
import { createFakeLocks } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'tests/helpers/fake-locks.js')).href)}
import { createMemoryStore } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'tests/helpers/memory-store.js')).href)}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

async function probe(failOn) {
  const memory = createMemoryStore()
  const locks = createFakeLocks()
  const file = createFakeFile()
  const posted = []
  const unhandled = []
  const core = createCore({
    store: memory.store,
    locks: locks.locks,
    // 请求一直停在在途，直到被中止
    fetchImpl: (input, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    }),
    now: () => 0,
    post: (message) => {
      if (message.type === failOn) throw new Error('boom')
      posted.push(message)
    },
  })
  process.once('unhandledRejection', (reason) => { unhandled.push(String(reason)) })
  let nextId = 1
  const send = (message) => { core.handleMessage({ ...message, requestId: nextId++ }) }

  send({ type: 'start', task: { id: 'A', url: 'a', fileName: 'A.bin', fileSize: 100, fileHandle: file.handle, owned: true }, defaults: { chunkSize: 50 } })
  await settle()
  if (failOn === 'paused') {
    // 运行在途：pause 与 cancel 都在等 done
    send({ type: 'pause', id: 'A' })
    send({ type: 'cancel', id: 'A' })
  }
  await settle()
  await settle()
  return {
    replies: posted
      .filter((item) => item.type === 'reply')
      .map((item) => ({ ok: item.ok, code: item.error?.code })),
    events: posted.filter((item) => item.type !== 'reply').map((item) => item.type),
    running: core.getRunningIds(),
    held: locks.held(CONSTANTS.LOCK_PREFIX + 'A'),
    unhandled,
  }
}

console.log(JSON.stringify({ initial: await probe('progress'), waiting: await probe('paused') }))
`

describe('the fake objects these tests rely on', () => {
  it('fake locks decide availability when request() is called and free the lock a microtask after release', async () => {
    const fake = createFakeLocks()
    /** @type {(Lock | null)[]} */
    const seen = []
    /** 回调拿到锁之后才有释放函数 */
    const granted = /** @type {{ release: () => void }} */ ({
      release: () => {},
    })
    const holding = fake.locks.request('L', { ifAvailable: true }, (held) => {
      seen.push(held)
      return new Promise((resolve) => {
        granted.release = () => resolve(undefined)
      })
    })
    // 判定是同步的：request() 一返回锁就已经占下，紧接着的请求拿不到
    assert.equal(fake.held('L'), true)
    const denied = fake.locks.request('L', { ifAvailable: true }, (held) => {
      seen.push(held)
      return undefined
    })
    await denied
    assert.equal(seen[0]?.name, 'L')
    assert.equal(seen[1], null)
    assert.deepEqual(fake.requests, [
      { name: 'L', granted: true },
      { name: 'L', granted: false },
    ])

    // 释放函数被调用之后锁还没有空出来：立刻再取仍然取不到
    granted.release()
    assert.equal(fake.held('L'), true)
    const tooSoon = fake.locks.request('L', { ifAvailable: true }, (held) =>
      seen.push(held),
    )
    await Promise.all([holding, tooSoon])
    assert.equal(seen[2], null)
    assert.deepEqual(fake.requests.at(-1), { name: 'L', granted: false })
    await microtasks()
    assert.equal(fake.held('L'), false)

    // 另一个标签页占着锁
    const other = fake.hold('L')
    assert.equal(fake.held('L'), true)
    other()
    assert.equal(fake.held('L'), false)
  })

  it('fake fs hold() keeps the next call of a method until it is released', async () => {
    const file = createFakeFile({ content: contentOf(4) })
    const hold = file.hold('close')
    const writable = await file.handle.createWritable({
      keepExistingData: true,
    })
    await writable.write({
      type: 'write',
      position: 0,
      data: new Blob(/** @type {BlobPart[]} */ ([contentOf(6)])),
    })
    const closing = writable.close()
    await hold.entered
    // 停在 close() 上：调用已经记下，磁盘还是旧的
    assert.deepEqual(file.log(), ['createWritable', 'write', 'close'])
    assert.equal(file.size, 4)

    hold.release()
    await closing
    assert.equal(file.size, 6)
  })
})

describe('createCore · a new task', () => {
  // TC-072
  it('downloads a known-size file chunk by chunk, writes it and deletes its records', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    const server = h.serve('a', content)
    const file = createFakeFile({ exists: false })

    const started = resultOf(
      await h.start(
        task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      ),
    )
    assert.equal(started.resumed, false)
    assert.equal(started.reset, false)
    assert.deepEqual(progressOf(started.task), {
      fileSize: 3000,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })

    const done = await h.terminal('A')
    // 唯一的终态事件
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
    assert.deepEqual(progressOf(done.task), {
      fileSize: 3000,
      mergedSize: 3000,
      bufferedSize: 0,
      loaded: 3000,
    })
    // 任务记录与分片记录都删了
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal((await h.store.getChunks('A')).length, 0)
    // 文件内容逐字节一致
    sameBytes(file.content, content)
    // 请求恰好铺满 [0, fileSize)，没有缺口也没有重叠
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ])
    assert.ok(server.requests.every((request) => request.url === 'a'))
    // 运行表与锁都已空出
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-073
  it('replies to start before any request is made, whether the size is known or not', async () => {
    for (const fileSize of /** @type {const} */ ([3000, null])) {
      const h = createHarness()
      const server = h.serve('a', contentOf(3000))
      const file = createFakeFile({ exists: false })
      const requestId = h.send({
        type: 'start',
        task: task('A', { url: 'a', fileSize, fileHandle: file.handle }),
        defaults: OPTIONS,
      })
      const requestsAtReply = captureAtReply(
        h,
        requestId,
        () => server.requests.length,
      )
      // 第一份进度同样早于任何请求
      let requestsAtFirstProgress = -1
      h.watch((message) => {
        if (message.type === 'progress' && requestsAtFirstProgress < 0) {
          requestsAtFirstProgress = server.requests.length
        }
      })

      const reply = await h.replyTo(requestId)
      assert.equal(reply.ok, true)
      assert.equal(requestsAtReply.value, 0)
      assert.equal(requestsAtFirstProgress, 0)
      assert.equal((await h.terminal('A')).type, 'completed')
      // 请求都是应答之后才发出的：三片，一个不多
      assert.equal(server.requests.length, 3)
    }
  })

  // TC-074
  it('does not touch the file when the stored record is already complete', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: contentOf(2000) })
    await seed(h, {
      id: 'A',
      fileSize: 2000,
      mergedSize: 2000,
      fileHandle: file.handle,
    })

    const reply = await h.start(
      task('A', { url: 'a', fileSize: 2000, fileHandle: file.handle }),
    )
    assert.equal(resultOf(reply).resumed, true)
    assert.equal((await h.terminal('A')).type, 'completed')

    assert.deepEqual(file.log(), [])
    assert.equal(await h.store.getTask('A'), undefined)
  })
})

describe('createCore · inferring the file size', () => {
  // TC-075
  it('probes with a single request, keeps the probe chunk and plans the rest from the reported size', async () => {
    const h = createHarness()
    const content = contentOf(2500)
    const server = h.serve('a', content)
    const file = createFakeFile({ exists: false })
    /** 第一个带 fileSize 的事件发出时，已经发出了几个请求 */
    let requestsWhenSized = -1
    /** @type {TaskInfo | undefined} */
    let sized
    h.watch((message) => {
      if (
        message.type === 'progress' &&
        message.task?.fileSize != null &&
        requestsWhenSized < 0
      ) {
        requestsWhenSized = server.requests.length
        sized = message.task
      }
    })

    const reply = await h.start(
      task('A', { url: 'a', fileHandle: file.handle }),
    )
    assert.equal(resultOf(reply).task.fileSize, null)
    assert.equal((await h.terminal('A')).type, 'completed')

    // 首轮只有一个探测区间 [0, chunkSize - 1]；排空之后才排出其余区间
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2499],
    ])
    assert.equal(requestsWhenSized, 1)
    // 记录里有了大小，探测分片按实际范围入了缓冲
    assert.deepEqual(progressOf(sized), {
      fileSize: 2500,
      mergedSize: 0,
      bufferedSize: 1000,
      loaded: 1000,
    })
    const probe = h.memory.applies.find(
      (entry) => entry.changes.putChunks !== undefined,
    )
    assert.deepEqual(
      probe?.changes.putChunks?.map((stored) => [stored.start, stored.end]),
      [[0, 999]],
    )
    assert.equal(probe?.changes.putTask?.fileSize, 2500)
    sameBytes(file.content, content)
  })

  // TC-076
  it('finishes in one chunk when the inferred size is smaller than a chunk', async () => {
    const h = createHarness()
    const content = contentOf(400)
    const server = h.serve('a', content)
    const file = createFakeFile({ exists: false })

    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.deepEqual(progressOf(done.task), {
      fileSize: 400,
      mergedSize: 400,
      bufferedSize: 0,
      loaded: 400,
    })
    assert.deepEqual(starts(server.requests), [[0, 999]])
    sameBytes(file.content, content)
  })

  // TC-077
  it('takes a 416 with bytes */0 as an empty file and creates it with an empty flush', async () => {
    const h = createHarness()
    h.serve('a', contentOf(0))
    const file = createFakeFile({ exists: false })

    const reply = await h.start(
      task('A', { url: 'a', fileHandle: file.handle }),
    )
    assert.equal(resultOf(reply).task.fileSize, null)
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.deepEqual(progressOf(done.task), {
      fileSize: 0,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })
    // 没有分片落库
    assert.equal(
      h.memory.applies.filter((entry) => entry.changes.putChunks?.length)
        .length,
      0,
    )
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    // 收尾的一次空 flush 创建了 0 字节文件：不写，只创建并关闭
    assert.deepEqual(file.log(), ['getFile', 'createWritable', 'close'])
    assert.equal(file.size, 0)
    assert.equal(await h.store.getTask('A'), undefined)
  })

  // TC-078
  it('takes a 200 with an empty body as an empty file', async () => {
    const h = createHarness()
    const { fetch } = createScriptedFetch(
      [respond({ status: 200, chunks: [] })],
      h.clock,
    )
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(done.task?.fileSize, 0)
    assert.equal(file.exists, true)
    assert.equal(file.size, 0)
  })

  // TC-079
  it('ends with error ERR_RANGE_NOT_SUPPORTED when a probe gets a 200 longer than a chunk, and stays resumable', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    const { fetch } = createScriptedFetch(
      [respond({ status: 200, chunks: [content] })],
      h.clock,
    )
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'error')
    assert.equal(done.error?.code, 'ERR_RANGE_NOT_SUPPORTED')
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['error'],
    )
    // 记录保留；带上大小再启动一次就能完成
    assert.deepEqual(
      pick(await h.store.getTask('A'), ['fileSize', 'mergedSize']),
      { fileSize: null, mergedSize: 0 },
    )
    h.serve('b', content)
    await h.start(
      task('A', { url: 'b', fileSize: 3000, fileHandle: file.handle }),
    )
    const second = await h.until(() => terminalsOf(h, 'A')[1])
    assert.equal(second.type, 'completed')
    sameBytes(file.content, content)
  })

  // TC-080
  it('ends with error ERR_SIZE_UNKNOWN when a probe gets a 206 without Content-Range', async () => {
    const h = createHarness()
    const { fetch } = createScriptedFetch(
      [respond({ status: 206, chunks: [contentOf(1000)] })],
      h.clock,
    )
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'error')
    assert.equal(done.error?.code, 'ERR_SIZE_UNKNOWN')
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(file.log(), [])
  })
})

describe('createCore · batches and merges', () => {
  // TC-081
  it('emits one progress right after the start reply, one per stored chunk and one per flush', async () => {
    const h = createHarness()
    h.serve('a', contentOf(5000))
    const batchFile = createFakeFile({ exists: false })
    const replyIndex = h.posted.length
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: batchFile.handle }),
      { ...OPTIONS, parallel: 5 },
    )
    // start 的应答之后紧跟着第一份进度
    assert.equal(h.posted[replyIndex].type, 'reply')
    assert.equal(h.posted[replyIndex + 1].type, 'progress')
    await h.terminal('A')

    const progress = h.events('A', 'progress')
    // 一批 5 片：初始一次，每落库一片一次
    assert.deepEqual(
      progress
        .filter((event) => event.task?.mergedSize === 0)
        .map((event) => event.task?.bufferedSize),
      [0, 1000, 2000, 3000, 4000, 5000],
    )
    // 收尾合并之后一次
    assert.deepEqual(
      progress
        .filter((event) => (event.task?.mergedSize ?? 0) > 0)
        .map((event) => event.task?.mergedSize),
      [5000],
    )
    assert.equal(h.events('A').at(-1)?.type, 'completed')

    // 另一个任务合并两次：阈值一次、收尾一次，每次之后各一次进度
    h.serve('b', contentOf(6000))
    const mergeFile = createFakeFile({ exists: false })
    await h.start(
      task('B', { url: 'b', fileSize: 6000, fileHandle: mergeFile.handle }),
      { ...OPTIONS, parallel: 1, mergeThresholdBytes: 3000 },
    )
    await h.terminal('B')
    assert.equal(
      mergeFile.log().filter((method) => method === 'close').length,
      2,
    )
    assert.deepEqual(
      h
        .events('B', 'progress')
        .filter(
          (event) =>
            event.task?.bufferedSize === 0 && (event.task.mergedSize ?? 0) > 0,
        )
        .map((event) => event.task?.mergedSize),
      [3000, 6000],
    )
    // 每个任务的最后一个事件是它的终态事件
    assert.equal(h.events('B').at(-1)?.type, 'completed')
    assert.equal(h.events('A').at(-1)?.type, 'completed')
  })

  // TC-082
  it('stores every chunk exactly once: the bytes written through putChunks equal the file size', async () => {
    const h = createHarness()
    const content = contentOf(50 * MiB)
    h.serve('a', content)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 50 * MiB, fileHandle: file.handle }),
      { ...OPTIONS, chunkSize: 10 * MiB, parallel: 5 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    assert.equal(h.memory.putChunksBytes, 50 * MiB)
    assert.equal(
      h.memory.applies.filter((entry) => entry.changes.putChunks?.length)
        .length,
      5,
    )
    sameBytes(file.content, content)
  })

  // TC-083
  it('recovers a range whose request fails once by retrying it inside the range', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    // 每两个请求里第二个断开连接：可重试的错误
    const server = h.serve('a', content, { failEvery: 2 })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // A、B（断开）、B（重试）、C（断开）、C（重试）
    assert.deepEqual(
      server.requests.map((request) => request.start),
      [0, 1000, 1000, 2000, 2000],
    )
    sameBytes(file.content, content)
  })

  // TC-083
  it('recovers a range that used up its retries by putting it back at the tail of the queue', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    const server = h.serve('a', content, { failEvery: 2 })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      // 区间内不再重试：失败一次就放回队尾，下一轮再取
      { ...OPTIONS, parallel: 1, maxRetries: 0 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // A、B（失败）、C、B（失败）、B
    assert.deepEqual(
      server.requests.map((request) => request.start),
      [0, 1000, 2000, 1000, 1000],
    )
    sameBytes(file.content, content)
  })

  // TC-084
  it('aborts the other requests of the batch when one response is fatal, and ends with error', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    /** @type {FetchStep[]} */
    const steps = [
      // 第一个请求：服务器忽略了 Range
      (request) =>
        respond({ status: 200, chunks: [content], signal: request.signal }),
      // 其余四个：回完响应头、发出一个字节就停住，留在在途
      ...[1000, 2000, 3000, 4000].map(
        (start) =>
          /** @type {FetchStep} */ (
            (request) =>
              respond({
                status: 206,
                headers: {
                  'Content-Range': `bytes ${start}-${start + 999}/5000`,
                },
                chunks: [
                  content.subarray(start, start + 1),
                  content.subarray(start + 1, start + 1000),
                ],
                stallAfter: 1,
                signal: request.signal,
              })
          ),
      ),
    ]
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 5 },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'error')
    assert.equal(done.error?.code, 'ERR_RANGE_NOT_SUPPORTED')
    assert.equal(requests.length, 5)
    // 致命的那一个请求发出之后 batchAbort 触发：同批其余四个在途请求的 signal 都被中止
    // （第一个请求自己的 signal 事后再看也是中止的）
    assert.deepEqual(
      requests.map((request) => request.signal.aborted),
      [true, true, true, true, true],
    )
    // 没有任何分片落库
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['error'],
    )
    // 记录保留
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-092
  it('checks the merge threshold after each batch and then writes the contiguous prefix', async () => {
    const h = createHarness()
    h.serve('a', contentOf(6000))
    const file = createFakeFile({ exists: false, log: h.timeline })
    // start 应答之前的时间线不算
    h.watch((message) => {
      if (message.type === 'reply') h.timeline.length = 0
    })

    await h.start(
      task('A', { url: 'a', fileSize: 6000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1, mergeThresholdBytes: 3000 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    const FLUSH = [
      'fs:getFile',
      'fs:createWritable',
      'fs:write',
      'fs:close',
      'store:apply',
    ]
    // 每批（一片）落库之后检查一次；攒够 3000 字节的那一批之后才合并
    assert.deepEqual(h.timeline, [
      'store:apply',
      'store:apply',
      'store:apply',
      ...FLUSH,
      'store:apply',
      'store:apply',
      'store:apply',
      ...FLUSH,
      // 收尾：记录已写满，不再碰文件，直接删记录
      'store:apply',
    ])
    assert.deepEqual(
      file.calls
        .filter((call) => call.method === 'write')
        .map((call) => /** @type {any} */ (call.args[0]).position),
      [0, 3000],
    )
  })
})

describe('acceptChunk', () => {
  // TC-085
  it('rejects a chunk that overlaps a buffered one without storing anything', async () => {
    const h = createHarness()
    const record = newRecord('A', { fileSize: 5000 })
    await acceptChunk(h.store, record, chunk(1000, 1000), h.clock.now)
    const before = {
      fileSize: record.fileSize,
      chunks: record.chunks?.map((stored) => [
        stored.start,
        stored.end,
        stored.blob.size,
      ]),
    }

    const error = await expectDownloadError(
      acceptChunk(h.store, record, chunk(1500, 1000), h.clock.now),
      'ERR_BAD_RESPONSE',
    )

    assert.match(error.message, /overlaps/)
    // 没有落库，内存也没变
    assert.equal(h.memory.applies.length, 1)
    assert.deepEqual(h.memory.chunkStarts('A'), [1000])
    assert.deepEqual(
      {
        fileSize: record.fileSize,
        chunks: record.chunks?.map((stored) => [
          stored.start,
          stored.end,
          stored.blob.size,
        ]),
      },
      before,
    )
  })

  it('rejects a chunk that is out of range, too short or too long for its range', async () => {
    const h = createHarness()
    const record = newRecord('A', { fileSize: 5000 })
    await acceptChunk(h.store, record, chunk(1000, 1000), h.clock.now)

    const bad = [
      // 伸到文件末尾之外
      chunk(6000, 1000),
      // 长度与范围不符
      { ...chunk(2000, 500), end: 2999 },
      { ...chunk(2000, 1000), end: 2500 },
    ]
    for (const invalid of bad) {
      await expectDownloadError(
        acceptChunk(h.store, record, invalid, h.clock.now),
        'ERR_BAD_RESPONSE',
      )
    }
    assert.equal(h.memory.applies.length, 1)
    assert.deepEqual(h.memory.chunkStarts('A'), [1000])
    assert.deepEqual(
      record.chunks?.map((stored) => stored.start),
      [1000],
    )

    // 落在 mergedSize 之前：磁盘上那一段已经有了
    const ahead = newRecord('B', { fileSize: 5000, mergedSize: 1500 })
    await expectDownloadError(
      acceptChunk(h.store, ahead, chunk(1000, 500), h.clock.now),
      'ERR_BAD_RESPONSE',
    )
    assert.equal(h.memory.applies.length, 1)
  })

  // TC-086
  it('rejects a probing chunk whose total is not a non-negative integer, without storing anything', async () => {
    const h = createHarness()
    const record = newRecord('A')

    for (const total of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2]) {
      await expectDownloadError(
        acceptChunk(h.store, record, chunk(0, 1000, total), h.clock.now),
        'ERR_BAD_RESPONSE',
      )
    }
    assert.equal(h.memory.applies.length, 0)
    assert.equal(record.fileSize, null)
    assert.deepEqual(record.chunks, [])

    // 合法的探测分片：确定大小并落库
    await acceptChunk(h.store, record, chunk(0, 1000, 4000), h.clock.now)
    assert.equal(record.fileSize, 4000)
    assert.deepEqual(h.memory.chunkStarts('A'), [0])
    assert.equal(h.memory.task('A')?.fileSize, 4000)
  })

  it('takes the empty chunk of an empty file only while probing', async () => {
    const h = createHarness()
    const record = newRecord('A')
    const empty = { blob: new Blob([]), start: 0, end: -1, total: 0 }

    await acceptChunk(h.store, record, empty, h.clock.now)
    assert.equal(record.fileSize, 0)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.equal(h.memory.applies.length, 1)

    // 大小已知之后再来的空分片是不合规的
    await expectDownloadError(
      acceptChunk(h.store, record, empty, h.clock.now),
      'ERR_BAD_RESPONSE',
    )
    assert.equal(h.memory.applies.length, 1)
  })

  it('queues concurrent commits on one record so that none of them is lost', async () => {
    const h = createHarness()
    const record = newRecord('A')

    // 同一批的三片几乎同时下完，入账的先后与区间的先后相反
    await Promise.all([
      acceptChunk(h.store, record, chunk(2000, 1000, 3000), h.clock.now),
      acceptChunk(h.store, record, chunk(0, 1000, 3000), h.clock.now),
      acceptChunk(h.store, record, chunk(1000, 1000, 3000), h.clock.now),
    ])

    assert.deepEqual(
      record.chunks?.map((stored) => [stored.start, stored.end]),
      [
        [0, 999],
        [1000, 1999],
        [2000, 2999],
      ],
    )
    assert.deepEqual(h.memory.chunkStarts('A'), [0, 1000, 2000])
    assert.equal(record.fileSize, 3000)
  })

  it('lets the commits queued behind a failing one report their own outcome', async () => {
    const h = createHarness()
    const record = newRecord('A')
    h.memory.failApplies.add(1)

    const outcomes = await Promise.allSettled([
      acceptChunk(h.store, record, chunk(0, 1000, 3000), h.clock.now),
      acceptChunk(h.store, record, chunk(1000, 1000, 3000), h.clock.now),
    ])

    assert.equal(outcomes[0].status, 'rejected')
    assert.equal(
      /** @type {PromiseRejectedResult} */ (outcomes[0]).reason.code,
      'ERR_STORAGE',
    )
    assert.equal(outcomes[1].status, 'fulfilled')
    // 第一片没有入账：内存与库一致，只有第二片
    assert.deepEqual(
      record.chunks?.map((stored) => stored.start),
      [1000],
    )
    assert.deepEqual(h.memory.chunkStarts('A'), [1000])
    assert.equal(record.fileSize, 3000)
  })
})

describe('prepare · resuming a record', () => {
  // TC-087
  it('rejects a record whose stored chunks break the invariants, before anything is requested', async () => {
    const cases = [
      { name: 'overlapping', chunks: [piece(1000, 1000), piece(1500, 1000)] },
      {
        name: 'beyond the end of the file',
        fileSize: 1500,
        chunks: [piece(1000, 1000)],
      },
      {
        name: 'before mergedSize',
        mergedSize: 1500,
        chunks: [piece(1000, 500)],
      },
      {
        name: 'length not matching the range',
        chunks: [{ ...piece(1000, 500), end: 1999 }],
      },
    ]
    for (const testCase of cases) {
      const h = createHarness()
      const file = createFakeFile()
      await seed(h, {
        id: 'A',
        fileSize: testCase.fileSize ?? 5000,
        mergedSize: testCase.mergedSize ?? 1000,
        fileHandle: file.handle,
        chunks: testCase.chunks,
      })

      await expectDownloadError(
        prepare(h.store, task('A', { url: 'a', fileHandle: file.handle }), {
          defaults: OPTIONS,
          now: h.clock.now,
        }),
        'ERR_STORAGE',
      )
      // 载入即校验：记录没有被改动
      assert.equal(h.memory.applies.length, 1, testCase.name)
    }
  })

  // TC-087
  it('replies ERR_STORAGE to start when the record to resume breaks the invariants', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000))
    const file = createFakeFile()
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
      chunks: [piece(1000, 1000), piece(1500, 1000)],
    })

    errorOf(
      await h.start(task('A', { url: 'a', fileHandle: file.handle })),
      'ERR_STORAGE',
    )
    assert.equal(server.requests.length, 0)
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-088
  it('rejects a chunkSize that differs from the record and leaves the record alone', async () => {
    const h = createHarness()
    const file = createFakeFile()
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
      chunks: [piece(1000, 500)],
    })
    const before = await h.store.getTask('A')

    errorOf(
      await h.start(
        task('A', { url: 'a', fileHandle: file.handle, chunkSize: 2000 }),
      ),
      'ERR_INVALID_TASK',
    )

    assert.deepEqual(await h.store.getTask('A'), before)
    assert.deepEqual(h.memory.chunkStarts('A'), [1000])
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-089
  it('only fills in the size when the record has none, which is not a reset', async () => {
    const h = createHarness()
    h.serve('a', contentOf(2500))
    const file = createFakeFile({ exists: false })
    await seed(h, { id: 'A', fileSize: null, fileHandle: file.handle })

    const started = resultOf(
      await h.start(
        task('A', { url: 'a', fileSize: 2500, fileHandle: file.handle }),
      ),
    )
    assert.equal(started.resumed, true)
    assert.equal(started.reset, false)
    assert.deepEqual(progressOf(started.task), {
      fileSize: 2500,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })
    // 只写任务记录（填入大小），不动分片：那一次 apply 不带 deleteChunksOf
    assert.equal(h.memory.applies[1].changes.deleteChunksOf, undefined)
    assert.equal(h.memory.applies[1].changes.putTask?.fileSize, 2500)
    assert.equal((await h.terminal('A')).type, 'completed')
  })

  // TC-090
  it('resets the record when the size differs from the known one', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    h.serve('a', content)
    const file = createFakeFile({ content: content.subarray(0, 1000) })
    await seed(h, {
      id: 'A',
      fileSize: 2000,
      mergedSize: 1000,
      owned: false,
      fileHandle: file.handle,
      chunks: [piece(1000, 500)],
    })

    const requestId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const atReply = captureAtReply(h, requestId, () => ({
      task: pick(h.memory.task('A'), ['fileSize', 'mergedSize', 'owned']),
      chunks: h.memory.chunkStarts('A'),
      resets: h.memory.applies.filter(
        (entry) => entry.changes.deleteChunksOf === 'A',
      ).length,
    }))
    const started = resultOf(await h.replyTo(requestId))

    assert.equal(started.resumed, true)
    assert.equal(started.reset, true)
    assert.deepEqual(progressOf(started.task), {
      fileSize: 3000,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })
    // 文件被重新生成：进度作废、分片清空、owned 不变；一次 apply 里连带删掉分片
    assert.deepEqual(atReply.value, {
      task: { fileSize: 3000, mergedSize: 0, owned: false },
      chunks: [],
      resets: 1,
    })
    assert.equal((await h.terminal('A')).type, 'completed')
    sameBytes(file.content, content)
  })

  // TC-091
  it('requests only the missing bytes, whatever the boundaries of what is already there', async () => {
    const h = createHarness()
    const content = contentOf(10000)
    const server = h.serve('a', content)
    const file = createFakeFile({ content: content.subarray(0, 1500) })
    // 已写 1500 字节（不在分片网格上），缓冲里三片，其中一片是被截短的
    await seed(h, {
      id: 'A',
      fileSize: 10000,
      mergedSize: 1500,
      fileHandle: file.handle,
      chunks: [piece(2000, 800), piece(5000, 1000), piece(9000, 1000)],
    })

    const reply = await h.start(
      task('A', { url: 'a', fileSize: 10000, fileHandle: file.handle }),
    )
    assert.equal(resultOf(reply).resumed, true)
    assert.equal((await h.terminal('A')).type, 'completed')

    // 差集只补缺口：首区间从 1500 起，截短分片的余下部分原样保留
    assert.deepEqual(starts(server.requests), [
      [1500, 1999],
      [2800, 2999],
      [3000, 3999],
      [4000, 4999],
      [6000, 6999],
      [7000, 7999],
      [8000, 8999],
    ])
    sameBytes(file.content, content)
    assert.equal(await h.store.getTask('A'), undefined)
  })
})

describe('createCore · terminal states', () => {
  // TC-106
  it('ends with ERR_INCOMPLETE when the final flush leaves the file short', async () => {
    const h = createHarness()
    const file = createFakeFile({ exists: false })
    // 不变量被破坏的记录：分片声称覆盖 [0, 100)，实际只有 60 字节
    const record = newRecord('A', {
      fileSize: 100,
      fileHandle: /** @type {any} */ (file.handle),
      chunks: [
        {
          start: 0,
          end: 99,
          blob: new Blob(/** @type {BlobPart[]} */ ([contentOf(60)])),
          updatedAt: 1,
        },
      ],
    })
    const { ctx, events } = contextFor(h, 'A', 'a')

    const outcome = await run(record, ctx, neverAborted())

    assert.equal(outcome.outcome, 'error')
    assert.deepEqual(
      events.map((event) => event.type),
      ['progress', 'progress', 'error'],
    )
    assert.equal(events.at(-1)?.error?.code, 'ERR_INCOMPLETE')
    assert.equal(record.mergedSize, 60)
    // 记录保留
    assert.ok(await h.store.getTask('A'))
  })

  // TC-107
  it('resets the record and pauses when the server reports a different size', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    const server = h.serve('a', content)
    const file = createFakeFile({ content: contentOf(1000) })
    await seed(h, {
      id: 'A',
      fileSize: 2000,
      mergedSize: 1000,
      owned: false,
      fileHandle: file.handle,
      chunks: [piece(1000, 500)],
    })

    await h.start(
      task('A', { url: 'a', fileSize: 2000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.reason, 'error')
    assert.deepEqual(pick(done.error, ['code', 'expectedSize', 'actualSize']), {
      code: 'ERR_SIZE_MISMATCH',
      expectedSize: 2000,
      actualSize: 3000,
    })
    // 记录先被重置成新的大小并落库：进度归零、分片清空、owned 不变
    assert.deepEqual(
      pick(await h.store.getTask('A'), ['fileSize', 'mergedSize', 'owned']),
      { fileSize: 3000, mergedSize: 0, owned: false },
    )
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    // 只发了缺口那一个请求（已缓冲的 [1000, 1500) 不用再要）
    assert.deepEqual(starts(server.requests), [[1500, 1999]])
    // 处理完之后续传一次就完成
    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const second = await h.until(() => terminalsOf(h, 'A')[1])
    assert.equal(second.type, 'completed')
    sameBytes(file.content, content)
  })

  // TC-107
  it('keeps reporting ERR_SIZE_MISMATCH when the reset cannot be stored', async () => {
    const h = createHarness()
    h.serve('a', contentOf(3000))
    const file = createFakeFile({ content: contentOf(1000) })
    await seed(h, {
      id: 'A',
      fileSize: 2000,
      mergedSize: 1000,
      fileHandle: file.handle,
      chunks: [piece(1000, 500)],
    })
    // 运行里的第一次落库就是重置
    h.memory.failApplies.add(h.memory.applies.length + 1)

    await h.start(
      task('A', { url: 'a', fileSize: 2000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.error?.code, 'ERR_SIZE_MISMATCH')
    // 记录原样不动：下次 resume 会再次走到重置
    assert.deepEqual(
      pick(await h.store.getTask('A'), ['fileSize', 'mergedSize']),
      { fileSize: 2000, mergedSize: 1000 },
    )
    assert.deepEqual(h.memory.chunkStarts('A'), [1000])
  })

  it('pauses with ERR_HTTP after the batch, letting the other requests of the batch finish', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000), {
      failStarts: [0],
      failStatus: 401,
    })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.reason, 'error')
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_HTTP',
      httpStatus: 401,
    })
    // 同批其余两片下完并落库，快照带着它们的进度
    assert.deepEqual(progressOf(done.task), {
      fileSize: 3000,
      mergedSize: 0,
      bufferedSize: 2000,
      loaded: 2000,
    })
    assert.deepEqual(h.memory.chunkStarts('A'), [1000, 2000])
    // 本批一结束就暂停，不再发下一批
    assert.equal(server.requests.length, 3)
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  it('maps a pause that arrives during the batch to paused(user), ahead of the errors of that batch', async () => {
    const h = createHarness()
    // 第一片 401（不可重试，但不中止同批），第二片停在在途
    const server = h.serve('a', contentOf(3000), {
      failStarts: [0],
      failStatus: 401,
      stallStarts: [1000],
    })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    await h.until(() => server.requests.length === 2)
    const result = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))

    // 用户意图最先：不是 ERR_HTTP 的 paused(error)，应答里也没有 outcome
    assert.equal('outcome' in result, false)
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => [
        event.type,
        event.reason,
        event.error,
      ]),
      [['paused', 'user', undefined]],
    )
  })

  it('maps a fatal response error of a batch to error, ahead of a non-retryable status of the same batch', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    /** @type {FetchStep[]} */
    const steps = [
      // 第一片的响应晚一步到：服务器忽略了 Range
      () =>
        new Promise((resolve) =>
          setImmediate(() =>
            resolve(respond({ status: 200, chunks: [content] })),
          ),
        ),
      // 第二片先到：401
      () => respond({ status: 401 }),
    ]
    const { fetch } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    const done = await h.terminal('A')

    // 致命的响应错误排在不可重试的 HTTP 状态前面
    assert.equal(done.type, 'error')
    assert.equal(done.error?.code, 'ERR_RANGE_NOT_SUPPORTED')
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['error'],
    )
  })

  it('pauses with ERR_STORAGE when a chunk cannot be stored, aborting the rest of the batch', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), {
      stallStarts: [1000, 2000],
    })
    const file = createFakeFile({ exists: false })
    // 第 1 次 apply 是 prepare 写任务记录，第 2 次是第一片落库
    h.memory.failApplies.add(h.memory.applies.length + 2)

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 落库失败之后 batchAbort 触发：同批在途的两个请求被中止
    assert.deepEqual(
      server.requests.map((request) => request.signal.aborted),
      [true, true, true],
    )
    // 内存与库一致：没有分片
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.deepEqual(progressOf(done.task), {
      fileSize: 5000,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  it('rejects with the original error when an event cannot be posted after the first one', async () => {
    const h = createHarness()
    h.serve('a', contentOf(3000))
    const file = createFakeFile({ exists: false })
    const record = newRecord('A', {
      fileSize: 3000,
      fileHandle: /** @type {any} */ (file.handle),
    })
    let posts = 0
    const ctx = {
      ...contextFor(h, 'A', 'a').ctx,
      emit: () => {
        if (++posts === 2) throw new Error('boom')
      },
    }

    await assert.rejects(run(record, ctx, neverAborted()), /boom/)
  })
})

describe('createCore · pause', () => {
  // TC-093
  it('aborts the requests in flight, keeps what was stored and replies with the snapshot', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    const server = h.serve('a', content, { stallStarts: [2000, 3000] })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    // 第二批的两个请求停在在途
    await h.until(() => server.requests.length === 4)
    const result = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))

    assert.equal('outcome' in result, false)
    assert.deepEqual(progressOf(result.task), {
      fileSize: 5000,
      mergedSize: 0,
      bufferedSize: 2000,
      loaded: 2000,
    })
    // 在途请求被 abort('pause')
    assert.deepEqual(
      server.requests
        .slice(2)
        .map((request) => [request.signal.aborted, request.signal.reason]),
      [
        [true, 'pause'],
        [true, 'pause'],
      ],
    )
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => [event.type, event.reason]),
      [['paused', 'user']],
    )
    // 记录保留，已落库的分片都在
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(h.memory.chunkStarts('A'), [0, 1000])
    assert.deepEqual(h.core.getRunningIds(), [])

    // 续传：只请求剩下的
    const resumed = h.serve('b', content)
    await h.start(
      task('A', { url: 'b', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    const second = await h.until(() => terminalsOf(h, 'A')[1])
    assert.equal(second.type, 'completed')
    assert.deepEqual(starts(resumed.requests), [
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
    ])
    sameBytes(file.content, content)
  })

  // TC-095
  it('during the final flush: the run still completes and pause answers with the final snapshot', async () => {
    const h = createHarness()
    h.serve('a', contentOf(3000))
    const file = createFakeFile({ exists: false })
    const hold = file.hold('close')
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    // 三片都已落库，收尾合并停在 close() 上
    await h.until(() => file.log().includes('close'))

    const requestId = h.send({ type: 'pause', id: 'A' })
    await h.clock.flush()
    await h.clock.flush()
    // 收尾还没结束，所以 pause 还没有应答
    assert.equal(replyPosted(h, requestId), false)
    hold.release()

    const done = await h.terminal('A')
    assert.equal(done.type, 'completed')
    const result = resultOf(await h.replyTo(requestId))
    assert.equal(result.outcome, 'completed')
    assert.deepEqual(progressOf(result.task), {
      fileSize: 3000,
      mergedSize: 3000,
      bufferedSize: 0,
      loaded: 3000,
    })
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
  })
})

describe('createCore · cancel', () => {
  // TC-094
  it('during the final flush: the run completes and cancel answers outcome completed without removing anything', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000))
    const file = createFakeFile({ exists: false })
    const hold = file.hold('close')
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    await h.until(() => file.log().includes('close'))

    const requestId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    await h.clock.flush()
    await h.clock.flush()
    assert.equal(replyPosted(h, requestId), false)
    hold.release()

    const done = await h.terminal('A')
    assert.equal(done.type, 'completed')
    assert.deepEqual((await h.replyTo(requestId)).result, {
      fileRemoved: false,
      outcome: 'completed',
    })
    // completed 是这次运行唯一的终态事件，remove 没有被调用
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.equal(file.log().includes('remove'), false)
    assert.equal(file.exists, true)
    assert.equal(await h.store.getTask('A'), undefined)
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
    assert.equal(server.requests.length, 3)
  })

  // TC-096
  it('aborts the run, removes the file and the records, and posts cancelled as the only terminal event', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    // 目录模式下的 0 字节占位文件
    const file = createFakeFile({ content: new Uint8Array(0) })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    await h.until(() => server.requests.length === 2)
    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'A', removeFile: true }),
    )

    assert.deepEqual(reply.result, { fileRemoved: true })
    // 在途请求被 abort('cancel')
    assert.deepEqual(
      server.requests.map((request) => [
        request.signal.aborted,
        request.signal.reason,
      ]),
      [
        [true, 'cancel'],
        [true, 'cancel'],
      ],
    )
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [true],
    )
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['cancelled'],
    )
    assert.deepEqual(file.log(), ['remove'])
    assert.equal(file.exists, false)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-097
  it('deletes the records even when removing the file fails, and reports fileRemoved: false', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: contentOf(1000) })
    file.fail.remove = new DOMException(
      'The file is open in another program',
      'NoModificationAllowedError',
    )
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
    })

    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'A', removeFile: true }),
    )

    assert.deepEqual(reply.result, { fileRemoved: false })
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [false],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(file.exists, true)
  })

  // TC-098
  it('does not call remove when removeFile is false', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), { stallStarts: [0] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    await h.until(() => server.requests.length === 1)

    const reply = await h.replyTo(h.send({ type: 'cancel', id: 'A' }))

    assert.deepEqual(reply.result, { fileRemoved: false })
    assert.deepEqual(file.log(), [])
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [false],
    )
  })

  // TC-099
  it('answers fileRemoved: false without any event when there is no record', async () => {
    const h = createHarness()

    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'nobody', removeFile: true }),
    )

    assert.deepEqual(reply.result, { fileRemoved: false })
    assert.deepEqual(h.posted, [reply])
    assert.deepEqual(h.locks.requests, [
      { name: lockName('nobody'), granted: true },
    ])
    await microtasks()
    assert.equal(h.locks.held(lockName('nobody')), false)
  })
})

describe('createCore · list and get', () => {
  // TC-100
  it('list removes the records of finished tasks, skips running ones and keeps going when one cannot be removed', async () => {
    const h = createHarness()
    const finishedFile = createFakeFile({ content: contentOf(10) })
    const emptyFile = createFakeFile({ content: new Uint8Array(0) })
    await seed(h, {
      id: 'done',
      fileSize: 10,
      mergedSize: 10,
      fileHandle: finishedFile.handle,
    })
    await seed(h, {
      id: 'empty',
      fileSize: 0,
      mergedSize: 0,
      fileHandle: emptyFile.handle,
    })
    // 未完成的任务：照常返回
    const openFile = createFakeFile({ content: contentOf(1000) })
    await seed(h, {
      id: 'open',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: openFile.handle,
      chunks: [piece(1000, 500)],
    })
    // 运行表里的 0 字节任务：收尾合并停在 close() 上，同样满足「已写满」
    h.serve('a', contentOf(0))
    const runningFile = createFakeFile({ exists: false })
    const hold = runningFile.hold('close')
    await h.start(task('running', { url: 'a', fileHandle: runningFile.handle }))
    await h.until(() => runningFile.log().includes('close'))
    assert.deepEqual(h.core.getRunningIds(), ['running'])

    // list 里的两次删除：第二次失败
    h.memory.failApplies.add(h.memory.applies.length + 2)
    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))

    assert.deepEqual(
      listed
        .map((/** @type {TaskInfo} */ info) => [
          info.id,
          info.mergedSize,
          info.bufferedSize,
        ])
        .sort(),
      [
        ['open', 1000, 500],
        // 运行表里的任务不清，照常列出来
        ['running', 0, 0],
      ],
    )
    // 残留记录只删记录、不删文件；删不掉的那条留在库里
    assert.equal(await h.store.getTask('done'), undefined)
    assert.ok(await h.store.getTask('empty'))
    assert.ok(await h.store.getTask('open'))
    assert.ok(await h.store.getTask('running'))
    assert.deepEqual(finishedFile.log(), [])
    assert.deepEqual(emptyFile.log(), [])
    hold.release()
    assert.equal((await h.terminal('running')).type, 'completed')
  })

  // TC-101
  it('get and list report bufferedSize, updatedAt and loaded; only get carries the handle', async () => {
    const h = createHarness()
    const file = createFakeFile()
    await seed(h, {
      id: 'A',
      fileSize: 1000,
      mergedSize: 400,
      updatedAt: 5,
      owned: false,
      fileHandle: file.handle,
      chunks: [piece(400, 300, 9)],
    })
    await seed(h, {
      id: 'B',
      fileSize: 1000,
      mergedSize: 400,
      updatedAt: 8,
      fileHandle: file.handle,
      chunks: [piece(400, 200, 3)],
    })

    const got = /** @type {GetResult} */ (
      resultOf(await h.replyTo(h.send({ type: 'get', id: 'A' })))
    )
    assert.deepEqual(
      pick(got.task, [
        'fileSize',
        'mergedSize',
        'bufferedSize',
        'loaded',
        'updatedAt',
        'owned',
      ]),
      {
        fileSize: 1000,
        mergedSize: 400,
        bufferedSize: 300,
        loaded: 700,
        updatedAt: 9,
        owned: false,
      },
    )
    assert.equal(got.task.fileHandle, file.handle)
    // 分片列表不带 blob
    assert.deepEqual(got.chunks, [{ start: 400, end: 699, updatedAt: 9 }])
    assert.equal('blob' in got.chunks[0], false)

    /** @type {TaskInfo[]} */
    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))
    assert.deepEqual(
      listed.map((info) =>
        pick(info, ['id', 'bufferedSize', 'loaded', 'updatedAt']),
      ),
      [
        { id: 'A', bufferedSize: 300, loaded: 700, updatedAt: 9 },
        { id: 'B', bufferedSize: 200, loaded: 600, updatedAt: 8 },
      ],
    )
    assert.equal('fileHandle' in listed[0], false)
    assert.equal('owned' in listed[0], false)
  })

  it('get answers task: null when there is no record', async () => {
    const h = createHarness()
    const reply = await h.replyTo(h.send({ type: 'get', id: 'nobody' }))
    assert.deepEqual(reply.result, { task: null, chunks: [] })
  })
})

describe('createCore · aborts during prepare', () => {
  // TC-102
  it('pause and cancel arriving during prepare: start still replies ok, then paused and cancelled', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000))
    const file = createFakeFile({ content: new Uint8Array(0) })
    const open = h.holdStore('getTask')
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const pauseId = h.send({ type: 'pause', id: 'A' })
    const cancelId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    await h.clock.flush()
    await h.clock.flush()
    // prepare 没有完成，三条命令都还没有应答
    assert.equal(replyPosted(h, startId), false)
    assert.equal(replyPosted(h, pauseId), false)
    assert.equal(replyPosted(h, cancelId), false)
    open()

    assert.equal((await h.replyTo(startId)).ok, true)
    const paused = resultOf(await h.replyTo(pauseId))
    assert.equal('outcome' in paused, false)
    assert.deepEqual(progressOf(paused.task), {
      fileSize: 3000,
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
    })
    assert.deepEqual((await h.replyTo(cancelId)).result, { fileRemoved: true })
    // run 没有启动：没有任何请求；运行唯一的终态是 paused，cancelled 是取消操作的通知
    assert.equal(server.requests.length, 0)
    assert.deepEqual(
      h
        .events('A')
        .map((event) => [event.type, event.reason, event.fileRemoved]),
      [
        ['paused', 'user', undefined],
        ['cancelled', undefined, true],
      ],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-115
  it('pause arriving during prepare gets the paused event and then the snapshot', async () => {
    const h = createHarness()
    h.serve('a', contentOf(3000))
    const file = createFakeFile({ content: new Uint8Array(0) })
    const open = h.holdStore('getTask')
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const pauseId = h.send({ type: 'pause', id: 'A' })
    const pausedBeforeReply = captureAtReply(
      h,
      pauseId,
      () => h.events('A', 'paused').length,
    )
    open()

    assert.equal((await h.replyTo(startId)).ok, true)
    const paused = resultOf(await h.replyTo(pauseId))
    assert.equal('outcome' in paused, false)
    // pause 收到 paused 事件之后才应答
    assert.equal(pausedBeforeReply.value, 1)
    assert.deepEqual(
      h.events('A').map((event) => event.type),
      ['paused'],
    )
    // 记录保留，运行表与锁都已空出
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-115
  it('cancel arriving during prepare cleans up after start replies ok', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: new Uint8Array(0) })
    const open = h.holdStore('getTask')
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const cancelId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    open()

    assert.equal((await h.replyTo(startId)).ok, true)
    assert.deepEqual((await h.replyTo(cancelId)).result, { fileRemoved: true })
    assert.deepEqual(
      h.events('A').map((event) => [event.type, event.fileRemoved]),
      [['cancelled', true]],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(file.log(), ['remove'])
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-115
  it('cancel that is already waiting when prepare fails: start replies the error and cancel still completes', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: new Uint8Array(0) })
    const open = h.holdStore('getTask')
    // prepare 写新记录的那次落库失败
    h.memory.failApplies.add(1)
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const cancelId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    open()

    errorOf(await h.replyTo(startId), 'ERR_STORAGE')
    // 没有记录可清，但 cancel 照常完成、没有挂起
    assert.deepEqual((await h.replyTo(cancelId)).result, { fileRemoved: false })
    assert.deepEqual(h.events('A'), [])
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-115
  it('pause and cancel arriving after the lock was denied do not hang', async () => {
    const h = createHarness()
    const file = createFakeFile()
    const letGo = h.locks.hold(lockName('A'))
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const pauseId = h.send({ type: 'pause', id: 'A' })
    const cancelId = h.send({ type: 'cancel', id: 'A' })

    errorOf(await h.replyTo(startId), 'ERR_ALREADY_RUNNING')
    assert.deepEqual((await h.replyTo(pauseId)).result, { task: null })
    errorOf(await h.replyTo(cancelId), 'ERR_ALREADY_RUNNING')
    assert.deepEqual(h.events('A'), [])
    assert.deepEqual(h.core.getRunningIds(), [])
    // 锁仍在另一个标签页手里
    assert.equal(h.locks.held(lockName('A')), true)
    letGo()
  })
})

describe('createCore · several tasks and the task lock', () => {
  // TC-103
  it('runs two tasks at once without mixing their events, requests or files', async () => {
    const h = createHarness()
    const contentA = contentOf(2500)
    const contentB = contentOf(3000)
    // A 慢速发送：B 跑完的时候它还在运行
    const a = h.serve('a', contentA, { drip: { bytes: 100, everyMs: 1000 } })
    const b = h.serve('b', contentB)
    const fileA = createFakeFile({ exists: false })
    const fileB = createFakeFile({ exists: false })
    let runningWhenBFinished = /** @type {string[]} */ ([])

    await h.start(
      task('A', { url: 'a', fileSize: 2500, fileHandle: fileA.handle }),
    )
    assert.deepEqual(h.core.getRunningIds(), ['A'])
    h.watch((message) => {
      if (message.type === 'completed' && message.id === 'B') {
        runningWhenBFinished = h.core.getRunningIds()
      }
    })
    // B 应答的那一刻（它已经登记、run 还没启动）两个任务都在运行表里
    const bId = h.send({
      type: 'start',
      task: task('B', { url: 'b', fileSize: 3000, fileHandle: fileB.handle }),
      defaults: OPTIONS,
    })
    const atBStart = captureAtReply(h, bId, () =>
      [...h.core.getRunningIds()].sort(),
    )
    await h.replyTo(bId)
    assert.deepEqual(atBStart.value, ['A', 'B'])
    await h.terminal('B')
    await h.terminal('A')

    // completed 事件发出时 B 自己还没退出运行表，A 还在跑
    assert.deepEqual(runningWhenBFinished, ['A', 'B'])
    /** @type {{ id: string, server: { requests: FakeRequest[] }, fileName: string, file: ReturnType<typeof createFakeFile>, content: Uint8Array }[]} */
    const cases = [
      { id: 'A', server: a, fileName: 'A.bin', file: fileA, content: contentA },
      { id: 'B', server: b, fileName: 'B.bin', file: fileB, content: contentB },
    ]
    for (const { id, server, fileName, file, content } of cases) {
      const events = h.events(id)
      assert.ok(
        events.every(
          (event) => event.task?.id === id && event.task.fileName === fileName,
        ),
      )
      assert.deepEqual(
        terminalsOf(h, id).map((event) => event.type),
        ['completed'],
      )
      assert.equal(events.at(-1)?.type, 'completed')
      assert.ok(
        server.requests.every((request) => request.url === id.toLowerCase()),
      )
      sameBytes(file.content, content)
    }
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-104
  it('replies ERR_ALREADY_RUNNING to a second start of a running task', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000), { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    await h.until(() => server.requests.length === 1)

    errorOf(
      await h.start(
        task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      ),
      'ERR_ALREADY_RUNNING',
    )
    assert.deepEqual(h.core.getRunningIds(), ['A'])
    assert.equal(server.requests.length, 1)

    await h.replyTo(h.send({ type: 'cancel', id: 'A' }))
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-105
  it('replies ERR_ALREADY_RUNNING when the task lock is held by another tab', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(3000))
    const file = createFakeFile({ exists: false })
    const letGo = h.locks.hold(lockName('A'))

    errorOf(
      await h.start(
        task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      ),
      'ERR_ALREADY_RUNNING',
    )

    assert.equal(server.requests.length, 0)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.core.getRunningIds(), [])
    // 占着锁的还是另一个标签页
    assert.equal(h.locks.held(lockName('A')), true)
    letGo()

    // 另一个标签页放开之后就能启动
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    assert.equal((await h.terminal('A')).type, 'completed')
  })

  // TC-112
  it('cancel of a running task cleans up under the lock it already holds and frees the lock after the reply', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    h.serve('a', content, { stallStarts: [2000, 3000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    // 两片已落库，第二批停在在途
    await h.until(() => h.memory.chunkStarts('A').length === 2)
    // 清理要删文件：把 remove 挂住，好观察清理期间的状态
    const hold = file.hold('remove')
    const cancelId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    await h.until(() => file.log().includes('remove'))

    // 清理期间：运行表已经退出，锁仍在清理手里，所以另一次取锁得到「被占用」
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), true)
    errorOf(
      await h.replyTo(h.send({ type: 'cancel', id: 'A' })),
      'ERR_ALREADY_RUNNING',
    )
    await h.clock.flush()
    await h.clock.flush()
    assert.equal(replyPosted(h, cancelId), false)
    const heldAtReply = captureAtReply(h, cancelId, () =>
      h.locks.held(lockName('A')),
    )

    hold.release()
    const reply = await h.replyTo(cancelId)
    assert.deepEqual(reply.result, { fileRemoved: true })
    // 应答发出的那一刻锁还没有放，之后过一个微任务才空出来
    assert.equal(heldAtReply.value, true)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(h.locks.held(lockName('A')), false)
    // cancelled 是这次运行唯一的终态事件；remove 只调用了一次
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['cancelled'],
    )
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [true],
    )
    assert.deepEqual(
      file.log().filter((method) => method === 'remove'),
      ['remove'],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.memory.chunkStarts('A'), [])

    // 之后同一个 id 可以再次 start
    h.serve('b', content)
    await h.start(
      task('A', { url: 'b', fileSize: 5000, fileHandle: file.handle }),
    )
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
  })

  // TC-113
  it('cancel arriving when the file has just been completed answers outcome completed and cleans nothing', async () => {
    const h = createHarness()
    h.serve('a', contentOf(3000))
    const file = createFakeFile({ exists: false })
    // 文件写满之后 run 还要删记录：把那次落库挂住
    const open = h.holdStore(
      'apply',
      (changes) => changes.deleteTaskId !== undefined,
    )
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    await h.until(() => file.size === 3000)
    assert.deepEqual(h.core.getRunningIds(), ['A'])

    const cancelId = h.send({ type: 'cancel', id: 'A', removeFile: true })
    await h.clock.flush()
    await h.clock.flush()
    assert.equal(replyPosted(h, cancelId), false)
    const heldAtReply = captureAtReply(h, cancelId, () =>
      h.locks.held(lockName('A')),
    )
    open()

    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual((await h.replyTo(cancelId)).result, {
      fileRemoved: false,
      outcome: 'completed',
    })
    // 不清理、不发 cancelled
    assert.deepEqual(
      h.events('A').map((event) => event.type),
      ['progress', 'progress', 'progress', 'progress', 'progress', 'completed'],
    )
    assert.deepEqual(file.log(), [
      'getFile',
      'createWritable',
      'write',
      'close',
    ])
    assert.equal(await h.store.getTask('A'), undefined)
    // 应答之后锁才空出
    assert.equal(heldAtReply.value, true)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-114
  it('cancel arriving after the run has ended takes the not-running path: it takes the lock again and cleans up', async () => {
    const h = createHarness()
    // 运行以 paused 结束（这里用 401 触发；看门狗判定的停滞要到运行内恢复才实现）
    h.serve('a', contentOf(3000), { failStarts: [0], failStatus: 401 })
    const file = createFakeFile({ exists: false })
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    const ended = await h.terminal('A')
    assert.equal(ended.type, 'paused')
    assert.deepEqual(h.locks.requests, [{ name: lockName('A'), granted: true }])

    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'A', removeFile: true }),
    )

    assert.deepEqual(reply.result, { fileRemoved: true })
    // 另行取锁
    assert.deepEqual(h.locks.requests.at(-1), {
      name: lockName('A'),
      granted: true,
    })
    assert.deepEqual(
      h
        .events('A')
        .map((event) => event.type)
        .slice(-2),
      ['paused', 'cancelled'],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-117
  it('pause of a task that is not running probes the lock first and answers with the snapshot', async () => {
    const h = createHarness()
    const file = createFakeFile()
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
      chunks: [piece(1000, 500)],
    })
    const letGo = h.locks.hold(lockName('A'))

    // 另一个标签页正在运行它
    errorOf(
      await h.replyTo(h.send({ type: 'pause', id: 'A' })),
      'ERR_ALREADY_RUNNING',
    )
    assert.deepEqual(h.events('A'), [])

    letGo()
    const requestId = h.send({ type: 'pause', id: 'A' })
    const heldWhileReading = captureAtReply(h, requestId, () =>
      h.locks.requests.at(-1),
    )
    const result = resultOf(await h.replyTo(requestId))

    assert.equal('outcome' in result, false)
    assert.deepEqual(progressOf(result.task), {
      fileSize: 3000,
      mergedSize: 1000,
      bufferedSize: 500,
      loaded: 1500,
    })
    // 这次是为 pause 取的锁；应答之后锁已释放
    assert.deepEqual(heldWhileReading.value, {
      name: lockName('A'),
      granted: true,
    })
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)

    // 没有记录
    assert.deepEqual(
      (await h.replyTo(h.send({ type: 'pause', id: 'nobody' }))).result,
      { task: null },
    )
  })

  it('falls back to in-tab protection only when there are no Web Locks', async () => {
    const h = createHarness({ locks: false })
    const server = h.serve('a', contentOf(3000), { stallStarts: [0] })
    const file = createFakeFile({ exists: false })
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    await h.until(() => server.requests.length === 1)

    // 标签页内的防护照常生效
    errorOf(
      await h.start(
        task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      ),
      'ERR_ALREADY_RUNNING',
    )
    // 未运行任务的 pause 不再探测锁，恒成功
    const paused = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    assert.equal(progressOf(paused.task).bufferedSize, 0)
    const notRunning = resultOf(
      await h.replyTo(h.send({ type: 'pause', id: 'A' })),
    )
    assert.equal(progressOf(notRunning.task).mergedSize, 0)
    assert.deepEqual(
      (await h.replyTo(h.send({ type: 'cancel', id: 'A', removeFile: true })))
        .result,
      { fileRemoved: true },
    )
  })
})

describe('createCore · the target file', () => {
  // TC-108
  it('recreates a placeholder file that was deleted while mergedSize is still 0, without resetting', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    h.serve('a', content)
    // 目录模式下的 0 字节占位文件
    const file = createFakeFile({ content: new Uint8Array(0) })
    // 第一片落库之后，占位文件被外部删掉
    h.watch((message) => {
      if (
        message.type === 'progress' &&
        (message.task?.bufferedSize ?? 0) > 0
      ) {
        file.exists = false
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    sameBytes(file.content, content)
    // 只合并了一次，没有落进重置循环
    assert.deepEqual(file.log(), [
      'getFile',
      'createWritable',
      'write',
      'close',
    ])
  })

  // TC-109
  it('finishes a save-as task whose file does not exist until the first flush', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    h.serve('a', content)
    const file = createFakeFile({ exists: false, log: h.timeline })
    /** @type {[string, number, boolean][]} 事件类型、已写字节、文件在不在 */
    const seen = []
    h.watch((message) => {
      if (message.type !== 'reply' && message.id === 'A') {
        seen.push([message.type, message.task?.mergedSize ?? -1, file.exists])
      }
      // start 应答之前的时间线不算
      if (message.type === 'reply') h.timeline.length = 0
    })

    await h.start(
      task('A', {
        url: 'a',
        fileSize: 3000,
        fileHandle: file.handle,
        owned: false,
      }),
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // 写满之前文件一直不存在；完成之后在
    assert.deepEqual(
      seen.filter(([, merged]) => merged < 3000).map(([, , exists]) => exists),
      [false, false, false, false],
    )
    assert.deepEqual(seen.at(-1), ['completed', 3000, true])
    sameBytes(file.content, content)
    // 首次改动文件（createWritable）之前 owned 先落库为真：读了一次文件之后、创建写入流之前的
    // 那一次落库就是它
    const firstWrite = h.timeline.indexOf('fs:createWritable')
    assert.deepEqual(h.timeline.slice(0, firstWrite), [
      'store:apply',
      'store:apply',
      'store:apply',
      'fs:getFile',
      'store:apply',
    ])
    const runApplies = h.memory.applies.slice(1)
    assert.deepEqual(
      pick(runApplies[3].changes.putTask, ['owned', 'mergedSize']),
      { owned: true, mergedSize: 0 },
    )
    assert.equal(runApplies[2].changes.putTask, undefined)
    assert.equal(await h.store.getTask('A'), undefined)
  })

  // TC-109
  it('writes over a same-named file from scratch when mergedSize is 0', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    h.serve('a', content)
    const file = createFakeFile({ content: contentOf(2000) })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    sameBytes(file.content, content)
    // 不保留旧数据
    assert.deepEqual(file.calls[1].args, [])
  })

  // TC-110
  it('recovers in the same run when the file is truncated below mergedSize after a threshold flush', async () => {
    const h = createHarness()
    const content = contentOf(900)
    const server = h.serve('a', content)
    const file = createFakeFile({ exists: false })
    // 第一次阈值合并写出 300 字节之后，外部把文件截短到 100 字节
    let truncated = false
    h.watch((message) => {
      if (
        message.type === 'progress' &&
        message.task?.mergedSize === 300 &&
        !truncated
      ) {
        truncated = true
        file.content = file.content.subarray(0, 100)
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 900, fileHandle: file.handle }),
      { ...OPTIONS, chunkSize: 100, parallel: 1, mergeThresholdBytes: 300 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    sameBytes(file.content, content)
    // 下一次合并发现文件被截短：进度从 300 归零一次，缓冲里还是 [300, 600) 那 300 字节
    const sizes = h
      .events('A', 'progress')
      .map((event) => [event.task?.mergedSize, event.task?.bufferedSize])
    assert.deepEqual(
      sizes.filter(
        (size, index) =>
          size[0] === 0 && size[1] === 300 && sizes[index - 1]?.[0] === 300,
      ),
      [[0, 300]],
    )
    // [0, 300) 在本次运行内重新下载了一遍：各 3 个请求，加上其余的 6 个
    assert.equal(
      server.requests.filter((request) => (request.start ?? -1) < 300).length,
      6,
    )
    assert.equal(server.requests.length, 12)
    assert.equal(await h.store.getTask('A'), undefined)
  })
})

describe('createCore · where chunkSize is resolved', () => {
  const TEN = 10 * MiB
  const TWENTY = 20 * MiB

  // TC-118 ①
  it('resumes a 10 MiB task without chunkSize even when defaults.chunkSize is 20 MiB, and keeps planning on 10 MiB boundaries', async () => {
    const h = createHarness()
    const size = TEN + 1000
    const server = h.serve('a', contentOf(size))
    const file = createFakeFile({ exists: false })
    await seed(h, {
      id: 'A',
      fileSize: size,
      chunkSize: TEN,
      fileHandle: file.handle,
    })

    const started = resultOf(
      await h.start(task('A', { url: 'a', fileHandle: file.handle }), {
        chunkSize: TWENTY,
        parallel: 2,
      }),
    )
    assert.equal(started.resumed, true)
    assert.equal(started.reset, false)
    assert.equal(started.task.chunkSize, TEN)
    assert.equal((await h.terminal('A')).type, 'completed')

    // 按 10 MiB 分片，不是 20 MiB
    assert.deepEqual(starts(server.requests), [
      [0, TEN - 1],
      [TEN, size - 1],
    ])
    sameBytes(file.content, contentOf(size))
  })

  // TC-118 ②
  it('records the chunkSize the task asks for, ahead of defaults.chunkSize', async () => {
    const h = createHarness()
    h.serve('a', contentOf(100))
    const file = createFakeFile({ exists: false })

    const started = resultOf(
      await h.start(
        task('A', {
          url: 'a',
          fileSize: 100,
          fileHandle: file.handle,
          chunkSize: TEN,
        }),
        { chunkSize: TWENTY },
      ),
    )
    assert.equal(started.task.chunkSize, TEN)
    assert.equal(h.memory.applies[0].changes.putTask?.chunkSize, TEN)
    assert.equal((await h.terminal('A')).type, 'completed')
  })

  // TC-118 ③
  it('records defaults.chunkSize when the task does not ask for one', async () => {
    const h = createHarness()
    h.serve('a', contentOf(100))
    const file = createFakeFile({ exists: false })

    const started = resultOf(
      await h.start(
        task('A', { url: 'a', fileSize: 100, fileHandle: file.handle }),
        {
          chunkSize: TEN,
        },
      ),
    )
    assert.equal(started.task.chunkSize, TEN)
    assert.equal(h.memory.applies[0].changes.putTask?.chunkSize, TEN)
    assert.equal((await h.terminal('A')).type, 'completed')
  })

  // TC-118 ④
  it('replies ERR_INVALID_TASK for a task with an invalid run option and stores nothing', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(100))
    const file = createFakeFile({ exists: false })

    errorOf(
      await h.start(
        task('A', {
          url: 'a',
          fileSize: 100,
          fileHandle: file.handle,
          parallel: 0,
        }),
      ),
      'ERR_INVALID_TASK',
    )
    errorOf(
      await h.start(
        task('A', { url: 'a', fileSize: 100, fileHandle: file.handle }),
        {
          chunkSize: 0,
        },
      ),
      'ERR_INVALID_TASK',
    )

    assert.equal(server.requests.length, 0)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  it('replies ERR_INVALID_TASK when a new task lacks url, fileName or fileHandle, or has a bad fileSize', async () => {
    const h = createHarness()
    const file = createFakeFile()
    const bad = [
      task('A', { url: 'a', fileHandle: undefined }),
      {
        ...task('A', { url: 'a', fileHandle: file.handle }),
        fileName: undefined,
      },
      { ...task('A', { url: 'a', fileHandle: file.handle }), url: undefined },
      task('A', { url: 'a', fileSize: -1, fileHandle: file.handle }),
      task('A', { url: 'a', fileSize: 1.5, fileHandle: file.handle }),
    ]
    for (const invalid of bad) {
      errorOf(await h.start(/** @type {any} */ (invalid)), 'ERR_INVALID_TASK')
    }
    assert.deepEqual(h.core.getRunningIds(), [])
    assert.equal(h.locks.held(lockName('A')), false)
    assert.equal(h.memory.applies.length, 0)

    // 续传也必须带 url
    await seed(h, { id: 'B', fileSize: 3000, fileHandle: file.handle })
    const noUrl = task('B', { url: 'a', fileHandle: file.handle })
    errorOf(
      await h.start(/** @type {any} */ ({ ...noUrl, url: undefined })),
      'ERR_INVALID_TASK',
    )
    assert.ok(await h.store.getTask('B'))
  })
})

describe('createCore · handleMessage and a crashing run', () => {
  it('replies ERR_PROTOCOL to an unknown command, whatever the message looks like', () => {
    const h = createHarness()

    h.core.handleMessage({ type: 'teleport', requestId: 7 })
    h.core.handleMessage('nonsense')
    h.core.handleMessage(undefined)
    h.core.handleMessage(null)

    assert.deepEqual(
      h.posted.map((message) =>
        message.type === 'reply'
          ? [message.requestId, message.ok, message.error?.code]
          : ['event', message.type],
      ),
      [
        [7, false, 'ERR_PROTOCOL'],
        [null, false, 'ERR_PROTOCOL'],
        [null, false, 'ERR_PROTOCOL'],
        [null, false, 'ERR_PROTOCOL'],
      ],
    )
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  it('replies ERR_INVALID_TASK to commands that need a task id but got none', async () => {
    const h = createHarness()
    for (const type of /** @type {const} */ (['pause', 'cancel', 'get'])) {
      errorOf(await h.replyTo(h.send({ type })), 'ERR_INVALID_TASK')
      errorOf(await h.replyTo(h.send({ type, id: '' })), 'ERR_INVALID_TASK')
    }
    errorOf(await h.replyTo(h.send({ type: 'start' })), 'ERR_INVALID_TASK')
    errorOf(
      await h.replyTo(
        h.send(/** @type {any} */ ({ type: 'start', task: { id: '' } })),
      ),
      'ERR_INVALID_TASK',
    )
    assert.deepEqual(
      h.posted.filter((message) => message.type !== 'reply'),
      [],
    )
  })

  it('replies a non-DownloadError from the store as ERR_WORKER', async () => {
    const h = createHarness()
    h.breakStore('listTasks', new TypeError('database closed'))

    const error = errorOf(
      await h.replyTo(h.send({ type: 'list' })),
      'ERR_WORKER',
    )
    assert.match(error.message, /database closed/)
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  it('replies ERR_WORKER when locks.request itself fails, without leaving anything in the running table', async () => {
    const h = createHarness()
    const file = createFakeFile()
    /** @type {ReplyMessage[]} */
    const posted = []
    const failing = createCore({
      store: h.store,
      locks: {
        request: () => Promise.reject(new Error('locks are down')),
        query: async () => ({ held: [], pending: [] }),
      },
      fetchImpl: h.fetch,
      post: (message) => {
        posted.push(/** @type {ReplyMessage} */ (message))
      },
    })

    failing.handleMessage({
      type: 'start',
      requestId: 1,
      task: task('A', { url: 'a', fileHandle: file.handle }),
    })
    await microtasks()

    assert.equal(posted.length, 1)
    assert.match(errorOf(posted[0], 'ERR_WORKER').message, /lock of task A/)
    assert.deepEqual(failing.getRunningIds(), [])
    assert.equal(await h.store.getTask('A'), undefined)
  })

  // TC-116
  it('settles done as crashed when an event cannot be posted; pause and cancel waiting on that done reply ERR_WORKER', () => {
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', CRASH_PROBE],
      { encoding: 'utf8', timeout: 30000 },
    )
    assert.equal(child.status, 0, child.stderr)

    const report = JSON.parse(child.stdout)
    // 初始 progress 就发不出去：没有任何事件，运行表与锁都已清，错误留成未处理的 rejection
    assert.deepEqual(report.initial, {
      replies: [{ ok: true }],
      events: [],
      running: [],
      held: false,
      unhandled: ['Error: boom'],
    })
    // pause 与 cancel 正在等 done：都得到 ERR_WORKER，没有一个终态事件
    assert.deepEqual(report.waiting, {
      replies: [
        { ok: true },
        { ok: false, code: 'ERR_WORKER' },
        { ok: false, code: 'ERR_WORKER' },
      ],
      events: ['progress'],
      running: [],
      held: false,
      unhandled: ['Error: boom'],
    })
  })
})
