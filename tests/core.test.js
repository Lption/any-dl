import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONSTANTS } from '../src/defaults.js'
import { DownloadError } from '../src/errors.js'
import { acceptChunk, createCore, prepare, run } from '../src/worker/core.js'
import { coveredSize, prefixLength } from '../src/worker/ranges.js'
import { expectDownloadError } from './helpers/expect.js'
import { createFakeClock } from './helpers/fake-clock.js'
import {
  contentOf,
  createFakeServer,
  createScriptedFetch,
  hang,
  respond,
} from './helpers/fake-fetch.js'
import { createFakeDirectory, createFakeFile } from './helpers/fake-fs.js'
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
/** 测试里统一的运行参数：分片 1000 字节、每批 3 个、区间内最多再试 2 次、不主动触发阈值合并与批末提交 */
const OPTIONS = /** @type {RunOptionDefaults} */ ({
  chunkSize: 1000,
  parallel: 3,
  maxRetries: 2,
  retryDelayMs: 1000,
  idleTimeoutMs: 30000,
  mergeThresholdBytes: 1 << 30,
  commitIntervalBytes: 1 << 30,
  maxStallMs: 5 * 60 * 1000,
})
const SECOND = 1000
/** 需要把假时钟推进到预算用尽的用例用的运行参数：停滞预算 10 秒 */
const BUDGET = { ...OPTIONS, maxStallMs: 10 * SECOND }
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

/** 分段比较磁盘上的文件与期望的内容，大文件也不必整份拷贝 */
function sameContent(
  /** @type {ReturnType<typeof createFakeFile>} */ file,
  /** @type {Uint8Array} */ content,
) {
  assert.equal(file.size, content.byteLength)
  const window = 4 * MiB
  for (let at = 0; at < content.byteLength; at += window) {
    const end = Math.min(at + window, content.byteLength)
    assert.ok(
      Buffer.from(file.slice(at, end)).equals(
        Buffer.from(content.subarray(at, end)),
      ),
      `the bytes on disk differ from the expected content at ${at}`,
    )
  }
}

/** 每个请求的区间长度 */
function lengths(/** @type {FakeRequest[]} */ requests) {
  return requests.map(
    (request) => (request.end ?? 0) - (request.start ?? 0) + 1,
  )
}

/**
 * 按发出的假时刻把连续的请求分批：同一时刻发出的请求算一批。
 * 批与批之间有等待（退避、慢速发送）时才分得开。
 *
 * @param {FakeRequest[]} requests
 * @returns {number[]}
 */
function batchesOf(requests) {
  /** @type {number[]} */
  const sizes = []
  /** @type {number | null} */
  let previous = null
  for (const { at } of requests) {
    if (sizes.length > 0 && at === previous) sizes[sizes.length - 1] += 1
    else sizes.push(1)
    previous = at
  }
  return sizes
}

/** `stampRun` 的返回值 */
/** @typedef {{ startedAt: number, endedAt: number, terminal: WorkerEventMessage | undefined }} RunStamps */

/**
 * 记下一次运行的两个假时刻：第一份进度发出时（`run` 启动）与终态事件发出时。
 *
 * @param {Harness} h
 * @param {string} id
 * @returns {RunStamps}
 */
function stampRun(h, id) {
  const stamps = /** @type {RunStamps} */ ({
    startedAt: -1,
    endedAt: -1,
    terminal: undefined,
  })
  h.watch((message) => {
    if (message.type === 'reply' || message.id !== id) return
    if (stamps.startedAt < 0) stamps.startedAt = h.clock.now()
    if (TERMINAL.has(message.type)) {
      stamps.terminal ??= message
      stamps.endedAt = h.clock.now()
    }
  })
  return stamps
}

/**
 * 进度序列里「归零」的那几帧：`mergedSize` 刚从正数回到 0、而缓冲里仍有分片。每帧记为 `[mergedSize, bufferedSize]`。
 *
 * @param {Harness} h
 * @param {string} id
 * @returns {number[][]}
 */
function zeroedFrames(h, id) {
  /** @type {TaskInfo[]} */
  const tasks = []
  for (const event of h.events(id, 'progress')) {
    if (event.task) tasks.push(event.task)
  }
  return tasks
    .filter(
      (task, index) =>
        task.mergedSize === 0 &&
        task.bufferedSize > 0 &&
        (tasks[index - 1]?.mergedSize ?? 0) > 0,
    )
    .map((task) => [task.mergedSize, task.bufferedSize])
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

/** 快照里与进度有关的四个字段（单文件直写那一组用） */
function progressSizes(/** @type {TaskInfo | undefined} */ info) {
  assert.ok(info, 'the event was expected to carry a task snapshot')
  return pick(info, ['mergedSize', 'bufferedSize', 'loaded', 'savedSize'])
}

/**
 * `hold()` 挂住的那道门。门在回调里挂上，类型检查看不到那次赋值，所以经这里取出。
 *
 * @param {import('./helpers/fake-fs.js').FakeFsHold | null} gate
 * @returns {import('./helpers/fake-fs.js').FakeFsHold}
 */
const heldGate = (gate) =>
  /** @type {import('./helpers/fake-fs.js').FakeFsHold} */ (gate)

/**
 * 造一条发给 Worker 的 `start` 任务。
 *
 * @param {string} id
 * @param {{ url: string, fileSize?: number | null, fileHandle: any, chunkSize?: number, parallel?: number, owned?: boolean, writeMode?: import('../src/types.js').WriteMode }} fields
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
 * 某几个请求的应答，与一个任务的全部 `paused` 事件，按 Worker 发出的先后；应答记作 `reply`。
 * 用来断言补发先于应答：manager 收到 `ERR_STORAGE` 的应答时会把任务移出运行集合，补发晚到就没有快照可补 `task`。
 *
 * @param {Harness} h
 * @param {string} id
 * @param {number[]} requestIds
 * @returns {string[]}
 */
function postedOrder(h, id, ...requestIds) {
  return h.posted
    .filter(
      (message) =>
        (message.type === 'reply' &&
          message.requestId !== null &&
          requestIds.includes(message.requestId)) ||
        (message.type === 'paused' && message.id === id),
    )
    .map((message) => (message.type === 'reply' ? 'reply' : message.type))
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

describe('createCore · a cancel whose cleanup fails in storage', () => {
  // 审查 R7（用户裁决，做法一）：运行真的以取消结束之后的清理落库失败，Worker 补发 paused
  it("a running task whose records cannot be deleted: paused(ERR_STORAGE) is the run's only terminal event, and cancel answers ERR_STORAGE", async () => {
    const h = createHarness()
    // 前两片停在在途，第三片落库：快照里有已缓冲的分片
    const server = h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      OPTIONS,
    )
    await h.until(() => h.memory.chunkStarts('A').length === 1)
    const lastProgress = h.events('A', 'progress').at(-1)?.task
    // 下一次 apply 就是取消时删记录的那一次
    h.memory.failApplies.add(h.memory.applies.length + 1)

    const error = errorOf(
      await h.replyTo(h.send({ type: 'cancel', id: 'A' })),
      'ERR_STORAGE',
    )

    // 第一批的三个请求共用这次运行的中止信号：取消之后都显示为已中止（第三片其实已经下完）
    assert.equal(server.requests.length, 3)
    for (const request of server.requests) {
      assert.deepEqual(
        [request.signal.aborted, request.signal.reason],
        [true, 'cancel'],
      )
    }
    // paused 是这次运行唯一的终态事件，带着落库的错误；没有 cancelled
    const paused = h.events('A', 'paused')
    assert.deepEqual(
      paused.map((event) => [
        event.reason,
        event.error?.code,
        event.error?.message,
      ]),
      [['error', 'ERR_STORAGE', error.message]],
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    // 快照是清理失败之后还留在库里的那一份，与最后一次 progress 相同
    assert.ok(lastProgress)
    assert.deepEqual(paused[0]?.task, lastProgress)
    assert.deepEqual(progressOf(paused[0]?.task), {
      fileSize: 5000,
      mergedSize: 0,
      bufferedSize: 1000,
      loaded: 1000,
    })
    // 运行表与锁都空出来了
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)

    // 记录与分片都还在：再取消一次就完成，cancelled 是取消操作的通知
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(h.memory.chunkStarts('A'), [2000])
    assert.deepEqual(
      resultOf(await h.replyTo(h.send({ type: 'cancel', id: 'A' }))),
      { fileRemoved: false },
    )
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [false],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
  })

  it('a task that is not running: the failed cleanup answers ERR_STORAGE and posts no event', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: contentOf(1000) })
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
    })
    // 下一次 apply 就是取消时删记录的那一次
    h.memory.failApplies.add(h.memory.applies.length + 1)

    errorOf(
      await h.replyTo(h.send({ type: 'cancel', id: 'A', removeFile: true })),
      'ERR_STORAGE',
    )

    // 没有运行，就没有需要了结的终态事件：只发出了这一条应答
    assert.deepEqual(
      h.posted.map((message) => message.type),
      ['reply'],
    )
    assert.ok(await h.store.getTask('A'))
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  it('a cancel that arrives during prepare: the run never starts, so the failed cleanup posts nothing', async () => {
    const h = createHarness()
    const file = createFakeFile({ content: new Uint8Array(0) })
    const open = h.holdStore('getTask')
    const startId = h.send({
      type: 'start',
      task: task('A', { url: 'a', fileHandle: file.handle }),
      defaults: OPTIONS,
    })
    const cancelId = h.send({ type: 'cancel', id: 'A' })
    // prepare 写新记录的那次落库成功，取消时删记录的那一次失败
    h.memory.failApplies.add(2)
    open()

    assert.equal((await h.replyTo(startId)).ok, true)
    errorOf(await h.replyTo(cancelId), 'ERR_STORAGE')
    // 运行从未开始：没有请求，也没有任何事件
    assert.deepEqual(h.events('A'), [])
    assert.ok(await h.store.getTask('A'))
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  it('a running task whose record cannot be read back: paused is posted without a task, for the manager to fill in', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), { stallStarts: [0] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    await h.until(() => server.requests.length === 1)
    // 从现在起读记录一律失败
    h.breakStore(
      'getTask',
      new DownloadError('ERR_STORAGE', 'Injected failure on getTask'),
    )

    errorOf(await h.replyTo(h.send({ type: 'cancel', id: 'A' })), 'ERR_STORAGE')

    // Worker 手里没有快照：事件不带 task。它仍然是这次运行唯一的终态事件
    assert.deepEqual(
      h
        .events('A', 'paused')
        .map((event) => [event.reason, event.error?.code, 'task' in event]),
      [['error', 'ERR_STORAGE', false]],
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
    // 记录没有被动过，只是读不回来
    assert.ok(h.memory.task('A'))
  })

  it('a running task whose records cannot be deleted and whose chunks cannot be read back: paused is posted without a task', async () => {
    const h = createHarness()
    h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      OPTIONS,
    )
    await h.until(() => h.memory.chunkStarts('A').length === 1)
    h.memory.failApplies.add(h.memory.applies.length + 1)
    h.breakStore(
      'getChunks',
      new DownloadError('ERR_STORAGE', 'Injected failure on getChunks'),
    )

    errorOf(await h.replyTo(h.send({ type: 'cancel', id: 'A' })), 'ERR_STORAGE')

    assert.deepEqual(
      h
        .events('A', 'paused')
        .map((event) => [event.reason, event.error?.code, 'task' in event]),
      [['error', 'ERR_STORAGE', false]],
    )
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    assert.ok(h.memory.task('A'))
  })
})

describe('createCore · two cancels that overlap before the run settles', () => {
  // 审查第 3 轮 N1（用户裁决，含执行中的更正）：两条 cancel 命令在同一次运行后面各做一次清理，补发以这次运结名义
  // 认领，只发一次，并且先于两个应答发出
  it('both cleanups fail to delete the records: the supplementary paused is posted once and both cancels answer ERR_STORAGE', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      OPTIONS,
    )
    await h.until(() => h.memory.chunkStarts('A').length === 1)
    const lastProgress = h.events('A', 'progress').at(-1)?.task
    // 接下来两次 apply 就是两条清理各自删记录的那一次：存储持续失败
    h.memory.failApplies.add(h.memory.applies.length + 1)
    h.memory.failApplies.add(h.memory.applies.length + 2)

    // 两条 cancel 在运行落定之前先后到达：两个处理器在运行表里找到的是同一个条目
    const first = h.send({ type: 'cancel', id: 'A' })
    const second = h.send({ type: 'cancel', id: 'A' })
    assert.deepEqual(h.core.getRunningIds(), ['A'])

    const firstError = errorOf(await h.replyTo(first), 'ERR_STORAGE')
    const secondError = errorOf(await h.replyTo(second), 'ERR_STORAGE')
    // 两次失败的落库正是那两次删记录，之后存储没有再被写入
    assert.deepEqual(
      h.memory.applies
        .filter((apply) => apply.failed)
        .map((apply) => apply.changes.deleteTaskId),
      ['A', 'A'],
    )
    // 补发只有一次：带着两次落库错误之一和留在库里的快照，是这次运行唯一的终态事件
    const paused = h.events('A', 'paused')
    assert.deepEqual(
      paused.map((event) => [event.reason, event.error?.code, event.task]),
      [['error', 'ERR_STORAGE', lastProgress]],
    )
    const posted = paused[0]?.error
    assert.ok(posted)
    assert.ok(
      [firstError.message, secondError.message].includes(posted.message),
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    // 两条清理都没有完成：记录与分片都还在；运行表与锁都空出来了
    assert.deepEqual(h.memory.chunkStarts('A'), [2000])
    assert.ok(h.memory.task('A'))
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
    // 补发先于两个应答发出：认领不到的那条清理要等自己的回读结束才回复
    assert.deepEqual(postedOrder(h, 'A', first, second), [
      'paused',
      'reply',
      'reply',
    ])
    // 认领只管这一次运行的补发：存储恢复之后再取消一次，照常清理、发 cancelled
    assert.deepEqual(
      resultOf(await h.replyTo(h.send({ type: 'cancel', id: 'A' }))),
      { fileRemoved: false },
    )
    assert.deepEqual(
      h.events('A', 'cancelled').map((event) => event.fileRemoved),
      [false],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(h.events('A', 'paused').length, 1)
    for (const request of server.requests) {
      assert.deepEqual(
        [request.signal.aborted, request.signal.reason],
        [true, 'cancel'],
      )
    }
  })

  it('both cleanups fail to read the record: paused is posted once, so no second paused without a task follows', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), { stallStarts: [0] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    await h.until(() => server.requests.length === 1)
    // 从现在起读记录一律失败
    h.breakStore(
      'getTask',
      new DownloadError('ERR_STORAGE', 'Injected failure on getTask'),
    )

    const first = h.send({ type: 'cancel', id: 'A' })
    const second = h.send({ type: 'cancel', id: 'A' })
    assert.deepEqual(h.core.getRunningIds(), ['A'])

    errorOf(await h.replyTo(first), 'ERR_STORAGE')
    errorOf(await h.replyTo(second), 'ERR_STORAGE')

    // Worker 手里没有快照：这一条不带 task，由 manager 用它记住的快照补上。
    // 认领不到的那条清理只应答，不再出现第二条不带 task 的 paused
    assert.deepEqual(
      h
        .events('A', 'paused')
        .map((event) => [event.reason, event.error?.code, 'task' in event]),
      [['error', 'ERR_STORAGE', false]],
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
    assert.ok(h.memory.task('A'))
    // 补发先于两个应答发出
    assert.deepEqual(postedOrder(h, 'A', first, second), [
      'paused',
      'reply',
      'reply',
    ])
  })

  // 只记录现状，不断言 cancelled 的个数（用户裁决）：同样的重叠在存储正常时会让这次运行收到两个 cancelled，
  // 这是方案 3.4.9 的竞争清单没有覆盖的既有缺口，消除它要让后来的 cancel 等先到那条的清理结束，本期不处理。
  // 这里不是它的期望：缺口修掉之后改这段注释，用例照常通过。
  it('storage stays healthy: how many cancelled the run gets is recorded here, not asserted', async (t) => {
    const h = createHarness()
    h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      OPTIONS,
    )
    await h.until(() => h.memory.chunkStarts('A').length === 1)

    const first = h.send({ type: 'cancel', id: 'A' })
    const second = h.send({ type: 'cancel', id: 'A' })
    assert.deepEqual(h.core.getRunningIds(), ['A'])

    assert.deepEqual(resultOf(await h.replyTo(first)), { fileRemoved: false })
    assert.deepEqual(resultOf(await h.replyTo(second)), {
      fileRemoved: false,
    })
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
    assert.deepEqual(h.events('A', 'paused'), [])

    const cancelled = h.events('A', 'cancelled')
    t.diagnostic(
      `two overlapping cancels while storage is healthy: ${cancelled.length} cancelled event(s) for this run`,
    )
  })

  // 做法 (c) 接受的代价（用户裁决补的用例）：两条清理都要等自己的回读结束才认领、才应答。回读被挂住的那条清理
  // 在放行之前不应答——主线程那边它的 cancel() 因此可能先以 ERR_TIMEOUT 结束（联调里有对应的用例）。
  it('a cleanup whose read-back of the chunks is held answers only once it is released, while the other cleanup claims and posts', async () => {
    const h = createHarness()
    h.serve('a', contentOf(5000), { stallStarts: [0, 1000] })
    const file = createFakeFile({ content: new Uint8Array(0) })
    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      OPTIONS,
    )
    await h.until(() => h.memory.chunkStarts('A').length === 1)
    h.memory.failApplies.add(h.memory.applies.length + 1)
    h.memory.failApplies.add(h.memory.applies.length + 2)
    // 挂住接下来的一次分片回读：先失败的那条清理的那一次
    const open = h.holdStore('getChunks')

    const first = h.send({ type: 'cancel', id: 'A' })
    const second = h.send({ type: 'cancel', id: 'A' })

    // 放行之前：另一条清理的回读已经结束，它认领、补发、应答；回读被挂住的那条认领不到，也不应答
    errorOf(await h.replyTo(second), 'ERR_STORAGE')
    assert.equal(replyPosted(h, first), false)
    const paused = h.events('A', 'paused')
    assert.equal(paused.length, 1)
    assert.deepEqual(
      [paused[0]?.reason, paused[0]?.error?.code, paused[0]?.task],
      ['error', 'ERR_STORAGE', h.events('A', 'progress').at(-1)?.task],
    )

    // 放行之后：被挂住的那条清理回读结束，认领不到，只应答；补发仍然只有一次，而且先于两个应答
    open()
    errorOf(await h.replyTo(first), 'ERR_STORAGE')
    assert.equal(h.events('A', 'paused').length, 1)
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.deepEqual(postedOrder(h, 'A', first, second), [
      'paused',
      'reply',
      'reply',
    ])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['paused'],
    )
    assert.ok(h.memory.task('A'))
    assert.deepEqual(h.core.getRunningIds(), [])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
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
    // 运行因停滞以 paused 结束：请求发出后既没有响应头也没有字节，看门狗在预算用尽时结束它
    h.serve('a', contentOf(3000), { stall: 'headers' })
    const file = createFakeFile({ exists: false })
    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      BUDGET,
    )
    const ended = await h.terminal('A')
    assert.equal(ended.type, 'paused')
    assert.deepEqual(pick(ended.error, ['code']), { code: 'ERR_CHUNK_FAILED' })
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
    // 归零之后队列重新规划、缺口优先：先补 [0, 300) 的三片，再下剩下的三片
    assert.deepEqual(
      server.requests.map((request) => request.start),
      [0, 100, 200, 300, 400, 500, 0, 100, 200, 600, 700, 800],
    )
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

