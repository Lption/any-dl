/**
 * 模块 Worker 的入口：自举下载核心，把 Worker 全局上发生的事接到核心上。
 *
 * 整个库里只有这个模块碰 `self`：其余模块的依赖全部以参数注入，可以在 Node 里直接驱动。这里做三件事：
 * - `bootstrap(env)` 打开数据库、装配真实的依赖，得到 `createCore()` 的核心；
 * - `install(corePromise, target)` 在 `target` 上挂四个监听。`message` 把命令交给核心；
 *   `error`、`messageerror`、`unhandledrejection` 走同一条崩溃路径，向主线程发一条、且只有一条 `crash` 通知；
 * - 被当作模块 Worker 加载时（`self` 存在）自动自举并安装，自举失败同样发 `crash` 通知。
 *
 * 崩溃通知的爆炸半径是「全部任务」：主线程收到后暂停所有运行中的任务并重建 Worker。所以它只留给状态机失控——
 * 核心自己能映射成终态的失败（网络错误、写盘失败、落库失败）都不会走到这里的三个崩溃监听。
 */

import { DownloadError } from '../errors.js'
import { serializeError } from '../protocol.js'
import { createCore } from './core.js'
import { openDatabase, createStore } from './storage.js'

/** @typedef {import('./core.js').Core} Core */

/**
 * 入口用得到的 Worker 全局。真实的模块 Worker 里就是 `self`，测试里给一个替身。
 *
 * @typedef {object} WorkerEnv
 * @property {IDBFactory | undefined} indexedDB 没有 IndexedDB 时自举失败
 * @property {{ locks?: LockManager } | undefined} navigator 没有 Web Locks 的环境里 `locks` 缺失
 * @property {typeof fetch} fetch
 * @property {(message: object) => void} postMessage 向主线程发消息
 * @property {{ now: () => number }} performance
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(id: unknown) => void} clearTimeout
 */

/**
 * 入口挂监听的对象，即 Worker 全局。
 *
 * @typedef {object} WorkerTarget
 * @property {(type: string, listener: (event: WorkerEvent) => void) => void} addEventListener
 * @property {(type: string, listener: (event: WorkerEvent) => void) => void} removeEventListener
 * @property {(message: object) => void} postMessage
 */

/**
 * 入口监听的事件里用得到的那几个成员。真实的事件对象是 `MessageEvent`、`ErrorEvent`、`PromiseRejectionEvent`。
 *
 * @typedef {object} WorkerEvent
 * @property {unknown} [data] `message` 收到的消息
 * @property {unknown} [reason] `unhandledrejection` 的拒绝原因
 * @property {unknown} [error] `error` 事件里未捕获的异常
 * @property {string} [message] `error` 事件里只有文案时的描述
 * @property {() => void} preventDefault
 */

/**
 * 自举：打开数据库，用 `env` 上的真实实现装配下载核心。
 *
 * 时钟和定时器都取自 `env`，`fetch` 也经 `env` 调用（保持 `this` 是 `env`）。`sleep` 没有传：
 * 核心的默认值就是真实的可中止等待，它用的是全局的 `setTimeout`，这里不重复实现一遍。
 * `env.indexedDB` 缺失时 `openDatabase` 会退到全局的 `indexedDB`，真实 Worker 里两者是同一个。
 *
 * @param {WorkerEnv} [env]
 * @returns {Promise<Core>}
 * @throws {DownloadError} 打不开数据库时 `ERR_STORAGE`
 */
export async function bootstrap(
  /** @type {WorkerEnv} */
  env = /** @type {WorkerEnv} */ (globalThis),
) {
  const db = await openDatabase(env.indexedDB)
  return createCore({
    store: createStore(db),
    // 没有 Web Locks 的环境里只剩标签页内防护
    locks: env.navigator?.locks ?? null,
    fetchImpl: (/** @type {Parameters<typeof fetch>} */ ...args) =>
      env.fetch(...args),
    now: () => env.performance.now(),
    setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) =>
      env.setTimeout(fn, ms),
    clearTimer: (/** @type {unknown} */ id) => env.clearTimeout(id),
    post: (message) => env.postMessage(message),
  })
}

