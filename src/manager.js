/**
 * 主线程侧的下载管理器：按需创建 Worker、收发命令、转发事件、维护运行中的任务，并在 Worker 失控时收场。
 *
 * 这里不碰文件系统和下载逻辑：目标文件句柄与运行参数在主线程这一侧解析好之后随 `start` 命令交给
 * Worker（方案 3.6）。浏览器全局一律经 `options.env ?? globalThis` 访问，测试里注入替身。
 *
 * 与 Worker 之间的约定（方案 3.5）：
 * - 每条命令带 `requestId`，应答经 `tracker` 交回发出它的那个 Promise。超时的请求以 `ERR_TIMEOUT` reject，
 *   之后到达的应答交给 `onLateReply`：以事件为准，只有 `start` 的清理上下文需要处理；
 * - Worker 事件原样转发给使用方，终态事件把任务移出运行集合；
 * - Worker 的 `error` 事件与 `crash` 通知走同一条路径 `handleCrash`：不重发任何命令，暂停运行中的任务，
 *   终止这个实例，下次调用时重建。
 */

import { DEFAULTS } from './defaults.js'
import { DownloadError, ERROR_CODES, toDownloadError } from './errors.js'
import { createEmitter } from './emitter.js'
import {
  TERMINAL_EVENTS,
  WORKER_EVENTS,
  createRequestTracker,
  deserializeError,
  serializeError,
} from './protocol.js'
import { ignore } from './worker/chunk.js'

/** @typedef {import('./types.js').CommandType} CommandType */
/** @typedef {import('./types.js').DownloadEventMap} DownloadEventMap */
/** @typedef {import('./types.js').DownloadManager} DownloadManager */
/** @typedef {import('./types.js').ManagerEnv} ManagerEnv */
/** @typedef {import('./types.js').ManagerOptions} ManagerOptions */
/** @typedef {import('./types.js').PermFileHandle} PermFileHandle */
/** @typedef {import('./types.js').RecordReply} RecordReply */
/** @typedef {import('./types.js').ReplyMessage} ReplyMessage */
/** @typedef {import('./types.js').RunningEntry} RunningEntry */
/** @typedef {import('./types.js').StartContext} StartContext */
/** @typedef {import('./types.js').StartResult} StartResult */
/** @typedef {import('./types.js').TaskDetail} TaskDetail */
/** @typedef {import('./types.js').TaskInfo} TaskInfo */
/** @typedef {import('./types.js').WorkerEventMessage} WorkerEventMessage */

/**
 * 当前环境是否具备库需要的全部能力：`FileSystemFileHandle`、`showDirectoryPicker` 或 `showSaveFilePicker`、
 * `Worker`、`indexedDB`、`AbortSignal.any`。`manager.start()` 的前置检查用的是同一个函数。
 *
 * @param {ManagerEnv} [env]
 * @returns {boolean}
 */