describe('createCore · adapting to truncated Ranges', () => {
  // TC-119
  it('completes without a resume when the server caps every Range at 10 MiB', async () => {
    const h = createHarness()
    const content = contentOf(150 * MiB)
    const server = h.serve('a', content, { maxRange: 10 * MiB })
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 150 * MiB, fileHandle: file.handle }),
      { ...OPTIONS, chunkSize: 50 * MiB, parallel: 5 },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 每一批的看门狗都随批停掉：运行结束时没有留下定时器
    assert.equal(h.clock.timerCount, 0)
    // 请求数等于「文件大小 ÷ 实际长度」：前 3 个要了 50 MiB、各被截到 10 MiB，其余 12 个按 10 MiB 规划
    assert.equal(server.requests.length, 15)
    assert.deepEqual(lengths(server.requests), [
      ...Array(3).fill(50 * MiB),
      ...Array(12).fill(10 * MiB),
    ])
    assert.deepEqual(progressOf(done.task), {
      fileSize: 150 * MiB,
      mergedSize: 150 * MiB,
      bufferedSize: 0,
      loaded: 150 * MiB,
    })
    sameContent(file, content)
  })

  // TC-120
  it('keeps the buffer within the threshold plus one batch when Ranges are capped', async () => {
    const h = createHarness()
    const content = contentOf(150 * MiB)
    // 每个响应晚 100 毫秒到：批与批之间在假时间上分得开
    const server = h.serve('a', content, {
      maxRange: 10 * MiB,
      drip: { bytes: 10 * MiB, everyMs: 100 },
    })
    const file = createFakeFile({ exists: false })
    /** @type {number[]} 每份进度快照里的缓冲量 */
    const buffered = []
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        buffered.push(message.task.bufferedSize)
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 150 * MiB, fileHandle: file.handle }),
      {
        ...OPTIONS,
        chunkSize: 50 * MiB,
        parallel: 5,
        mergeThresholdBytes: 40 * MiB,
      },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.deepEqual(lengths(server.requests), [
      ...Array(3).fill(50 * MiB),
      ...Array(12).fill(10 * MiB),
    ])
    // 截短之后每批的并发数仍是 5
    assert.deepEqual(batchesOf(server.requests), [3, 5, 5, 2])
    // 任何时刻的缓冲量不超过「阈值加一批」：一批是 5 个 10 MiB
    const peak = Math.max(...buffered)
    assert.ok(peak <= 40 * MiB + 5 * 10 * MiB, `bufferedSize peaked at ${peak}`)
    assert.equal(peak, 80 * MiB)
    sameContent(file, content)
  })

  it('plans at the shortest length a batch actually delivered', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    /** @type {number[][]} 每个请求的 [start, end] */
    const requested = []
    // 起点在表里的请求被截短到给定的长度，其余按请求的范围应答
    const limits = new Map([
      [0, 600],
      [1000, 800],
    ])
    /** @type {FetchLike} */
    const fetch = async (input, init) => {
      const header = new Headers(init?.headers).get('range') ?? ''
      const match = /^bytes=(\d+)-(\d+)$/.exec(header)
      const start = Number(match?.[1])
      const requestedEnd = Number(match?.[2])
      requested.push([start, requestedEnd])
      const length = limits.get(start) ?? requestedEnd - start + 1
      const end = start + length - 1
      return respond({
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/3000` },
        chunks: [content.subarray(start, end + 1)],
      })
    }
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 2 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // 同一批两片被截得不一样长：之后的区间按最短的 600 规划，不是 800
    assert.deepEqual(requested, [
      [0, 999],
      [1000, 1999],
      [600, 999],
      [1800, 2399],
      [2400, 2999],
    ])
    sameBytes(file.content, content)
  })

  // TC-121
  it('does not take the shorter last chunk of the file as a truncation', async () => {
    const h = createHarness()
    const content = contentOf(2500)
    // 服务器在每次请求时读这个对象，所以可以中途改
    /** @type {FakeServerOptions} */
    const options = { failStarts: [0, 1000], clock: h.clock }
    const server = createFakeServer(content, options)
    h.mount('a', server.fetch)
    const file = createFakeFile({ exists: false })
    // 末尾那片（只有 500 字节）落库之后，前两片不再失败
    h.watch((message) => {
      if (message.type === 'progress' && message.task?.bufferedSize === 500) {
        options.failStarts = []
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 2500, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 3, maxRetries: 0 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // 补请求的两片仍是 1000 字节：规划粒度没有因为末尾分片变短而收缩
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2499],
      [0, 999],
      [1000, 1999],
    ])
    sameBytes(file.content, content)
  })

  // TC-121
  it('does not take a probe answered with a short 200 body as a truncation', async () => {
    const h = createHarness()
    const content = contentOf(400)
    const { fetch, requests } = createScriptedFetch(
      [respond({ status: 200, chunks: [content] })],
      h.clock,
    )
    h.mount('a', fetch)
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
    // 整个文件就是探测的这一片：没有别的区间要规划
    assert.deepEqual(starts(requests), [[0, 999]])
    sameBytes(file.content, content)
  })

  // TC-121
  it('does not take the lenient branch for a 206 without Content-Range as a truncation', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    // 跨域且没有暴露 Content-Range 的服务器：实际范围按请求范围计
    const steps = /** @type {FetchStep[]} */ (
      Array.from(
        { length: 3 },
        () => (/** @type {FakeRequest} */ request) =>
          respond({
            status: 206,
            chunks: [
              content.subarray(request.start ?? 0, (request.end ?? -1) + 1),
            ],
          }),
      )
    )
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 1 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')

    // 规划粒度不变：三片都是 1000 字节
    assert.deepEqual(starts(requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ])
    sameBytes(file.content, content)
  })

  it('plans the rest at the truncated length when the probe itself is truncated', async () => {
    const h = createHarness()
    const content = contentOf(2500)
    const server = h.serve('a', content, { maxRange: 600 })
    const file = createFakeFile({ exists: false })

    await h.start(task('A', { url: 'a', fileHandle: file.handle }), {
      ...OPTIONS,
      parallel: 2,
    })
    assert.equal((await h.terminal('A')).type, 'completed')

    // 探测要的是 [0, 1000)，服务器只给了 600 字节：其余区间按 600 规划
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [600, 1199],
      [1200, 1799],
      [1800, 2399],
      [2400, 2499],
    ])
    sameBytes(file.content, content)
  })
})

describe('createCore · stall budget and watchdog', () => {
  // TC-122
  it('lets a probe that keeps failing enjoy the stall budget, and finishes once the network recovers', async () => {
    const h = createHarness()
    const content = contentOf(400)
    // 探测在区间内的三次尝试：前两次 500，第三次拿到整个文件
    const steps = /** @type {FetchStep[]} */ ([
      () => respond({ status: 500 }),
      () => respond({ status: 500 }),
      () => respond({ status: 200, chunks: [content] }),
    ])
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(task('A', { url: 'a', fileHandle: file.handle }), BUDGET)
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(requests.length, 3)
    // 区间内的退避重试花去了假时间（1 秒加 2 秒），远在预算之内，没有以 error 收场
    assert.equal(stamps.endedAt - stamps.startedAt, 3 * SECOND)
    sameBytes(file.content, content)
  })

  // TC-122
  it('ends a probe that never succeeds as paused(ERR_CHUNK_FAILED) once the budget is spent, not as error', async () => {
    const h = createHarness()
    h.serve('a', contentOf(400), { failEvery: 1 })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(task('A', { url: 'a', fileHandle: file.handle }), {
      ...BUDGET,
      parallel: 1,
    })
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.reason, 'error')
    assert.deepEqual(pick(done.error, ['code']), { code: 'ERR_CHUNK_FAILED' })
    assert.equal(stamps.endedAt - stamps.startedAt, 10 * SECOND)
    // 大小始终没有确定，记录保留
    assert.equal((await h.store.getTask('A'))?.fileSize, null)
  })

  // TC-123
  it('aborts a black-holed request as soon as the budget is spent, without waiting for its retries', async () => {
    const h = createHarness()
    // 请求发出后既不回响应头也不会自己结束，直到 signal 中止
    const server = h.serve('a', contentOf(1000), { stall: 'headers' })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')
    await h.start(
      task('A', { url: 'a', fileSize: 1000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 1 },
    )

    // 预算用尽前 1 毫秒：任务还在跑
    await h.clock.advance(stamps.startedAt + 10 * SECOND - 1 - h.clock.now())
    assert.deepEqual(terminalsOf(h, 'A'), [])
    assert.deepEqual(h.core.getRunningIds(), ['A'])
    // 用尽后 1 秒内：已经暂停
    await h.clock.advance(SECOND)

    const done = /** @type {WorkerEventMessage} */ (stamps.terminal)
    assert.equal(done.type, 'paused')
    assert.equal(done.reason, 'error')
    assert.deepEqual(pick(done.error, ['code']), { code: 'ERR_CHUNK_FAILED' })
    assert.ok(stamps.endedAt >= stamps.startedAt + 10 * SECOND)
    assert.ok(stamps.endedAt <= stamps.startedAt + 10 * SECOND + 999)
    // 挂起的请求被看门狗中止，没有等区间内的重试自然结束
    assert.equal(server.requests.length, 1)
    assert.deepEqual(
      [server.requests[0].signal.aborted, server.requests[0].signal.reason],
      [true, 'stall'],
    )
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-123
  it('reports the last failure, with its httpStatus, when the watchdog ends the run', async () => {
    const h = createHarness()
    const steps = /** @type {FetchStep[]} */ ([
      () => respond({ status: 500 }),
      (/** @type {FakeRequest} */ request) => hang(request.signal),
    ])
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 1, maxRetries: 0 },
    )
    const done = await h.terminal('A')

    // 第一片 500（可重试，放回队尾）；下一片的连接被黑洞，看门狗在预算用尽时结束运行
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_CHUNK_FAILED',
      httpStatus: 500,
    })
    assert.equal(stamps.endedAt - stamps.startedAt, 10 * SECOND)
    assert.deepEqual(starts(requests), [
      [0, 999],
      [1000, 1999],
    ])
    assert.deepEqual(
      [requests[1].signal.aborted, requests[1].signal.reason],
      [true, 'stall'],
    )
  })

  // TC-124
  it('does not count a slow download as stalled as long as bytes keep arriving', async () => {
    const h = createHarness()
    const content = contentOf(6000)
    // 每秒 100 字节：一片要 10 秒以上，两批下来是预算的两倍
    h.serve('a', content, { drip: { bytes: 100, everyMs: SECOND } })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 6000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 3 },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 总时长超过了预算，但字节一直在到：每次到字节都算前进
    assert.ok(stamps.endedAt - stamps.startedAt > 2 * BUDGET.maxStallMs)
    sameBytes(file.content, content)
  })

  // TC-128
  it('reports the more specific ERR_HTTP when the watchdog calls a batch stalled while a 401 is in it', async () => {
    const h = createHarness()
    const steps = /** @type {FetchStep[]} */ ([
      () => respond({ status: 401 }),
      (/** @type {FakeRequest} */ request) => hang(request.signal),
    ])
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 2000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 2 },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.reason, 'error')
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_HTTP',
      httpStatus: 401,
    })
    // 确实是看门狗结束了这一批
    assert.equal(stamps.endedAt - stamps.startedAt, 10 * SECOND)
    assert.deepEqual(
      [requests[1].signal.aborted, requests[1].signal.reason],
      [true, 'stall'],
    )
  })

  // TC-129
  it('cuts the backoff between failed batches to the 30 s cap and to what is left of the budget', async () => {
    const h = createHarness()
    // 每个请求都断开连接，区间内不再重试：一批一批地全部失败
    const server = h.serve('a', contentOf(3000), { failEvery: 1 })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      { ...OPTIONS, parallel: 3, maxRetries: 0, maxStallMs: 200 * SECOND },
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.error?.code, 'ERR_CHUNK_FAILED')
    // 各批开始的时刻：1、2、4、8、16 秒的指数退避，到 30 秒封顶，最后一觉截到预算剩余
    assert.deepEqual(
      [...new Set(server.requests.map((request) => request.at))].map(
        (at) => /** @type {number} */ (at) - stamps.startedAt,
      ),
      [0, 1, 3, 7, 15, 31, 61, 91, 121, 151, 181].map(
        (seconds) => seconds * SECOND,
      ),
    )
    // 暂停发生在预算用尽后 1 秒内（这里恰好是用尽的那一刻）
    assert.equal(stamps.endedAt - stamps.startedAt, 200 * SECOND)
    assert.ok(stamps.endedAt - stamps.startedAt <= 200 * SECOND + 999)
  })
})

describe('createCore · a non-retryable status in the batch', () => {
  // TC-125
  it('pauses right after a batch in which every request got 401, without a second batch', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), {
      failStarts: [0, 1000, 2000, 3000, 4000],
      failStatus: 401,
    })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 5 },
    )
    const done = await h.terminal('A')

    // 只发出了这一批，没有任何区间被放回队列
    assert.equal(server.requests.length, 5)
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_HTTP',
      httpStatus: 401,
    })
    // 本批一结束就暂停，没有等预算
    assert.equal(stamps.endedAt, stamps.startedAt)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
  })

  // TC-126
  it('lets the other four of a batch finish and persist before pausing on one 401', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(5000), {
      failStarts: [1000],
      failStatus: 401,
    })
    const file = createFakeFile({ exists: false })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 5 },
    )
    const done = await h.terminal('A')

    assert.equal(server.requests.length, 5)
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_HTTP',
      httpStatus: 401,
    })
    // 其余四片都已落库，快照带着它们的进度；401 的那一区间没有被放回队列
    assert.deepEqual(progressOf(done.task), {
      fileSize: 5000,
      mergedSize: 0,
      bufferedSize: 4000,
      loaded: 4000,
    })
    assert.deepEqual(h.memory.chunkStarts('A'), [0, 2000, 3000, 4000])
    assert.equal(stamps.endedAt, stamps.startedAt)
  })

  // TC-127
  it('ends with error when a batch has both a 401 and a malformed response', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    const steps = /** @type {FetchStep[]} */ ([
      // Content-Range 的起点与请求不符
      () =>
        respond({
          status: 206,
          headers: { 'Content-Range': `bytes 500-1499/5000` },
          chunks: [content.subarray(500, 1500)],
        }),
      ...Array.from({ length: 4 }, () => () => respond({ status: 401 })),
    ])
    const { fetch, requests } = createScriptedFetch(steps, h.clock)
    h.mount('a', fetch)
    const file = createFakeFile({ exists: false })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
      { ...BUDGET, parallel: 5 },
    )
    const done = await h.terminal('A')

    // 致命优先于不可重试
    assert.equal(done.type, 'error')
    assert.equal(done.error?.code, 'ERR_BAD_RESPONSE')
    assert.equal(requests.length, 5)
    assert.ok(await h.store.getTask('A'))
  })
})

describe('createCore · recovering from storage failures', () => {
  // TC-130
  it('aborts the batch on a failed commit, flushes at its end, re-plans and carries on', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    // 同批的另两个请求停在在途，直到被中止；批末合并之后它们照常响应
    /** @type {FakeServerOptions} */
    const options = { stallStarts: [1000, 2000], clock: h.clock }
    const server = createFakeServer(content, options)
    h.mount('a', server.fetch)
    const file = createFakeFile({ exists: false })
    // 第 1 次 apply 是 prepare 写任务记录，第 2 次是第一片落库
    h.memory.failApplies.add(h.memory.applies.length + 2)
    let flushed = false
    h.watch((message) => {
      if (
        !flushed &&
        message.type === 'progress' &&
        file.log().includes('close')
      ) {
        // 批末的强制合并做完了：之后的请求不再停在在途
        flushed = true
        options.stallStarts = []
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(h.memory.applies[1].failed, true)
    // 第一批：第一片落库失败，同批在途的两个请求被中止
    assert.deepEqual(
      server.requests.slice(0, 3).map((request) => request.signal.aborted),
      [true, true, true],
    )
    // 批末 flush({ force: true })：缓冲里没有可写的分片，走了一遍创建与关闭，腾出空间
    assert.deepEqual(file.log().slice(0, 3), [
      'getFile',
      'createWritable',
      'close',
    ])
    // 队列置空重新规划，找回了落库失败的和被中止的区间
    assert.deepEqual(starts(server.requests.slice(3)), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
    ])
    sameBytes(file.content, content)
  })

  // TC-130
  it('retries a storage failure only once: a second one ends the run as paused(ERR_STORAGE)', async () => {
    const h = createHarness()
    // 同批的另两个请求停在在途：第一批里只有第一片会去落库
    /** @type {FakeServerOptions} */
    const options = { stallStarts: [1000, 2000], clock: h.clock }
    const server = createFakeServer(contentOf(5000), options)
    h.mount('a', server.fetch)
    const file = createFakeFile({ exists: false })
    // 第 2 次 apply（第一片落库）失败；批末强制合并之后的下一次落库再失败
    h.memory.failApplies.add(2)
    let flushed = false
    h.watch((message) => {
      if (
        !flushed &&
        message.type === 'progress' &&
        file.log().includes('close')
      ) {
        flushed = true
        h.memory.failApplies.add(h.memory.applies.length + 1)
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.equal(done.type, 'paused')
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 只做过一次批末强制合并，之后再落库失败就直接暂停
    assert.deepEqual(file.log(), ['getFile', 'createWritable', 'close'])
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-131
  it('ends as paused(ERR_STORAGE) when the batch-end flush cannot be stored either, and resumes later', async () => {
    const h = createHarness()
    const content = contentOf(5000)
    /** @type {FakeServerOptions} */
    const options = { stallStarts: [1000, 2000], clock: h.clock }
    const server = createFakeServer(content, options)
    h.mount('a', server.fetch)
    const file = createFakeFile({ exists: false })
    // 第 2 次 apply 是第一片落库，第 3 次是批末强制合并里的第一次落库
    h.memory.failApplies.add(2)
    h.memory.failApplies.add(3)

    await h.start(
      task('A', { url: 'a', fileSize: 5000, fileHandle: file.handle }),
    )
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 只发出了第一批
    assert.equal(server.requests.length, 3)
    // 记录保留
    assert.ok(await h.store.getTask('A'))

    // 腾出空间之后续传
    options.stallStarts = []
    await h.start(task('A', { url: 'a', fileHandle: file.handle }))
    const second = await h.until(() => terminalsOf(h, 'A')[1])
    assert.equal(second.type, 'completed')
    sameBytes(file.content, content)
  })

  // TC-132
  it('re-plans inside the run when the batch-end flush finds the file truncated', async () => {
    const h = createHarness()
    const content = contentOf(3000)
    const server = h.serve('a', content)
    // 磁盘上的文件比记录的 mergedSize 短：外部进程截短过
    const file = createFakeFile({ content: contentOf(500) })
    await seed(h, {
      id: 'A',
      fileSize: 3000,
      mergedSize: 1000,
      fileHandle: file.handle,
    })
    // 第 2 次 apply（第一片落库）成功，第 3 次（第二片落库）失败
    h.memory.failApplies.add(3)

    const started = resultOf(
      await h.start(
        task('A', { url: 'a', fileSize: 3000, fileHandle: file.handle }),
      ),
    )
    assert.equal(started.resumed, true)
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 批末 flush 返回 reset：进度归零一次，缓冲里还留着第一片
    assert.deepEqual(zeroedFrames(h, 'A'), [[0, 1000]])
    // 重新规划先补 [0, 1000)，再找回落库失败的那一片
    assert.deepEqual(starts(server.requests), [
      [1000, 1999],
      [2000, 2999],
      [0, 999],
      [2000, 2999],
    ])
    sameBytes(file.content, content)
  })
})

describe('createCore · resets and drain mode', () => {
  // TC-111
  it('gives up with ERR_FILE_CHANGED after the file has been truncated three times', async () => {
    const h = createHarness()
    const content = contentOf(900)
    h.serve('a', content)
    const file = createFakeFile({ exists: false })
    // 每当一次合并把文件写到 300 字节，就被外部截短到 100 字节
    h.watch((message) => {
      if (
        message.type === 'progress' &&
        file.size >= 300 &&
        file.size === message.task?.mergedSize
      ) {
        file.content = file.content.subarray(0, 100)
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 900, fileHandle: file.handle }),
      { ...OPTIONS, chunkSize: 100, parallel: 1, mergeThresholdBytes: 300 },
    )
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_FILE_CHANGED')
    // 归零三次：前两次运行内补齐，第三次超过 MAX_RESETS
    assert.equal(zeroedFrames(h, 'A').length, 3)
    // 记录保留
    assert.ok(await h.store.getTask('A'))
  })

  // TC-111
  it('counts a reset found by the final flush toward MAX_RESETS', async () => {
    const h = createHarness()
    const content = contentOf(800)
    h.serve('a', content)
    const file = createFakeFile({ exists: false })
    // 和上一条一样，每次合并写满就截短。8 片的布局下第二次归零不是在阈值合并上发现的，
    // 而是剩下的两片不到阈值、队列排空之后由收尾的 flush 发现的
    h.watch((message) => {
      if (
        message.type === 'progress' &&
        file.size >= 300 &&
        file.size === message.task?.mergedSize
      ) {
        file.content = file.content.subarray(0, 100)
      }
    })

    await h.start(
      task('A', { url: 'a', fileSize: 800, fileHandle: file.handle }),
      { ...OPTIONS, chunkSize: 100, parallel: 1, mergeThresholdBytes: 300 },
    )
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_FILE_CHANGED')
    // 归零三次就停，不多来一次。三帧依次由阈值合并、收尾 flush、阈值合并发现：
    // 第二帧时缓冲里只有剩下的两片（200 字节），不到阈值，是队列排空后的收尾 flush 去看磁盘才发现的
    assert.deepEqual(zeroedFrames(h, 'A'), [
      [0, 300],
      [0, 200],
      [0, 300],
    ])
  })

  // TC-133
  it('schedules the rest of the plan first, then only the failing range once its flushes write nothing', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(100 * MiB), {
      failStarts: [20 * MiB],
      failStatus: 500,
    })
    const file = createFakeFile({ exists: false })
    /** @type {number[]} */
    const buffered = []
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        buffered.push(message.task.bufferedSize)
      }
    })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 100 * MiB, fileHandle: file.handle }),
      {
        ...OPTIONS,
        chunkSize: 10 * MiB,
        parallel: 5,
        maxRetries: 0,
        mergeThresholdBytes: 40 * MiB,
        maxStallMs: 30 * SECOND,
      },
    )
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_CHUNK_FAILED',
      httpStatus: 500,
    })
    // 区间内不重试，一批就是一个请求。每项是 [Range 起点（MiB）, 发出时刻]。
    // 第一批里序号 2 失败，它被放回队尾：第二批照常调度计划里剩下的 5 个区间。之后的阈值合并写了
    // 0 字节（缺口在 [20, 30) MiB），进入缺口优先，每批只调度队首的那一个区间，批后重新排队缺口仍在最前。
    // 批间退避 1、2、4、8 秒，最后一觉截到预算剩余的 15 秒
    assert.deepEqual(
      server.requests.map((request) => [
        (request.start ?? 0) / MiB,
        (request.at ?? 0) - stamps.startedAt,
      ]),
      [
        [0, 0],
        [10, 0],
        [20, 0],
        [30, 0],
        [40, 0],
        [50, 0],
        [60, 0],
        [70, 0],
        [80, 0],
        [90, 0],
        [20, 0],
        [20, 1 * SECOND],
        [20, 3 * SECOND],
        [20, 7 * SECOND],
        [20, 15 * SECOND],
      ],
    )
    // 缺口优先的每一批之后，阈值合并都写了 0 字节，不算前进：预算从第一批末写出前两片那一刻算起照常用尽
    assert.equal(stamps.endedAt - stamps.startedAt, 30 * SECOND)
    // 只写过一次（第一批之后写出的前两片）：之后缓冲里没有连续前缀，文件没再被碰
    assert.deepEqual(file.log(), [
      'getFile',
      'createWritable',
      'write',
      'close',
    ])
    assert.equal(file.size, 20 * MiB)
    assert.deepEqual(pick(done.task, ['mergedSize', 'bufferedSize']), {
      mergedSize: 20 * MiB,
      bufferedSize: 70 * MiB,
    })
    // 缓冲量的峰值：卡在缺口后面的 20 MiB 加上第二批的 50 MiB，不超过阈值加一批
    assert.equal(Math.max(...buffered), 70 * MiB)
  })

  // TC-133
  it('enters drain mode when the threshold flush writes nothing: one head range per batch, and the budget still runs out', async () => {
    const h = createHarness()
    const server = h.serve('a', contentOf(100 * MiB), {
      failStarts: [0],
      failStatus: 500,
    })
    const file = createFakeFile({ exists: false })
    /** @type {number[]} */
    const buffered = []
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        buffered.push(message.task.bufferedSize)
      }
    })
    const stamps = stampRun(h, 'A')

    await h.start(
      task('A', { url: 'a', fileSize: 100 * MiB, fileHandle: file.handle }),
      {
        ...OPTIONS,
        chunkSize: 10 * MiB,
        parallel: 5,
        maxRetries: 0,
        mergeThresholdBytes: 40 * MiB,
        maxStallMs: 30 * SECOND,
      },
    )
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_CHUNK_FAILED',
      httpStatus: 500,
    })
    // 缺口在队首：阈值合并写了 0 字节之后进入缺口优先，每批只调度队首的那一个区间，
    // 批后按当前覆盖重新排队，缺口仍然排在最前。每项是 [Range 起点（MiB）, 发出时刻]
    assert.deepEqual(
      server.requests.map((request) => [
        (request.start ?? 0) / MiB,
        (request.at ?? 0) - stamps.startedAt,
      ]),
      [
        [0, 0],
        [10, 0],
        [20, 0],
        [30, 0],
        [40, 0],
        [0, 0],
        [0, 1 * SECOND],
        [0, 3 * SECOND],
        [0, 7 * SECOND],
        [0, 15 * SECOND],
      ],
    )
    // 写了 0 字节的合并不算前进：预算从第一批那四片落库算起照常用尽
    assert.equal(stamps.endedAt - stamps.startedAt, 30 * SECOND)
    assert.equal(Math.max(...buffered), 40 * MiB)
    assert.deepEqual(pick(done.task, ['mergedSize', 'bufferedSize']), {
      mergedSize: 0,
      bufferedSize: 40 * MiB,
    })
    // 没有可以写进文件的连续前缀，文件一直没被碰过
    assert.deepEqual(file.log(), [])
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

describe('createCore · chunked direct writing', () => {
  /** @typedef {ReturnType<typeof createFakeDirectory>} FakeDirectory */
  /** @typedef {ReturnType<typeof createFakeFile>} FakeFile */

  // 分块直写的现场：目标文件 `A.bin` 在假目录里，分块目录叫 `<文件名>.<固定后缀>.parts`（名字由主线程生成，这里写死）
  const SUFFIX = '1a2b3c4d'
  const partsName = (/** @type {string} */ id) => `${id}.bin.${SUFFIX}.parts`
  /** 确定性内容在窗口 k 里的前 `length` 字节 */
  const windowBytes = (/** @type {number} */ k, /** @type {number} */ length) =>
    contentOf(k * 1000 + length).subarray(k * 1000)

  /** 本组用例建出来的假目录：每条用例结束时核对没有留下打开的流（I8） */
  const directories = /** @type {FakeDirectory[]} */ ([])
  afterEach(() => {
    const opened = directories.reduce(
      (sum, directory) => sum + directory.openStreams(),
      0,
    )
    directories.length = 0
    assert.equal(opened, 0, 'a stream was left open when the test ended')
  })

  /**
   * 一套分块直写的现场。
   *
   * @typedef {object} ChunkedRig
   * @property {FakeDirectory} directory 目标文件所在的目录
   * @property {FakeFile} target 目标文件：目录模式下的占位文件，或使用方给的旧文件
   * @property {FakeDirectory | undefined} parts 分块目录；还没有时是 `undefined`
   * @property {(fields?: Record<string, unknown>) => StartTask} task 造一条分块直写的 `start` 任务
   * @property {(k: number, length: number) => FakeFile} part 往分块目录里放 `part-<k>`（分块目录按需建出来）
   */

  /**
   * @param {Harness} h
   * @param {{ id?: string, content?: Uint8Array }} [options] `content` 是目标文件已有的内容，缺省是空的占位文件
   * @returns {ChunkedRig}
   */
  function createChunkedRig(h, { id = 'A', content } = {}) {
    const directory = createFakeDirectory({
      log: h.timeline,
      files: [{ name: `${id}.bin`, content }],
    })
    directories.push(directory)
    const target = /** @type {FakeFile} */ (directory.file(`${id}.bin`))
    return {
      directory,
      target,
      get parts() {
        return directory.dir(partsName(id))
      },
      task: (fields = {}) =>
        /** @type {StartTask} */ (
          /** @type {unknown} */ ({
            id,
            url: 'a',
            fileName: `${id}.bin`,
            fileHandle: target.handle,
            owned: true,
            writeMode: 'direct',
            directLayout: 'chunked',
            directoryHandle: directory.handle,
            partsName: partsName(id),
            ...fields,
          })
        ),
      part(k, length) {
        const parts =
          directory.dir(partsName(id)) ?? directory.addDirectory(partsName(id))
        return parts.add(`part-${k}`, windowBytes(k, length))
      },
    }
  }

  /**
   * 往库里直接放一条分块直写的记录，相当于上一次运行留下的现场。
   *
   * @param {Harness} h
   * @param {ChunkedRig} rig
   * @param {Partial<TaskRecord>} [fields]
   */
  async function seedChunked(h, rig, fields = {}) {
    const id = fields.id ?? 'A'
    await h.store.apply({
      putTask: {
        ...newRecord(id),
        fileHandle: rig.target.handle,
        writeMode: 'direct',
        directLayout: 'chunked',
        written: [],
        directoryHandle: rig.directory.handle,
        partsName: partsName(id),
        ...fields,
      },
    })
  }

  /** 快照里与进度有关的全部字段 */
  const sizesOf = (/** @type {TaskInfo | undefined} */ info) => {
    assert.ok(info, 'the event was expected to carry a task snapshot')
    return pick(info, ['mergedSize', 'bufferedSize', 'loaded', 'savedSize'])
  }

  /**
   * `hold()` 挂住的那道门。门在回调里挂上，类型检查看不到那次赋值，所以经这里取出。
   *
   * @param {import('./helpers/fake-fs.js').FakeFsHold | null} gate
   * @returns {import('./helpers/fake-fs.js').FakeFsHold}
   */
  const held = (gate) =>
    /** @type {import('./helpers/fake-fs.js').FakeFsHold} */ (gate)

  /**
   * 记下分块目录里出现过的每个分块文件。分块目录在 `finalize()` 里会被删掉，假文件对象在删掉之后仍可查调用日志。
   *
   * @param {Harness} h
   * @param {ChunkedRig} rig
   * @returns {Map<string, FakeFile>}
   */
  function watchParts(h, rig) {
    /** @type {Map<string, FakeFile>} */
    const files = new Map()
    h.watch(() => {
      for (const [name, file] of rig.parts?.files ?? []) files.set(name, file)
    })
    return files
  }

  // TC-095
  it('runs a multi-window task to completion: the target is assembled byte for byte, no chunk is ever stored, and the record and the parts directory are gone', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    const server = h.serve('a', content)

    const reply = resultOf(await h.start(rig.task({ fileSize: 2500 })))
    assert.deepEqual(
      pick(reply.task, ['writeMode', 'directLayout', 'savedSize', 'assembled']),
      {
        writeMode: 'direct',
        directLayout: 'chunked',
        savedSize: 0,
        assembled: false,
      },
    )
    assert.equal(reply.resumed, false)
    await h.until(() => server.requests.length === 3)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 分块直写全程不往 chunks 表写分片
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.equal(h.memory.putChunksBytes, 0)
    sameBytes(rig.target.content, content)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
    assert.deepEqual(
      pick(done.task, [
        'mergedSize',
        'bufferedSize',
        'loaded',
        'savedSize',
        'assembled',
      ]),
      {
        mergedSize: 2500,
        bufferedSize: 0,
        loaded: 2500,
        savedSize: 2500,
        assembled: true,
      },
    )
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
  })

  // TC-096、TC-097
  it('reports the four progress fields of every snapshot as the data model says, and commits each piece as soon as it arrives', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 一片一片地来，每片的提交落在不同的假时刻上
    h.serve('a', content, { drip: { bytes: 100, everyMs: SECOND } })
    /** 每个 progress 快照，连同当时库里的记录 */
    const seen =
      /** @type {{ info: TaskInfo, stored: TaskRecord | undefined }[]} */ ([])
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        seen.push({ info: message.task, stored: h.memory.task('A') })
      }
    })

    await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 1 })
    const done = await h.terminal('A')
    assert.equal(done.type, 'completed')
    // 初始快照，加三片各一次
    assert.equal(seen.length, 4)
    for (const { info, stored } of seen) {
      assert.ok(stored, 'the record is expected to be in the store')
      assert.equal(info.writeMode, 'direct')
      assert.equal(info.directLayout, 'chunked')
      assert.equal(info.assembled, false)
      assert.equal(info.bufferedSize, info.loaded - info.mergedSize)
      assert.equal(info.mergedSize, prefixLength(stored.written ?? []))
      assert.equal(info.savedSize, coveredSize(stored.written ?? []))
      // I9：已提交的恒是已接收的一部分
      assert.ok(info.savedSize <= info.loaded)
      // 分片下完即提交（TC-097）：每片之后 savedSize === loaded，与第一期「每片落库」同粒度
      assert.equal(info.savedSize, info.loaded)
      // updatedAt 取记录上的值：接收分片不刷新它，只有落库的改动才刷新
      assert.equal(info.updatedAt, stored.updatedAt)
    }
    assert.deepEqual(
      seen.map(({ info }) => sizesOf(info)),
      [
        { mergedSize: 0, bufferedSize: 0, loaded: 0, savedSize: 0 },
        { mergedSize: 1000, bufferedSize: 0, loaded: 1000, savedSize: 1000 },
        { mergedSize: 2000, bufferedSize: 0, loaded: 2000, savedSize: 2000 },
        { mergedSize: 2500, bufferedSize: 0, loaded: 2500, savedSize: 2500 },
      ],
    )
    // 三次提交落在不同的假时刻上，快照里的 updatedAt 跟着走
    assert.deepEqual(
      seen.map(({ info }) => info.updatedAt),
      seen.map(({ stored }) => stored?.updatedAt),
    )
    assert.notEqual(seen[1].info.updatedAt, seen[2].info.updatedAt)
    assert.notEqual(seen[2].info.updatedAt, seen[3].info.updatedAt)
    sameBytes(rig.target.content, content)
  })

  // TC-098
  it('pause: the event and the reply carry savedSize === loaded, and resuming only asks for the ranges that are missing', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 服务器截短到 600：窗口 0 由两片拼成，窗口 1 里有还没写满的段；起点 1200 的请求停在在途
    const server = h.serve('a', content, { maxRange: 600, stallStarts: [1200] })
    await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 1 })
    await h.until(() => server.requests.length === 3)
    // 最后一次 progress：窗口 0 已提交，窗口 1 收到了 [1000,1199] 还没提交
    const last = h.events('A', 'progress').at(-1)?.task
    assert.deepEqual(sizesOf(last), {
      mergedSize: 1000,
      bufferedSize: 200,
      loaded: 1200,
      savedSize: 1000,
    })

    const result = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    const ended = await h.terminal('A')

    assert.deepEqual([ended.type, ended.reason], ['paused', 'user'])
    // settle 把还没提交的段提交了，快照重取：提交了多少、快照里就体现多少。
    // [0,999] 与 [1000,1199] 相接，整理成一段 [0,1199]，所以连续前缀到了 1200
    assert.deepEqual(sizesOf(ended.task), {
      mergedSize: 1200,
      bufferedSize: 0,
      loaded: 1200,
      savedSize: 1200,
    })
    assert.deepEqual(result.task, ended.task)
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 0, end: 1199 }])
    // 没有留下打开的流
    assert.equal(rig.directory.openStreams(), 0)

    // 续传：已提交的不再请求
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 2500 }), {
      ...OPTIONS,
      parallel: 1,
    })
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [1200, 1999],
      [2000, 2499],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-099
  it('a new run on a record that stopped halfway only downloads the ranges that were not committed', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 上一次运行（刷新之前）提交了窗口 0 和窗口 2；窗口 1 里留着没提交过的 300 字节
    await seedChunked(h, rig, {
      fileSize: 2500,
      mergedSize: 1000,
      written: [
        { start: 0, end: 999 },
        { start: 2000, end: 2499 },
      ],
    })
    rig.part(0, 1000)
    rig.part(1, 300)
    rig.part(2, 500)
    const server = h.serve('a', content)
    const partsFiles = watchParts(h, rig)

    const reply = resultOf(await h.start(rig.task({ fileSize: 2500 })))

    assert.equal(reply.resumed, true)
    assert.equal(reply.reset, false)
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual(starts(server.requests), [[1000, 1999]])
    sameBytes(rig.target.content, content)
    // 没提交过的分块文件里的旧内容不保留
    assert.deepEqual(
      (partsFiles.get('part-1')?.calls ?? [])
        .filter((call) => call.method === 'createWritable')
        .map((call) => call.args),
      [[]],
    )
  })

  // TC-100
  it('refuses to resume with a different writeMode: ERR_INVALID_TASK, the record untouched', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const server = h.serve('a', contentOf(2500))
    await seedChunked(h, rig, {
      fileSize: 2500,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    const before = h.memory.task('A')

    for (const writeMode of ['buffered', 'weird']) {
      const reply = await h.replyTo(
        h.send({
          type: 'start',
          task: rig.task({ fileSize: 2500, writeMode }),
          defaults: OPTIONS,
        }),
      )
      errorOf(reply, 'ERR_INVALID_TASK')
      assert.match(
        reply.error?.message ?? '',
        /writeMode cannot change when resuming/,
      )
      assert.deepEqual(h.memory.task('A'), before)
    }
    assert.equal(server.requests.length, 0)

    // 反过来也一样：缓冲写盘的记录不能按直接写盘续传
    const file = createFakeFile({ exists: false })
    await seed(h, { id: 'B', fileSize: 2500, fileHandle: file.handle })
    const reply = await h.replyTo(
      h.send({
        type: 'start',
        task: task('B', {
          url: 'a',
          fileHandle: file.handle,
          writeMode: 'direct',
        }),
        defaults: OPTIONS,
      }),
    )
    errorOf(reply, 'ERR_INVALID_TASK')
    assert.equal(server.requests.length, 0)
  })

  // TC-101
  it('a record without writeMode resumes as buffered writing, with the new fields filled in on the fly', async () => {
    const h = createHarness()
    const content = contentOf(2500)
    // 文件里已经有 [0,1000)，与记录的 mergedSize 一致
    const file = createFakeFile({ content: content.subarray(0, 1000) })
    await seed(h, {
      id: 'A',
      fileSize: 2500,
      mergedSize: 1000,
      fileHandle: file.handle,
      chunks: [piece(1000, 1000, 3)],
    })
    assert.equal(
      'writeMode' in /** @type {object} */ (h.memory.task('A')),
      false,
    )
    const server = h.serve('a', content)

    const reply = resultOf(
      await h.replyTo(
        h.send({
          type: 'start',
          task: task('A', { url: 'a', fileHandle: file.handle }),
          defaults: OPTIONS,
        }),
      ),
    )

    assert.equal(reply.resumed, true)
    assert.deepEqual(
      pick(reply.task, [
        'writeMode',
        'directLayout',
        'loaded',
        'savedSize',
        'assembled',
      ]),
      {
        writeMode: 'buffered',
        directLayout: null,
        loaded: 2000,
        savedSize: 2000,
        assembled: false,
      },
    )
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual(starts(server.requests), [[2000, 2499]])
    sameBytes(file.content, content)
  })

  // TC-102
  it('refuses to resume a direct record that violates the invariants: ERR_STORAGE, without touching any file', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const server = h.serve('a', contentOf(400))
    const good = {
      fileSize: 400,
      mergedSize: 200,
      written: [
        { start: 0, end: 199 },
        { start: 300, end: 399 },
      ],
    }
    const bad = [
      { ...good, directLayout: undefined },
      { ...good, directLayout: 'weird' },
      {
        ...good,
        written: [
          { start: 300, end: 399 },
          { start: 0, end: 199 },
        ],
      },
      {
        ...good,
        written: [
          { start: 0, end: 199 },
          { start: 100, end: 399 },
        ],
      },
      { ...good, written: [{ start: 0, end: 400 }] },
      { ...good, written: [{ start: -1, end: 199 }] },
      { ...good, written: [{ start: 0.5, end: 199 }] },
      { ...good, written: [{ start: 0, end: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...good, written: 'nope' },
      { ...good, directoryHandle: undefined },
      { ...good, partsName: undefined },
    ]
    for (const [index, fields] of bad.entries()) {
      await h.store.apply({ deleteTaskId: 'A' })
      await seedChunked(
        h,
        rig,
        /** @type {Partial<TaskRecord>} */ (/** @type {unknown} */ (fields)),
      )
      const reply = await h.replyTo(
        h.send({
          type: 'start',
          task: rig.task({ fileSize: 400 }),
          defaults: OPTIONS,
        }),
      )
      errorOf(reply, 'ERR_STORAGE')
      assert.match(
        reply.error?.message ?? '',
        /cannot be resumed/,
        `case ${index}`,
      )
    }
    // 记录上的 writeMode 不是两个值之一：同样是坏记录
    await h.store.apply({ deleteTaskId: 'A' })
    await seedChunked(
      h,
      rig,
      /** @type {Partial<TaskRecord>} */ (
        /** @type {unknown} */ ({ ...good, writeMode: 'weird' })
      ),
    )
    // 不带 writeMode 地续传：记录上的 writeMode 不是两个值之一，同样是坏记录
    const withoutMode = /** @type {Record<string, unknown>} */ ({
      ...rig.task({ fileSize: 400 }),
    })
    delete withoutMode.writeMode
    errorOf(
      await h.replyTo(
        h.send({
          type: 'start',
          task: /** @type {StartTask} */ (/** @type {unknown} */ (withoutMode)),
          defaults: OPTIONS,
        }),
      ),
      'ERR_STORAGE',
    )
    assert.equal(server.requests.length, 0)
    // 没有碰任何文件
    assert.deepEqual(rig.directory.log(), [])
    assert.deepEqual(rig.target.log(), [])
  })

  it('a new direct task needs a valid directLayout and, when chunked, a directoryHandle and partsName', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const cases = [
      { directLayout: undefined },
      { directLayout: 'weird' },
      { directoryHandle: undefined },
      { partsName: undefined },
      { writeMode: 'weird' },
    ]
    for (const fields of cases) {
      const reply = await h.replyTo(
        h.send({
          type: 'start',
          task: rig.task({ fileSize: 2500, ...fields }),
          defaults: OPTIONS,
        }),
      )
      errorOf(reply, 'ERR_INVALID_TASK')
    }
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(h.core.getRunningIds(), [])
  })

  // TC-103
  it('a changed file size resets the record: written and mergedSize are cleared, the old part files are left alone, and every byte is downloaded again', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    // 上一次运行按 3000 字节下载，窗口 0 已提交
    await seedChunked(h, rig, {
      fileSize: 3000,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    rig.part(0, 1000)
    const content = contentOf(5000)
    const server = h.serve('a', content)
    const partsFiles = watchParts(h, rig)
    // 库里的记录在初始进度那一刻的样子（prepare 交给 store 的是之后被 run 就地修改的那个对象，所以读库里的副本）
    let afterReset = /** @type {TaskRecord | undefined} */ (undefined)
    h.watch((message) => {
      if (!afterReset && message.type === 'progress' && message.id === 'A') {
        afterReset = h.memory.task('A')
      }
    })

    const reply = resultOf(await h.start(rig.task({ fileSize: 5000 })))

    assert.equal(reply.reset, true)
    assert.deepEqual(
      pick(afterReset ?? {}, ['fileSize', 'written', 'mergedSize']),
      { fileSize: 5000, written: [], mergedSize: 0 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
    ])
    sameBytes(rig.target.content, content)
    // 旧分块文件不删也不出错：它被整体重写，窗口 0 的流不带 keepExistingData
    const part0 = partsFiles.get('part-0')
    assert.ok(part0, 'part-0 was written')
    assert.equal(
      part0.calls.some((call) => call.method === 'remove'),
      false,
    )
    assert.deepEqual(
      part0.calls
        .filter((call) => call.method === 'createWritable')
        .map((call) => call.args),
      [[]],
    )
  })

  // TC-104
  it('a size mismatch reported while running resets through the sink: open streams are aborted, pending is dropped, and every byte is downloaded again', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 服务器截短到 600：窗口 0 由两片拼成并提交之后，窗口 1 里有一段还在打开的流里
    const server = createFakeServer(content, { maxRange: 600 })
    h.mount('a', server.fetch)
    const partsFiles = watchParts(h, rig)
    // 那之后服务器改报文件有 6000 字节
    const changed = createFakeServer(contentOf(6000), { maxRange: 600 })
    let switched = false
    h.watch((message) => {
      if (
        !switched &&
        message.type === 'progress' &&
        message.id === 'A' &&
        message.task?.mergedSize === 1000
      ) {
        switched = true
        h.mount('a', changed.fetch)
      }
    })

    await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 1 })
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'expectedSize', 'actualSize']), {
      code: 'ERR_SIZE_MISMATCH',
      expectedSize: 2500,
      actualSize: 6000,
    })
    // 重置之后两者都是 0：事件里的快照
    assert.deepEqual(sizesOf(done.task), {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.equal(done.task?.fileSize, 6000)
    // 已结束的任务再 pause：应答里的快照同样如此
    const after = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    assert.deepEqual(sizesOf(after.task), sizesOf(done.task))
    assert.deepEqual(
      pick(h.memory.task('A') ?? {}, ['fileSize', 'written', 'mergedSize']),
      { fileSize: 6000, written: [], mergedSize: 0 },
    )
    // 打开的流被中止并等到结束，没有 close
    const part1 = partsFiles.get('part-1')
    assert.ok(part1, 'part-1 was written')
    assert.ok(part1.log().includes('abort'))
    assert.equal(part1.log().includes('close'), false)
    assert.equal(rig.directory.openStreams(), 0)
    // settle('paused') 没有东西可提交：落库里最后一次就是重置那一次
    const lastApply = h.memory.applies.at(-1)?.changes.putTask
    assert.deepEqual(lastApply?.written, [])
    assert.equal(lastApply?.mergedSize, 0)

    // 续传：每个字节都重新请求，流不带 keepExistingData
    const resumed = h.serve('b', contentOf(6000))
    await h.start(rig.task({ url: 'b', fileSize: 6000 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
      [5000, 5999],
    ])
    const fresh = contentOf(6000)
    sameBytes(rig.target.content, fresh)
    for (const name of ['part-0', 'part-1']) {
      const file = partsFiles.get(name)
      assert.ok(file, `${name} was written`)
      assert.deepEqual(
        file.calls
          .filter((call) => call.method === 'createWritable')
          .map((call) => call.args),
        [[], []],
      )
    }
  })

  // TC-105 ①
  it('open() drops the ranges whose part file was truncated before the run: the initial progress reflects it and they are downloaded again', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(3000)
    await seedChunked(h, rig, {
      fileSize: 3000,
      mergedSize: 2000,
      written: [
        { start: 0, end: 999 },
        { start: 1000, end: 1999 },
      ],
    })
    // part-0 被外部截短到 400 字节
    rig.part(0, 400)
    rig.part(1, 1000)
    const server = h.serve('a', content)

    await h.start(rig.task({ fileSize: 3000 }))
    const done = await h.terminal('A')

    // 初始进度反映丢掉之后的范围：只剩 [1000,1999]，连续前缀是 0，所以这 1000 字节都算在 bufferedSize 里
    const first = h.events('A', 'progress')[0]?.task
    assert.deepEqual(sizesOf(first), {
      mergedSize: 0,
      bufferedSize: 1000,
      loaded: 1000,
      savedSize: 1000,
    })
    assert.equal(done.type, 'completed')
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [2000, 2999],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-105 ②
  it('dropping ranges more than MAX_RESETS times in one run ends it as paused(ERR_FILE_CHANGED)', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2000)
    await seedChunked(h, rig, {
      fileSize: 2000,
      mergedSize: 2000,
      written: [
        { start: 0, end: 999 },
        { start: 1000, end: 1999 },
      ],
    })
    // 运行之前 part-0 就被截短：open() 丢一次
    const part0 = rig.part(0, 400)
    const part1 = rig.part(1, 1000)
    const server = h.serve('a', content)
    // 初始进度发出时 open() 已经过去：挂住下一次读 part-0 的大小，那是收尾校验
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    h.watch((message) => {
      if (!gate && message.type === 'progress' && message.id === 'A') {
        gate = part0.hold('getFile')
      }
    })

    await h.start(rig.task({ fileSize: 2000 }))
    await h.until(() => gate !== null)
    // 两次收尾校验各发现 part-1 被截短、各丢一次范围
    for (let round = 0; round < 2; round++) {
      const current = /** @type {import('./helpers/fake-fs.js').FakeFsHold} */ (
        gate
      )
      let entered = false
      current.entered.then(() => {
        entered = true
      })
      await h.until(() => entered)
      part1.content = part1.content.subarray(0, 300)
      gate = part0.hold('getFile')
      current.release()
    }
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code']), { code: 'ERR_FILE_CHANGED' })
    // open() 丢一次之后补下窗口 0，第一次收尾校验丢一次之后补下窗口 1；第二次收尾校验再丢一次时
    // 归零的次数超过 MAX_RESETS，在重新请求之前就以 ERR_FILE_CHANGED 结束
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
    ])
    // 目标文件没有被拼接
    assert.equal(
      rig.target.calls.some((call) => call.method === 'createWritable'),
      false,
    )
    assert.equal(rig.directory.openStreams(), 0)
  })

  // TC-106、TC-107
  it('cancel removes the parts directory whatever removeFile says, and reports the two outcomes separately', async () => {
    const cases = /** @type {[Record<string, unknown>, boolean][]} */ ([
      [{}, false],
      [{ removeFile: true }, true],
      [{ removeFile: false }, false],
    ])
    for (const [options, fileRemoved] of cases) {
      const h = createHarness()
      const rig = createChunkedRig(h)
      // 窗口 0 已提交，窗口 1 的请求停在在途
      const server = h.serve('a', contentOf(2500), { stallStarts: [1000] })
      await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 2 })
      await h.until(() => server.requests.length === 2)
      assert.ok(rig.parts?.file('part-0'), 'part-0 was written')

      const reply = await h.replyTo(
        h.send(
          /** @type {Omit<RequestMessage, 'requestId'>} */ ({
            type: 'cancel',
            id: 'A',
            ...options,
          }),
        ),
      )

      // 目标文件按 removeFile（没传就是不删）；分块目录三种传法下都删。两个字段各管各的（TC-107）
      assert.deepEqual(reply.result, { fileRemoved, partsRemoved: true })
      assert.deepEqual(
        h
          .events('A', 'cancelled')
          .map((event) => pick(event, ['fileRemoved', 'partsRemoved'])),
        [{ fileRemoved, partsRemoved: true }],
      )
      assert.deepEqual(
        terminalsOf(h, 'A').map((event) => event.type),
        ['cancelled'],
      )
      // 目标文件按 removeFile（没传就是不删）：删掉了就不在了
      assert.equal(rig.target.exists, !fileRemoved)
      assert.equal(rig.directory.dir(partsName('A')), undefined)
      assert.equal(await h.store.getTask('A'), undefined)
      assert.deepEqual(
        server.requests.map((request) => request.signal.reason),
        ['cancel', 'cancel'],
      )
      await microtasks()
      assert.equal(h.locks.held(lockName('A')), false)
    }
  })

  // TC-108
  it('cancel with removeParts: false leaves the parts directory and reports partsRemoved: false', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const server = h.serve('a', contentOf(2500), { stallStarts: [1000] })
    await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 2 })
    await h.until(() => server.requests.length === 2)

    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'A', removeFile: true, removeParts: false }),
    )

    assert.deepEqual(reply.result, { fileRemoved: true, partsRemoved: false })
    assert.deepEqual(
      h
        .events('A', 'cancelled')
        .map((event) => pick(event, ['fileRemoved', 'partsRemoved'])),
      [{ fileRemoved: true, partsRemoved: false }],
    )
    assert.equal(rig.target.exists, false)
    // 分块目录与里面的分块文件原样留着
    assert.deepEqual([...(rig.parts?.files.keys() ?? [])], ['part-0'])
    assert.equal(await h.store.getTask('A'), undefined)
  })

  // TC-109
  it('cancel is not blocked when the parts directory cannot be removed: the record goes, partsRemoved is false and the directory stays', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedChunked(h, rig, {
      fileSize: 2500,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    rig.part(0, 1000)
    // 分块目录里种一个删不掉的子目录
    rig.parts?.addDirectory('stuck')

    const reply = await h.replyTo(
      h.send({ type: 'cancel', id: 'A', removeFile: true }),
    )

    assert.deepEqual(reply.result, { fileRemoved: true, partsRemoved: false })
    assert.deepEqual(
      h
        .events('A', 'cancelled')
        .map((event) => pick(event, ['fileRemoved', 'partsRemoved'])),
      [{ fileRemoved: true, partsRemoved: false }],
    )
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.target.exists, false)
    const parts = rig.directory.dir(partsName('A'))
    assert.ok(parts, 'the parts directory stays')
    assert.equal(parts.handle.name, partsName('A'))
    assert.ok(partsName('A').endsWith(CONSTANTS.PARTS_DIR_SUFFIX))
    // 目录里的分块文件删掉了，只留下删不掉的那个子目录
    assert.deepEqual([...parts.files.keys()], [])
    assert.deepEqual([...parts.directories.keys()], ['stuck'])
    await microtasks()
    assert.equal(h.locks.held(lockName('A')), false)
  })

  // TC-110
  it('only a chunked direct record reports partsRemoved, in the event and in the reply', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h, { id: 'chunked' })
    await seedChunked(h, rig, {
      id: 'chunked',
      fileSize: 2500,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    // 单文件直写：这里测的是取消的应答形状，只需要一条不在运行表里的记录
    const single = createFakeFile({ exists: false })
    await h.store.apply({
      putTask: {
        ...newRecord('single'),
        fileHandle: single.handle,
        fileSize: 2500,
        mergedSize: 1000,
        writeMode: 'direct',
        directLayout: 'single-file',
        written: [{ start: 0, end: 999 }],
      },
    })
    const buffered = createFakeFile({ exists: false })
    await seed(h, {
      id: 'buffered',
      fileSize: 2500,
      fileHandle: buffered.handle,
    })

    for (const id of ['chunked', 'single', 'buffered']) {
      const reply = await h.replyTo(h.send({ type: 'cancel', id }))
      const event = h.events(id, 'cancelled')[0]
      assert.ok(event, `a cancelled event was expected for ${id}`)
      if (id === 'chunked') {
        assert.deepEqual(reply.result, {
          fileRemoved: false,
          partsRemoved: true,
        })
        assert.deepEqual(pick(event, ['fileRemoved', 'partsRemoved']), {
          fileRemoved: false,
          partsRemoved: true,
        })
      } else {
        assert.deepEqual(reply.result, { fileRemoved: false })
        assert.equal('partsRemoved' in event, false)
        assert.equal(
          'partsRemoved' in /** @type {object} */ (reply.result),
          false,
        )
      }
      assert.equal(await h.store.getTask(id), undefined)
    }
  })

  /** 整个文件的三段已提交范围，覆盖 [0, 2500) */
  const ALL = [
    { start: 0, end: 999 },
    { start: 1000, end: 1999 },
    { start: 2000, end: 2499 },
  ]

  /**
   * 摆出一条「拼接已完成」的分块直写记录：范围齐了、带 `assembled` 标记、目标文件完整、分块文件都在。
   *
   * @param {Harness} h
   * @param {ChunkedRig} rig
   */
  async function seedAssembled(h, rig) {
    rig.target.content = contentOf(2500)
    rig.part(0, 1000)
    rig.part(1, 1000)
    rig.part(2, 500)
    await seedChunked(h, rig, {
      fileSize: 2500,
      mergedSize: 2500,
      written: ALL.map((range) => ({ ...range })),
      assembled: true,
    })
  }

  // TC-111
  it('list does not touch a record whose ranges are complete but whose assembly has not finished', async () => {
    // ① 占位文件 ② overwrite：目录里有同样大小的同名旧文件（目标文件不归本库所有）
    for (const overwrite of [false, true]) {
      const h = createHarness()
      const fresh = contentOf(2500)
      const old = overwrite
        ? new Uint8Array(2500).fill(0x5a)
        : new Uint8Array(0)
      const rig = createChunkedRig(h, { content: old })
      h.serve('a', fresh)
      // 范围齐了，拼接停在 createWritable 上
      const hold = rig.target.hold('createWritable')
      let atAssembly = false
      hold.entered.then(() => {
        atAssembly = true
      })
      await h.start(rig.task({ fileSize: 2500, owned: !overwrite }))
      await h.until(() => atAssembly)

      const requestId = h.send({ type: 'pause', id: 'A' })
      hold.release()
      const ended = await h.terminal('A')
      assert.deepEqual(
        [ended.type, ended.reason],
        ['paused', 'user'],
        `overwrite ${overwrite}`,
      )
      await resultOf(await h.replyTo(requestId))

      // 记录与分块目录都还在，照常进应答（不带 assembled）
      const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))
      assert.deepEqual(
        listed.map((/** @type {TaskInfo} */ info) => [
          info.id,
          info.assembled,
          info.loaded,
          info.savedSize,
        ]),
        [['A', false, 2500, 2500]],
      )
      assert.ok(await h.store.getTask('A'))
      assert.ok(rig.parts, 'the parts directory stays')
      assert.deepEqual([...rig.parts.files.keys()].sort(), [
        'part-0',
        'part-1',
        'part-2',
      ])
      // 目标文件没被碰：拼接流被中止，没有 close
      sameBytes(rig.target.content, old)
      assert.equal(rig.target.log().includes('close'), false)

      // 续传：不发任何请求，直接重新拼接；overwrite 的任务此时目标文件才是新内容
      const resumed = h.serve('b', fresh)
      await h.start(rig.task({ url: 'b', fileSize: 2500, owned: !overwrite }))
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
      )
      assert.equal(resumed.requests.length, 0)
      sameBytes(rig.target.content, fresh)
      assert.equal(await h.store.getTask('A'), undefined)
    }
  })

  // TC-112
  it('list removes an assembled record together with its parts directory, and leaves it out of the answer', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedAssembled(h, rig)

    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))

    assert.deepEqual(listed, [])
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
    // 只删记录与分块目录，目标文件不动：list 只读了它的大小
    assert.deepEqual(rig.target.log(), ['getFile'])
    sameBytes(rig.target.content, contentOf(2500))
  })

  // TC-113
  it('list keeps an assembled record whose parts directory cannot be removed, and still lists it', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedAssembled(h, rig)
    rig.parts?.addDirectory('stuck')

    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))

    assert.deepEqual(
      listed.map((/** @type {TaskInfo} */ info) =>
        pick(info, ['id', 'assembled', 'loaded', 'savedSize', 'fileSize']),
      ),
      [
        {
          id: 'A',
          assembled: true,
          loaded: 2500,
          savedSize: 2500,
          fileSize: 2500,
        },
      ],
    )
    assert.equal((await h.store.getTask('A'))?.assembled, true)
    // 分块文件删掉了，目录因为子目录留着
    assert.deepEqual([...(rig.parts?.files.keys() ?? [])], [])
    assert.deepEqual([...(rig.parts?.directories.keys() ?? [])], ['stuck'])
    // 下一次 list 照旧再试
    assert.equal(resultOf(await h.replyTo(h.send({ type: 'list' }))).length, 1)
    assert.ok(await h.store.getTask('A'))
  })

  // TC-133
  it('list retries an assembled record it could not clean: once the blocker is gone the record disappears', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedAssembled(h, rig)
    rig.parts?.addDirectory('stuck')

    // 第一次：删不掉子目录，记录仍在应答里
    assert.equal(resultOf(await h.replyTo(h.send({ type: 'list' }))).length, 1)
    assert.ok(await h.store.getTask('A'))
    // 本页面会话还持有目录权限，脚本随后删掉了子目录
    await /** @type {FakeDirectory} */ (rig.parts).handle.removeEntry('stuck')

    // 第二次：删干净，记录消失
    assert.deepEqual(resultOf(await h.replyTo(h.send({ type: 'list' }))), [])
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
    sameBytes(rig.target.content, contentOf(2500))
  })

  // TC-114
  it('assembled is false on every record except a chunked one whose assembly finished', async () => {
    const h = createHarness()
    // 范围齐了而没有标记的分块直写记录
    const rig = createChunkedRig(h, { id: 'complete' })
    await seedChunked(h, rig, {
      id: 'complete',
      fileSize: 2500,
      mergedSize: 2500,
      written: ALL.map((range) => ({ ...range })),
    })
    // 缓冲写盘：没下完的记录才进 list 的应答
    const bufferedFile = createFakeFile()
    await seed(h, {
      id: 'buffered',
      fileSize: 2500,
      fileHandle: bufferedFile.handle,
      chunks: [piece(0, 1000)],
    })
    // 单文件直写
    const singleFile = createFakeFile()
    await h.store.apply({
      putTask: {
        ...newRecord('single'),
        fileHandle: singleFile.handle,
        fileSize: 2500,
        mergedSize: 1000,
        writeMode: 'direct',
        directLayout: 'single-file',
        written: [{ start: 0, end: 999 }],
      },
    })

    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))

    assert.deepEqual(
      listed.map((/** @type {TaskInfo} */ info) => [
        info.id,
        info.writeMode,
        info.directLayout,
        info.assembled,
      ]),
      [
        ['buffered', 'buffered', null, false],
        ['complete', 'direct', 'chunked', false],
        ['single', 'direct', 'single-file', false],
      ],
    )
    for (const id of ['complete', 'buffered', 'single']) {
      const got = /** @type {GetResult} */ (
        resultOf(await h.replyTo(h.send({ type: 'get', id })))
      )
      assert.equal(got.task.assembled, false)
    }
  })

  // TC-115
  it('list keeps an assembled record whose target was changed afterwards, and resuming it assembles again', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedAssembled(h, rig)
    // 目标文件被外部截短
    rig.target.content = contentOf(2500).subarray(0, 100)

    // 不算残留，照常进应答
    assert.equal(resultOf(await h.replyTo(h.send({ type: 'list' }))).length, 1)
    assert.ok(await h.store.getTask('A'))

    // 续传：重新拼接
    const server = h.serve('a', contentOf(2500))
    await h.start(rig.task({ fileSize: 2500 }))
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.equal(server.requests.length, 0)
    assert.ok(rig.target.log().includes('createWritable'))
    sameBytes(rig.target.content, contentOf(2500))
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
  })

  // TC-116
  it('ends completed with the record kept when the parts directory cannot be removed after assembling', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 分块目录已经存在（比如上一次运行留下的），里面有一个删不掉的子目录
    rig.directory.addDirectory(partsName('A')).addDirectory('stuck')
    const server = h.serve('a', content)

    await h.start(rig.task({ fileSize: 2500 }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    sameBytes(rig.target.content, content)
    assert.deepEqual(
      pick(done.task, ['mergedSize', 'loaded', 'savedSize', 'assembled']),
      { mergedSize: 2500, loaded: 2500, savedSize: 2500, assembled: true },
    )
    // complete() 不删记录：它带着 assembled 留给 list 重试
    const stored = await h.store.getTask('A')
    assert.ok(stored, 'the record is kept')
    assert.deepEqual(
      pick(stored, ['assembled', 'owned', 'mergedSize', 'fileSize']),
      { assembled: true, owned: true, mergedSize: 2500, fileSize: 2500 },
    )
    // 三段相接的范围在提交时整理成了一段
    assert.deepEqual(stored.written, [{ start: 0, end: 2499 }])
    // 分块文件删掉了，目录因为子目录留着
    const parts = rig.directory.dir(partsName('A'))
    assert.ok(parts)
    assert.deepEqual([...parts.files.keys()], [])
    assert.deepEqual([...parts.directories.keys()], ['stuck'])
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
    assert.equal(server.requests.length, 3)
  })

  // TC-131
  it('resuming an assembled record only removes the parts directory: no request, no assembly, no verification', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedAssembled(h, rig)
    rig.parts?.addDirectory('stuck')
    const partFiles = [...(rig.parts?.files.values() ?? [])]
    const before = rig.target.content
    const server = h.serve('a', contentOf(2500))

    await h.start(rig.task({ fileSize: 2500 }))

    assert.equal((await h.terminal('A')).type, 'completed')
    assert.equal(server.requests.length, 0)
    assert.equal(rig.target.log().includes('createWritable'), false)
    // 不校验分块：没有读过任何分块文件
    for (const file of partFiles) {
      assert.equal(file.log().includes('getFile'), false)
    }
    sameBytes(rig.target.content, before)
    // 分块目录没删干净，记录留着
    assert.equal((await h.store.getTask('A'))?.assembled, true)

    // 障碍清除之后再续传一次：分块目录删掉、记录被删，目标文件保留
    await /** @type {FakeDirectory} */ (rig.parts).handle.removeEntry('stuck')
    await h.start(rig.task({ fileSize: 2500 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.equal(server.requests.length, 0)
    assert.equal(rig.target.log().includes('createWritable'), false)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
    sameBytes(rig.target.content, before)
  })

  // TC-132
  it('cancel on an assembled record removes the complete target unless removeFile is false; the parts directory goes either way', async () => {
    // removeFile 没传时管理器按记录的 owned（为真）发 removeFile: true
    for (const removeFile of [true, false]) {
      const h = createHarness()
      const rig = createChunkedRig(h)
      await seedAssembled(h, rig)
      const before = rig.target.content

      const reply = await h.replyTo(
        h.send({ type: 'cancel', id: 'A', removeFile }),
      )

      assert.deepEqual(
        reply.result,
        { fileRemoved: removeFile, partsRemoved: true },
        `removeFile ${removeFile}`,
      )
      assert.equal(rig.target.exists, !removeFile)
      if (!removeFile) sameBytes(rig.target.content, before)
      assert.equal(await h.store.getTask('A'), undefined)
      assert.equal(rig.directory.dir(partsName('A')), undefined)
    }
  })

  // TC-135
  it('get reports the write mode, the layout and the handles of a direct record, and its written ranges as chunks', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    await seedChunked(h, rig, {
      fileSize: 2500,
      mergedSize: 1000,
      updatedAt: 9,
      written: [
        { start: 0, end: 999 },
        { start: 2000, end: 2499 },
      ],
    })

    const got = /** @type {GetResult} */ (
      resultOf(await h.replyTo(h.send({ type: 'get', id: 'A' })))
    )

    assert.equal(got.task.fileHandle, rig.target.handle)
    assert.equal(got.task.directoryHandle, rig.directory.handle)
    assert.equal(got.task.partsName, partsName('A'))
    assert.deepEqual(
      pick(got.task, ['writeMode', 'directLayout', 'owned', 'savedSize']),
      {
        writeMode: 'direct',
        directLayout: 'chunked',
        owned: false,
        savedSize: 1500,
      },
    )
    // 只有位置，不带 blob；时间取记录的 updatedAt
    assert.deepEqual(got.chunks, [
      { start: 0, end: 999, updatedAt: 9 },
      { start: 2000, end: 2499, updatedAt: 9 },
    ])
    assert.equal('blob' in got.chunks[0], false)

    // 缓冲写盘的应答不变：没有那两个键，chunks 是分片的位置
    const file = createFakeFile()
    await seed(h, {
      id: 'B',
      fileSize: 2500,
      updatedAt: 6,
      fileHandle: file.handle,
      chunks: [piece(1000, 500, 4)],
    })
    const other = /** @type {GetResult} */ (
      resultOf(await h.replyTo(h.send({ type: 'get', id: 'B' })))
    )
    assert.equal('directoryHandle' in other.task, false)
    assert.equal('partsName' in other.task, false)
    assert.deepEqual(
      pick(other.task, ['writeMode', 'directLayout', 'loaded', 'savedSize']),
      {
        writeMode: 'buffered',
        directLayout: null,
        loaded: 500,
        savedSize: 500,
      },
    )
    assert.deepEqual(other.chunks, [{ start: 1000, end: 1499, updatedAt: 4 }])
  })

  /**
   * 跑出「写入失败」的现场（TC-117、TC-125、TC-129 共用）。服务器截短到 600：窗口 0、窗口 2 和窗口 1 靠前的
   * 一段已提交，窗口 1 里的 [1600,1799] 写进了流还没提交，同批还有一个请求停在在途；接着 [1800,1999] 的
   * `write()` 失败（磁盘满）。
   *
   * @param {Harness} h
   * @returns {Promise<{ rig: ChunkedRig, server: ReturnType<typeof createFakeServer>, content: Uint8Array, done: WorkerEventMessage, last: TaskInfo | undefined, stamps: RunStamps }>}
   */
  async function runWriteFailure(h) {
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    /** @type {FakeServerOptions} */
    const options = { maxRange: 600 }
    const server = createFakeServer(content, options)
    h.mount('a', server.fetch)
    const stamps = stampRun(h, 'A')
    /** @type {TaskInfo | undefined} */
    let last
    let armed = false
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        last = message.task
      }
      if (
        armed ||
        message.type !== 'progress' ||
        message.id !== 'A' ||
        message.task?.mergedSize !== 600
      ) {
        return
      }
      // 批末 checkpoint 把 [0,599]、[1000,1599] 也提交了：接着让 part-1 里位置 800 起的 write() 失败，
      // 并让下一批里起点 600 的请求停在在途
      armed = true
      const part1 = /** @type {FakeFile} */ (rig.parts?.file('part-1'))
      part1.failWhen = (method, args) =>
        method === 'write' && /** @type {any} */ (args[0]).position >= 800
          ? new Error('disk full')
          : undefined
      options.stallStarts = [600]
    })

    await h.start(rig.task({ fileSize: 2500 }))
    const done = await h.terminal('A')
    assert.equal(armed, true, 'the run was expected to commit before failing')
    return { rig, server, content, done, last, stamps }
  }

  // TC-117、TC-129
  it('a failed write aborts the rest of the batch and ends the run as paused(ERR_WRITE_FAILED); committed ranges are not downloaded again', async () => {
    const h = createHarness()
    const { rig, server, content, done, stamps } = await runWriteFailure(h)

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_WRITE_FAILED')
    // 同批其余请求被中止：第二批里停在在途的那个。而且是当场中止（归入 aborting），不是等它空闲超时
    const inFlight = server.requests.find((request) => request.start === 600)
    assert.equal(inFlight?.signal.aborted, true)
    assert.ok(
      stamps.endedAt - (inFlight?.at ?? 0) < (OPTIONS.idleTimeoutMs ?? 0),
      `the batch was expected to end right away, not after the idle timeout (issued at ${inFlight?.at}, ended at ${stamps.endedAt})`,
    )
    assert.deepEqual(h.memory.task('A')?.written, [
      { start: 0, end: 599 },
      { start: 1000, end: 1599 },
      { start: 2000, end: 2499 },
    ])
    // 出错的流被中止并等到结束
    assert.equal(rig.directory.openStreams(), 0)

    // 同一个 Worker 里立刻续传：分块文件打得开（没有流留着，I8），只请求没提交的范围，作废的 [1600,1799] 在其中
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 2500 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [600, 999],
      [1600, 1999],
    ])
    sameBytes(rig.target.content, content)
  })

  // 方案 3.8「批后的分叉」：直接写盘没有东西可腾，outcome.aborting 直接抛出
  it('a storage failure on the probing chunk ends the run as paused(ERR_STORAGE) without ever flushing the target', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    h.serve('a', content)
    // 大小未知：第 1 次 apply 是 prepare 写记录，第 2 次是探测那一片确定大小的落库。写入端还没见过分片
    h.memory.failApplies.add(h.memory.applies.length + 2)

    await h.start(rig.task())
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 落库失败时内存不动：大小仍未知
    assert.equal(done.task?.fileSize, null)
    // 不走缓冲写盘的批末合并：目标文件一下都没碰（那会把它整体替换成空文件），分块文件也没建
    assert.deepEqual(rig.target.log(), [])
    assert.deepEqual([...(rig.parts?.files.keys() ?? [])], [])
    assert.equal(rig.directory.openStreams(), 0)

    // 续传照常完成
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b' }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2499],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-125
  it('after a failed write the paused event and the pause reply leave the lost segment out, below the last progress', async () => {
    const h = createHarness()
    const { rig, content, done, last } = await runWriteFailure(h)

    // 失败前最后一次 progress：[1600,1799] 已经算进 loaded
    assert.deepEqual(sizesOf(last), {
      mergedSize: 600,
      bufferedSize: 1300,
      loaded: 1900,
      savedSize: 1700,
    })
    // 事件里的快照不含丢失的段：loaded 回到 1700，小于最后一次 progress
    assert.deepEqual(sizesOf(done.task), {
      mergedSize: 600,
      bufferedSize: 1100,
      loaded: 1700,
      savedSize: 1700,
    })
    assert.ok((done.task?.loaded ?? 0) < (last?.loaded ?? 0))
    // pause() 的应答里是同一份快照
    const reply = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    assert.deepEqual(sizesOf(reply.task), sizesOf(done.task))

    // 续传：丢失的那一段被重新请求，内容逐字节正确
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 2500 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [600, 999],
      [1600, 1999],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-118
  it('a commit that cannot be stored ends the run as paused(ERR_STORAGE); what the final commit makes up is not downloaded again', async () => {
    // ① 结束时的补落库成功 ② 补落库也失败
    for (const madeUp of [true, false]) {
      const h = createHarness()
      const rig = createChunkedRig(h)
      const content = contentOf(2000)
      h.serve('a', content)
      // 第 1 次 apply 是 prepare 写记录，第 2 次是窗口 0 写满之后的提交
      h.memory.failApplies.add(h.memory.applies.length + 2)
      if (!madeUp) h.memory.failApplies.add(h.memory.applies.length + 3)

      await h.start(rig.task({ fileSize: 2000 }), { ...OPTIONS, parallel: 1 })
      const done = await h.terminal('A')

      assert.deepEqual(
        [done.type, done.reason],
        ['paused', 'error'],
        `madeUp ${madeUp}`,
      )
      assert.equal(done.error?.code, 'ERR_STORAGE')
      assert.deepEqual(
        sizesOf(done.task),
        madeUp
          ? { mergedSize: 1000, bufferedSize: 0, loaded: 1000, savedSize: 1000 }
          : { mergedSize: 0, bufferedSize: 1000, loaded: 1000, savedSize: 0 },
        `madeUp ${madeUp}`,
      )
      assert.equal(rig.directory.openStreams(), 0)

      // 续传：补上了就只请求缺的，没补上的重下；内容都正确
      const resumed = h.serve('b', content)
      await h.start(rig.task({ url: 'b', fileSize: 2000 }), {
        ...OPTIONS,
        parallel: 1,
      })
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
        `madeUp ${madeUp}`,
      )
      assert.deepEqual(
        starts(resumed.requests),
        madeUp
          ? [[1000, 1999]]
          : [
              [0, 999],
              [1000, 1999],
            ],
        `madeUp ${madeUp}`,
      )
      sameBytes(rig.target.content, content)
    }
  })

  // TC-119
  it('a range that keeps failing at the front does not let the uncommitted bytes grow past one window, and the budget ends the run as paused(ERR_CHUNK_FAILED)', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    // 服务器截短到 500，起点 0 的请求始终回 500
    const server = h.serve('a', contentOf(3000), {
      failStarts: [0],
      maxRange: 500,
    })
    /** @type {TaskInfo[]} */
    const seen = []
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        seen.push(message.task)
      }
    })

    await h.start(rig.task({ fileSize: 3000 }), BUDGET)
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_CHUNK_FAILED',
      httpStatus: 500,
    })
    // 全程没有进入缺口优先：批的大小照常。按发出时刻数不同的起点（区间内的重试与下一批的第一个请求
    // 可能落在同一个假时刻上，不另算）
    const startsAt = (/** @type {number} */ start) => {
      const at = server.requests.find((request) => request.start === start)?.at
      return new Set(
        server.requests
          .filter((request) => request.at === at)
          .map((request) => request.start),
      ).size
    }
    assert.deepEqual([startsAt(1000), startsAt(500), startsAt(2500)], [3, 3, 2])
    // 未提交的字节始终不到一个窗口
    for (const info of [...seen, /** @type {TaskInfo} */ (done.task)]) {
      assert.ok(info.loaded - info.savedSize <= 1000)
      assert.ok(info.savedSize <= info.loaded)
    }
    // 靠后的范围都已提交、保留在 savedSize 里；起点 0 的那一片一次都没成功。运行结束时的提交把窗口 0 里
    // 唯一到了的 [500,999] 也提交了，所以 savedSize 追上了 loaded，而连续前缀仍是 0
    assert.deepEqual(sizesOf(done.task), {
      mergedSize: 0,
      bufferedSize: 2500,
      loaded: 2500,
      savedSize: 2500,
    })
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 500, end: 2999 }])
    assert.equal(rig.directory.openStreams(), 0)
  })

  // TC-120
  it('a range that straddles a window boundary is cut at the boundary and the file still comes out byte for byte', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    // 服务器截短到 700：之后按 700 规划，请求 [700,1399] 跨过窗口边界 1000
    const server = h.serve('a', content, { maxRange: 700 })
    const partsFiles = watchParts(h, rig)
    /** @type {{ info: TaskInfo, stored: TaskRecord | undefined }[]} */
    const seen = []
    h.watch((message) => {
      if (message.type === 'progress' && message.id === 'A' && message.task) {
        seen.push({ info: message.task, stored: h.memory.task('A') })
      }
    })

    await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 1 })
    assert.equal((await h.terminal('A')).type, 'completed')

    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [700, 1399],
      [1400, 2099],
      [2100, 2499],
    ])
    sameBytes(rig.target.content, content)
    // 跨窗口的片在边界上切开：part-1 先收到 [1000,1399]（位置 0），再收到 [1400,1999]（位置 400）
    const writes = (/** @type {string} */ name) =>
      (partsFiles.get(name)?.calls ?? [])
        .filter((call) => call.method === 'write')
        .map((call) => {
          const params = /** @type {any} */ (call.args[0])
          return [params.position, params.data.size]
        })
    assert.deepEqual(writes('part-0'), [
      [0, 700],
      [700, 300],
    ])
    assert.deepEqual(writes('part-1'), [
      [0, 400],
      [400, 600],
    ])
    assert.deepEqual(writes('part-2'), [
      [0, 100],
      [100, 400],
    ])
    // 每个快照：loaded 是已接收的字节，savedSize 是已提交的；[0,699] 收到时窗口 0 没写满，不提交，
    // updatedAt 也就不刷新（取记录上的值）
    assert.deepEqual(
      seen.map(({ info }) => sizesOf(info)),
      [
        { mergedSize: 0, bufferedSize: 0, loaded: 0, savedSize: 0 },
        { mergedSize: 0, bufferedSize: 700, loaded: 700, savedSize: 0 },
        { mergedSize: 1000, bufferedSize: 400, loaded: 1400, savedSize: 1000 },
        { mergedSize: 2000, bufferedSize: 100, loaded: 2100, savedSize: 2000 },
        { mergedSize: 2500, bufferedSize: 0, loaded: 2500, savedSize: 2500 },
      ],
    )
    assert.equal(seen[1].info.updatedAt, seen[0].info.updatedAt)
    for (const { info, stored } of seen) {
      assert.equal(info.mergedSize, prefixLength(stored?.written ?? []))
      assert.equal(info.savedSize, coveredSize(stored?.written ?? []))
      assert.equal(info.updatedAt, stored?.updatedAt)
    }
  })

  // TC-121
  it('a 0-byte file: completed, an empty target, no parts directory left, no request', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const server = h.serve('a', contentOf(0))

    await h.start(rig.task({ fileSize: 0 }))
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(server.requests.length, 0)
    assert.equal(rig.target.exists, true)
    assert.equal(rig.target.size, 0)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(done.task?.assembled, true)
  })

  // TC-122
  it('overwriting an existing file: a cancel before the assembly leaves the original bytes alone', async () => {
    const h = createHarness()
    const old = new Uint8Array(2500).fill(0x5a)
    const rig = createChunkedRig(h, { content: old })
    // 窗口 0、窗口 1 已提交，窗口 2 的请求停在在途
    const server = h.serve('a', contentOf(2500), { stallStarts: [2000] })
    await h.start(rig.task({ fileSize: 2500, owned: false }))
    await h.until(() => server.requests.length === 3)

    // 管理器按记录的 owned（拼接完成之前是假）发 removeFile: false；这里不传，效果相同
    const reply = await h.replyTo(h.send({ type: 'cancel', id: 'A' }))

    assert.deepEqual(reply.result, { fileRemoved: false, partsRemoved: true })
    // 原文件内容逐字节不变
    sameBytes(rig.target.content, old)
    assert.deepEqual(rig.target.log(), [])
    assert.equal(await h.store.getTask('A'), undefined)
    assert.equal(rig.directory.dir(partsName('A')), undefined)
  })

  // TC-123
  it('cancel or pause arriving during the assembly', async () => {
    // ① cancel：拼接流 abort()，按删除规则处理 ② pause：目标文件没被碰，续传时直接重新拼接
    for (const command of ['cancel', 'pause']) {
      const h = createHarness()
      const rig = createChunkedRig(h)
      const content = contentOf(2500)
      h.serve('a', content)
      // 范围齐了，拼接停在 createWritable 上（流还没有 close()）
      const hold = rig.target.hold('createWritable')
      let atAssembly = false
      hold.entered.then(() => {
        atAssembly = true
      })
      await h.start(rig.task({ fileSize: 2500 }))
      await h.until(() => atAssembly)

      const requestId = h.send(
        command === 'cancel'
          ? { type: 'cancel', id: 'A', removeFile: true }
          : { type: 'pause', id: 'A' },
      )
      hold.release()
      const ended = await h.terminal('A')
      const reply = resultOf(await h.replyTo(requestId))

      // 拼接流被中止，没有写入、没有 close
      assert.ok(rig.target.log().includes('abort'), command)
      assert.equal(rig.target.log().includes('close'), false, command)
      assert.equal(rig.target.log().includes('write'), false, command)
      assert.equal(rig.directory.openStreams(), 0, command)

      if (command === 'cancel') {
        assert.equal(ended.type, 'cancelled')
        assert.deepEqual(reply, { fileRemoved: true, partsRemoved: true })
        assert.equal(rig.target.exists, false)
        assert.equal(await h.store.getTask('A'), undefined)
        assert.equal(rig.directory.dir(partsName('A')), undefined)
      } else {
        assert.deepEqual([ended.type, ended.reason], ['paused', 'user'])
        assert.deepEqual(sizesOf(ended.task), {
          mergedSize: 2500,
          bufferedSize: 0,
          loaded: 2500,
          savedSize: 2500,
        })
        assert.deepEqual(reply.task, ended.task)
        // 目标文件没被碰，分块完好
        assert.equal(rig.target.size, 0)
        assert.deepEqual([...(rig.parts?.files.keys() ?? [])].sort(), [
          'part-0',
          'part-1',
          'part-2',
        ])
        assert.ok(await h.store.getTask('A'))

        // 续传：不发任何请求，直接重新拼接
        const resumed = h.serve('b', content)
        await h.start(rig.task({ url: 'b', fileSize: 2500 }))
        assert.equal(
          (await h.until(() => terminalsOf(h, 'A')[1])).type,
          'completed',
        )
        assert.equal(resumed.requests.length, 0)
        sameBytes(rig.target.content, content)
      }
    }
  })

  // TC-124
  it('a target file deleted from outside before the assembly is recreated by it', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2500)
    const server = h.serve('a', content)
    const partsFiles = watchParts(h, rig)
    // 三片都提交之后收尾校验会读 part-0 的大小：挂住它，那时删掉目标文件（占位文件）
    let progress = 0
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    h.watch((message) => {
      if (message.type !== 'progress' || message.id !== 'A') return
      if (++progress === 4 && !gate) {
        gate = /** @type {FakeFile} */ (partsFiles.get('part-0')).hold(
          'getFile',
        )
      }
    })

    await h.start(rig.task({ fileSize: 2500 }))
    await h.until(() => gate !== null)
    const door = held(gate)
    let entered = false
    door.entered.then(() => {
      entered = true
    })
    await h.until(() => entered)
    assert.equal(rig.parts?.file('part-0')?.size, 1000)
    rig.target.exists = false
    door.release()
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(server.requests.length, 3)
    // 拼接用的 createWritable() 把它重新建了出来
    assert.equal(rig.target.exists, true)
    sameBytes(rig.target.content, content)
  })

  // TC-126
  it('a write failure and the watchdog stall in the same batch: the paused event carries the write error, not ERR_CHUNK_FAILED', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    // 同批另两个请求停在在途
    const server = h.serve('a', contentOf(2500), { stallStarts: [1000, 2000] })
    // 初始进度之后挂住提交的那次落库：窗口 0 的流已经 close()，落库停在门口
    let release = () => {}
    let armed = false
    h.watch((message) => {
      if (armed || message.type !== 'progress' || message.id !== 'A') return
      armed = true
      release = h.holdStore(
        'apply',
        (/** @type {import('../src/types.js').StoreChanges} */ changes) =>
          Boolean(changes.putTask && changes.putTask.fileSize === 2500),
      )
    })

    await h.start(rig.task({ fileSize: 2500 }), BUDGET)
    // 停滞预算用尽：看门狗以 stall 中止这次运行，同批在途的请求随之结束；第一片的入账还停在落库上
    await h.until(
      () => server.requests.length === 3 && server.requests[1].signal.aborted,
    )
    assert.deepEqual(
      h.events('A', 'progress').map((event) => event.task?.mergedSize),
      [0],
    )
    // 放行，而这次落库失败
    h.memory.failApplies.add(h.memory.applies.length + 1)
    release()
    const done = await h.terminal('A')

    // 写入端的错误排在看门狗之前：不被 lastError ?? ERR_CHUNK_FAILED 盖掉
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 那一段 close() 成功了、在磁盘上；这次落库失败之后，结束时的补落库把它补进了 written
    assert.deepEqual(sizesOf(done.task), {
      mergedSize: 1000,
      bufferedSize: 0,
      loaded: 1000,
      savedSize: 1000,
    })
    assert.equal(rig.directory.openStreams(), 0)
  })

  // TC-127
  it('a user pause and a write failure in the same batch: the run ends as paused carrying the write error', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(3000)
    h.serve('a', content)
    // 第三片写进 part-2 时挂住 write()
    const part2 = createFakeFile({ name: 'part-2' })
    rig.directory.addDirectory(partsName('A')).onCreate = (name) =>
      name === 'part-2' ? part2 : undefined
    const hold = part2.hold('write')
    let writing = false
    hold.entered.then(() => {
      writing = true
    })

    await h.start(rig.task({ fileSize: 3000 }))
    await h.until(() => writing)
    // 窗口 0、窗口 1 已提交；窗口 2 的那一片还卡在 write() 上，没有入账
    assert.deepEqual(sizesOf(h.events('A', 'progress').at(-1)?.task), {
      mergedSize: 2000,
      bufferedSize: 0,
      loaded: 2000,
      savedSize: 2000,
    })

    // 暂停到达（同一批还没结束）；放行之后这一次提交的 close() 失败
    const requestId = h.send({ type: 'pause', id: 'A' })
    part2.fail.close = new Error('close failed')
    hold.release()
    const ended = await h.terminal('A')
    const reply = resultOf(await h.replyTo(requestId))

    // 用户原因的 paused 改成带错误的 paused
    assert.deepEqual([ended.type, ended.reason], ['paused', 'error'])
    assert.equal(ended.error?.code, 'ERR_WRITE_FAILED')
    // 已提交的范围保留；作废的 [2000,2999] 不在快照里
    assert.deepEqual(sizesOf(ended.task), {
      mergedSize: 2000,
      bufferedSize: 0,
      loaded: 2000,
      savedSize: 2000,
    })
    assert.deepEqual(reply.task, ended.task)
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 0, end: 1999 }])
    assert.equal(rig.directory.openStreams(), 0)

    // 续传：只重下作废的那一片
    delete part2.fail.close
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 3000 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [[2000, 2999]])
    sameBytes(rig.target.content, content)
  })

  // TC-128
  it('a commit failing on the way out cleans up: no stream stays open and the paused event carries the error', async () => {
    // ① close() 失败 ② close() 成功而落库失败
    for (const where of ['close', 'store']) {
      const h = createHarness()
      const rig = createChunkedRig(h)
      const content = contentOf(2500)
      // 窗口 0 已提交，窗口 1 里的 [1000,1199] 还在打开的流里，起点 1200 的请求停在在途
      const server = h.serve('a', content, {
        maxRange: 600,
        stallStarts: [1200],
      })
      await h.start(rig.task({ fileSize: 2500 }), { ...OPTIONS, parallel: 1 })
      await h.until(() => server.requests.length === 3)
      const part1 = /** @type {FakeFile} */ (rig.parts?.file('part-1'))
      if (where === 'close') {
        part1.fail.close = new Error('close failed')
      } else {
        // 第 1 次 apply 是 prepare，第 2 次是窗口 0 的提交，第 3 次是结束时的提交
        h.memory.failApplies.add(h.memory.applies.length + 1)
      }

      const requestId = h.send({ type: 'pause', id: 'A' })
      const ended = await h.terminal('A')
      const reply = resultOf(await h.replyTo(requestId))

      assert.deepEqual([ended.type, ended.reason], ['paused', 'error'], where)
      assert.equal(
        ended.error?.code,
        where === 'close' ? 'ERR_WRITE_FAILED' : 'ERR_STORAGE',
        where,
      )
      // 没有留下打开的流；已提交的范围不变
      assert.equal(rig.directory.openStreams(), 0, where)
      assert.deepEqual(
        h.memory.task('A')?.written,
        [{ start: 0, end: 999 }],
        where,
      )
      // close() 失败：那一段作废；落库失败：那一段还算已接收、但没保存
      assert.deepEqual(
        sizesOf(ended.task),
        where === 'close'
          ? { mergedSize: 1000, bufferedSize: 0, loaded: 1000, savedSize: 1000 }
          : {
              mergedSize: 1000,
              bufferedSize: 200,
              loaded: 1200,
              savedSize: 1000,
            },
        where,
      )
      assert.deepEqual(reply.task, ended.task, where)

      // 续传照常能进行
      delete part1.fail.close
      const resumed = h.serve('b', content)
      await h.start(rig.task({ url: 'b', fileSize: 2500 }), {
        ...OPTIONS,
        parallel: 1,
      })
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
        where,
      )
      assert.deepEqual(
        starts(resumed.requests),
        [
          [1000, 1999],
          [2000, 2499],
        ],
        where,
      )
      sameBytes(rig.target.content, content)
    }
  })

  // TC-130
  it('a range found missing by the verification in finalize is requested again, and the run still completes in one go', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    const content = contentOf(2000)
    await seedChunked(h, rig, {
      fileSize: 2000,
      mergedSize: 2000,
      written: ALL.slice(0, 2).map((range) => ({ ...range })),
    })
    const part0 = rig.part(0, 1000)
    const part1 = rig.part(1, 1000)
    const server = h.serve('a', content)
    // 初始进度发出时 open() 已经过去：挂住收尾校验读 part-0 的大小，那时把 part-1 截短
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    h.watch((message) => {
      if (!gate && message.type === 'progress' && message.id === 'A') {
        gate = part0.hold('getFile')
      }
    })

    await h.start(rig.task({ fileSize: 2000 }))
    await h.until(() => gate !== null)
    const door = held(gate)
    let entered = false
    door.entered.then(() => {
      entered = true
    })
    await h.until(() => entered)
    part1.content = part1.content.subarray(0, 300)
    door.release()
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 丢掉的范围被重新请求（received 已同步，不空转），一次运行内完成
    assert.deepEqual(starts(server.requests), [[1000, 1999]])
    sameBytes(rig.target.content, content)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
  })

  // TC-134、变异三必做：persistChunk() 的重叠校验对直接写盘生效
  it('the overlap check of persistChunk() also guards a direct record', async () => {
    const h = createHarness()
    const rig = createChunkedRig(h)
    h.serve('a', contentOf(400))
    const { record } = await prepare(h.store, rig.task({ fileSize: 400 }), {
      defaults: OPTIONS,
      now: h.clock.now,
    })
    record.written = [
      { start: 0, end: 199 },
      { start: 300, end: 399 },
    ]
    record.mergedSize = 200
    await h.store.apply({ putTask: { ...record } })
    record.received = record.written.map((range) => ({ ...range }))
    // 只记调用的桩：这里测的是 persistChunk() 的校验，片在这一步就被拦下、到不了写入端
    /** @type {[number, number][]} */
    const accepted = []
    const sink = /** @type {import('../src/types.js').Sink} */ (
      /** @type {unknown} */ ({
        open: async () => 0,
        beforeBatch: async () => false,
        accept: (/** @type {Chunk} */ piece) => {
          accepted.push([piece.start, piece.end])
          return Promise.resolve()
        },
        afterBatch: async () => ({
          committed: 0,
          reset: false,
          progress: false,
          done: false,
          drain: false,
        }),
        finalize: async () => ({
          committed: 0,
          progress: false,
          outcome: 'done',
        }),
        settle: async () => null,
        reset: async () => {},
        failure: null,
      })
    )
    const persisted = () =>
      pick(h.memory.task('A') ?? {}, [
        'fileSize',
        'mergedSize',
        'written',
        'updatedAt',
      ])
    const before = persisted()
    const expected = [
      { start: 0, end: 199 },
      { start: 300, end: 399 },
    ]

    // 伸进右边那一段的、整个落在它里面的：都先过 withinBounds()（start 不小于 mergedSize），再被间隙判断拦下
    for (const [start, end] of [
      [250, 349],
      [350, 399],
    ]) {
      await assert.rejects(
        acceptChunk(
          h.store,
          record,
          chunk(start, end - start + 1, 400),
          h.clock.now,
          sink,
        ),
        (/** @type {DownloadError} */ error) =>
          error.code === 'ERR_BAD_RESPONSE' &&
          /overlaps a chunk that is already buffered/.test(error.message),
      )
      assert.deepEqual(record.received, expected)
      assert.deepEqual(persisted(), before)
    }
    assert.deepEqual(accepted, [])

    // 对照：正好是空隙的那一片被接受，写入端的 accept 恰好被调到一次
    await acceptChunk(h.store, record, chunk(200, 100, 400), h.clock.now, sink)
    assert.deepEqual(accepted, [[200, 299]])
  })
})

describe('createCore · single-file direct writing', () => {
  /** @typedef {ReturnType<typeof createFakeFile>} FakeFile */

  /** 提交间隔 1000 字节：批末未提交达到一片就提交 */
  const SINGLE = { ...OPTIONS, commitIntervalBytes: 1000 }
  /** 提交间隔大到批末从不提交：只有暂停、出错暂停、收尾时提交 */
  const LUMPY = { ...OPTIONS, commitIntervalBytes: 1 << 30 }
  /** 提交间隔 1000 字节、停滞预算 10 秒 */
  const TIGHT = { ...SINGLE, maxStallMs: 10 * SECOND }

  /** 本组用例建出来的目标文件：每条用例结束时核对没有留下打开的流（I8） */
  const targets = /** @type {FakeFile[]} */ ([])
  afterEach(() => {
    const opened = targets.reduce((sum, file) => sum + file.openStreams, 0)
    targets.length = 0
    assert.equal(opened, 0, 'a stream was left open when the test ended')
  })

  /**
   * 一套单文件直写的现场。
   *
   * @typedef {object} SingleRig
   * @property {FakeFile} target 目标文件：另存为模式下选择器给的空文件，或使用方给的旧文件
   * @property {(fields?: Record<string, unknown>) => StartTask} task 造一条单文件直写的 `start` 任务
   */

  /**
   * @param {Harness} h
   * @param {{ id?: string, content?: Uint8Array, exists?: boolean }} [options] `content` 是目标文件已有的内容，
   *   `exists` 为假表示文件还不存在
   * @returns {SingleRig}
   */
  function createSingleRig(h, { id = 'A', content, exists } = {}) {
    const target = createFakeFile({
      name: `${id}.bin`,
      content,
      exists,
      log: h.timeline,
    })
    targets.push(target)
    return {
      target,
      task: (fields = {}) =>
        /** @type {StartTask} */ (
          /** @type {unknown} */ ({
            id,
            url: 'a',
            fileName: `${id}.bin`,
            fileHandle: target.handle,
            owned: true,
            writeMode: 'direct',
            directLayout: 'single-file',
            ...fields,
          })
        ),
    }
  }

  /**
   * 往库里直接放一条单文件直写的记录，相当于上一次运行留下的现场。
   *
   * @param {Harness} h
   * @param {SingleRig} rig
   * @param {Partial<TaskRecord>} [fields]
   */
  async function seedSingle(h, rig, fields = {}) {
    await h.store.apply({
      putTask: {
        ...newRecord(fields.id ?? 'A'),
        fileHandle: rig.target.handle,
        owned: true,
        writeMode: 'direct',
        directLayout: 'single-file',
        written: [],
        ...fields,
      },
    })
  }

  /** 目标文件上 `createWritable()` 的每次调用的参数 */
  const opensOf = (/** @type {FakeFile} */ file) =>
    file.calls
      .filter((call) => call.method === 'createWritable')
      .map((call) => call.args)

  /** 目标文件上每次 `write()` 的位置，按先后 */
  const writePositions = (/** @type {FakeFile} */ file) =>
    file.calls
      .filter((call) => call.method === 'write')
      .map((call) => /** @type {any} */ (call.args[0]).position)

  /** 这次运行到此刻为止的全部进度快照 */
  const snapshotsOf = (/** @type {Harness} */ h, /** @type {string} */ id) =>
    h
      .events(id, 'progress')
      .map((event) => progressSizes(/** @type {TaskInfo} */ (event.task)))

  // TC-136
  it('runs a task to completion: the target comes out byte for byte, no chunk is ever stored, and the record is gone', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    const server = h.serve('a', content)

    const reply = resultOf(await h.start(rig.task({ fileSize: 2500 }), SINGLE))
    assert.deepEqual(
      pick(reply.task, ['writeMode', 'directLayout', 'savedSize', 'assembled']),
      {
        writeMode: 'direct',
        directLayout: 'single-file',
        savedSize: 0,
        assembled: false,
      },
    )
    assert.equal(reply.resumed, false)
    await h.until(() => server.requests.length === 3)
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 单文件直写全程不往 chunks 表写分片
    assert.deepEqual(h.memory.chunkStarts('A'), [])
    assert.equal(h.memory.putChunksBytes, 0)
    sameBytes(rig.target.content, content)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(
      pick(done.task, [
        'mergedSize',
        'bufferedSize',
        'loaded',
        'savedSize',
        'assembled',
      ]),
      {
        mergedSize: 2500,
        bufferedSize: 0,
        loaded: 2500,
        savedSize: 2500,
        assembled: false,
      },
    )
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
    // 一批就把三片都收齐：自始至终一个流，收尾时提交一次
    assert.equal(opensOf(rig.target).length, 1)
    assert.equal(
      rig.target.log().filter((entry) => entry === 'close').length,
      1,
    )
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-137
  it('pieces arriving out of order are written at their own positions, and the file still comes out byte for byte', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    // 起点 0 的请求停在响应体上：靠后的两片先到
    /** @type {FakeServerOptions} */
    const options = { stallStarts: [0] }
    const server = createFakeServer(content, options)
    h.mount('a', server.fetch)

    await h.start(rig.task({ fileSize: 2500 }), SINGLE)
    // 三次进度：初始一次，靠后的两片各一次。此刻 [0,1000) 还没到，它也没被提交
    await h.until(() => h.events('A', 'progress').length === 3)
    assert.deepEqual(snapshotsOf(h, 'A'), [
      { mergedSize: 0, bufferedSize: 0, loaded: 0, savedSize: 0 },
      { mergedSize: 0, bufferedSize: 1000, loaded: 1000, savedSize: 0 },
      { mergedSize: 0, bufferedSize: 1500, loaded: 1500, savedSize: 0 },
    ])
    assert.deepEqual(writePositions(rig.target), [1000, 2000])

    // 放行起点 0 的请求：空闲超时之后重试成功
    options.stallStarts = []
    const done = await h.terminal('A')
    assert.equal(done.type, 'completed')
    assert.deepEqual(writePositions(rig.target), [1000, 2000, 0])
    sameBytes(rig.target.content, content)
    // 每一份快照：bufferedSize 是 loaded 减 mergedSize，已提交的不多于已接收的
    for (const sizes of snapshotsOf(h, 'A')) {
      assert.equal(sizes.bufferedSize, sizes.loaded - sizes.mergedSize)
      assert.ok(sizes.savedSize <= sizes.loaded)
    }
    // 最后一次进度是批末的提交：都提交了
    assert.deepEqual(snapshotsOf(h, 'A').at(-1), {
      mergedSize: 2500,
      bufferedSize: 0,
      loaded: 2500,
      savedSize: 2500,
    })
  })

  // TC-138、TC-139
  it('commits at the end of a batch once the uncommitted bytes reach the interval, closing the stream before the record is stored; it reopens only right before a batch', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    // 服务器截短到 600、并发 1：一片一批，提交间隔 1000 字节
    const server = h.serve('a', content, { maxRange: 600 })
    // 请求也记进时间线，和文件系统调用、落库排在一起
    h.mount('a', (input, init) => {
      h.timeline.push('fetch')
      return server.fetch(input, init)
    })

    await h.start(rig.task({ fileSize: 2500 }), { ...SINGLE, parallel: 1 })
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 第一个请求按分片大小发出，服务器只给 600；之后按截短的长度规划
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [600, 1199],
      [1200, 1799],
      [1800, 2399],
      [2400, 2499],
    ])
    const watched = new Set([
      'fetch',
      'store:apply',
      'fs:createWritable',
      'fs:write',
      'fs:close',
    ])
    assert.deepEqual(
      h.timeline.filter((entry) => watched.has(entry)),
      [
        // prepare 写记录
        'store:apply',
        // 第 1 批：600 字节，不到间隔，不提交
        'fs:createWritable',
        'fetch',
        'fs:write',
        // 第 2 批：未提交 1200 字节，提交——close() 先于记录落库
        'fetch',
        'fs:write',
        'fs:close',
        'store:apply',
        // 第 3 批：重开只发生在开批之前；600 字节，不提交
        'fs:createWritable',
        'fetch',
        'fs:write',
        // 第 4 批：提交
        'fetch',
        'fs:write',
        'fs:close',
        'store:apply',
        // 第 5 批
        'fs:createWritable',
        'fetch',
        'fs:write',
        // 收尾：提交最后 100 字节
        'fs:close',
        'store:apply',
        // 删记录
        'store:apply',
      ],
    )
    assert.equal(opensOf(rig.target).length, 3)
    assert.equal(
      rig.target.log().filter((entry) => entry === 'close').length,
      3,
    )
    sameBytes(rig.target.content, content)
  })

  // TC-140、T8 点名的变异必做：重开成功刷新 lastProgressAt，重开耗掉的时间不算停滞
  it('a reopen that takes longer than the stall budget is not mistaken for a stall: no paused, and the next batch goes out as usual', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    const server = createFakeServer(content, { maxRange: 600 })
    // 重开之后那一批的请求 5 秒才应答（一个字节都还没到），比看门狗的第一次检查晚
    const delayed = /** @type {FetchLike} */ (
      (input, init) => {
        const range = new Headers(init?.headers).get('range') ?? ''
        const answering = () => server.fetch(input, init)
        return range.startsWith('bytes=1200-')
          ? new Promise((resolve) => {
              h.clock.setTimer(() => resolve(answering()), 5 * SECOND)
            })
          : answering()
      }
    )
    h.mount('a', delayed)
    // 第 2 批末提交之后的重开（第 3 批开批之前）挂住
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    let armed = false
    h.watch((message) => {
      if (
        armed ||
        message.type !== 'progress' ||
        message.id !== 'A' ||
        message.task?.mergedSize !== 1200
      ) {
        return
      }
      armed = true
      gate = rig.target.hold('createWritable')
    })

    await h.start(rig.task({ fileSize: 2500 }), {
      ...SINGLE,
      parallel: 1,
      maxStallMs: 10 * SECOND,
    })
    await h.until(() => gate !== null)
    const door = heldGate(gate)
    let entered = false
    door.entered.then(() => {
      entered = true
    })
    await h.until(() => entered)
    assert.equal(armed, true)
    // 重开耗时 60 秒，远超 10 秒的停滞预算：这期间没有 paused
    await h.clock.advance(60 * SECOND)
    assert.deepEqual(terminalsOf(h, 'A'), [])
    door.release()

    const done = await h.terminal('A')
    assert.equal(done.type, 'completed')
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [600, 1199],
      [1200, 1799],
      [1800, 2399],
      [2400, 2499],
    ])
    sameBytes(rig.target.content, content)
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-141
  it('the budget is not refreshed before the reopen succeeds: the check before a batch still ends a run whose budget is spent', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    // 第 3 批的请求停在响应体上：空闲超时 9 秒（短于 10 秒的预算）后这一批以失败结束，
    // 退避 1 秒之后预算恰好用尽——开批前的检查落在下一次重开之前
    const server = h.serve('a', content, { maxRange: 600, stallStarts: [1200] })
    const stamps = stampRun(h, 'A')

    await h.start(rig.task({ fileSize: 2500 }), {
      ...SINGLE,
      parallel: 1,
      maxRetries: 0,
      idleTimeoutMs: 9 * SECOND,
      maxStallMs: 10 * SECOND,
    })
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_CHUNK_FAILED')
    assert.equal(stamps.endedAt, 10 * SECOND)
    // 第 2 批末提交了 [0,1200)；流一共开过两次（第 1 批之前、第 3 批之前），预算的检查把第 4 批的重开挡在了后面
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 0, end: 1199 }])
    assert.equal(opensOf(rig.target).length, 2)
    assert.equal(server.requests.length, 3)
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-142
  it('refuses a commitIntervalBytes that is not a positive integer: ERR_INVALID_TASK, before anything starts', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const server = h.serve('a', contentOf(2500))

    for (const [value, shown] of /** @type {[unknown, string][]} */ ([
      [0, '0'],
      [1.5, '1.5'],
      ['x', '"x"'],
      [-1, '-1'],
      [NaN, 'NaN'],
    ])) {
      const error = errorOf(
        await h.start(rig.task({ commitIntervalBytes: value })),
        'ERR_INVALID_TASK',
      )
      assert.equal(
        error.message,
        `commitIntervalBytes must be a positive integer, got ${shown}`,
      )
    }
    assert.deepEqual(server.requests, [])
    assert.deepEqual(rig.target.log(), [])
    assert.equal(await h.store.getTask('A'), undefined)

    // 正整数照常通过，续传时可以改
    const reply = resultOf(
      await h.start(rig.task({ fileSize: 2500, commitIntervalBytes: 2000 })),
    )
    assert.equal(reply.resumed, false)
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.equal(
      rig.target.log().filter((entry) => entry === 'close').length,
      1,
    )
  })

  // TC-143
  it('pause: the event and the reply carry savedSize === loaded, and resuming only asks for the ranges that are missing', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    // 服务器截短到 600：两批之后提交了 [0,1200)；起点 1200 的请求停在在途
    const server = h.serve('a', content, {
      maxRange: 600,
      stallStarts: [1200],
    })
    await h.start(rig.task({ fileSize: 2500 }), { ...SINGLE, parallel: 1 })
    await h.until(() => server.requests.length === 3)
    assert.deepEqual(snapshotsOf(h, 'A').at(-1), {
      mergedSize: 1200,
      bufferedSize: 0,
      loaded: 1200,
      savedSize: 1200,
    })

    const result = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    const ended = await h.terminal('A')

    assert.deepEqual([ended.type, ended.reason], ['paused', 'user'])
    assert.deepEqual(progressSizes(ended.task), {
      mergedSize: 1200,
      bufferedSize: 0,
      loaded: 1200,
      savedSize: 1200,
    })
    assert.deepEqual(result.task, ended.task)
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 0, end: 1199 }])
    // 提交之后重开的那个流没写过字：只中止，日志里没有第二个 close()
    const log = rig.target.log()
    assert.equal(log.filter((entry) => entry === 'close').length, 1)
    assert.equal(log.includes('abort'), true)
    assert.equal(rig.target.openStreams, 0)

    // 续传：已提交的不再请求
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 2500 }), {
      ...SINGLE,
      parallel: 1,
    })
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [1200, 1999],
      [2000, 2499],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-144
  it('a new run on a record that stopped halfway only downloads the ranges that were not committed, and keeps what the file already holds', async () => {
    const h = createHarness()
    // 刷新之前：上一次运行提交了 [0,1000) 与 [2000,2500)；中间那一段不在磁盘上
    const disk = contentOf(2500).slice()
    disk.fill(0, 1000, 2000)
    const rig = createSingleRig(h, { content: disk })
    await seedSingle(h, rig, {
      fileSize: 2500,
      mergedSize: 1000,
      written: [
        { start: 0, end: 999 },
        { start: 2000, end: 2499 },
      ],
    })
    const server = h.serve('a', contentOf(2500))

    const reply = resultOf(await h.start(rig.task({ fileSize: 2500 })))

    assert.equal(reply.resumed, true)
    assert.equal(reply.reset, false)
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual(starts(server.requests), [[1000, 1999]])
    sameBytes(rig.target.content, contentOf(2500))
    // 有已提交的范围：流带着 keepExistingData 打开，文件里已有的内容保留
    assert.deepEqual(opensOf(rig.target), [[{ keepExistingData: true }]])
  })

  // TC-145 ①
  it('a changed file size resets the record: written and mergedSize are cleared, and every byte is downloaded again into a stream that keeps nothing', async () => {
    const h = createHarness()
    const rig = createSingleRig(h, { content: contentOf(1000) })
    // 上一次运行按 3000 字节下载，提交了 [0,1000)
    await seedSingle(h, rig, {
      fileSize: 3000,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    const content = contentOf(5000)
    const server = h.serve('a', content)
    // 库里的记录在初始进度那一刻的样子（prepare 交给 store 的是之后被 run 就地修改的那个对象，所以读库里的副本）
    let afterReset = /** @type {TaskRecord | undefined} */ (undefined)
    h.watch((message) => {
      if (!afterReset && message.type === 'progress' && message.id === 'A') {
        afterReset = h.memory.task('A')
      }
    })

    const reply = resultOf(await h.start(rig.task({ fileSize: 5000 })))

    assert.equal(reply.reset, true)
    assert.deepEqual(
      pick(afterReset ?? {}, ['fileSize', 'written', 'mergedSize']),
      { fileSize: 5000, written: [], mergedSize: 0 },
    )
    assert.equal((await h.terminal('A')).type, 'completed')
    assert.deepEqual(starts(server.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
    ])
    sameBytes(rig.target.content, content)
    // 重置之后已提交范围为空：这次的流不带 keepExistingData，旧内容在提交时被整体替换
    assert.deepEqual(opensOf(rig.target)[0], [])
  })

  // TC-146
  it('cancel before the first commit leaves the file the user picked alone; after a commit it removes it; partsRemoved never appears', async () => {
    const old = new TextEncoder().encode('the file the user picked before')

    // ① 提交之前：三个请求都停在在途，流开了但没写过字
    const early = createHarness()
    const first = createSingleRig(early, { content: old })
    early.serve('a', contentOf(2500), { stallStarts: [0, 1000, 2000] })
    await early.start(first.task({ fileSize: 2500, owned: false }), SINGLE)
    await early.until(() => first.target.log().includes('createWritable'))
    const replyA = resultOf(
      await early.replyTo(early.send({ type: 'cancel', id: 'A' })),
    )
    const eventA = early.events('A', 'cancelled')[0]
    assert.deepEqual(replyA, { fileRemoved: false })
    assert.equal('partsRemoved' in replyA, false)
    assert.deepEqual(pick(eventA, ['fileRemoved']), { fileRemoved: false })
    assert.equal('partsRemoved' in /** @type {object} */ (eventA), false)
    sameBytes(first.target.content, old)
    assert.equal(first.target.exists, true)
    assert.equal(first.target.log().includes('close'), false)
    assert.equal(await early.store.getTask('A'), undefined)

    // ② 第一次提交之后：owned 为真，取消删掉它
    const late = createHarness()
    const second = createSingleRig(late, { content: old })
    late.serve('a', contentOf(2500), { maxRange: 600, stallStarts: [1200] })
    await late.start(second.task({ fileSize: 2500, owned: false }), {
      ...SINGLE,
      parallel: 1,
    })
    await late.until(
      () => late.events('A', 'progress').at(-1)?.task?.mergedSize === 1200,
    )
    assert.equal(late.memory.task('A')?.owned, true)
    // 缺省的 removeFile 由主线程按记录的 owned 填好再发（manager 的用例守着那一步）；这里是 Worker，直接给 true
    const replyB = resultOf(
      await late.replyTo(
        late.send({ type: 'cancel', id: 'A', removeFile: true }),
      ),
    )
    const eventB = late.events('A', 'cancelled')[0]
    assert.deepEqual(replyB, { fileRemoved: true })
    assert.equal('partsRemoved' in replyB, false)
    assert.deepEqual(pick(eventB, ['fileRemoved']), { fileRemoved: true })
    assert.equal('partsRemoved' in /** @type {object} */ (eventB), false)
    // 目标文件已被第一次提交整体替换：这里删的是本库写出来的文件
    assert.equal(second.target.exists, false)
    assert.equal(await late.store.getTask('A'), undefined)
    assert.equal(second.target.openStreams, 0)
  })

  // TC-147
  it('list keeps a complete record whose target was changed afterwards, and removes one whose target still has the right size', async () => {
    const h = createHarness()
    const changed = createSingleRig(h, {
      id: 'changed',
      content: new Uint8Array(500),
    })
    await seedSingle(h, changed, {
      id: 'changed',
      fileSize: 1000,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    const whole = createSingleRig(h, { id: 'whole', content: contentOf(1000) })
    await seedSingle(h, whole, {
      id: 'whole',
      fileSize: 1000,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })

    const listed = resultOf(await h.replyTo(h.send({ type: 'list' })))

    // 范围齐了而目标文件的大小不对：不算残留，照常进应答；大小仍对的：删记录、不进应答
    assert.deepEqual(
      listed.map((/** @type {TaskInfo} */ info) => [
        info.id,
        info.directLayout,
        info.assembled,
      ]),
      [['changed', 'single-file', false]],
    )
    assert.ok(await h.store.getTask('changed'))
    assert.equal(await h.store.getTask('whole'), undefined)

    // 续传被改过的那条：丢掉的范围重新下载，内容正确
    const server = h.serve('a', contentOf(1000))
    await h.start(changed.task({ fileSize: 1000 }))
    assert.equal((await h.terminal('changed')).type, 'completed')
    // open() 按文件现在的大小把 [0,999] 丢掉了：初始进度是空的，整份重新下载
    assert.deepEqual(snapshotsOf(h, 'changed')[0], {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.deepEqual(starts(server.requests), [[0, 999]])
    sameBytes(changed.target.content, contentOf(1000))
  })

  // TC-148
  it('a range that keeps failing at the front does not let the uncommitted bytes grow past one interval plus a batch, and the budget ends the run as paused(ERR_CHUNK_FAILED)', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    // 服务器截短到 500，起点 0 的请求始终回 500
    const server = h.serve('a', contentOf(3000), {
      failStarts: [0],
      maxRange: 500,
    })

    await h.start(rig.task({ fileSize: 3000 }), TIGHT)
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'httpStatus']), {
      code: 'ERR_CHUNK_FAILED',
      httpStatus: 500,
    })
    // 起点 0 的那一片被一次又一次地请求
    assert.ok(server.requests.some((request) => request.start === 0))
    // 未提交的字节始终不到「一个提交间隔加一批」（1000 加 3 × 500）；已提交的不多于已接收的
    for (const sizes of [...snapshotsOf(h, 'A'), progressSizes(done.task)]) {
      assert.ok(sizes.loaded - sizes.savedSize <= 1000 + 3 * 500)
      assert.ok(sizes.savedSize <= sizes.loaded)
    }
    // 靠后的范围都已提交；运行结束时的提交把最后不到一个间隔的 500 字节也提交了，所以 savedSize 追上了 loaded；
    // 起点 0 的那一片一次都没成功，连续前缀仍是 0
    assert.deepEqual(progressSizes(done.task), {
      mergedSize: 0,
      bufferedSize: 2500,
      loaded: 2500,
      savedSize: 2500,
    })
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-149
  it('a reopen that fails after a commit ends the run as paused with the mapped error; the committed ranges stay and resuming recovers', async () => {
    const cases = /** @type {[string, string][]} */ ([
      ['NoModificationAllowedError', 'ERR_WRITE_FAILED'],
      ['NotAllowedError', 'ERR_PERMISSION_DENIED'],
    ])
    for (const [name, code] of cases) {
      const h = createHarness()
      const rig = createSingleRig(h)
      h.serve('a', contentOf(2500), { maxRange: 600 })
      // 两批之后提交了 [0,1200)；紧接着的重开失败
      let armed = false
      h.watch((message) => {
        if (
          armed ||
          message.type !== 'progress' ||
          message.id !== 'A' ||
          message.task?.mergedSize !== 1200
        ) {
          return
        }
        armed = true
        rig.target.fail.createWritable = new DOMException('no', name)
      })

      await h.start(rig.task({ fileSize: 2500 }), { ...SINGLE, parallel: 1 })
      const done = await h.terminal('A')

      assert.equal(armed, true, name)
      assert.deepEqual([done.type, done.reason], ['paused', 'error'], name)
      assert.equal(done.error?.code, code, name)
      assert.match(
        String(done.error?.message),
        new RegExp(`\\(createWritable\\(\\): ${name}: no\\)$`),
      )
      // 已提交范围不变
      assert.deepEqual(
        h.memory.task('A')?.written,
        [{ start: 0, end: 1199 }],
        name,
      )
      assert.equal(rig.target.openStreams, 0, name)

      // 续传可恢复：只请求没提交的
      delete rig.target.fail.createWritable
      const resumed = h.serve('b', contentOf(2500))
      await h.start(rig.task({ url: 'b', fileSize: 2500 }), {
        ...SINGLE,
        parallel: 1,
      })
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
        name,
      )
      assert.deepEqual(starts(resumed.requests), [
        [1200, 1999],
        [2000, 2499],
      ])
      sameBytes(rig.target.content, contentOf(2500))
    }
  })

  // TC-150
  it('a cancel arriving while finalize() closes the stream for the last time ends completed: finalize() never looks at the signal', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2000)
    h.serve('a', content)
    // 提交间隔很大：两片都留在流里，收尾时才提交；挂住那次 close()
    const hold = rig.target.hold('close')
    let closing = false
    hold.entered.then(() => {
      closing = true
    })

    await h.start(rig.task({ fileSize: 2000, owned: false }), {
      ...LUMPY,
      parallel: 1,
    })
    await h.until(() => closing)
    const requestId = h.send({ type: 'cancel', id: 'A' })
    hold.release()
    const done = await h.terminal('A')
    const reply = resultOf(await h.replyTo(requestId))

    // close() 做完文件就完整：运行以 completed 结束；cancel() 得知它是 completed，什么也不删
    assert.equal(done.type, 'completed')
    assert.deepEqual(reply, { fileRemoved: false, outcome: 'completed' })
    sameBytes(rig.target.content, content)
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
    assert.deepEqual(h.events('A', 'cancelled'), [])
    assert.equal(rig.target.log().includes('remove'), false)
  })

  // TC-151
  it('a 0-byte file: completed, an empty target created after owned was stored, no request', async () => {
    const h = createHarness()
    const rig = createSingleRig(h, { exists: false })
    const server = h.serve('a', new Uint8Array(0))

    await h.start(rig.task({ fileSize: 0, owned: false }), SINGLE)
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    assert.equal(rig.target.exists, true)
    assert.equal(rig.target.size, 0)
    assert.deepEqual(server.requests, [])
    assert.deepEqual(progressSizes(done.task), {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.equal(await h.store.getTask('A'), undefined)
    // owned 先落库置真，再 createWritable() 创建文件
    const claiming = h.memory.applies.findIndex(
      (record) => record.changes.putTask?.owned === true,
    )
    assert.ok(claiming >= 0, 'owned was expected to be stored')
    const applyPositions = h.timeline.flatMap((entry, at) =>
      entry === 'store:apply' ? [at] : [],
    )
    assert.ok(applyPositions[claiming] >= 0)
    assert.ok(
      applyPositions[claiming] < h.timeline.indexOf('fs:createWritable'),
    )
    assert.equal(
      rig.target.log().filter((entry) => entry === 'close').length,
      1,
    )
  })

  // TC-152
  it('a pause that lands on the last batch: paused with savedSize === fileSize, resuming sends no request, and a reload instead treats the record as a leftover', async () => {
    /** 跑到「最后一批都收到了、提交完成之前点暂停」 */
    const pauseOnTheLastBatch = async () => {
      const h = createHarness()
      const rig = createSingleRig(h)
      const content = contentOf(2500)
      h.serve('a', content)
      // 三片同一批都到了之后批末提交：挂住那次 close()，提交完成前点暂停
      const hold = rig.target.hold('close')
      let closing = false
      hold.entered.then(() => {
        closing = true
      })
      await h.start(rig.task({ fileSize: 2500 }), SINGLE)
      await h.until(() => closing)
      const requestId = h.send({ type: 'pause', id: 'A' })
      hold.release()
      const ended = await h.terminal('A')
      const reply = resultOf(await h.replyTo(requestId))
      assert.deepEqual([ended.type, ended.reason], ['paused', 'user'])
      assert.deepEqual(progressSizes(ended.task), {
        mergedSize: 2500,
        bufferedSize: 0,
        loaded: 2500,
        savedSize: 2500,
      })
      assert.equal(ended.task?.savedSize, ended.task?.fileSize)
      assert.deepEqual(reply.task, ended.task)
      sameBytes(rig.target.content, content)
      assert.equal(rig.target.openStreams, 0)
      return { h, rig }
    }

    // ① 续传：不发任何请求，走完收尾以 completed 结束
    const { h, rig } = await pauseOnTheLastBatch()
    const resumed = h.serve('b', contentOf(2500))
    await h.start(rig.task({ url: 'b', fileSize: 2500 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(resumed.requests, [])
    assert.equal(await h.store.getTask('A'), undefined)

    // ② 暂停之后刷新页面：listTasks() 按残留处理（文件是完整的），删记录、不进应答，也没有 completed 事件
    const reloaded = await pauseOnTheLastBatch()
    const listed = resultOf(
      await reloaded.h.replyTo(reloaded.h.send({ type: 'list' })),
    )
    assert.deepEqual(listed, [])
    assert.equal(await reloaded.h.store.getTask('A'), undefined)
    assert.deepEqual(
      terminalsOf(reloaded.h, 'A').map((event) => event.type),
      ['paused'],
    )
  })

  // TC-153
  it('a pause after a batch in which every request failed: paused, the file untouched and owned unchanged', async () => {
    const h = createHarness()
    const old = new TextEncoder().encode('the file the user picked before')
    const rig = createSingleRig(h, { content: old })
    // 每个请求都回 500
    const server = h.serve('a', contentOf(2500), {
      failStarts: [0, 1000, 2000],
    })
    await h.start(rig.task({ fileSize: 2500, owned: false }), SINGLE)
    // 区间内的第一次重试各发出一次之后点暂停；流在第一批之前打开过，一个字都没写
    await h.until(() => server.requests.length === 6)
    assert.ok(rig.target.log().includes('createWritable'))
    assert.equal(rig.target.log().includes('write'), false)

    const requestId = h.send({ type: 'pause', id: 'A' })
    const ended = await h.terminal('A')
    resultOf(await h.replyTo(requestId))

    assert.deepEqual([ended.type, ended.reason], ['paused', 'user'])
    // 没写过字的流只中止：目标文件内容逐字节不变，owned 不变
    sameBytes(rig.target.content, old)
    assert.equal(rig.target.log().includes('close'), false)
    assert.equal(h.memory.task('A')?.owned, false)
    assert.deepEqual(progressSizes(ended.task), {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-154
  it('a range found missing by the verification in finalize is requested again, and the run still completes in one go', async () => {
    const h = createHarness()
    // 刷新之前提交了 [0,1000)；磁盘上靠后的一半还没有
    const disk = contentOf(2000).slice()
    disk.fill(0, 1000, 2000)
    const rig = createSingleRig(h, { content: disk })
    await seedSingle(h, rig, {
      fileSize: 2000,
      mergedSize: 1000,
      written: [{ start: 0, end: 999 }],
    })
    const server = h.serve('a', contentOf(2000))
    // 初始进度发出时 open() 已经过去：挂住收尾校验读文件大小，那时把文件截短
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    h.watch((message) => {
      if (!gate && message.type === 'progress' && message.id === 'A') {
        gate = rig.target.hold('getFile')
      }
    })

    await h.start(rig.task({ fileSize: 2000 }), SINGLE)
    await h.until(() => gate !== null)
    const door = heldGate(gate)
    let entered = false
    door.entered.then(() => {
      entered = true
    })
    await h.until(() => entered)
    // 最后一批提交之后文件是完整的；外部把它截短到 1500 字节
    assert.equal(rig.target.size, 2000)
    rig.target.content = rig.target.content.subarray(0, 1500)
    door.release()
    const done = await h.terminal('A')

    assert.equal(done.type, 'completed')
    // 丢掉的范围被重新请求（received 已同步，不空转），一次运行内完成，不出现 ERR_FILE_CHANGED。
    // 相接的两段已提交范围整理成了一段 [0,1999]：截短落在它中间，整段丢掉、没有半丢，所以两片都重下
    assert.deepEqual(starts(server.requests), [
      [1000, 1999],
      [0, 999],
      [1000, 1999],
    ])
    sameBytes(rig.target.content, contentOf(2000))
    assert.equal(await h.store.getTask('A'), undefined)
    assert.deepEqual(
      terminalsOf(h, 'A').map((event) => event.type),
      ['completed'],
    )
  })

  // TC-145 ②、TC-155
  it('a size mismatch reported while running resets through the sink: the open stream is aborted, pending is dropped, and every byte is downloaded again', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    // 服务器截短到 600：第一批的三片各到了 600 字节，批末提交（连续前缀 600）；第二批里靠前的两片先到
    // （在打开的流里），[2600,2999] 晚 1 秒应答、改报文件有 6000 字节
    const server = createFakeServer(contentOf(3000), { maxRange: 600 })
    const changed = createFakeServer(contentOf(6000), { maxRange: 600 })
    h.mount('a', server.fetch)
    let switched = false
    h.watch((message) => {
      if (
        !switched &&
        message.type === 'progress' &&
        message.id === 'A' &&
        message.task?.mergedSize === 600
      ) {
        switched = true
        h.mount(
          'a',
          /** @type {FetchLike} */ (
            (input, init) => {
              const range = new Headers(init?.headers).get('range') ?? ''
              const answering = () => changed.fetch(input, init)
              return range.startsWith('bytes=2600-')
                ? new Promise((resolve) => {
                    h.clock.setTimer(() => resolve(answering()), SECOND)
                  })
                : server.fetch(input, init)
            }
          ),
        )
      }
    })

    await h.start(rig.task({ fileSize: 3000 }), SINGLE)
    const done = await h.terminal('A')

    assert.equal(switched, true)
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.deepEqual(pick(done.error, ['code', 'expectedSize', 'actualSize']), {
      code: 'ERR_SIZE_MISMATCH',
      expectedSize: 3000,
      actualSize: 6000,
    })
    // 失败前最后一次 progress：第一批提交了 1800 字节（连续前缀 600），第二批里 [600,999] 与 [1600,1999]
    // 已接收、还没提交
    assert.deepEqual(snapshotsOf(h, 'A').at(-1), {
      mergedSize: 600,
      bufferedSize: 2000,
      loaded: 2600,
      savedSize: 1800,
    })
    // 重置之后两者都是 0：事件里的快照；已结束的任务再 pause，应答里的快照同样如此
    assert.deepEqual(progressSizes(done.task), {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.equal(done.task?.fileSize, 6000)
    const after = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    assert.deepEqual(progressSizes(after.task), progressSizes(done.task))
    assert.deepEqual(
      pick(h.memory.task('A') ?? {}, ['fileSize', 'written', 'mergedSize']),
      { fileSize: 6000, written: [], mergedSize: 0 },
    )
    // 打开的流被中止并等到结束；第一批的提交是唯一一次 close
    const log = rig.target.log()
    assert.equal(log.includes('abort'), true)
    assert.equal(log.filter((entry) => entry === 'close').length, 1)
    assert.equal(rig.target.openStreams, 0)
    // settle('paused') 没有东西可提交：落库里最后一次就是重置那一次
    const lastApply = h.memory.applies.at(-1)?.changes.putTask
    assert.deepEqual(lastApply?.written, [])
    assert.equal(lastApply?.mergedSize, 0)

    // 续传：每个字节都重新请求，重置之后的第一个流不带 keepExistingData
    const resumed = h.serve('b', contentOf(6000))
    await h.start(rig.task({ url: 'b', fileSize: 6000 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [3000, 3999],
      [4000, 4999],
      [5000, 5999],
    ])
    sameBytes(rig.target.content, contentOf(6000))
    assert.deepEqual(opensOf(rig.target)[2], [])
  })

  /**
   * 跑出「写入失败之后」的现场（单文件形状：洞在已提交高水位之下）。
   * 服务器截短不涉及；第一批里起点 1000 的请求始终回 500，其余四片到了，批末提交了 [0,1000) 与 [2000,5000)
   * （高水位到 5000，中间的 [1000,2000) 是洞）。第二批里洞里的那一片重试成功、写进了流，同批靠后到的那一片
   * （起点 5000，应答晚 5 秒）的 `write()` 失败（磁盘满）。
   *
   * @param {Harness} h
   * @param {SingleRig} rig
   * @returns {Promise<{ server: ReturnType<typeof createFakeServer>, content: Uint8Array }>}
   */
  async function runWriteFailure(h, rig) {
    const content = contentOf(6000)
    /** @type {FakeServerOptions} */
    const options = { failStarts: [1000] }
    const server = createFakeServer(content, options)
    h.mount(
      'a',
      /** @type {FetchLike} */ (
        (input, init) => {
          const range = new Headers(init?.headers).get('range') ?? ''
          const answering = () => server.fetch(input, init)
          return range.startsWith('bytes=5000-')
            ? new Promise((resolve) => {
                h.clock.setTimer(() => resolve(answering()), 5 * SECOND)
              })
            : answering()
        }
      ),
    )
    /** 洞里的那一片开始写之后，同批靠后的 write() 失败 */
    let armed = false
    rig.target.failWhen = (method, args) => {
      if (method !== 'write') return undefined
      const position = /** @type {any} */ (args[0]).position
      if (position === 1000) armed = true
      return armed && position >= 5000 ? new Error('disk full') : undefined
    }
    // 第一批提交之后就不再让起点 1000 的请求失败
    let committed = false
    h.watch((message) => {
      if (
        !committed &&
        message.type === 'progress' &&
        message.id === 'A' &&
        message.task?.savedSize === 4000
      ) {
        committed = true
        options.failStarts = []
      }
    })
    return { server, content }
  }

  // TC-156
  it('after a failed write the paused event and the pause reply leave the lost piece out, below the last progress; resuming in the same worker downloads it again', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const { server, content } = await runWriteFailure(h, rig)

    await h.start(rig.task({ fileSize: 6000 }), { ...SINGLE, parallel: 5 })
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_WRITE_FAILED')
    assert.match(String(done.error?.message), /write\(\): Error: disk full/)
    // 第一批五个请求，起点 1000 的那一片区间内重试两次；第二批里洞里的那一片先发出，晚 5 秒应答的那一片
    // 在应答时才被服务器记下
    assert.deepEqual(
      server.requests.map((request) => request.start),
      [0, 1000, 2000, 3000, 4000, 1000, 1000, 1000, 5000],
    )
    // 失败前最后一次 progress：洞里的那一片 [1000,1999] 已经算进 loaded
    const last = snapshotsOf(h, 'A').at(-1)
    assert.deepEqual(last, {
      mergedSize: 1000,
      bufferedSize: 4000,
      loaded: 5000,
      savedSize: 4000,
    })
    // 事件里的快照不含丢失的段：loaded 回到 4000，小于最后一次 progress
    assert.deepEqual(progressSizes(done.task), {
      mergedSize: 1000,
      bufferedSize: 3000,
      loaded: 4000,
      savedSize: 4000,
    })
    assert.ok((done.task?.loaded ?? 0) < /** @type {number} */ (last?.loaded))
    // pause() 的应答里是同一份快照
    const reply = resultOf(await h.replyTo(h.send({ type: 'pause', id: 'A' })))
    assert.deepEqual(progressSizes(reply.task), progressSizes(done.task))
    // 已提交的范围保留；出错的流被中止并等到结束
    assert.deepEqual(h.memory.task('A')?.written, [
      { start: 0, end: 999 },
      { start: 2000, end: 4999 },
    ])
    assert.equal(rig.target.openStreams, 0)

    // 同一个 Worker 里立刻续传：文件打得开（没有流留着，I8），只重下洞里的那一片与失败的那一片，内容逐字节正确
    // （`failWhen` 是存取器，删不掉，设回 undefined）
    rig.target.failWhen = undefined
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 6000 }))
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [1000, 1999],
      [5000, 5999],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-126 的单文件形状
  it('a write failure and the watchdog stall in the same batch: the paused event carries the write error, not ERR_CHUNK_FAILED', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    // 同批另两个请求停在在途；第一片的 write() 挂住
    const server = h.serve('a', contentOf(2500), { stallStarts: [1000, 2000] })
    // 把打开的流对象留给用例
    /** @type {any[]} */
    const streams = []
    const realOpen = rig.target.handle.createWritable.bind(rig.target.handle)
    rig.target.handle.createWritable = async (/** @type {any} */ options) => {
      const stream = await realOpen(options)
      streams.push(stream)
      return stream
    }
    const hold = rig.target.hold('write')
    let writing = false
    hold.entered.then(() => {
      writing = true
    })

    await h.start(rig.task({ fileSize: 2500 }), TIGHT)
    await h.until(() => writing)
    // 停滞预算用尽：看门狗以 stall 中止这次运行，同批在途的请求随之结束；挂住的那次 write() 还在门口
    await h.until(
      () => server.requests.length === 3 && server.requests[1].signal.aborted,
    )
    assert.deepEqual(snapshotsOf(h, 'A'), [
      { mergedSize: 0, bufferedSize: 0, loaded: 0, savedSize: 0 },
    ])
    // 流在这之后坏了：放行，这次 write() 失败
    await /** @type {any} */ (streams.at(-1)).abort()
    hold.release()
    const done = await h.terminal('A')

    // 写入端的错误排在看门狗之前：不被 lastError ?? ERR_CHUNK_FAILED 盖掉
    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_WRITE_FAILED')
    assert.deepEqual(progressSizes(done.task), {
      mergedSize: 0,
      bufferedSize: 0,
      loaded: 0,
      savedSize: 0,
    })
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-127 的单文件形状
  it('a user pause and a write failure in the same batch: the run ends as paused carrying the write error', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(3000)
    // 服务器截短到 600、并发 1：两批之后提交了 [0,1200)；第三批那一片的 write() 挂住
    h.serve('a', content, { maxRange: 600 })
    /** @type {import('./helpers/fake-fs.js').FakeFsHold | null} */
    let gate = null
    h.watch((message) => {
      if (
        !gate &&
        message.type === 'progress' &&
        message.id === 'A' &&
        message.task?.mergedSize === 1200
      ) {
        gate = rig.target.hold('write')
      }
    })

    await h.start(rig.task({ fileSize: 3000 }), { ...SINGLE, parallel: 1 })
    await h.until(() => gate !== null)
    const door = heldGate(gate)
    let writing = false
    door.entered.then(() => {
      writing = true
    })
    await h.until(() => writing)

    // 暂停到达（这一片还卡在 write() 上）；放行之后结束时的提交 close() 失败
    const requestId = h.send({ type: 'pause', id: 'A' })
    rig.target.fail.close = new Error('close failed')
    door.release()
    const ended = await h.terminal('A')
    const reply = resultOf(await h.replyTo(requestId))

    // 用户原因的 paused 改成带错误的 paused
    assert.deepEqual([ended.type, ended.reason], ['paused', 'error'])
    assert.equal(ended.error?.code, 'ERR_WRITE_FAILED')
    // 已提交的范围保留；作废的 [1200,1799] 不在快照里
    assert.deepEqual(progressSizes(ended.task), {
      mergedSize: 1200,
      bufferedSize: 0,
      loaded: 1200,
      savedSize: 1200,
    })
    assert.deepEqual(reply.task, ended.task)
    assert.deepEqual(h.memory.task('A')?.written, [{ start: 0, end: 1199 }])
    assert.equal(rig.target.openStreams, 0)

    // 续传：只重下作废的那一片
    delete rig.target.fail.close
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b', fileSize: 3000 }), {
      ...SINGLE,
      parallel: 1,
    })
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [1200, 1999],
      [2000, 2999],
    ])
    sameBytes(rig.target.content, content)
  })

  // TC-128 的单文件形状
  it('a commit failing on the way out cleans up: no stream stays open and the paused event carries the error', async () => {
    // ① close() 失败 ② close() 成功而落库失败
    for (const where of ['close', 'store']) {
      const h = createHarness()
      const rig = createSingleRig(h)
      const content = contentOf(2500)
      // 两批之后 [0,1200) 还在打开的流里（提交间隔很大），起点 1200 的请求停在在途
      const server = h.serve('a', content, {
        maxRange: 600,
        stallStarts: [1200],
      })
      await h.start(rig.task({ fileSize: 2500 }), {
        ...LUMPY,
        parallel: 1,
      })
      await h.until(() => server.requests.length === 3)
      if (where === 'close') {
        rig.target.fail.close = new Error('close failed')
      } else {
        // 第 1 次 apply 是 prepare，第 2 次是结束时的提交
        h.memory.failApplies.add(h.memory.applies.length + 1)
      }

      const requestId = h.send({ type: 'pause', id: 'A' })
      const ended = await h.terminal('A')
      const reply = resultOf(await h.replyTo(requestId))

      assert.deepEqual([ended.type, ended.reason], ['paused', 'error'], where)
      assert.equal(
        ended.error?.code,
        where === 'close' ? 'ERR_WRITE_FAILED' : 'ERR_STORAGE',
        where,
      )
      // 没有留下打开的流；没有已提交的范围
      assert.equal(rig.target.openStreams, 0, where)
      assert.deepEqual(h.memory.task('A')?.written, [], where)
      // close() 失败：那一段作废；落库失败：那一段还算已接收、但没保存
      assert.deepEqual(
        progressSizes(ended.task),
        where === 'close'
          ? { mergedSize: 0, bufferedSize: 0, loaded: 0, savedSize: 0 }
          : {
              mergedSize: 0,
              bufferedSize: 1200,
              loaded: 1200,
              savedSize: 0,
            },
        where,
      )
      assert.deepEqual(reply.task, ended.task, where)

      // 续传照常能进行：记录里没有已提交的范围，整份重新下载
      delete rig.target.fail.close
      const resumed = h.serve('b', content)
      await h.start(rig.task({ url: 'b', fileSize: 2500 }), {
        ...LUMPY,
        parallel: 1,
      })
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
        where,
      )
      assert.deepEqual(
        starts(resumed.requests),
        [
          [0, 999],
          [1000, 1999],
          [2000, 2499],
        ],
        where,
      )
      sameBytes(rig.target.content, content)
    }
  })

  // TC-118 的单文件形状
  it('a commit that cannot be stored ends the run as paused(ERR_STORAGE); what the final commit makes up is not downloaded again', async () => {
    // ① 结束时的补落库成功 ② 补落库也失败
    for (const madeUp of [true, false]) {
      const h = createHarness()
      const rig = createSingleRig(h)
      const content = contentOf(2000)
      h.serve('a', content)
      // 第 1 次 apply 是 prepare 写记录，第 2 次是第一批之后那 1000 字节的提交
      h.memory.failApplies.add(h.memory.applies.length + 2)
      if (!madeUp) h.memory.failApplies.add(h.memory.applies.length + 3)

      await h.start(rig.task({ fileSize: 2000 }), { ...SINGLE, parallel: 1 })
      const done = await h.terminal('A')

      assert.deepEqual(
        [done.type, done.reason],
        ['paused', 'error'],
        `madeUp ${madeUp}`,
      )
      assert.equal(done.error?.code, 'ERR_STORAGE')
      assert.deepEqual(
        progressSizes(done.task),
        madeUp
          ? {
              mergedSize: 1000,
              bufferedSize: 0,
              loaded: 1000,
              savedSize: 1000,
            }
          : { mergedSize: 0, bufferedSize: 1000, loaded: 1000, savedSize: 0 },
        `madeUp ${madeUp}`,
      )
      assert.equal(rig.target.openStreams, 0, `madeUp ${madeUp}`)

      // 续传：补上了就只请求缺的，没补上的重下；内容都正确
      const resumed = h.serve('b', content)
      await h.start(rig.task({ url: 'b', fileSize: 2000 }), {
        ...SINGLE,
        parallel: 1,
      })
      assert.equal(
        (await h.until(() => terminalsOf(h, 'A')[1])).type,
        'completed',
        `madeUp ${madeUp}`,
      )
      assert.deepEqual(
        starts(resumed.requests),
        madeUp
          ? [[1000, 1999]]
          : [
              [0, 999],
              [1000, 1999],
            ],
        `madeUp ${madeUp}`,
      )
      sameBytes(rig.target.content, content)
    }
  })

  // 方案 3.8「批后的分叉」：直接写盘没有东西可腾，outcome.aborting 直接抛出
  it('a storage failure on the probing chunk ends the run as paused(ERR_STORAGE) without ever writing to the target', async () => {
    const h = createHarness()
    const rig = createSingleRig(h)
    const content = contentOf(2500)
    h.serve('a', content)
    // 大小未知：第 1 次 apply 是 prepare 写记录，第 2 次是探测那一片确定大小的落库
    h.memory.failApplies.add(h.memory.applies.length + 2)

    await h.start(rig.task())
    const done = await h.terminal('A')

    assert.deepEqual([done.type, done.reason], ['paused', 'error'])
    assert.equal(done.error?.code, 'ERR_STORAGE')
    // 落库失败时内存不动：大小仍未知
    assert.equal(done.task?.fileSize, null)
    // 流在第一批之前打开过，一个字都没写、也没提交：只中止
    assert.deepEqual(rig.target.log(), ['getFile', 'createWritable', 'abort'])
    assert.equal(rig.target.size, 0)
    assert.equal(rig.target.openStreams, 0)

    // 续传照常完成
    const resumed = h.serve('b', content)
    await h.start(rig.task({ url: 'b' }), SINGLE)
    assert.equal(
      (await h.until(() => terminalsOf(h, 'A')[1])).type,
      'completed',
    )
    assert.deepEqual(starts(resumed.requests), [
      [0, 999],
      [1000, 1999],
      [2000, 2499],
    ])
    sameBytes(rig.target.content, content)
  })
})
