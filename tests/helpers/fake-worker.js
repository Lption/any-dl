/**
 * 假的模块 Worker：`EventTarget` + 收发队列 + 脚本化应答。
 *
 * 只实现 manager 用得到的那三个成员：`postMessage`、`terminate`、`addEventListener`。manager 发来的每条
 * 消息都记在 `sent` 里，并按 `script` 应答；测试也可以随时用 `reply()`、`event()`、`crash()`、`error()`
 * 主动发消息。派发出去的事件 `target` 就是这个实例，与真实的 Worker 一致，manager 据此丢弃已终止的
 * 旧实例迟到的事件。不做结构化克隆。
 *
 * `createInProcessWorker()` 把真实的 `createCore` 装进同样的接口，供 manager 与真实 core 的联调用例使用。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

import { serializeError } from '../../src/protocol.js'
import { createCore } from '../../src/worker/core.js'

/**
 * 脚本化应答：键是命令类型，值是 `'hang'`（不应答）、函数（收到消息时在微任务里调用，返回值成为成功
 * 应答的 `result`，抛出的值成为错误应答；函数也可以自己返回 `'hang'`，表示它已经用 `reply()`、`event()`
 * 发过要发的东西）或其他值（直接作为成功应答的 `result`）。没有登记的类型不应答。
 *
 * @typedef {Record<string, 'hang' | ((message: any) => unknown)>} WorkerScript
 */

export class FakeWorker extends EventTarget {
  constructor() {
    super()
    /** 主线程 → Worker 的消息，按发出顺序 @type {any[]} */
    this.sent = []
    /** `terminate()` 被调用的次数 @type {number} */
    this.terminateCount = 0
    /** 收到消息时的测试钩子，在脚本化应答之前调用 @type {((message: any) => void) | null} */
    this.onMessage = null
    /** 脚本化应答 @type {WorkerScript} */
    this.script = {}
    /** 不为 `null` 时 `postMessage` 抛出它，用来模拟载荷无法结构化克隆 @type {unknown} */
    this.postMessageError = null
  }

  /**
   * @param {any} message
   */
  postMessage(message) {
    if (this.postMessageError !== null) throw this.postMessageError
    this.sent.push(message)
    this.onMessage?.(message)
    const responder = this.script[message.type]
    if (responder === undefined || responder === 'hang') return
    queueMicrotask(() => {
      try {
        const result =
          typeof responder === 'function' ? responder(message) : responder
        if (result !== 'hang') {
          this.reply(message.requestId, { ok: true, result })
        }
      } catch (error) {
        this.reply(message.requestId, { ok: false, error })
      }
    })
  }

  terminate() {
    this.terminateCount += 1
  }

  /**
   * Worker → 主线程：派发一条 `message` 事件。
   *
   * @param {any} data
   */
  emit(data) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  /**
   * 对一条请求应答。`error` 经 `serializeError`，与真实的 Worker 一致。
   *
   * @param {number | null} requestId
   * @param {{ ok: true, result?: unknown } | { ok: false, error: unknown }} outcome
   */
  reply(requestId, outcome) {
    if (outcome.ok) {
      this.emit({ type: 'reply', requestId, ok: true, result: outcome.result })
    } else {
      this.emit({
        type: 'reply',
        requestId,
        ok: false,
        error: serializeError(outcome.error),
      })
    }
  }

  /**
   * 发一个 Worker 事件。
   *
   * @param {string} type
   * @param {Record<string, any>} [fields]
   */
  event(type, fields = {}) {
    this.emit({ type, ...fields })
  }

  /**
   * 发崩溃通知。
   *
   * @param {unknown} error
   * @param {string[]} [ids] 仍登记为运行中的任务 id
   */
  crash(error, ids = []) {
    this.emit({ type: 'crash', ids, error: serializeError(error) })
  }

  /**
   * 派发 `error` 事件（脚本加载失败、未捕获的异常）。Node 22 没有 `ErrorEvent`，所以手工构造：
   * 一个 `error` 类型的事件，带 `error` 与 `message` 两个成员。
   *
   * @param {unknown} [error]
   * @param {string} [message]
   */
  error(error, message) {
    const event = /** @type {any} */ (new Event('error', { cancelable: true }))
    Object.defineProperty(event, 'error', { value: error, enumerable: true })
    Object.defineProperty(event, 'message', {
      value: message,
      enumerable: true,
    })
    this.dispatchEvent(event)
  }

  /**
   * 收到的某个类型的消息，按发出顺序。
   *
   * @param {string} type
   * @returns {any[]}
   */
  sentOf(type) {
    return this.sent.filter((message) => message.type === type)
  }
}

/**
 * 一组共用脚本的假 Worker：每次 `createWorker()` 新建一个实例，重建的 Worker 也按同一份脚本应答。
 */
export function createFakeWorkerPool() {
  /** @type {FakeWorker[]} 按创建顺序 */
  const workers = []
  /** 所有实例共用的脚本，测试随时可以改 @type {WorkerScript} */
  const script = {}
  const createWorker = () => {
    const worker = new FakeWorker()
    worker.script = script
    workers.push(worker)
    return worker
  }
  return { createWorker, workers, script }
}

/**
 * `createInProcessWorker()` 的参数：与 `createCore()` 的依赖一一对应，时钟与定时器取自假时钟。
 *
 * @typedef {object} InProcessDeps
 * @property {import('../../src/types.js').Store} store
 * @property {LockManager | null} [locks] 没有 Web Locks 时传 `null`
 * @property {typeof fetch} fetchImpl
 * @property {{ now: () => number, sleep: (ms: number, signal?: AbortSignal) => Promise<void>, setTimer: (fn: () => void, ms: number) => unknown, clearTimer: (id: unknown) => void }} clock
 */

/**
 * 进程内的真 Worker：把真实的 `createCore` 装进与 `FakeWorker` 相同的接口，供 manager 与真实 core 的
 * 联调用例使用。
 *
 * `postMessage` 把消息经 `queueMicrotask` 交给 `core.handleMessage()`；core 的 `post` 同样经 `queueMicrotask`
 * 变成一条 `message` 事件（`target` 就是这个实例）。两个方向都不做结构化克隆，所以假的文件句柄
 * （带函数的对象）可以直接放进 `start` 消息。每条消息各占一个微任务，先后顺序与真实的 Worker 一致。
 *
 * 收到的消息照 `FakeWorker` 记在 `sent` 里。应答与事件都来自真实的 core，脚本化应答在这里用不上。
 * `terminate()` 之后两个方向的消息都被丢弃：已终止的 Worker 既不处理消息，也不会再发出事件（它手里
 * 的运行不会真的停下，只是没人再听）。
 *
 * @param {InProcessDeps} deps
 * @returns {FakeWorker}
 */
export function createInProcessWorker({
  store,
  locks = null,
  fetchImpl,
  clock,
}) {
  const worker = new FakeWorker()
  let terminated = false
  const core = createCore({
    store,
    locks,
    fetchImpl,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    post: (message) => {
      if (terminated) return
      queueMicrotask(() => {
        if (!terminated) worker.emit(message)
      })
    },
  })
  worker.postMessage = (/** @type {any} */ message) => {
    if (terminated) return
    worker.sent.push(message)
    queueMicrotask(() => {
      if (!terminated) core.handleMessage(message)
    })
  }
  worker.terminate = () => {
    terminated = true
    worker.terminateCount += 1
  }
  return worker
}
