/**
 * 主线程侧的下载管理器：决定每个任务写到哪个文件，按需创建 Worker、收发命令、转发事件、维护运行中的任务，
 * 并在 Worker 失控时收场。
 *
 * 这里不碰下载逻辑：`start()` 只做方案 3.6 的句柄来源判定，并定下新任务的写入方式与落盘机制
 * （分块直写时由它建分块目录）；`cancel()` 只决定要不要删目标文件与分块目录。下载、落库、写入、清理都在
 * Worker 里。浏览器全局一律经 `options.env ?? globalThis` 访问，测试里注入替身。
 *
 * 与 Worker 之间的约定（方案 3.5）：
 * - 每条命令带 `requestId`，应答经 `tracker` 交回发出它的那个 Promise。超时的请求以 `ERR_TIMEOUT` reject，
 *   之后到达的应答交给 `onLateReply`：以事件为准，只有 `start` 的清理上下文需要处理；
 * - Worker 事件转发给使用方（只有 Worker 补发的、不带 `task` 的 `paused` 会被补上快照），终态事件把任务移出运行集合；
 * - Worker 的 `error` 事件与 `crash` 通知走同一条路径 `handleCrash`：不重发任何命令，暂停运行中的任务，
 *   终止这个实例，下次调用时重建。
 */

import { CONSTANTS, DEFAULTS, resolveRunOptions } from './defaults.js'
import {
  DownloadError,
  ERROR_CODES,
  ignore,
  toDownloadError,
} from './errors.js'
import { createEmitter } from './emitter.js'
import {
  TERMINAL_EVENTS,
  WORKER_EVENTS,
  createRequestTracker,
  deserializeError,
  serializeError,
} from './protocol.js'

/** @typedef {import('./types.js').CancelReply} CancelReply */
/** @typedef {import('./types.js').CommandType} CommandType */
/** @typedef {import('./types.js').DirectLayout} DirectLayout */
/** @typedef {import('./types.js').DownloadEventMap} DownloadEventMap */
/** @typedef {import('./types.js').DownloadManager} DownloadManager */
/** @typedef {import('./types.js').DownloadTask} DownloadTask */
/** @typedef {import('./types.js').ManagerEnv} ManagerEnv */
/** @typedef {import('./types.js').ManagerOptions} ManagerOptions */
/** @typedef {import('./types.js').PauseReply} PauseReply */
/** @typedef {import('./types.js').PermDirectoryHandle} PermDirectoryHandle */
/** @typedef {import('./types.js').PermFileHandle} PermFileHandle */
/** @typedef {import('./types.js').PermissionMethods} PermissionMethods */
/** @typedef {import('./types.js').RecordReply} RecordReply */
/** @typedef {import('./types.js').ReplyMessage} ReplyMessage */
/** @typedef {import('./types.js').ResumeOptions} ResumeOptions */
/** @typedef {import('./types.js').RunningEntry} RunningEntry */
/** @typedef {import('./types.js').StartContext} StartContext */
/** @typedef {import('./types.js').StartResult} StartResult */
/** @typedef {import('./types.js').TaskDetail} TaskDetail */
/** @typedef {import('./types.js').TaskInfo} TaskInfo */
/** @typedef {import('./types.js').WriteMode} WriteMode */
/** @typedef {import('./types.js').WorkerEventMessage} WorkerEventMessage */

/** `fetch` 的 `credentials` 的全部取值 */
const CREDENTIALS = ['omit', 'same-origin', 'include']

/**
 * 当前环境是否具备库需要的全部能力：`FileSystemFileHandle`、`showDirectoryPicker` 或 `showSaveFilePicker`、
 * `Worker`、`indexedDB`、`AbortSignal.any`。`start()` 的前置检查用的是同一个函数。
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
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

/**
 * 异常的名字（`NotFoundError`、`NotAllowedError`……）。不是带名字的对象时是空串。
 *
 * @param {unknown} error
 * @returns {string}
 */
function errorName(error) {
  return isObject(error) && typeof error.name === 'string' ? error.name : ''
}

/**
 * @param {string} message
 * @param {unknown} [cause] 引发它的原始异常
 * @returns {DownloadError}
 */
function invalidTask(message, cause) {
  return new DownloadError('ERR_INVALID_TASK', message, { cause })
}

/**
 * 任务描述的入口校验。它在一切副作用之前：此时没有碰任何句柄、没有弹任何选择器、没有向 Worker 发消息。
 * 运行参数的校验（`resolveRunOptions`）紧随其后。
 *
 * @param {DownloadTask} task
 * @throws {DownloadError} `ERR_INVALID_TASK`
 */