/**
 * 在 `target` 上挂入口的四个监听，返回卸载函数。
 *
 * - `message`：交给核心。核心还没就绪的消息在这里等它，按到达顺序处理；自举失败之后到达的消息不再处理。
 * - `error`、`messageerror`、`unhandledrejection`：`preventDefault()` 之后向主线程发 `crash` 通知，带上仍登记为
 *   运行中的任务 id。同一个入口只发一次，之后再来什么都不再发。自举失败也走这条路径（那时没有事件可阻止）。
 *
 * `messageerror` 是消息反序列化失败（例如使用方传了不可结构化克隆的 `headers` 或 `fileHandle`），这条命令已经
 * 丢了，错误码用 `ERR_PROTOCOL`，文案说明原因。
 *
 * 崩溃之后监听仍然挂着：主线程收到通知就会终止这个 Worker，在那之前到达的消息照常交给核心。
 *
 * @param {Promise<Core>} corePromise `bootstrap()` 的结果；测试里也可以是包着现成核心的已落定的 promise
 * @param {WorkerTarget} target
 * @returns {() => void} 卸载函数，摘掉这四个监听
 */
export function install(corePromise, target) {
  /** @type {Core | null} 落定之后的核心；自举失败为 `null` */
  let core = null
  let crashed = false

  /** 发崩溃通知。`reason` 是事件里的原因或自举的错误；`preventDefault` 是事件自己的，自举失败时是空的 */
  const crash = (
    /** @type {() => void} */ preventDefault,
    /** @type {unknown} */ reason,
  ) => {
    if (crashed) return
    crashed = true
    // 阻止运行环境按默认方式处理：把未捕获的异常打印到控制台、让未处理的 rejection 终止进程
    preventDefault()
    target.postMessage({
      type: 'crash',
      ids: core?.getRunningIds() ?? [],
      error: serializeError(reason),
    })
  }

  /** 核心落定后的值：成功是核心，失败是 `null`。消息监听共用它 */
  const ready = corePromise.then(
    (value) => value,
    () => null,
  )
  /** @param {WorkerEvent} event */
  const onMessage = async (event) => {
    core ??= await ready
    core?.handleMessage(event.data)
  }
  /** @param {WorkerEvent} event */
  const onError = (event) =>
    crash(() => event.preventDefault(), event.error ?? event.message)
  /** @param {WorkerEvent} event */
  const onMessageError = (event) =>
    crash(
      () => event.preventDefault(),
      new DownloadError(
        'ERR_PROTOCOL',
        'The worker received a message that could not be deserialized',
      ),
    )
  /** @param {WorkerEvent} event */
  const onUnhandledRejection = (event) =>
    crash(() => event.preventDefault(), event.reason)

  target.addEventListener('message', onMessage)
  target.addEventListener('error', onError)
  target.addEventListener('messageerror', onMessageError)
  target.addEventListener('unhandledrejection', onUnhandledRejection)
  corePromise.catch((/** @type {unknown} */ error) => crash(() => {}, error))

  return () => {
    target.removeEventListener('message', onMessage)
    target.removeEventListener('error', onError)
    target.removeEventListener('messageerror', onMessageError)
    target.removeEventListener('unhandledrejection', onUnhandledRejection)
  }
}

// 被当作模块 Worker 加载时自举并安装。`self` 在 DOM 类型库里是 Window，按 Worker 全局断言一次。
// Node 里没有 `self`，这一段不执行，所以 `bootstrap` 和 `install` 可以在测试里直接 import 来驱动
if (typeof self !== 'undefined') {
  const worker = /** @type {unknown} */ (self)
  install(
    bootstrap(/** @type {WorkerEnv} */ (worker)),
    /** @type {WorkerTarget} */ (worker),
  )
}