export function isSupported(env = /** @type {ManagerEnv} */ (globalThis)) {
  return Boolean(
    env.FileSystemFileHandle &&
    (env.showDirectoryPicker || env.showSaveFilePicker) &&
    env.Worker &&
    env.indexedDB &&
    env.AbortSignal?.any,
  )
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `postMessage` 抛出的异常变成这条请求的结局。载荷无法结构化克隆（例如 `headers` 里带了函数）
 * 是使用方的任务描述有问题，归 `ERR_INVALID_TASK`；其余按 Worker 故障处理。
 *
 * @param {unknown} error
 * @returns {DownloadError}
 */
function sendFailure(error) {
  if (error instanceof Error && error.name === 'DataCloneError') {
    return new DownloadError(
      'ERR_INVALID_TASK',
      'The command to the worker contains values that cannot be structured-cloned',
      { cause: error },
    )
  }
  return toDownloadError(error)
}

/**
 * `list` 应答的 `result` 必须是一个对象数组。
 *
 * @param {unknown} result
 * @returns {result is TaskInfo[]}
 */
function isTaskList(result) {
  return Array.isArray(result) && result.every(isPlainObject)
}

/**
 * `get` 应答的 `result` 必须是 `{ task, chunks }`：`task` 是快照或 `null`，`chunks` 是数组。
 *
 * @param {unknown} result
 * @returns {result is RecordReply}
 */
function isRecordReply(result) {
  return (
    isPlainObject(result) &&
    (result.task === null || isPlainObject(result.task)) &&
    Array.isArray(result.chunks)
  )
}

/**
 * `start` 应答的 `result` 必须是 `{ task, resumed, reset }`。
 *
 * @param {unknown} result
 * @returns {result is StartResult}
 */
function isStartResult(result) {
  return isPlainObject(result) && isPlainObject(result.task)
}

/**
 * 创建下载管理器。Worker 在第一次调用需要它的方法时才创建；崩溃之后在下次调用时重建。
 *
 * 选项在这里一次校验完：缺 `createWorker` 抛 `TypeError`，其余选项给了但类型不对同样抛 `TypeError`。
 *
 * @param {ManagerOptions} options
 * @returns {DownloadManager}
 * @throws {TypeError} 选项不合法
 */
export function createDownloadManager(options) {
  if (typeof options?.createWorker !== 'function') {
    throw new TypeError(
      'createDownloadManager() requires a createWorker() function',
    )
  }
  const {
    createWorker,
    pickerMode = 'directory',
    defaults = {},
    requestTimeoutMs = DEFAULTS.requestTimeoutMs,
    debug = false,
  } = options
  if (
    options.pickDirectory !== undefined &&
    typeof options.pickDirectory !== 'function'
  ) {
    throw new TypeError('pickDirectory must be a function')
  }
  if (pickerMode !== 'directory' && pickerMode !== 'save-file') {
    throw new TypeError("pickerMode must be 'directory' or 'save-file'")
  }
  if (!isPlainObject(defaults)) {
    throw new TypeError('defaults must be an object')
  }
  if (
    typeof requestTimeoutMs !== 'number' ||
    !Number.isFinite(requestTimeoutMs) ||
    requestTimeoutMs < 0
  ) {
    throw new TypeError('requestTimeoutMs must be a non-negative number')
  }
  const env = /** @type {ManagerEnv} */ (options.env ?? globalThis)

  const emitter = createEmitter({
    reportError: (error) => env.console?.error?.(error),
  })
  const tracker = createRequestTracker({
    timeoutMs: requestTimeoutMs,
    setTimer: (fn, ms) => env.setTimeout(fn, ms),
    clearTimer: (id) => env.clearTimeout(id),
  })
  tracker.onLateReply = onLateReply

  /** 当前 Worker 实例；崩溃处理之后为 `null`，下次调用时重建 */
  let workerRef = /** @type {Worker | null} */ (null)
  let destroyed = false
  /** @type {Map<string, RunningEntry>} 运行集合 */
  const running = new Map()
  /** @type {Set<string>} 启动中集合：从校验 id 之后到 `start` 应答之前 */
  const starting = new Set()
  /** @type {Map<string, FileSystemFileHandle>} 目标文件句柄，供 `isSameEntry` 检查 */
  const targetHandles = new Map()
  /** @type {Map<number, StartContext>} `start` 请求的清理上下文，键是 `requestId` */
  const startContexts = new Map()

  /** `debug` 打开时把收发的消息打到控制台 */
  const log = debug
    ? (/** @type {unknown[]} */ ...args) =>
        env.console?.log?.('[large-file-download-in-web]', ...args)
    : () => {}

  /**
   * @param {string} event
   * @param {unknown} payload
   */
  function emit(event, payload) {
    emitter.emit(event, payload)
  }

  /**
   * 按需创建 Worker 并挂上监听。监听里核对 `event.target === workerRef`，所以已终止的旧实例
   * 迟到的事件一律被丢弃，监听不必摘。
   *
   * @returns {Worker}
   * @throws {TypeError} `createWorker()` 返回的不是 Worker
   */
  function ensureWorker() {
    if (workerRef) return workerRef
    const worker = createWorker()
    if (
      !worker ||
      typeof worker.postMessage !== 'function' ||
      typeof worker.terminate !== 'function' ||
      typeof worker.addEventListener !== 'function'
    ) {
      throw new TypeError('createWorker() must return a Worker')
    }
    workerRef = worker
    worker.addEventListener('message', handleMessage)
    worker.addEventListener('error', handleWorkerError)
    return worker
  }

  /**
   * 向 Worker 发一条命令，返回它的应答。
   *
   * `onIssued` 在消息发出之前拿到 `requestId`：`start` 用它在消息出门之前登记清理上下文。
   * 消息发不出去时这条请求立刻以错误结束，不留悬挂的登记。
   *
   * @param {CommandType} type
   * @param {Record<string, unknown>} [payload]
   * @param {(requestId: number) => void} [onIssued]
   * @returns {Promise<unknown>} 应答的 `result`；失败时 reject `DownloadError`
   */
  function request(type, payload = {}, onIssued) {
    if (destroyed) return Promise.reject(new DownloadError('ERR_DESTROYED'))
    let worker
    try {
      worker = ensureWorker()
    } catch (error) {
      return Promise.reject(toDownloadError(error))
    }
    const { requestId, promise } = tracker.issue(type)
    const message = { ...payload, type, requestId }
    try {
      onIssued?.(requestId)
      worker.postMessage(message)
    } catch (error) {
      tracker.settle({
        type: 'reply',
        requestId,
        ok: false,
        error: serializeError(sendFailure(error)),
      })
    }
    log('→', message)
    return promise
  }

  /** @param {string} id @param {TaskInfo} task */
  function remember(id, task) {
    const entry = running.get(id)
    if (entry) entry.lastTask = task
  }

  /**
   * 任务不再运行：移出运行集合，目标文件句柄也随之释放。
   *
   * @param {string} id
   */
  function forget(id) {
    running.delete(id)
    targetHandles.delete(id)
  }

  /**
   * Worker 的 `message` 事件。
   *
   * @param {MessageEvent} event
   */
  function handleMessage(event) {
    if (event.target !== workerRef) return
    const message = event.data
    if (!message || typeof message !== 'object') return
    log('←', message)
    switch (message.type) {
      case 'reply': {
        tracker.settle(message)
        // Worker 理解不了的命令以 `ERR_PROTOCOL` 应答。它自己已经恢复，这里只告知一次，
        // 无论这条应答有没有匹配到在途请求
        if (
          message.ok === false &&
          message.error?.code === ERROR_CODES.ERR_PROTOCOL
        ) {
          emit('workererror', { error: deserializeError(message.error) })
        }
        return
      }
      case 'crash':
        handleCrash(deserializeError(message.error))
        return
      default:
        forwardEvent(message)
    }
  }

  /**
   * Worker 的 `error` 事件：脚本加载失败或未捕获异常，与 `crash` 通知走同一条路径。
   *
   * @param {ErrorEvent} event
   */
  function handleWorkerError(event) {
    if (event.target !== workerRef) return
    handleCrash(event.error ?? event.message)
  }

  /**
   * 转发 Worker 事件：载荷与 Worker 事件一致（去掉 `type`），错误对象还原成 `DownloadError`。
   * 终态事件把任务移出运行集合——先移出再通知，监听里同步重启同一任务不会被运行集合挡住。
   *
   * @param {WorkerEventMessage} message
   */
  function forwardEvent(message) {
    const { type, id } = message
    if (!WORKER_EVENTS.includes(type) || typeof id !== 'string') return
    /** @type {Record<string, any>} */
    const payload = { ...message }
    delete payload.type
    if (payload.error !== undefined) {
      payload.error = deserializeError(payload.error)
    }
    if (type === 'progress' && isPlainObject(payload.task)) {
      remember(id, /** @type {TaskInfo} */ (payload.task))
    }
    if (TERMINAL_EVENTS.includes(type)) forget(id)
    emit(type, payload)
  }

  /**
   * `start` 成功：任务加入运行集合，发 `started`。Worker 在应答之后才发第一个 `progress`，
   * 所以 `started` 总在它之前。
   *
   * @param {StartContext} context
   * @param {StartResult} result
   */
  function joinRun(context, result) {
    const { task, resumed, reset } = result
    running.set(context.id, { lastTask: task })
    if (context.fileHandle) {
      targetHandles.set(context.id, context.fileHandle)
    }
    emit('started', {
      id: context.id,
      task,
      resumed: resumed === true,
      reset: reset === true,
    })
  }

  /**
   * 启动失败的统一清理：本次创建的占位文件删掉。`ERR_TIMEOUT` 例外——超时后任务未必没启动，
   * 迟到的应答仍可能让它开始写这个文件。
   *
   * @param {StartContext} context
   * @param {DownloadError} error
   */
  function failStart(context, error) {
    if (context.createdNow && error.code !== ERROR_CODES.ERR_TIMEOUT) {
      const handle = /** @type {PermFileHandle} */ (context.fileHandle)
      if (handle.remove) ignore(handle.remove())
    }
  }

  /**
   * 超时之后才到达的应答。请求的 Promise 早已 reject，这里不改它的结局：
   * `pause`、`cancel`、`list`、`get` 以事件为准，一律丢弃；`start` 的清理上下文还登记着才处理，
   * 取不到（从未登记，或已被 `handleCrash`、`destroy()` 清空）同样丢弃。
   *
   * @param {CommandType} type
   * @param {ReplyMessage} reply
   */
  function onLateReply(type, reply) {
    if (type !== 'start') return
    const requestId = reply.requestId
    if (requestId === null) return
    const context = startContexts.get(requestId)
    if (context === undefined) return
    startContexts.delete(requestId)
    if (reply.ok) {
      const result = reply.result
      if (isStartResult(result)) {
        joinRun(context, result)
        return
      }
      // 成功应答却不是约定的形状，按协议错误收场
      const error = new DownloadError(
        'ERR_PROTOCOL',
        'The worker sent a malformed start reply',
      )
      failStart(context, error)
      emit('workererror', { error })
      return
    }
    const error = deserializeError(reply.error)
    failStart(context, error)
    emit('workererror', { error })
  }

  /**
   * Worker 失控（`error` 事件或 `crash` 通知）：了结在途请求、告知使用方、暂停运行中的任务，
   * 终止这个实例。不重发任何命令。占位文件不在这里删：记录还在，之后 `cancel()` 会按 `owned` 处理。
   *
   * 幂等：同一实例的 `error` 事件与 `crash` 通知先后到达时只处理第一个。做法是先置空引用再做后面的动作。
   * 在途请求先于 `workererror` 了结：引用置空之后监听里就可以用重建的 Worker 发请求，
   * 那些请求不属于这次崩溃，不能被 `rejectAll` 一并 reject。
   *
   * @param {unknown} reason 通知里的错误，或 `error` 事件里的异常与文案
   */
  function handleCrash(reason) {
    const worker = workerRef
    if (!worker) return
    workerRef = null
    tracker.rejectAll(new DownloadError('ERR_WORKER'))
    emit('workererror', { error: toDownloadError(reason) })
    const paused = new DownloadError('ERR_WORKER')
    for (const [id, entry] of running) {
      emit('paused', {
        id,
        task: entry.lastTask,
        reason: 'error',
        error: paused,
      })
    }
    running.clear()
    targetHandles.clear()
    startContexts.clear()
    worker.terminate()
  }

  /**
   * 经 Worker 读取一条记录；没有记录时 `task` 为 `null`。
   *
   * @param {string} id
   * @returns {Promise<RecordReply>}
   */
  function readRecord(id) {
    return request('get', { id }).then((result) => {
      if (!isRecordReply(result)) {
        throw new DownloadError(
          'ERR_PROTOCOL',
          'The worker sent a malformed record reply',
        )
      }
      return result
    })
  }

  /**
   * 剥离 `get` 应答里不对外的 `fileHandle` 与 `owned`。
   *
   * @param {TaskDetail} task
   * @returns {TaskInfo}
   */
  function toPublicTask(task) {
    /** @type {Record<string, any>} */
    const info = { ...task }
    delete info.fileHandle
    delete info.owned
    return /** @type {TaskInfo} */ (info)
  }

  /**
   * 未完成的任务，按 `createdAt` 升序。
   *
   * @returns {Promise<TaskInfo[]>}
   */
  function listTasks() {
    return request('list').then((tasks) => {
      if (!isTaskList(tasks)) {
        throw new DownloadError(
          'ERR_PROTOCOL',
          'The worker sent a malformed task list',
        )
      }
      return tasks.map(toPublicTask)
    })
  }

  /**
   * @param {string} id
   * @returns {Promise<TaskInfo | null>}
   */
  function getTask(id) {
    return readRecord(id).then((record) =>
      record.task === null ? null : toPublicTask(record.task),
    )
  }

  /**
   * 订阅事件，返回取消监听的函数。
   *
   * @template {keyof DownloadEventMap} K
   * @param {K} event
   * @param {(payload: DownloadEventMap[K]) => void} listener
   * @returns {() => void}
   */
  function on(event, listener) {
    return emitter.on(event, (payload) =>
      listener(/** @type {DownloadEventMap[K]} */ (payload)),
    )
  }

  /**
   * 对运行中的任务发 `paused(reason: 'user')`，终止 Worker，清空监听。记录保留，之后可以新建 manager 续传。
   * 再调用任何方法都以 `ERR_DESTROYED` reject。
   */
  function destroy() {
    if (destroyed) return
    destroyed = true
    for (const [id, entry] of running) {
      emit('paused', { id, task: entry.lastTask, reason: 'user' })
    }
    tracker.rejectAll(new DownloadError('ERR_DESTROYED'))
    running.clear()
    targetHandles.clear()
    starting.clear()
    startContexts.clear()
    const worker = workerRef
    workerRef = null
    worker?.terminate()
    emitter.clear()
  }

  /** @type {Omit<DownloadManager, 'start' | 'resume' | 'pause' | 'cancel'>} */
  const manager = {
    defaults,
    listTasks,
    getTask,
    on,
    destroy,
  }
  return /** @type {DownloadManager} */ (manager)
}