function validateTaskInput(task) {
  if (!isObject(task)) throw invalidTask('The task must be an object')
  if (!isNonEmptyString(task.id)) {
    throw invalidTask('The task needs a non-empty id')
  }
  if (!isNonEmptyString(task.url)) {
    throw invalidTask('The task needs a non-empty url')
  }
  if (
    task.pickerMode !== undefined &&
    task.pickerMode !== 'directory' &&
    task.pickerMode !== 'save-file'
  ) {
    throw invalidTask("pickerMode must be 'directory' or 'save-file'")
  }
  if (
    task.writeMode !== undefined &&
    task.writeMode !== 'direct' &&
    task.writeMode !== 'buffered'
  ) {
    throw invalidTask("writeMode must be 'direct' or 'buffered'")
  }
  if (
    task.fileSize != null &&
    !(Number.isSafeInteger(task.fileSize) && task.fileSize >= 0)
  ) {
    throw invalidTask(
      `fileSize must be a non-negative integer, got ${task.fileSize}`,
    )
  }
  if (task.headers !== undefined && !isObject(task.headers)) {
    throw invalidTask('headers must be an object')
  }
  if (
    task.credentials !== undefined &&
    !CREDENTIALS.includes(task.credentials)
  ) {
    throw invalidTask('credentials must be omit, same-origin or include')
  }
  if (
    task.fileHandle !== undefined &&
    typeof task.fileHandle?.getFile !== 'function'
  ) {
    throw invalidTask('fileHandle must be a FileSystemFileHandle')
  }
  if (
    task.directoryHandle !== undefined &&
    typeof task.directoryHandle?.getFileHandle !== 'function'
  ) {
    throw invalidTask('directoryHandle must be a FileSystemDirectoryHandle')
  }
}

/**
 * 新建任务时文件名的校验。浏览器的 `getFileHandle` 对这些名字抛的是原始的 `TypeError`，
 * 所以在弹任何选择器之前就拦下。
 *
 * @param {unknown} name
 * @throws {DownloadError} `ERR_INVALID_TASK`
 */
function validateFileName(name) {
  if (
    !isNonEmptyString(name) ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\')
  ) {
    throw invalidTask(
      'fileName must be a non-empty string without path separators',
    )
  }
}

/**
 * 分块目录的名字：`<文件名的前缀>.<uuid 去掉连字符后的前 8 位><CONSTANTS.PARTS_DIR_SUFFIX>`。
 *
 * 前缀取 `fileName` 开头的码点，按 UTF-8 计不超过 `CONSTANTS.PARTS_PREFIX_MAX_BYTES` 字节，不把一个字符切成
 * 两半（按码点截，不按码元截）。留一段文件名而不是只用随机串，是为了残留的分块目录能被认出是哪个下载的。
 * 整个名字不超过 48 + 1 + 8 + 6 = 63 字节，常见文件系统对单个名字的 255 字节上限碰不到。
 *
 * @param {string} fileName
 * @param {string} uuid `crypto.randomUUID()` 的结果
 * @returns {string}
 */
export function partsDirectoryName(fileName, uuid) {
  const encoder = new TextEncoder()
  let prefix = ''
  let bytes = 0
  for (const point of fileName) {
    const size = encoder.encode(point).byteLength
    if (bytes + size > CONSTANTS.PARTS_PREFIX_MAX_BYTES) break
    prefix += point
    bytes += size
  }
  const tag = uuid.replace(/-/g, '').slice(0, 8)
  return `${prefix}.${tag}${CONSTANTS.PARTS_DIR_SUFFIX}`
}

/**
 * 选择器与文件系统操作抛出的异常的归类：用户关掉选择器是 `ERR_PICKER_ABORTED`；其余（权限被拒、
 * 浏览器不支持的操作）都按权限处理，带 `cause`。
 *
 * @param {unknown} error
 * @returns {DownloadError}
 */
function denied(error) {
  if (errorName(error) === 'AbortError') {
    return new DownloadError('ERR_PICKER_ABORTED', undefined, { cause: error })
  }
  return new DownloadError('ERR_PERMISSION_DENIED', undefined, { cause: error })
}

/**
 * 目录的 `getFileHandle` 抛出的异常的归类：浏览器拒绝这个名字 → `ERR_INVALID_TASK`；
 * 没有权限 → `ERR_PERMISSION_DENIED`（带 `cause`）。
 *
 * @param {unknown} error
 * @returns {DownloadError}
 */
function directoryFailure(error) {
  if (errorName(error) === 'TypeError') {
    return invalidTask('The browser rejected the file name', error)
  }
  return denied(error)
}

/**
 * `postMessage` 抛出的异常变成这条请求的结局。载荷无法结构化克隆（例如 `headers` 里带了函数）
 * 是使用方的任务描述有问题，归 `ERR_INVALID_TASK`；其余按 Worker 故障处理。
 *
 * @param {unknown} error
 * @returns {DownloadError}
 */
function sendFailure(error) {
  if (errorName(error) === 'DataCloneError') {
    return new DownloadError(
      'ERR_INVALID_TASK',
      'The command to the worker contains values that cannot be structured-cloned',
      { cause: error },
    )
  }
  return toDownloadError(error)
}

/** `debug` 日志里代替敏感值的占位符 */
const REDACTED = '<redacted>'

/**
 * 下载地址给 `debug` 日志用的写法：查询串与片段换成占位符，之前的原样保留。
 *
 * @param {string} url
 * @returns {string}
 */
function redactUrl(url) {
  const cut = url.search(/[?#]/)
  return cut < 0 ? url : `${url.slice(0, cut + 1)}${REDACTED}`
}

/**
 * 请求头给 `debug` 日志用的写法：只留键名。`Authorization` 之外还可能有别的凭证（`Cookie`、签名头），
 * 不逐个判断，值一律换成占位符。
 *
 * @param {Record<string, unknown>} headers
 * @returns {Record<string, string>}
 */
function redactHeaders(headers) {
  /** @type {Record<string, string>} */
  const redacted = {}
  for (const key of Object.keys(headers)) redacted[key] = REDACTED
  return redacted
}

/**
 * 消息给 `debug` 日志用的副本：`task` 里的 `url`、`headers` 按上面的写法替换，其余原样；
 * 不带 `task` 的消息原样返回。只影响打印，发给 Worker 的消息不变。
 *
 * 库不把下载地址与请求头落盘（方案 3.13 第 10 条），调试日志里也不该有：地址常带签名，请求头常带
 * `Authorization`，而控制台会被截图、录屏、贴进 issue。
 *
 * @param {Record<string, any>} message
 * @returns {Record<string, any>}
 */
function forLog(message) {
  const task = message.task
  if (!isObject(task)) return message
  /** @type {Record<string, any>} */
  const logged = { ...task }
  if (typeof task.url === 'string') logged.url = redactUrl(task.url)
  if (isObject(task.headers)) logged.headers = redactHeaders(task.headers)
  return { ...message, task: logged }
}

/**
 * `list` 应答的 `result` 必须是一个对象数组。
 *
 * @param {unknown} result
 * @returns {result is TaskInfo[]}
 */
function isTaskList(result) {
  return Array.isArray(result) && result.every(isObject)
}

/**
 * `get` 应答的 `result` 必须是 `{ task, chunks }`：没有记录时 `task` 是 `null`，否则是带句柄与 `owned` 的快照；
 * `chunks` 是数组。
 *
 * @param {unknown} result
 * @returns {result is RecordReply}
 */
function isRecordReply(result) {
  if (!isObject(result) || !Array.isArray(result.chunks)) return false
  const task = result.task
  if (task === null) return true
  return (
    isObject(task) &&
    isObject(task.fileHandle) &&
    typeof task.owned === 'boolean'
  )
}

/**
 * `start` 应答的 `result` 必须是 `{ task, resumed, reset }`。
 *
 * @param {unknown} result
 * @returns {result is StartResult}
 */
function isStartResult(result) {
  return isObject(result) && isObject(result.task)
}

/**
 * `pause` 应答的 `result` 必须是 `{ task, outcome? }`：`task` 是快照或 `null`，`outcome` 只可能是 `'completed'`。
 *
 * @param {unknown} result
 * @returns {result is PauseReply}
 */
function isPauseReply(result) {
  if (!isObject(result) || !('task' in result)) return false
  if (result.task !== null && !isObject(result.task)) return false
  return result.outcome === undefined || result.outcome === 'completed'
}

/**
 * `cancel` 应答的 `result` 必须是 `{ fileRemoved, outcome?, partsRemoved? }`：`fileRemoved` 是布尔值，
 * `outcome` 只可能是 `'completed'`，`partsRemoved`（只有分块直写的任务带）可以缺省，出现时必须是布尔值。
 *
 * @param {unknown} result
 * @returns {result is CancelReply}
 */
function isCancelReply(result) {
  return (
    isObject(result) &&
    typeof result.fileRemoved === 'boolean' &&
    (result.outcome === undefined || result.outcome === 'completed') &&
    (result.partsRemoved === undefined ||
      typeof result.partsRemoved === 'boolean')
  )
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
    pickDirectory,
    pickerMode = 'directory',
    writeMode = 'direct',
    defaults = {},
    requestTimeoutMs = DEFAULTS.requestTimeoutMs,
    debug = false,
  } = options
  if (pickDirectory !== undefined && typeof pickDirectory !== 'function') {
    throw new TypeError('pickDirectory must be a function')
  }
  if (pickerMode !== 'directory' && pickerMode !== 'save-file') {
    throw new TypeError("pickerMode must be 'directory' or 'save-file'")
  }
  if (writeMode !== 'direct' && writeMode !== 'buffered') {
    throw new TypeError("writeMode must be 'direct' or 'buffered'")
  }
  if (!isObject(defaults)) {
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
  /** @type {Map<string, FileSystemFileHandle>} 运行中与启动中任务的目标文件句柄，供 `isSameEntry` 检查 */
  const targetHandles = new Map()
  /** @type {Map<number, StartContext>} `start` 请求的清理上下文，键是 `requestId` */
  const startContexts = new Map()

  /** `debug` 打开时把收发的消息打到控制台；下载地址的查询串与请求头的值先打成占位符（`forLog`） */
  const log = debug
    ? (/** @type {unknown[]} */ ...args) =>
        env.console?.log?.('[any-dl]', ...args)
    : () => {}

  /**
   * @param {string} event
   * @param {unknown} payload
   */
  function emit(event, payload) {
    emitter.emit(event, payload)
  }

  /** manager 已销毁时，进行到一半的启动以 `ERR_DESTROYED` 结束 */
  function assertAlive() {
    if (destroyed) throw new DownloadError('ERR_DESTROYED')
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
    log('→', forLog(message))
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
    log('←', forLog(message))
    switch (message.type) {
      case 'reply': {
        tracker.settle(message)
        joinLiveStart(message)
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
   * 只有一种事件会被改写：运行中的任务被取消、清理又落库失败时 Worker 补发的 `paused`。连记录都没读到的话
   * 它不带快照，这里用记住的最近一次快照补上 `task`，与 `destroy()`、`handleCrash()` 是同一个做法；
   * 对使用方 `paused` 里的 `task` 仍然必有。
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
    if (type === 'progress' && isObject(payload.task)) {
      remember(id, /** @type {TaskInfo} */ (payload.task))
    }
    // 要赶在移出运行集合之前取：快照记在运行集合的条目上
    if (type === 'paused' && !isObject(payload.task)) {
      const lastTask = running.get(id)?.lastTask
      if (lastTask) payload.task = lastTask
    }
    if (TERMINAL_EVENTS.includes(type)) forget(id)
    emit(type, payload)
  }

  /**
   * `start` 成功：任务加入运行集合，发 `started`。正常应答在到达的那一刻由 `joinLiveStart` 同步调用，
   * 迟到的成功应答由 `onLateReply` 调用。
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
   * 一条 `start` 请求的上下文用不到了：应答已被处理，或者请求以 `ERR_TIMEOUT` 之外的原因结束。
   *
   * @param {number} requestId
   */
  function releaseStartContext(requestId) {
    startContexts.delete(requestId)
  }

  /**
   * 没有超时的 `start` 请求等到了成功应答：当场让任务进入运行。
   *
   * 放在消息处理器里，而不是 `start()` 的续体里，为的是不依赖消息的调度：无论 Worker 的下一条事件
   * 什么时候到，`started` 都先于它。形状不对的成功应答不在这里处理，由 `start()` 的续体按协议错误收场。
   *
   * 只处理没有超时的请求：超时请求的应答由 `tracker` 先交给 `onLateReply`，上下文在那里已经释放，
   * 这里查不到；同一条应答再次到达时同样查不到，不会重复发 `started`。
   *
   * @param {ReplyMessage} message
   */
  function joinLiveStart(message) {
    const requestId = message.requestId
    if (typeof requestId !== 'number') return
    const context = startContexts.get(requestId)
    if (context === undefined || !message.ok) return
    const result = message.result
    if (!isStartResult(result)) return
    releaseStartContext(requestId)
    // 先移出启动中集合再发事件：监听里对它调 pause() 不会被当成启动中
    starting.delete(context.id)
    joinRun(context, result)
  }

  /**
   * 启动失败的统一清理：本次创建的占位文件、本次创建的（此时是空的）分块目录删掉。`ERR_TIMEOUT` 例外——
   * 超时后任务未必没启动，迟到的应答仍可能让它开始往这个文件、这个目录里写。
   *
   * 删分块目录只看 `partsName` 是否非空（它非空就表示目录是这次 `start()` 建的），不看 `createdNow`：
   * `overwrite: true` 拿到的是目录里原有的文件、「同时给两个句柄」的任务走 `task.fileHandle` 那一支，
   * 这两类任务的 `createdNow` 都是假，启动失败时同样不能把空分块目录留在使用方的目录里。
   *
   * @param {StartContext} context
   * @param {DownloadError} error
   */
  function failStart(context, error) {
    if (error.code === ERROR_CODES.ERR_TIMEOUT) return
    if (context.createdNow) {
      const handle = /** @type {PermFileHandle} */ (context.fileHandle)
      if (handle.remove) ignore(handle.remove())
    }
    if (context.partsName !== null) {
      const directory = /** @type {PermDirectoryHandle} */ (
        context.partsDirectory
      )
      ignore(directory.removeEntry(context.partsName))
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
    releaseStartContext(requestId)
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
   * 确认句柄有读写权限：先查，未授予再向用户申请。查询或申请抛错、申请之后仍未授予，都是
   * `ERR_PERMISSION_DENIED`（抛错时带 `cause`）。
   *
   * 按规范 `mode` 缺省是 `'read'`，查到的是只读授权，所以两处都写明 `'readwrite'`。
   * 两个方法都没有的浏览器里无从检查，放行：之后的写入会以 `ERR_PERMISSION_DENIED` 或 `ERR_WRITE_FAILED` 结束任务。
   *
   * @param {FileSystemHandle} handle
   * @returns {Promise<void>}
   * @throws {DownloadError} `ERR_PERMISSION_DENIED`
   */
  async function ensurePermission(handle) {
    const target = /** @type {PermissionMethods} */ (handle)
    if (!target.queryPermission && !target.requestPermission) return
    const descriptor = { mode: 'readwrite' }
    /** @type {PermissionState | undefined} */
    let state
    try {
      if (target.queryPermission) {
        state = await target.queryPermission(descriptor)
      }
      if (state !== 'granted' && target.requestPermission) {
        state = await target.requestPermission(descriptor)
      }
    } catch (error) {
      throw new DownloadError('ERR_PERMISSION_DENIED', undefined, {
        cause: error,
      })
    }
    if (state !== 'granted') throw new DownloadError('ERR_PERMISSION_DENIED')
    assertAlive()
  }

  /**
   * 目标文件是否存在：`getFile()`，`NotFoundError` 视为不存在。
   *
   * @param {FileSystemFileHandle} handle
   * @returns {Promise<boolean>}
   * @throws {DownloadError} `ERR_INVALID_TASK`：句柄读不了（不是 `NotFoundError`）
   */
  async function exists(handle) {
    try {
      await handle.getFile()
      return true
    } catch (error) {
      if (errorName(error) === 'NotFoundError') return false
      throw invalidTask('The target file cannot be read', error)
    }
  }

  /**
   * 新建任务的目录来源：使用方自己给了目录句柄就直接用，不再弹选择器；否则调 manager 选项
   * `pickDirectory`，没给就是全局的 `showDirectoryPicker({ mode: 'readwrite' })`，函数不存在是 `ERR_NOT_SUPPORTED`。
   *
   * @param {DownloadTask} task
   * @returns {Promise<FileSystemDirectoryHandle>}
   * @throws {DownloadError} `ERR_NOT_SUPPORTED`、`ERR_PICKER_ABORTED`、`ERR_PERMISSION_DENIED`
   */
  async function pickDirectoryHandle(task) {
    if (task.directoryHandle) return task.directoryHandle
    let handle
    try {
      if (pickDirectory) {
        handle = await pickDirectory()
      } else {
        const picker = env.showDirectoryPicker
        if (typeof picker !== 'function') {
          throw new DownloadError('ERR_NOT_SUPPORTED')
        }
        handle = await picker.call(env, { mode: 'readwrite' })
      }
    } catch (error) {
      throw error instanceof DownloadError ? error : denied(error)
    }
    if (!isObject(handle) || typeof handle.getFileHandle !== 'function') {
      throw new DownloadError(
        'ERR_NOT_SUPPORTED',
        'The directory picker did not return a directory handle',
      )
    }
    assertAlive()
    return /** @type {FileSystemDirectoryHandle} */ (handle)
  }

  /**
   * 另存为：`showSaveFilePicker({ suggestedName })`，同名文件由浏览器自己与用户确认；函数不存在是 `ERR_NOT_SUPPORTED`。
   *
   * @param {string} fileName
   * @returns {Promise<FileSystemFileHandle>}
   * @throws {DownloadError} `ERR_NOT_SUPPORTED`、`ERR_PICKER_ABORTED`、`ERR_PERMISSION_DENIED`
   */
  async function pickFileHandle(fileName) {
    if (typeof env.showSaveFilePicker !== 'function') {
      throw new DownloadError('ERR_NOT_SUPPORTED')
    }
    let handle
    try {
      handle = await env.showSaveFilePicker({ suggestedName: fileName })
    } catch (error) {
      throw denied(error)
    }
    if (!isObject(handle) || typeof handle.getFile !== 'function') {
      throw new DownloadError(
        'ERR_NOT_SUPPORTED',
        'The file picker did not return a file handle',
      )
    }
    assertAlive()
    return /** @type {FileSystemFileHandle} */ (handle)
  }

  /**
   * 在目录里找目标文件。先不创建地找：找不到再由本库创建（之后失败时要删掉它）；找到了，`overwrite`
   * 为真就用它，否则是 `ERR_FILE_EXISTS`。`getFileHandle` 抛出的异常在这里归类。
   *
   * @param {FileSystemDirectoryHandle} directoryHandle
   * @param {string} fileName
   * @param {boolean} overwrite
   * @returns {Promise<{ fileHandle: FileSystemFileHandle, createdNow: boolean }>}
   * @throws {DownloadError} `ERR_FILE_EXISTS`、`ERR_INVALID_TASK`、`ERR_PERMISSION_DENIED`
   */
  async function openInDirectory(directoryHandle, fileName, overwrite) {
    const directory = /** @type {any} */ (directoryHandle)
    let handle
    try {
      handle = await directory.getFileHandle(fileName)
    } catch (error) {
      if (errorName(error) !== 'NotFoundError') throw directoryFailure(error)
      try {
        handle = await directory.getFileHandle(fileName, { create: true })
      } catch (createError) {
        throw directoryFailure(createError)
      }
      return {
        fileHandle: /** @type {FileSystemFileHandle} */ (handle),
        createdNow: true,
      }
    }
    if (!overwrite) {
      throw new DownloadError('ERR_FILE_EXISTS')
    }
    return {
      fileHandle: /** @type {FileSystemFileHandle} */ (handle),
      createdNow: false,
    }
  }

  /**
   * 决定目标文件，方案 3.6 的句柄来源判定：记录里的句柄 > `task.fileHandle` > 目录模式 / 另存为。
   * 记录里的句柄优先，因为已写入的字节在那个文件里。
   *
   * 新建任务三种来源都要定 `owned`：文件是本库这次创建的，或者现在还不存在（首次合并才会写进内容），
   * 文件里的内容才归本库所有。
   *
   * 随结果一起给出「目标文件所在目录」的句柄，新建的分块直写任务把分块目录建在它里面：目录模式本来就在手里
   * （`pickDirectoryHandle()` 的返回值），直接给 `fileHandle` 的任务取 `task.directoryHandle`，另存为拿不到，是 `null`。
   * 续传时分块直写的记录带着记录里的目录句柄——续传要凭它找回分块目录；它的权限先于文件句柄确认
   * （先目录、后文件）：目录拿到读写授权之后，里面的文件句柄通常一查就是已授予，不再多弹一个框；
   * 目录被拒时这一步还没碰文件句柄。
   *
   * @param {DownloadTask} task
   * @param {TaskDetail | null} stored 记录的快照；没有记录为 `null`
   * @returns {Promise<{ fileHandle: FileSystemFileHandle, owned: boolean, createdNow: boolean, directoryHandle: FileSystemDirectoryHandle | null }>}
   * @throws {DownloadError}
   */
  async function resolveFileHandle(task, stored) {
    if (stored) {
      const fileHandle = /** @type {FileSystemFileHandle} */ (stored.fileHandle)
      const directoryHandle =
        stored.directLayout === 'chunked'
          ? (stored.directoryHandle ?? null)
          : null
      if (directoryHandle) {
        await ensurePermission(directoryHandle)
      }
      await ensurePermission(fileHandle)
      return {
        fileHandle,
        owned: stored.owned === true,
        createdNow: false,
        directoryHandle,
      }
    }
    if (task.fileHandle) {
      const fileHandle = task.fileHandle
      return {
        fileHandle,
        owned: !(await exists(fileHandle)),
        createdNow: false,
        directoryHandle: task.directoryHandle ?? null,
      }
    }
    // 使用方自己拿着目录句柄时走目录模式，不看 `pickerMode`
    const mode = task.directoryHandle
      ? 'directory'
      : (task.pickerMode ?? pickerMode)
    /** @type {FileSystemFileHandle} */
    let fileHandle
    let createdNow = false
    /** @type {FileSystemDirectoryHandle | null} */
    let directoryHandle = null
    if (mode === 'directory') {
      directoryHandle = await pickDirectoryHandle(task)
      // 先拿权限，再碰目录：权限失效时目录里不会多出任何东西
      await ensurePermission(directoryHandle)
      const opened = await openInDirectory(
        directoryHandle,
        /** @type {string} */ (task.fileName),
        task.overwrite === true,
      )
      fileHandle = opened.fileHandle
      createdNow = opened.createdNow
    } else {
      fileHandle = await pickFileHandle(/** @type {string} */ (task.fileName))
      await ensurePermission(fileHandle)
    }
    const owned = createdNow || !(await exists(fileHandle))
    return { fileHandle, owned, createdNow, directoryHandle }
  }

  /**
   * 生成一个 uuid：分块目录名字里的随机部分。取自 `env.crypto`，没注入时用全局的 `crypto`。
   *
   * @returns {string}
   * @throws {DownloadError} `ERR_NOT_SUPPORTED`：环境里没有 `randomUUID()`
   */
  function randomUuid() {
    const source = env.crypto ?? globalThis.crypto
    if (typeof source?.randomUUID !== 'function') {
      throw new DownloadError(
        'ERR_NOT_SUPPORTED',
        'crypto.randomUUID() is not available in this context',
      )
    }
    return source.randomUUID()
  }

  /**
   * 目标文件不能与本管理器另一个运行中或启动中的任务相同。
   *
   * @param {string} id
   * @param {FileSystemFileHandle} fileHandle
   * @returns {Promise<void>}
   * @throws {DownloadError} `ERR_FILE_IN_USE`
   */
  async function assertNotInUse(id, fileHandle) {
    for (const [otherId, otherHandle] of targetHandles) {
      if (otherId === id) continue
      let same
      try {
        same = await fileHandle.isSameEntry(otherHandle)
      } catch (error) {
        throw invalidTask('The target file handle cannot be compared', error)
      }
      if (same) throw new DownloadError('ERR_FILE_IN_USE')
    }
  }

  /**
   * 新建或继续一个任务：决定目标文件与写入方式，向 Worker 发 `start`，应答之后任务进入运行。
   *
   * 清理上下文在 `start` 消息发出之前登记。请求以 `ERR_TIMEOUT` 之外的错误结束时上下文随即可删；
   * `ERR_TIMEOUT` 时保留——迟到的应答到达时仍要能找到占位文件与分块目录（`onLateReply`）。
   *
   * 写入方式（方案 3.6）：有记录时由记录决定，使用方给的 `writeMode` 原样下发，Worker 拿它核对是否与记录一致；
   * 没有记录时 `requested = task.writeMode ?? 管理器选项 ?? 'direct'`，`'buffered'` 就是缓冲写盘，
   * `'direct'` 按拿不拿得到目录句柄定落盘机制——拿得到是分块直写，分块目录在目标文件之后、发消息之前建出来。
   *
   * @param {DownloadTask} task
   * @param {{ requireRecord?: boolean }} [control] `requireRecord`：没有记录时以 `ERR_TASK_NOT_FOUND` 结束（`resume()` 用）
   * @returns {Promise<TaskInfo>} 应答里的快照
   * @throws {DownloadError}
   */
  async function start(task, { requireRecord = false } = {}) {
    if (destroyed) throw new DownloadError('ERR_DESTROYED')
    if (!isSupported(env)) throw new DownloadError('ERR_NOT_SUPPORTED')
    validateTaskInput(task)
    // 只为校验：默认值在 Worker 的 prepare 里才填
    resolveRunOptions(task, defaults)
    const id = task.id
    if (running.has(id) || starting.has(id)) {
      throw new DownloadError('ERR_ALREADY_RUNNING')
    }
    starting.add(id)
    /** @type {StartContext} */
    const context = {
      id,
      fileHandle: /** @type {FileSystemFileHandle} */ (
        /** @type {unknown} */ (null)
      ),
      createdNow: false,
      partsDirectory: null,
      partsName: null,
    }
    /** @type {number | null} `start` 请求的 `requestId`；没发出去时是 `null` */
    let requestId = null
    try {
      const stored = (await readRecord(id)).task
      if (stored === null) {
        if (requireRecord) throw new DownloadError('ERR_TASK_NOT_FOUND')
        // 此时还没有弹任何选择器
        validateFileName(task.fileName)
      }
      const { fileHandle, owned, createdNow, directoryHandle } =
        await resolveFileHandle(task, stored)
      context.fileHandle = fileHandle
      context.createdNow = createdNow
      targetHandles.set(id, fileHandle)
      await assertNotInUse(id, fileHandle)
      /** @type {Record<string, any>} 交给 Worker 的任务描述：使用方的原始字段，加上 manager 算出的几项 */
      const sent = { ...task, fileHandle, owned }
      if (stored === null) {
        const requested = task.writeMode ?? writeMode
        /** @type {WriteMode} */
        let mode = requested
        /** @type {DirectLayout | undefined} */
        let directLayout
        if (requested === 'direct') {
          if (directoryHandle) {
            directLayout = 'chunked'
            // 目录模式下目录的权限在 resolveFileHandle() 里已经确认过；「同时给两个句柄」的任务走
            // task.fileHandle 那一支，目录句柄到这时才第一次被碰：先拿权限，再建目录
            if (task.fileHandle) await ensurePermission(directoryHandle)
            const partsName = partsDirectoryName(
              /** @type {string} */ (task.fileName),
              randomUuid(),
            )
            try {
              await directoryHandle.getDirectoryHandle(partsName, {
                create: true,
              })
            } catch (error) {
              throw directoryFailure(error)
            }
            // 记下的是目标文件所在的目录：启动失败时对它 removeEntry(partsName)
            context.partsDirectory = directoryHandle
            context.partsName = partsName
          } else {
            // TEMP(first batch)：单文件直写的写入端还没有。拿不到目录句柄时，显式要求 'direct' 的任务
            // 报错，沿用默认的任务先按缓冲写盘发出
            if (task.writeMode === 'direct') {
              throw invalidTask(
                "Direct writing needs directoryHandle, the directory the target file lives in; pass writeMode: 'buffered' to buffer instead",
              )
            }
            mode = 'buffered'
          }
        }
        sent.writeMode = mode
        if (directLayout !== undefined) {
          sent.directLayout = directLayout
          sent.directoryHandle = directoryHandle
          sent.partsName = context.partsName
        }
      }
      const promise = request('start', { task: sent, defaults }, (issued) => {
        requestId = issued
        startContexts.set(issued, context)
      })
      const result = await promise
      if (!isStartResult(result)) {
        throw new DownloadError(
          'ERR_PROTOCOL',
          'The worker sent a malformed start reply',
        )
      }
      if (requestId !== null) releaseStartContext(requestId)
      // 任务已在应答到达的那一刻进入运行并发过 started（joinLiveStart）
      return result.task
    } catch (error) {
      const failure = toDownloadError(error)
      // 超时的请求保留上下文，等迟到的应答（onLateReply）
      if (requestId !== null && failure.code !== ERROR_CODES.ERR_TIMEOUT) {
        releaseStartContext(requestId)
      }
      failStart(context, failure)
      targetHandles.delete(id)
      throw failure
    } finally {
      starting.delete(id)
    }
  }

  /**
   * 按记录续传：`start({ id, url, headers, credentials, fileSize }, { requireRecord: true })` 的薄封装。
   *
   * @param {string} id
   * @param {ResumeOptions} [opts]
   * @returns {Promise<TaskInfo>}
   * @throws {DownloadError}
   */
  function resume(id, opts) {
    /** @type {any} */
    const task = { id, url: opts?.url }
    if (opts?.headers !== undefined) task.headers = opts.headers
    if (opts?.credentials !== undefined) task.credentials = opts.credentials
    if (opts?.fileSize != null) task.fileSize = opts.fileSize
    return start(task, { requireRecord: true })
  }

  /**
   * 暂停一个任务。运行中的任务等它结束才 resolve：以 `completed` 结束给最终快照，以 `cancelled` 结束给 `null`，
   * 其余给当前快照；未运行的任务直接给当前快照，没有记录给 `null`。
   *
   * 启动中的任务 reject `ERR_ALREADY_RUNNING`：这期间选择器和权限框都是模态的，放行的 `pause` 会先于 `start`
   * 到达 Worker，那时还没有这个任务。Worker 以 `ERR_ALREADY_RUNNING` 应答（任务正在另一个标签页里运行）时
   * 原样 reject。
   *
   * 等一次耗时的合并可能超过请求超时：`ERR_TIMEOUT` 之后任务未必没停，以事件为准，迟到的应答丢弃。
   *
   * @param {string} id
   * @returns {Promise<TaskInfo | null>}
   * @throws {DownloadError}
   */
  function pause(id) {
    if (starting.has(id)) {
      return Promise.reject(new DownloadError('ERR_ALREADY_RUNNING'))
    }
    return request('pause', { id }).then((result) => {
      if (!isPauseReply(result)) {
        throw new DownloadError(
          'ERR_PROTOCOL',
          'The worker sent a malformed pause reply',
        )
      }
      return result.task === null ? null : toPublicTask(result.task)
    })
  }

  /**
   * 取消一个任务，清理完成后 resolve `{ fileRemoved, outcome?, partsRemoved? }`。
   *
   * `removeFile` 没有显式传入时等于记录的 `owned`：只有文件内容归本库所有才删（方案 3.13 第 9 条）。
   * 删文件在 Worker 里做，但读写权限要由有用户手势的主线程先拿到：这里尽力申请，没有手势或用户拒绝
   * 就降级为不删文件、只删记录（`fileRemoved: false`），不 reject——删不掉文件不该阻塞取消。
   *
   * 分块直写的记录另有分块目录：它是本库的内部产物，记录一删就没人认得它，所以不论 `removeFile` 是真是假
   * 都要删，权限也就先对目录句柄确认、再对文件句柄确认（先目录、后文件）。目录的权限拿不到时同样不 reject，
   * 降级为 `removeParts: false`，如实报告；它也不影响随后的文件权限确认。其余记录不带 `removeParts`。
   *
   * 启动中的任务 reject `ERR_ALREADY_RUNNING`：放行的 `cancel` 会先于 `start` 到达 Worker，那时没有记录，
   * 回复 `fileRemoved: false`，随后任务照常启动，取消等于没发生。
   *
   * Worker 以 `ERR_ALREADY_RUNNING` 应答（任务正在另一个标签页里运行）时原样 reject，不发 `cancelled`。
   * 按 2.3 的设计，运行中任务的取消不会得到这个应答，所以 id 若还在运行集合里，说明 Worker 侧的运行
   * 已经结束、终态事件还在路上：先移出，不留幽灵条目（事件到达时再做一次移出，是空操作）。
   *
   * Worker 以 `ERR_STORAGE` 应答时同样移出。这个应答只可能出自 Worker 的清理（读记录或删记录落库失败），
   * 而清理只在那次运行结束之后才做，Worker 这时不发 `cancelled`；运行真的以取消结束时，Worker 先补发一个
   * `paused`（`reason: 'error'`，`ERR_STORAGE`）作为这次运行的终态事件，再应答（见 `forwardEvent`）。
   * 不移出的话，这个 id 会被当成一直在运行：
   * `start()`、`resume()` 得到不实的 `ERR_ALREADY_RUNNING`，`destroy()` 与崩溃处理还会为它发一条并不属实的
   * `paused`。记录还在，再调一次 `cancel()` 可以完成。
   *
   * @param {string} id
   * @param {{ removeFile?: boolean }} [options]
   * @returns {Promise<CancelReply>}
   * @throws {DownloadError}
   */
  async function cancel(id, options = {}) {
    if (!isObject(options)) {
      throw invalidTask('cancel() options must be an object')
    }
    if (
      options.removeFile !== undefined &&
      typeof options.removeFile !== 'boolean'
    ) {
      throw invalidTask('removeFile must be a boolean')
    }
    if (starting.has(id)) throw new DownloadError('ERR_ALREADY_RUNNING')
    const record = (await readRecord(id)).task
    // 没有显式传入时：只有文件内容归本库所有才删
    const owned = record?.owned === true
    let removeFile = options.removeFile ?? owned
    /** @type {boolean | undefined} 只有分块直写的记录有：分块目录删不删 */
    let removeParts
    if (record?.directLayout === 'chunked') {
      // 分块目录总是要删：先拿目录的权限。拿不到就不删它、如实报告，不阻塞取消
      removeParts = true
      try {
        await ensurePermission(
          /** @type {PermDirectoryHandle} */ (record.directoryHandle),
        )
      } catch {
        removeParts = false
      }
    }
    if (record && removeFile) {
      try {
        await ensurePermission(
          /** @type {FileSystemFileHandle} */ (record.fileHandle),
        )
      } catch {
        // 没有用户手势或用户拒绝：不删文件，只删记录
        removeFile = false
      }
    }
    /** @type {Record<string, unknown>} */
    const payload = { id, removeFile }
    if (removeParts !== undefined) payload.removeParts = removeParts
    try {
      const result = await request('cancel', payload)
      if (!isCancelReply(result)) {
        throw new DownloadError(
          'ERR_PROTOCOL',
          'The worker sent a malformed cancel reply',
        )
      }
      /** @type {{ fileRemoved: boolean, outcome?: 'completed', partsRemoved?: boolean }} */
      const reply = { fileRemoved: result.fileRemoved }
      if (result.outcome !== undefined) reply.outcome = result.outcome
      if (result.partsRemoved !== undefined) {
        reply.partsRemoved = result.partsRemoved
      }
      return reply
    } catch (error) {
      const failure = toDownloadError(error)
      // 这两个应答都说明 Worker 侧已经没有这个任务在跑：移出运行集合，不留幽灵条目
      if (
        failure.code === ERROR_CODES.ERR_ALREADY_RUNNING ||
        failure.code === ERROR_CODES.ERR_STORAGE
      ) {
        forget(id)
      }
      throw failure
    }
  }

  /**
   * 剥离快照里不对外的字段：目标文件句柄、`owned`，以及分块直写记录的目录句柄与分块目录名
   * （Worker 的 `pause` 应答本来不带，带了也一律剥离）。写入方式、落盘机制、`savedSize`、`assembled` 原样透出。
   *
   * @param {TaskInfo} task
   * @returns {TaskInfo}
   */
  function toPublicTask(task) {
    /** @type {Record<string, any>} */
    const info = { ...task }
    delete info.fileHandle
    delete info.owned
    delete info.directoryHandle
    delete info.partsName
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
   * 再调用任何方法都以 `ERR_DESTROYED` reject；进行到一半的启动同样以 `ERR_DESTROYED` 结束并清理占位文件。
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

  /** @type {DownloadManager} */
  const manager = {
    defaults,
    start,
    resume,
    pause,
    cancel,
    listTasks,
    getTask,
    on,
    destroy,
  }
  return manager
}
