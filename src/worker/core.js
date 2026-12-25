/**
 * 下载核心：一台状态机。`start` 分成 `prepare`（应答之前）与 `run`（应答之后）两段，
 * `run` 一批一批地请求区间、逐片交给写入端，队列排空时由写入端收尾，全部写完删除记录。
 * 写入端（`Sink`）按写入方式选：缓冲写盘把分片记在库里、排空时合并写盘；直接写盘把分片直接写进文件。
 *
 * 应答之前的失败直接回复错误；应答之后的一切问题只走事件，每次运行有且只有一个终态事件。
 * 运行中的任务登记在一张表里，`pause`/`cancel` 靠中止它的信号并等待它的结局。
 *
 * `fetch`、时钟、等待、定时器、发消息都以参数注入；本模块不碰 `self`，
 * Web Locks 也只经 `deps.locks` 这一个入口使用。
 */

import { CONSTANTS, resolveRunOptions } from '../defaults.js'
import { DownloadError, toDownloadError } from '../errors.js'
import { isCommand, serializeError } from '../protocol.js'
import { pendingRanges, coveredSize } from './ranges.js'
import { downloadChunk } from './chunk.js'
import { flush, removeTargetFile, sizeOnDisk } from './merge.js'
import { createChunkedSink, removePartsDirectory } from './direct-chunked.js'

/** @typedef {import('../types.js').BatchResult} BatchResult */
/** @typedef {import('../types.js').ByteRange} ByteRange */
/** @typedef {import('../types.js').Chunk} Chunk */
/** @typedef {import('../types.js').ChunkRecord} ChunkRecord */
/** @typedef {import('../types.js').DirectLayout} DirectLayout */
/** @typedef {import('../types.js').RequestMessage} RequestMessage */
/** @typedef {import('../types.js').RunContext} RunContext */
/** @typedef {import('../types.js').RunOptionDefaults} RunOptionDefaults */
/** @typedef {import('../types.js').RunOptions} RunOptions */
/** @typedef {import('../types.js').RunEntry} RunEntry */
/** @typedef {import('../types.js').RunOutcome} RunOutcome */
/** @typedef {import('../types.js').Sink} Sink */
/** @typedef {import('../types.js').StartTask} StartTask */
/** @typedef {import('../types.js').Store} Store */
/** @typedef {import('../types.js').StoreChanges} StoreChanges */
/** @typedef {import('../types.js').TaskInfo} TaskInfo */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */
/** @typedef {import('../types.js').WriteMode} WriteMode */

/**
 * `createCore()` 的依赖。除了 `store` 与 `post`，其余都可以省略，省略时用 Worker 全局的真实实现。
 *
 * @typedef {object} CoreDeps
 * @property {Store} store
 * @property {LockManager | null} [locks] 没有 Web Locks 时传 `null`，只剩标签页内防护
 * @property {typeof fetch} [fetchImpl]
 * @property {() => number} [now]
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} [sleep] 可被中止的等待，中止时以 `signal.reason` reject
 * @property {(fn: () => void, ms: number) => unknown} [setTimer] 一次性定时器，返回句柄
 * @property {(id: unknown) => void} [clearTimer]
 * @property {(message: object) => void} post 向主线程发消息（应答与事件）
 */

/**
 * `createCore()` 的返回值。
 *
 * @typedef {object} Core
 * @property {(message: unknown) => void} handleMessage 同步返回；应答与事件都经 `deps.post` 发出
 * @property {() => string[]} getRunningIds 仍登记为运行中的任务 id，含 `prepare` 阶段的
 */

/**
 * `prepare()` 的返回值。
 *
 * @typedef {object} Prepared
 * @property {TaskRecord} record 这次运行用的内存记录，已带上分片
 * @property {boolean} resumed 接上了一条已有的记录
 * @property {boolean} reset 记录因为文件大小变了而被重置
 * @property {RunOptions} runOptions 填好默认值的运行参数；`chunkSize` 与 `record.chunkSize` 一致
 */

/**
 * 一批区间跑完的结果。`fatal`、`nonRetryable`、`aborting` 各是这一类里第一个出现的错误。
 *
 * @typedef {object} BatchOutcome
 * @property {number} succeeded 落库成功的分片数
 * @property {ByteRange[]} failedRanges 可重试的失败，放回队尾
 * @property {DownloadError | null} fatal 致命的响应错误，或本模块自己的异常
 * @property {DownloadError | null} nonRetryable 不可重试的 HTTP 状态
 * @property {DownloadError | null} aborting 分片落库失败（`ERR_STORAGE`），或直接写盘的写入端失败
 * @property {DownloadError | null} lastError 最后一个可重试的失败，暂停时作为原因上报
 * @property {number | null} shortest 本批被服务器截短的响应里最短的实际长度；没有截短时为 `null`
 */

/**
 * 一次运行怎么结束的，由 `run` 的终态映射决定；终态事件在 try 之外按它发出。
 *
 * @typedef {object} Ending
 * @property {'completed' | 'paused' | 'error' | 'cancelled'} kind
 * @property {TaskInfo} [task] 结束时的快照（`cancelled` 没有）
 * @property {'user' | 'error'} [reason] 仅 `paused`
 * @property {DownloadError} [error] `paused` 且 `reason` 为 `'error'` 时，以及 `error`
 */

/**
 * 一次运行里跨批次的可变状态。
 *
 * @typedef {object} RunState
 * @property {ByteRange[] | null} queue `null` 表示下一轮要重新规划
 * @property {DownloadError | null} lastError 最后一个可重试的失败
 * @property {number} lastProgressAt 最近一次前进的时刻。前进指有字节到达、有分片入账、写入端提交了字节（合并写盘、
 *   直接写盘的提交都算）、写入端重开了流，或校验与合并发现磁盘上的内容不可信而归零；写了 0 字节的合并与提交不算
 * @property {number} resetCount 进度归零的次数
 * @property {number} failedBatches 连续一个都没成功的批数，批间退避的指数
 * @property {boolean} storageRetried 「落库失败后批末合并、重新规划一次」是否已经用过
 * @property {boolean} drainMode 缺口优先（只有缓冲写盘会进入）：每批只调度队首的一个区间
 * @property {number | null} rangeLimit 服务器截短 Range 时记住的最短实际长度，是规划粒度的上限；不进记录
 */

/**
 * 中止同批其余请求的响应错误：换一个区间再试也不会有不同结果，在途的请求没有意义了。
 * 其中 `ERR_SIZE_MISMATCH` 以 `paused` 结束（记录重置成新的大小），其余以 `error` 结束。
 */
const BATCH_ABORTING = new Set([
  'ERR_RANGE_NOT_SUPPORTED',
  'ERR_SIZE_MISMATCH',
  'ERR_BAD_RESPONSE',
  'ERR_SIZE_UNKNOWN',
])

/** 以 `error` 终态结束的错误码：不改服务器或参数，`resume()` 也不会成功 */
const ERROR_TERMINAL = new Set([
  'ERR_RANGE_NOT_SUPPORTED',
  'ERR_BAD_RESPONSE',
  'ERR_SIZE_UNKNOWN',
  'ERR_INCOMPLETE',
])

/**
 * 直接写盘的写入端在一批里失败时抛出的错误码：与落库失败同一类，中止同批其余请求、批后抛出。
 * 写入端失败之后不再碰文件（I12），同一批里排在后面的片在 `accept()` 里以同一个错误被拒
 */
const DIRECT_ABORTING = new Set([
  'ERR_WRITE_FAILED',
  'ERR_PERMISSION_DENIED',
  'ERR_STORAGE',
  'ERR_FILE_CHANGED',
])

/**
 * 发事件失败的标记。Worker 连事件都发不出去，属于状态机失控：不让它被归成某个任务的错误，
 * 原样抛出去（`cause` 里是原始错误），由入口按崩溃处理。
 *
 * @extends {Error}
 */
class PostingError extends Error {
  /** @param {unknown} cause */
  constructor(cause) {
    super('Posting a worker event failed', { cause })
    this.name = 'PostingError'
  }
}

/**
 * 真实的可中止等待：到点 resolve；`signal` 中止时以中止原因 reject，和 `fetch` 被中止时一致。
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function realSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** 缓冲里还没写盘的字节数 */
function bufferedSize(/** @type {ChunkRecord[]} */ chunks) {
  return chunks.reduce((sum, chunk) => sum + chunk.blob.size, 0)
}

/**
 * 一个范围作为 `record` 的新分片是否满足不变量 I2 的边界条件（与相邻分片的重叠另算）。
 *
 * @param {TaskRecord} record
 * @param {number} start
 * @param {number} end
 * @param {number} size
 * @returns {boolean}
 */
function withinBounds(record, start, end, size) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= record.mergedSize &&
    end >= start &&
    size === end - start + 1 &&
    (record.fileSize === null || end <= record.fileSize - 1)
  )
}

/** `get` 命令用的完整快照，类型与 manager 共用 */
/** @typedef {import('../types.js').TaskDetail} TaskDetail */

/**
 * 任务快照，四个进度的取值按写入方式来（方案 3.5 的表）。
 * 缓冲写盘：`bufferedSize` 由分片现算，`updatedAt` 取任务记录与最后一片的较大者，`savedSize === loaded`。
 * 直接写盘：`loaded` 是已接收范围覆盖的字节数（没有运行的时候按已提交的范围算，取值相同），
 * `bufferedSize = loaded - mergedSize`，`savedSize` 是已提交范围覆盖的字节数，`updatedAt` 取记录上的值。
 * `withHandle` 时附带 `fileHandle`、`owned`，以及记录上有的 `directoryHandle`、`partsName`（只有分块直写的记录有，
 * 其余记录不带这两个键），只有 Worker 内部的 `get` 命令用得到。
 *
 * @param {TaskRecord} record
 * @param {{ withHandle?: boolean }} [options]
 * @returns {TaskDetail}
 */
export function toTaskInfo(record, { withHandle = false } = {}) {
  const direct = record.writeMode === 'direct'
  const chunks = record.chunks ?? []
  const buffered = direct ? 0 : bufferedSize(chunks)
  const loaded = direct
    ? coveredSize(record.received ?? record.written ?? [])
    : record.mergedSize + buffered
  const last = chunks[chunks.length - 1]
  /** @type {TaskInfo} */
  const info = {
    id: record.id,
    fileName: record.fileName,
    fileSize: record.fileSize,
    chunkSize: record.chunkSize,
    mergedSize: record.mergedSize,
    bufferedSize: direct ? loaded - record.mergedSize : buffered,
    loaded,
    savedSize: direct ? coveredSize(record.written ?? []) : loaded,
    writeMode: record.writeMode ?? 'buffered',
    directLayout: record.directLayout ?? null,
    assembled: record.assembled === true,
    createdAt: record.createdAt,
    updatedAt:
      direct || !last
        ? record.updatedAt
        : Math.max(record.updatedAt, last.updatedAt),
  }
  if (withHandle) {
    return {
      ...info,
      fileHandle: record.fileHandle,
      owned: record.owned,
      ...(record.directoryHandle !== undefined
        ? { directoryHandle: record.directoryHandle }
        : {}),
      ...(record.partsName !== undefined
        ? { partsName: record.partsName }
        : {}),
    }
  }
  return info
}

/**
 * 直接写盘的记录是否完好、可以接着写：落盘机制是两种之一，分块直写带着目录句柄与分块目录名，
 * 已提交的范围是非负的闭区间、按 `start` 升序、两两不重叠（不变量 I2），`fileSize` 已知时不超出文件。
 *
 * @param {TaskRecord} record
 * @returns {boolean}
 */
function directRecordIntact(record) {
  const { written, directLayout } = record
  if (directLayout !== 'chunked' && directLayout !== 'single-file') {
    return false
  }
  if (
    directLayout === 'chunked' &&
    !(record.directoryHandle && record.partsName)
  ) {
    return false
  }
  if (!Array.isArray(written)) return false
  let previousEnd = -1
  for (const piece of written) {
    if (piece === null || typeof piece !== 'object') return false
    const { start, end } = piece
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      (record.fileSize !== null && end > record.fileSize - 1)
    ) {
      return false
    }
    if (start <= previousEnd) return false
    previousEnd = end
  }
  return true
}

/**
 * 目标文件在磁盘上的大小是否仍等于记录的 `fileSize`。读不到（授权失效、文件句柄失效）或文件已经不在了，
 * 都按不满足算：`list` 据此判断一条范围齐了的记录是不是残留。
 *
 * @param {TaskRecord} record
 * @returns {Promise<boolean>}
 */
async function sizeMatches(record) {
  try {
    return (await sizeOnDisk(record.fileHandle)) === record.fileSize
  } catch {
    return false
  }
}

/**
 * `start` 的前半段：读记录、做校验、决定是续传还是重置。在应答之前调用，
 * 任何失败都直接回复给使用方（`ERR_INVALID_TASK` 或 `ERR_STORAGE`）。
 *
 * 续传不能改分片大小：一致性比较只看使用方传入的原始 `task.chunkSize`，不拿填过默认值的值去比。
 * 通过之后一律用 `record.chunkSize` 规划。续传也不能改写入方式：`task.writeMode` 给了就必须与记录一致。
 *
 * @param {Store} store
 * @param {StartTask} task
 * @param {{ defaults?: RunOptionDefaults, now: () => number }} options
 * @returns {Promise<Prepared>}
 * @throws {DownloadError}
 */
export async function prepare(store, task, { defaults, now }) {
  // 非法的运行参数在这里就拦下。它只读取 7 个运行参数的键，整个 task 传进去无妨
  const runOptions = resolveRunOptions(task, defaults)
  if (
    task.fileSize != null &&
    !(Number.isSafeInteger(task.fileSize) && task.fileSize >= 0)
  ) {
    throw new DownloadError(
      'ERR_INVALID_TASK',
      `fileSize must be a non-negative integer, got ${task.fileSize}`,
    )
  }

  // 下载地址不进记录：新建和续传都必须重新给，缺了就没有请求可发
  if (!task.url) {
    throw new DownloadError(
      'ERR_INVALID_TASK',
      'A task needs the url to download from',
    )
  }

  const stored = await store.getTask(task.id)
  if (stored === undefined) {
    if (!task.fileName || !task.fileHandle) {
      throw new DownloadError(
        'ERR_INVALID_TASK',
        'A new task needs fileName and fileHandle',
      )
    }
    // 写入方式由管理器定好，这里只是防御：直接写盘要指明落盘机制，分块直写要带目录句柄与分块目录名
    const mode = /** @type {WriteMode} */ (task.writeMode ?? 'buffered')
    if (mode !== 'buffered' && mode !== 'direct') {
      throw new DownloadError(
        'ERR_INVALID_TASK',
        `writeMode must be 'direct' or 'buffered', got ${JSON.stringify(mode) ?? 'undefined'}`,
      )
    }
    /** @type {DirectLayout | null} */
    let directLayout = null
    if (mode === 'direct') {
      directLayout = /** @type {DirectLayout} */ (task.directLayout)
      if (directLayout !== 'chunked' && directLayout !== 'single-file') {
        throw new DownloadError(
          'ERR_INVALID_TASK',
          `A direct task needs directLayout to be 'chunked' or 'single-file', got ${JSON.stringify(directLayout) ?? 'undefined'}`,
        )
      }
      if (
        directLayout === 'chunked' &&
        !(task.directoryHandle && task.partsName)
      ) {
        throw new DownloadError(
          'ERR_INVALID_TASK',
          'A chunked direct task needs directoryHandle and partsName',
        )
      }
    }
    const at = now()
    /** @type {TaskRecord} */
    const record = {
      version: 1,
      id: task.id,
      fileName: task.fileName,
      fileSize: task.fileSize ?? null,
      chunkSize: runOptions.chunkSize,
      fileHandle: task.fileHandle,
      // 拿不准时不删文件：使用方没有明确说文件归本库所有，就按不是处理
      owned: task.owned === true,
      mergedSize: 0,
      createdAt: at,
      updatedAt: at,
      writeMode: mode,
      directLayout,
      written: [],
      // 分片只有缓冲写盘的记录有；目录句柄与分块目录名只有分块直写的记录有。不写值为 undefined 的键
      ...(mode === 'buffered' ? { chunks: [] } : {}),
      ...(directLayout === 'chunked'
        ? {
            directoryHandle: /** @type {FileSystemDirectoryHandle} */ (
              task.directoryHandle
            ),
            partsName: /** @type {string} */ (task.partsName),
          }
        : {}),
    }
    await store.apply({ putTask: record })
    return { record, resumed: false, reset: false, runOptions }
  }

  if (task.chunkSize != null && task.chunkSize !== stored.chunkSize) {
    throw new DownloadError(
      'ERR_INVALID_TASK',
      `chunkSize cannot change when resuming: the record uses ${stored.chunkSize}, got ${task.chunkSize}`,
    )
  }
  const storedMode = stored.writeMode ?? 'buffered'
  if (task.writeMode != null && task.writeMode !== storedMode) {
    throw new DownloadError(
      'ERR_INVALID_TASK',
      `writeMode cannot change when resuming: the record uses ${storedMode}, got ${task.writeMode}`,
    )
  }
  // 0.1.0 留下的记录没有写入方式的这几个键：在内存里补齐，缺哪个补哪个；库里的记录不动
  /** @type {TaskRecord} */
  const loaded = {
    writeMode: 'buffered',
    directLayout: null,
    written: [],
    ...stored,
  }

  // 载入即校验：不带着坏记录运行
  if (loaded.writeMode === 'direct') {
    if (!directRecordIntact(loaded)) {
      throw new DownloadError(
        'ERR_STORAGE',
        `The record of task ${task.id} violates the invariants and cannot be resumed`,
      )
    }
  } else {
    if (loaded.writeMode !== 'buffered') {
      throw new DownloadError(
        'ERR_STORAGE',
        `The record of task ${task.id} has an unknown writeMode and cannot be resumed`,
      )
    }
    const chunks = await store.getChunks(task.id)
    let previousEnd = loaded.mergedSize - 1
    for (const chunk of chunks) {
      if (
        !withinBounds(loaded, chunk.start, chunk.end, chunk.blob.size) ||
        chunk.start <= previousEnd
      ) {
        throw new DownloadError(
          'ERR_STORAGE',
          `The stored chunks of task ${task.id} violate the invariants and cannot be resumed`,
        )
      }
      previousEnd = chunk.end
    }
    loaded.chunks = chunks
  }

  let reset = false
  /** @type {Partial<TaskRecord>} */
  const changes = {}
  if (stored.fileSize === null && task.fileSize != null) {
    // 上一次在推断出大小之前就停了，本来就没有进度：只是填入大小，不算重置
    changes.fileSize = task.fileSize
    changes.updatedAt = now()
  } else if (
    task.fileSize != null &&
    stored.fileSize != null &&
    task.fileSize !== stored.fileSize
  ) {
    // 文件被重新生成了：进度全部作废，`owned` 不变。磁盘上的旧内容不用管，会被重写或重新拼接
    reset = true
    changes.fileSize = task.fileSize
    changes.mergedSize = 0
    changes.updatedAt = now()
    // 缓冲写盘清分片，直接写盘清已提交的范围
    if (loaded.writeMode === 'direct') changes.written = []
    else changes.chunks = []
  }
  /** @type {TaskRecord} */
  let record = loaded
  if (Object.keys(changes).length > 0) {
    record = { ...record, ...changes }
    await store.apply(
      reset
        ? { putTask: record, deleteChunksOf: task.id }
        : { putTask: record },
    )
  }
  return {
    record,
    resumed: true,
    reset,
    runOptions: { ...runOptions, chunkSize: record.chunkSize },
  }
}

/**
 * 新分片在「已覆盖的范围」里的下标：第一段 `start` 不小于它的位置。
 * `covered` 是升序、互不相交的列表：缓冲写盘是 `record.chunks`，直接写盘是 `record.received`。
 *
 * @param {readonly { start: number }[]} covered
 * @param {number} start
 * @returns {number}
 */
function insertionIndex(covered, start) {
  let index = 0
  while (index < covered.length && covered[index].start < start) index++
  return index
}

/**
 * 每条记录上排着队的入账。同一批的分片几乎同时下完，而「校验 → 落库 → 写回内存」必须一片一片来：
 * 并发的两片各自照着落库之前的旧状态算新值，后写的会把先写的冲掉。
 * 键是运行期内存里的记录对象，运行结束、没人再引用它时队列随之回收。
 *
 * @type {WeakMap<TaskRecord, Promise<void>>}
 */
const commitQueue = new WeakMap()

/**
 * 把 `downloadChunk()` 拿到的一片入账：校验不变量 I2，落库，成功之后才改内存里的 `record`。
 *
 * 首个成功的响应同时确定文件大小：`record.fileSize` 为 `null` 时把 `chunk.total` 写进去并落库。
 * 空文件的探测响应给出的是空分片（`end` 为 `-1`）：没有内容可入账，只确定大小。
 *
 * 同一条记录上的入账排队执行，先下完的先入账；排队的先后不影响任何一片的成败。
 *
 * @param {Store} store
 * @param {TaskRecord} record
 * @param {Chunk} chunk
 * @param {() => number} now
 * @param {Sink} [sink] 直接写盘的记录必须有：分片经它的 `accept` 写进文件。缓冲写盘不需要
 * @returns {Promise<void>}
 * @throws {DownloadError} 分片不合规抛 `ERR_BAD_RESPONSE`（致命，不落库）；落库或写入失败抛 `ERR_STORAGE` 等（内存不变）
 */
export function acceptChunk(store, record, chunk, now, sink) {
  const queued = (commitQueue.get(record) ?? Promise.resolve()).then(() =>
    persistChunk(store, record, chunk, now, sink),
  )
  commitQueue.set(
    record,
    queued.then(
      () => {},
      () => {},
    ),
  )
  return queued
}

/**
 * 一片分片的入账本身，不与同记录的其它入账并发。不变量校验与「首个响应确定文件大小」两种写入方式共用，
 * 只有持久化那一步分叉。
 *
 * @param {Store} store
 * @param {TaskRecord} record
 * @param {Chunk} chunk
 * @param {() => number} now
 * @param {Sink} [sink]
 * @returns {Promise<void>}
 * @throws {DownloadError}
 */
async function persistChunk(store, record, chunk, now, sink) {
  const { start, end, blob, total } = chunk
  const probing = record.fileSize === null
  const empty = blob.size === 0
  const direct = record.writeMode === 'direct'
  // 已覆盖的范围：缓冲写盘是已缓冲的分片，直接写盘是已接收的范围（含写进了流还没提交的那部分）
  const covered = direct
    ? (record.received ?? record.written ?? [])
    : (record.chunks ?? [])
  const bad = (/** @type {string} */ detail) =>
    new DownloadError(
      'ERR_BAD_RESPONSE',
      `Chunk ${start}-${end} of task ${record.id} ${detail}`,
    )

  /** @type {ChunkRecord} */
  const inserted = { start, end, blob, updatedAt: now() }
  // 新分片在已覆盖范围里的下标：第一片 `start` 不小于它的位置
  const index = empty ? 0 : insertionIndex(covered, start)
  if (empty) {
    if (!probing || total !== 0 || start !== 0 || end !== -1) {
      throw bad('is empty, but the file is not known to be empty')
    }
  } else if (!withinBounds(record, start, end, blob.size)) {
    throw bad('is out of range')
  } else {
    // 已覆盖的范围按 start 升序、两两不重叠（不变量 I2）：新片必须落在相邻两段之间的空隙里
    const before = covered[index - 1]
    const after = covered[index]
    if ((before && before.end >= start) || (after && after.start <= end)) {
      throw bad('overlaps a chunk that is already buffered')
    }
  }
  if (probing && !(Number.isSafeInteger(total) && total >= 0)) {
    throw bad(`reports an invalid file size of ${total}`)
  }

  if (direct) {
    // 直接写盘：探测那一片先落库确定下来的 fileSize，再把分片交给写入端（它按 fileSize 划窗口）。
    // 空文件的探测片没有内容可写，到不了写入端
    if (probing) {
      /** @type {TaskRecord} */
      const next = { ...record, fileSize: total, updatedAt: now() }
      await store.apply({ putTask: next })
      Object.assign(record, next)
    }
    if (empty) return
    if (!sink?.accept) {
      // 没有写入端就入账，范围记不进 received：这一片会被静默丢掉。这是调用方的错，不是任务的终态
      throw new DownloadError(
        'ERR_WORKER',
        `Task ${record.id} writes directly and needs a sink to accept its chunks`,
      )
    }
    await sink.accept(chunk)
    return
  }

  // 构造新值 → 落库 → 写回内存。落库失败时内存里的记录原样不动
  const chunks = record.chunks ?? []
  /** @type {TaskRecord} */
  const next = {
    ...record,
    fileSize: probing ? total : record.fileSize,
    chunks: empty
      ? [...chunks]
      : [...chunks.slice(0, index), inserted, ...chunks.slice(index)],
    // 确定大小也算记录的一次变动
    updatedAt: probing ? now() : record.updatedAt,
  }
  /** @type {StoreChanges} */
  const changes = {}
  if (!empty) changes.putChunks = [{ id: record.id, ...inserted }]
  if (probing) changes.putTask = next
  await store.apply(changes)
  Object.assign(record, next)
}

/**
 * 停滞预算是否已经用尽：距最近一次前进满 `maxStallMs`。
 *
 * @param {RunContext} ctx
 * @param {RunState} state
 * @returns {boolean}
 */
function stalledFor(ctx, state) {
  return ctx.now() - state.lastProgressAt >= ctx.maxStallMs
}

/**
 * 看门狗：一批请求在途期间每隔 `WATCHDOG_INTERVAL_MS` 检查一次，预算用尽就以 `'stall'` 中止这次运行，
 * 在途请求和区间内的退避等待随之结束。只靠批间检查不够：连接被黑洞时 `fetch` 不 reject、
 * `reader.read()` 不返回，批永远结束不了。批间没有在途请求，由开批前和批后的同一条件兜底。
 *
 * @param {RunContext} ctx
 * @param {RunState} state
 * @param {AbortController} stall 以 `'stall'` 中止这次运行
 * @returns {() => void} 停止看门狗
 */
function startWatchdog(ctx, state, stall) {
  /** @type {unknown} */
  let timer = null
  const tick = () => {
    if (stalledFor(ctx, state)) {
      stall.abort('stall')
      return
    }
    timer = ctx.setTimer(tick, CONSTANTS.WATCHDOG_INTERVAL_MS)
  }
  timer = ctx.setTimer(tick, CONSTANTS.WATCHDOG_INTERVAL_MS)
  return () => {
    if (timer !== null) ctx.clearTimer(timer)
  }
}

/**
 * 一批区间并发请求，逐片入账：缓冲写盘落库，直接写盘经写入端写进文件。
 *
 * 同批的请求共用一个 `batchAbort`：致命的响应错误、落库失败和写入端的失败会把同批其余请求一并中止；
 * 不可重试的 HTTP 状态不中止它们，让已经下载中的分片下完并入账，进度不丢。
 *
 * 每接受一片都和请求的范围比一下：服务器在文件范围之内少给了，就是它把单次 Range 截短了，
 * 记下实际给到的长度（一批里取最小值），由 `run` 批后按它重新规划。
 *
 * @param {TaskRecord} record
 * @param {ByteRange[]} batch
 * @param {RunContext} ctx
 * @param {AbortSignal} signal
 * @param {RunState} state
 * @param {(type: string, extra: Record<string, unknown>) => void} emit
 * @param {AbortController} stall 看门狗中止这次运行用的控制器
 * @param {Sink} sink
 * @returns {Promise<BatchOutcome>}
 * @throws {PostingError} 事件发不出去：不让它混进任何一类结局，由 `run` 按状态机失控处理
 */
async function runBatch(record, batch, ctx, signal, state, emit, stall, sink) {
  const batchAbort = new AbortController()
  /** @type {BatchOutcome} */
  const outcome = {
    succeeded: 0,
    failedRanges: [],
    fatal: null,
    nonRetryable: null,
    aborting: null,
    lastError: null,
    shortest: null,
  }
  const stopWatchdog = startWatchdog(ctx, state, stall)
  // 等同批全部落定再返回：某个请求连事件都发不出时，其余请求也要先被中止、收场
  let settled
  try {
    settled = await Promise.allSettled(
      batch.map(async (range) => {
        try {
          const chunk = await downloadChunk({
            url: ctx.url,
            headers: ctx.headers,
            credentials: ctx.credentials,
            range,
            fileSize: record.fileSize,
            signal: AbortSignal.any([signal, batchAbort.signal]),
            maxRetries: ctx.maxRetries,
            retryDelayMs: ctx.retryDelayMs,
            idleTimeoutMs: ctx.idleTimeoutMs,
            onBytes: () => {
              state.lastProgressAt = ctx.now()
            },
            fetchImpl: ctx.fetchImpl,
            sleep: ctx.sleep,
            setTimer: ctx.setTimer,
            clearTimer: ctx.clearTimer,
          })
          await acceptChunk(ctx.store, record, chunk, ctx.now, sink)
          // 文件末尾的分片、整个文件就是一片的探测响应，`end` 恰好等于这个界，不算截短
          if (chunk.end < Math.min(range.end, chunk.total - 1)) {
            outcome.shortest = Math.min(
              outcome.shortest ?? Infinity,
              chunk.end - chunk.start + 1,
            )
          }
          outcome.succeeded++
          state.lastProgressAt = ctx.now()
          emit('progress', { task: toTaskInfo(record) })
        } catch (error) {
          if (error instanceof PostingError) {
            batchAbort.abort()
            throw error
          }
          // pause / cancel / stall，或同批别的请求遇到了致命错误、存储失败、写入失败：这一片的结局不再重要
          if (signal.aborted || batchAbort.signal.aborted) return
          if (!(error instanceof DownloadError)) {
            // 本模块自己的异常：当作致命，不让它带着坏状态继续跑
            outcome.fatal ??= toDownloadError(error)
            batchAbort.abort()
          } else if (BATCH_ABORTING.has(error.code)) {
            outcome.fatal ??= error
            batchAbort.abort()
          } else if (error.code === 'ERR_HTTP') {
            outcome.nonRetryable ??= error
          } else if (
            error.code === 'ERR_STORAGE' ||
            (record.writeMode === 'direct' && DIRECT_ABORTING.has(error.code))
          ) {
            // 落库失败，或直接写盘的写入端失败：批后处理
            outcome.aborting ??= error
            batchAbort.abort()
          } else {
            outcome.failedRanges.push(range)
            outcome.lastError = error
          }
        }
      }),
    )
  } finally {
    stopWatchdog()
  }
  for (const result of settled) {
    if (result.status === 'rejected') throw result.reason
  }
  return outcome
}

/**
 * 文件已经完整：返回 `completed` 的结局，删掉任务记录和分片记录。
 * `keepRecord` 为真时不删记录：分块直写的分块目录没删干净，那条记录带着 `assembled: true`，留给 `list` 重试。
 * 删记录失败不改变结果——文件是完整的；残留的记录下次 `list` 时会被清掉。
 *
 * @param {TaskRecord} record
 * @param {RunContext} ctx
 * @param {{ keepRecord?: boolean }} [options]
 * @returns {Promise<Ending>}
 */
async function complete(record, ctx, { keepRecord = false } = {}) {
  const task = toTaskInfo(record)
  if (!keepRecord) {
    try {
      await ctx.store.apply({
        deleteTaskId: record.id,
        deleteChunksOf: record.id,
      })
    } catch {
      // 见上
    }
  }
  return { kind: 'completed', task }
}

/**
 * `run` 的终态映射（方案 3.4.7）：把每种结束方式映射到唯一一个终态。
 * `paused` 与 `error` 都保留记录，区别只在 `resume()` 有没有意义。
 *
 * @param {unknown} error
 * @param {TaskRecord} record
 * @param {RunContext} ctx
 * @param {RunState} state
 * @param {Sink} sink
 * @returns {Promise<Ending>}
 */
async function classify(error, record, ctx, state, sink) {
  if (error === 'pause') {
    return { kind: 'paused', reason: 'user', task: toTaskInfo(record) }
  }
  if (error === 'cancel') return { kind: 'cancelled' }
  const mapped =
    error === 'stall'
      ? (state.lastError ?? new DownloadError('ERR_CHUNK_FAILED'))
      : toDownloadError(error)

  if (
    mapped.code === 'ERR_SIZE_MISMATCH' &&
    typeof mapped.actualSize === 'number'
  ) {
    // 文件被重新生成了：把记录重置成新的大小再暂停。重置落库失败不升级错误码——
    // 仍按 ERR_SIZE_MISMATCH 上报，下次 resume 会再次走到重置
    try {
      if (record.writeMode === 'direct') {
        // 经写入端：先中止并等待打开的流、丢弃未提交的段，再落库，成功之后才改内存里的记录
        await sink.reset(mapped.actualSize)
      } else {
        /** @type {TaskRecord} */
        const reset = {
          ...record,
          fileSize: mapped.actualSize,
          mergedSize: 0,
          chunks: [],
          updatedAt: ctx.now(),
        }
        await ctx.store.apply({ putTask: reset, deleteChunksOf: record.id })
        Object.assign(record, reset)
      }
    } catch {
      // 见上
    }
  }
  const task = toTaskInfo(record)
  if (ERROR_TERMINAL.has(mapped.code)) {
    return { kind: 'error', error: mapped, task }
  }
  // 其余都是「处理一下就能继续」：预算用尽、文件被重新生成、写文件失败、存储失败、Worker 内部异常
  return { kind: 'paused', reason: 'error', error: mapped, task }
}

/**
 * 按结局发出这次运行唯一的终态事件，并返回写进 `done` 的值。
 * `cancelled` 不在这里发事件：清理由 `cancel` 命令做，这次运行的终态事件（`cancelled`；清理落库失败时是
 * 补发的 `paused`）也由它发。
 *
 * @param {Ending} ending
 * @param {(type: string, extra: Record<string, unknown>) => void} emit
 * @returns {RunOutcome}
 */
function announce(ending, emit) {
  switch (ending.kind) {
    case 'completed':
      emit('completed', { task: ending.task })
      return { outcome: 'completed', task: ending.task }
    case 'paused':
      emit('paused', {
        task: ending.task,
        reason: ending.reason,
        ...(ending.error ? { error: serializeError(ending.error) } : {}),
      })
      return { outcome: 'paused', task: ending.task }
    case 'error':
      emit('error', { task: ending.task, error: serializeError(ending.error) })
      return { outcome: 'error', task: ending.task }
    default:
      return { outcome: 'cancelled' }
  }
}

/**
 * 跑完一次运行：规划 → 一批一批地请求并入账 → 队列排空时由写入端收尾 → 写满后删记录。
 *
 * 正常情况下永不 reject，所有结束方式都映射成一个终态。只有连事件都发不出去时才 reject，
 * reject 的是 `ctx.emit` 抛出的原始错误：那是状态机失控，由入口按崩溃处理。
 *
 * @param {TaskRecord} record 就地修改
 * @param {RunContext} ctx
 * @param {AbortSignal} signal 调用方以 `'pause'`、`'cancel'` 中止它；看门狗判定的 `'stall'` 是运行内部产生的
 * @returns {Promise<RunOutcome>}
 */
export async function run(record, ctx, signal) {
  try {
    return await drive(record, ctx, signal)
  } catch (error) {
    // 事件发不出去：剥掉标记，把原始错误交给入口
    if (error instanceof PostingError) throw error.cause
    throw error
  }
}

/**
 * 一次运行的主体。循环、终态映射、终态事件都在这里；任何一处发事件失败都以 `PostingError`
 * 向外抛，不进入终态映射——终态映射会把错误归给这个任务，而这是整个状态机的问题。
 *
 * 「不改请求方式就能扛过去」的失败各有有界的出路，任务不会无限打转：可重试的失败放回队尾，
 * 受停滞预算约束；落库失败批末合并后重新规划，只做一次；进度归零受 `MAX_RESETS` 约束。
 *
 * 状态机只认写入端的七个钩子：进度事件一律在这里按钩子的返回值发，写入端自己不发。
 *
 * @param {TaskRecord} record
 * @param {RunContext} ctx
 * @param {AbortSignal} signal
 * @returns {Promise<RunOutcome>}
 * @throws {PostingError}
 */
async function drive(record, ctx, signal) {
  // 对外的 signal 只读。看门狗判定的停滞是运行内部的一个中止源，与它合并之后才是请求和等待用的信号；
  // 谁先中止，合并信号的原因就是谁的原因
  const stall = new AbortController()
  const active = AbortSignal.any([signal, stall.signal])
  const emit = (
    /** @type {string} */ type,
    /** @type {Record<string, unknown>} */ extra,
  ) => {
    try {
      ctx.emit(type, extra)
    } catch (error) {
      throw new PostingError(error)
    }
  }
  /** @type {RunState} */
  const state = {
    queue: null,
    lastError: null,
    lastProgressAt: ctx.now(),
    resetCount: 0,
    failedBatches: 0,
    storageRetried: false,
    drainMode: false,
    rangeLimit: null,
  }
  // 选端在 try 之外：归零计数在 state 里，open() 丢了范围要记一次。createSink() 自己不抛
  const sink = createSink(record, ctx)
  /** 规划粒度：服务器截短过 Range 时不超过记住的最短实际长度 */
  const planSize = () =>
    state.rangeLimit === null
      ? ctx.chunkSize
      : Math.min(ctx.chunkSize, state.rangeLimit)
  /** 记一次归零：一次运行内最多 `MAX_RESETS` 次，再多说明有外部进程在持续改这个文件。归零后队列重新规划 */
  const noteReset = () => {
    state.resetCount++
    if (state.resetCount > CONSTANTS.MAX_RESETS) {
      throw new DownloadError('ERR_FILE_CHANGED')
    }
    state.queue = null
  }
  /** 写入端提交之后：按需发进度；写入了字节、或磁盘文件不可信而归零，都算前进；归零记一次 */
  const noteCommit = (/** @type {BatchResult} */ after) => {
    if (after.progress) emit('progress', { task: toTaskInfo(record) })
    if (after.committed > 0 || after.reset) state.lastProgressAt = ctx.now()
    if (after.reset) noteReset()
  }
  /** `finalize()` 以 `'done-leftover'` 结束时为真：记录留给 `list` 重试删分块目录 */
  let keepRecord = false
  /** @type {Ending} */
  let ending
  try {
    // 开头：先让写入端校验磁盘上的内容，丢了范围记一次归零；初始进度在它之后
    if ((await sink.open()) > 0) noteReset()
    // 初始快照发不出去，就是状态机失控
    emit('progress', { task: toTaskInfo(record) })

    for (;;) {
      // ①
      if (active.aborted) throw active.reason
      // ② 队列需要重新规划：大小未知时只排一个探测区间
      if (state.queue === null) {
        state.queue =
          record.fileSize === null
            ? [{ start: 0, end: ctx.chunkSize - 1 }]
            : pendingRanges(record, planSize())
      }
      // ③
      if (state.queue.length > 0) {
        // 开批前兜底：批间退避恰好把预算耗尽时，不让下一批开始
        if (stalledFor(ctx, state)) {
          throw state.lastError ?? new DownloadError('ERR_CHUNK_FAILED')
        }
        // 写入端的开批前准备。只有单文件直写有实现：重开流要把文件里已有的内容复制一遍，算一次前进。
        // 预算检查仍在它之前，缓冲写盘与分块直写的 `beforeBatch()` 是空操作，批间退避与开批前检查不变
        if (await sink.beforeBatch()) state.lastProgressAt = ctx.now()
        // 重开本身不看信号，做到了再停：已中止就不开批，直接进入收尾
        if (active.aborted) throw active.reason
        const batch = state.queue.splice(0, state.drainMode ? 1 : ctx.parallel)
        const outcome = await runBatch(
          record,
          batch,
          ctx,
          active,
          state,
          emit,
          stall,
          sink,
        )
        // 批后处理的顺序：用户意图最先，其次致命错误，再次不可重试的 HTTP 状态，然后是写入端在这次运行里的
        // 失败（不让看门狗的错误盖掉真实的写入错误），最后才是看门狗的 `'stall'`
        if (active.aborted && active.reason !== 'stall') throw active.reason
        if (outcome.fatal) throw outcome.fatal
        if (outcome.nonRetryable) throw outcome.nonRetryable
        if (sink.failure) throw sink.failure
        if (active.aborted) throw active.reason
        if (outcome.aborting) {
          // 直接写盘没有东西可腾：直接抛出，续传时没提交的范围会重新规划
          if (record.writeMode === 'direct') throw outcome.aborting
          // 落库失败不在批内重试，也不放回队尾：批末先把已缓冲的分片写进文件腾出空间，
          // 再把队列置空，下一轮由 ② 重新规划，找回刚才落库失败的和被中止的区间。只做一次，再失败说明存储确实不可用
          if (state.storageRetried) throw outcome.aborting
          state.storageRetried = true
          const flushed = await flush(record, {
            force: true,
            store: ctx.store,
            now: ctx.now,
          })
          noteCommit({
            committed: flushed.written,
            reset: flushed.reset,
            progress: true,
            done: false,
            drain: false,
          })
          state.queue = null
          state.drainMode = false
          continue
        }
        state.lastError = outcome.lastError ?? state.lastError
        if (outcome.succeeded > 0) state.failedBatches = 0
        else state.failedBatches++
        if (stalledFor(ctx, state)) {
          throw state.lastError ?? new DownloadError('ERR_CHUNK_FAILED')
        }
        if (outcome.shortest !== null) {
          // 服务器截短了 Range：规划粒度只减不增。重新规划会把本批可重试的失败区间一并纳入，不必放回队尾
          state.rangeLimit =
            state.rangeLimit === null
              ? outcome.shortest
              : Math.min(state.rangeLimit, outcome.shortest)
          state.queue = null
        } else {
          // 可重试的失败放回队尾，继续参与后续批次
          state.queue.push(...outcome.failedRanges)
        }
        // 每批结束后交给写入端：缓冲写盘按阈值合并写盘（恰好写满就结束；写了 0 字节而缓冲里仍有分片
        // 时进入缺口优先，靠前的缺口持续失败，其余区间越下越多），直接写盘把堆在没写满的窗口里的段提交
        const after = await sink.afterBatch()
        noteCommit(after)
        if (after.done) break
        state.drainMode = after.drain
        if (after.drain) state.queue = pendingRanges(record, planSize())
        if (state.failedBatches > 0) {
          // 批间退避：指数增长，单次既不超过 RETRY_BACKOFF_CAP_MS，也不超过预算剩余
          const backoff = Math.min(
            ctx.retryDelayMs * 2 ** (state.failedBatches - 1),
            CONSTANTS.RETRY_BACKOFF_CAP_MS,
          )
          await ctx.sleep(
            Math.max(
              0,
              Math.min(
                backoff,
                ctx.maxStallMs - (ctx.now() - state.lastProgressAt),
              ),
            ),
            active,
          )
        }
        continue
      }
      // ④ 队列已空：每次排空都按当前覆盖重新规划
      const pending = pendingRanges(record, planSize())
      if (pending.length > 0) {
        state.queue = pending
        continue
      }
      // 收尾：缓冲写盘是合并写盘（0 字节文件在这里被创建），直接写盘是校验再拼接
      const result = await sink.finalize(active)
      if (result.progress) emit('progress', { task: toTaskInfo(record) })
      if (result.committed > 0 || result.outcome === 'refill') {
        state.lastProgressAt = ctx.now()
      }
      if (result.outcome === 'refill') {
        // 校验时丢了范围（缓冲写盘是磁盘文件不可信、进度已归零）：重新规划，把缺的补回来
        noteReset()
        continue
      }
      if (result.outcome === 'done-leftover') keepRecord = true
      if (result.outcome === 'incomplete') {
        throw new DownloadError(
          'ERR_INCOMPLETE',
          `Only ${record.mergedSize} of ${record.fileSize} bytes could be written`,
        )
      }
      break
    }
    ending = await complete(record, ctx, { keepRecord })
  } catch (error) {
    // 发事件失败不是这个任务的终态，原样交给 run；写入端只收掉打开的流，不落库
    if (error instanceof PostingError) {
      try {
        await sink.settle('cancelled')
      } catch {
        // 写入端的收尾出了错也不改变「状态机失控」这个结论
      }
      throw error
    }
    ending = await classify(error, record, ctx, state, sink)
  }
  // 结束时：`completed` 的收尾已经在 finalize() 里做完，其余结局让写入端提交、作废或中止流。
  // 用户原因的 paused 而写入端返回了错误，改成带错误的 paused；返回值在其余结局被忽略
  if (ending.kind !== 'completed') {
    const failure = await sink.settle(ending.kind)
    if (ending.kind === 'paused' && ending.reason === 'user' && failure) {
      ending = {
        kind: 'paused',
        reason: 'error',
        error: failure,
        task: ending.task,
      }
    }
    // settle 提交了多少，快照里就体现多少（`classify()` 取的那一次早于它）；pause() 的应答用的是同一个快照
    if (ending.kind === 'paused' || ending.kind === 'error') {
      ending.task = toTaskInfo(record)
    }
  }
  // 终态事件在 try 之外发：发不出去就让 run reject
  return announce(ending, emit)
}

/**
 * 按写入方式与落盘机制选写入端：直接写盘按 `record.directLayout` 选分块直写或单文件直写，其余是缓冲写盘。
 * 自己不抛：它在 `drive()` 的 `try` 之外，抛出去会以原始异常逃出 `drive()`，不走终态映射。
 *
 * @param {TaskRecord} record `prepare()` 校验过
 * @param {RunContext} ctx
 * @returns {Sink}
 */
function createSink(record, ctx) {
  if (record.writeMode !== 'direct') return createBufferedSink(record, ctx)
  if (record.directLayout === 'chunked') return createChunkedSink(record, ctx)
  return createSingleFilePlaceholder()
}

/**
 * 缓冲写盘的写入端：第一期 `drive()` 里内联的「阈值检查 → 合并写盘 → 写满就结束 → 缺口优先」与收尾合并，
 * 原样包成钩子，语句与事件顺序逐条对应。入账仍在 `persistChunk()` 里，所以没有 `accept`。
 *
 * @param {TaskRecord} record
 * @param {RunContext} ctx
 * @returns {Sink}
 */
function createBufferedSink(record, ctx) {
  /** 合并写盘 */
  const merge = (/** @type {boolean} */ force) =>
    flush(record, { force, store: ctx.store, now: ctx.now })
  return {
    open: async () => 0,
    beforeBatch: async () => false,
    async afterBatch() {
      // 阈值检查在每批结束后做
      if (bufferedSize(record.chunks ?? []) < ctx.mergeThresholdBytes) {
        return {
          committed: 0,
          reset: false,
          progress: false,
          done: false,
          drain: false,
        }
      }
      const result = await merge(false)
      return {
        committed: result.written,
        reset: result.reset,
        progress: true,
        // 阈值合并恰好写满
        done: record.mergedSize === record.fileSize,
        // 写了 0 字节而缓冲里仍有分片：进入缺口优先
        drain: result.written === 0 && (record.chunks?.length ?? 0) > 0,
      }
    },
    async finalize() {
      // 已全部写入，不再碰文件
      if (record.mergedSize === record.fileSize && record.fileSize > 0) {
        return { outcome: 'done', committed: 0, progress: false }
      }
      // 收尾；0 字节文件在这里被创建
      const result = await merge(true)
      /** @type {'refill' | 'done' | 'incomplete'} */
      const outcome = result.reset
        ? 'refill'
        : record.mergedSize === record.fileSize
          ? 'done'
          : 'incomplete'
      return { outcome, committed: result.written, progress: true }
    },
    settle: async () => null,
    // `classify()` 对缓冲写盘走第一期那段重置代码，不会调到这里
    reset: async () => {},
    failure: null,
  }
}

/**
 * TEMP(first batch)：单文件直写的写入端到 T8 才有（`createSingleFileSink`），而 `prepare()` 已经接受
 * `'single-file'`。这里给一个占位：`open()` 以 `ERR_STORAGE` 拒绝，运行在 `drive()` 的开头就以 `paused` 结束，
 * 记录原样留着（使用方看到的是「记录暂不可用」）；`settle()` 返回 `null`，其余钩子不会被调到。
 *
 * @returns {Sink}
 */
function createSingleFilePlaceholder() {
  /** 不会被调到的五个钩子：调到了说明状态机走过了 `open()` */
  const unreachable = async () => {
    throw new DownloadError(
      'ERR_WORKER',
      'The placeholder sink for single-file direct writing was driven past open()',
    )
  }
  return {
    open: async () => {
      throw new DownloadError(
        'ERR_STORAGE',
        'single-file direct writing is not available yet',
      )
    },
    beforeBatch: unreachable,
    accept: unreachable,
    afterBatch: unreachable,
    finalize: unreachable,
    settle: async () => null,
    reset: unreachable,
    failure: null,
  }
}

/**
 * 取任务锁，返回释放函数；锁被别人占着时返回 `null`——包括占着它的就是本标签页自己，
 * Web Locks 不可重入。没有 `locks` 时只剩标签页内防护，恒返回一个空的释放函数。
 *
 * `locks.request()` 的 promise 要到回调结束才 settle，也就是锁被释放之后，所以不等它：
 * 回调一被调用就知道拿没拿到锁。拿到的锁由回调的 promise 一直持有，释放函数让这个 promise 落定。
 *
 * 释放函数被调用之后，锁要到之后的微任务才真正空出来，所以「放锁之后立刻再取」取不到。
 *
 * @param {LockManager | null} locks
 * @param {string} id
 * @returns {Promise<(() => void) | null>}
 * @throws {DownloadError} `locks.request` 抛错或 reject 时 `ERR_WORKER`
 */
async function acquireTaskLock(locks, id) {
  if (!locks) return () => {}
  /** @type {(() => void) | null} */
  let release = null
  const granted = new Promise((resolve, reject) => {
    const request = locks.request(
      `${CONSTANTS.LOCK_PREFIX}${id}`,
      { ifAvailable: true },
      (lock) => {
        if (lock === null) {
          resolve(false)
          return undefined
        }
        return new Promise((held) => {
          // 拿到锁之后一直持有，直到释放函数被调用
          release = () => held(undefined)
          resolve(true)
        })
      },
    )
    // 落定的 `request` 没人等；它会 reject 的情况只有 `locks.request` 自己出错这一种
    request.catch(reject)
  })
  try {
    await granted
  } catch (error) {
    throw new DownloadError(
      'ERR_WORKER',
      `Could not acquire the lock of task ${id}`,
      { cause: error },
    )
  }
  return release
}

/**
 * 一条命令的处理现场：消息本身和它的应答出口。
 *
 * @typedef {object} Exchange
 * @property {RequestMessage} message
 * @property {(result: unknown) => void} reply 回复成功
 */

/**
 * 下载核心。一个 Worker 里可以同时跑多个任务，各自有自己的记录、信号和结局。
 *
 * @param {CoreDeps} deps
 * @returns {Core}
 */
export function createCore(deps) {
  const { store, locks = null, post } = deps
  const now = deps.now ?? (() => performance.now())
  const sleep = deps.sleep ?? realSleep
  const setTimer =
    deps.setTimer ??
    ((/** @type {() => void} */ fn, /** @type {number} */ ms) =>
      setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ??
    ((/** @type {unknown} */ id) => clearTimeout(/** @type {any} */ (id)))
  const fetchImpl =
    deps.fetchImpl ??
    ((/** @type {Parameters<typeof fetch>} */ ...args) =>
      globalThis.fetch(...args))

  /** @type {Map<string, RunEntry>} */
  const running = new Map()

  /** 登记一个运行中的任务。`done` 在登记时就建好，永不 reject。 */
  function register(/** @type {string} */ id) {
    /** @type {(outcome: RunOutcome) => void} */
    let settle = () => {}
    const done = new Promise((resolve) => {
      settle = resolve
    })
    /** @type {RunEntry} */
    const entry = {
      id,
      controller: new AbortController(),
      done,
      settle,
      release: null,
      handover: false,
      started: false,
      interruptClaimed: false,
    }
    running.set(id, entry)
    return entry
  }

  /** 退出运行表的唯一入口：先撤销登记，再交接或释放锁，最后才让 `done` 落定。 */
  function finish(
    /** @type {RunEntry} */ entry,
    /** @type {RunOutcome} */ outcome,
  ) {
    running.delete(entry.id)
    // handover 为真时锁归等待中的 cancel 命令，由它在清理结束后释放
    if (!entry.handover) entry.release?.()
    entry.settle(outcome)
  }

  /** 读出记录和分片，组装成对外的快照；没有记录时为 `null`。 */
  async function snapshotOf(/** @type {string} */ id) {
    const stored = await store.getTask(id)
    if (stored === undefined) return null
    return toTaskInfo({ ...stored, chunks: await store.getChunks(id) })
  }

  function idOf(/** @type {RequestMessage} */ message) {
    if (typeof message.id !== 'string' || message.id === '') {
      throw new DownloadError(
        'ERR_INVALID_TASK',
        'This command needs a task id',
      )
    }
    return message.id
  }

  const alreadyRunning = (
    /** @type {string} */ id,
    /** @type {string} */ where,
  ) =>
    new DownloadError(
      'ERR_ALREADY_RUNNING',
      `Task ${id} is already running ${where}`,
    )

  /**
   * 清理一个任务：按需删文件，删记录，发 `cancelled` 事件，回复。两条取消路径共用。
   * 删文件失败不阻塞取消；删记录失败则回复 `ERR_STORAGE`，记录仍在，可以重试。
   *
   * `removeFile` 只管目标文件，`fileRemoved` 的含义不变（「目标文件是否真的删掉了」，`removeFile` 为假时恒为 `false`）。
   * 分块直写的记录另有分块目录：它是本库的内部产物，记录一删就没人认得它，所以不论 `removeFile` 真假都删，
   * 只有主线程拿不到目录权限时才传 `removeParts: false`。删不删得干净另报一个 `partsRemoved`，
   * 只有分块直写的记录带它。
   *
   * `interrupted` 是这次清理所了结的那次运行，也就是一次「运行真的以取消结束」后面的清理。那种运行自己不发终态事件，
   * 指望这里的 `cancelled`；清理落库失败、`cancelled` 发不出来时补发一个 `paused`（`reason: 'error'`，
   * `error` 就是落库的错误），这次运行才有且只有一个终态事件。任务没在运行、或运行从未开始的时候
   * 没有需要了结的运行，不传，也不补发。
   *
   * 补发以那次运结名义认领（`claimInterrupt`），一次运行只补发一次：重叠的两条 `cancel` 命令会在同一次运行后面
   * 各做一次清理，认领不到的那条只回复错误。删记录失败的那一支先回读快照、再认领：认领不到的那条清理因此要等
   * 自己的回读结束才回复，它的应答必然晚于补发。补发必须先于这些应答——manager 收到 `ERR_STORAGE` 的应答时会把
   * 任务移出运行集合，补发晚到就没有快照可补 `task`。
   *
   * 补发的事件尽量带快照：删记录失败时快照取自刚读到的记录和它的分片；连记录都没读到，或者分片也读不到时
   * 不带 `task`，由 manager 用它记住的最近一次快照补上。
   *
   * @param {string} id
   * @param {{ removeFile: boolean, removeParts: boolean, release: (() => void) | null, reply: (result: unknown) => void, interrupted?: RunEntry | null }} options
   *   `removeParts` 只对分块直写的记录有用
   */
  async function cleanup(id, options) {
    const {
      removeFile,
      removeParts,
      release,
      reply,
      interrupted = null,
    } = options
    try {
      /** @type {TaskRecord | undefined} */
      let record
      try {
        record = await store.getTask(id)
      } catch (error) {
        // 连记录都没读到，手里没有快照
        if (interrupted && claimInterrupt(interrupted)) {
          postInterrupted(id, null, error)
        }
        throw error
      }
      if (record === undefined) {
        reply({ fileRemoved: false })
        return
      }
      const fileRemoved = removeFile
        ? await removeTargetFile(record.fileHandle)
        : false
      const chunked = record.directLayout === 'chunked'
      // 删分块目录是尽力而为，不算错：删不掉目录留着，报告「没删干净」
      const partsRemoved =
        chunked && removeParts
          ? await removePartsDirectory(
              /** @type {FileSystemDirectoryHandle} */ (record.directoryHandle),
              /** @type {string} */ (record.partsName),
            )
          : false
      try {
        await store.apply({ deleteTaskId: id, deleteChunksOf: id })
      } catch (error) {
        // 回读之后才认领：认领不到的那条清理要等自己的回读结束才回复，它的应答必然晚于补发。认领要是放在回读之前，
        // 它会立刻应答，manager 收到 ERR_STORAGE 就把任务移出运行集合，随后不带 task 的补发没有快照可补
        if (interrupted) {
          const leftBehind = await snapshotLeftBehind(id, record)
          if (claimInterrupt(interrupted)) {
            postInterrupted(id, leftBehind, error)
          }
        }
        throw error
      }
      // 缓冲写盘与单文件直写的任务没有分块目录，应答与事件里不带 partsRemoved
      const result = chunked ? { fileRemoved, partsRemoved } : { fileRemoved }
      post({ type: 'cancelled', id, ...result })
      reply(result)
    } finally {
      release?.()
    }
  }

  /**
   * 认领一次运行清理落库失败时的补发：认领到返回真，之后这次运行的补发归它；已经被认领过返回假。
   * 同步地查看并置位，两条交错的清理之间不需要别的协调。
   *
   * @param {RunEntry} entry
   * @returns {boolean}
   */
  function claimInterrupt(entry) {
    if (entry.interruptClaimed) return false
    entry.interruptClaimed = true
    return true
  }

  /**
   * 清理失败之后还留在库里的那一份，组装成快照；分片也读不到时没有快照。
   *
   * @param {string} id
   * @param {TaskRecord} record 刚刚读到的记录
   * @returns {Promise<TaskInfo | null>}
   */
  async function snapshotLeftBehind(id, record) {
    try {
      return toTaskInfo({ ...record, chunks: await store.getChunks(id) })
    } catch {
      return null
    }
  }

  /**
   * 运行以取消结束之后的清理落库失败：补发这次运行的终态事件。只由认领到这次运行补发的清理调用（见 `cleanup`），
   * 先于这次清理的应答发出。
   * 有快照就带上；没有时 manager 用它记住的最近一次快照补上，对外的事件里 `task` 仍然必有。
   *
   * @param {string} id
   * @param {TaskInfo | null} task
   * @param {unknown} cause 清理时的落库错误
   */
  function postInterrupted(id, task, cause) {
    post({
      type: 'paused',
      id,
      ...(task ? { task } : {}),
      reason: 'error',
      error: serializeError(toDownloadError(cause, 'ERR_STORAGE')),
    })
  }

  /** @type {Record<import('../types.js').CommandType, (x: Exchange) => Promise<void>>} */
  const handlers = {
    async start({ message, reply }) {
      const task = message.task
      if (!task || typeof task.id !== 'string' || task.id === '') {
        throw new DownloadError(
          'ERR_INVALID_TASK',
          'A task needs a non-empty id',
        )
      }
      const id = task.id
      // 查表与登记之间不能有 await：两条同时到达的 start 才不会都通过
      if (running.has(id)) throw alreadyRunning(id, 'or starting')
      const entry = register(id)

      /** @type {Prepared} */
      let prepared
      try {
        const release = await acquireTaskLock(locks, id)
        if (release === null) throw alreadyRunning(id, 'in another tab')
        entry.release = release
        prepared = await prepare(store, task, {
          defaults: message.defaults,
          now,
        })
      } catch (error) {
        finish(entry, { outcome: 'not-started' })
        throw error
      }

      // ★ 任务从这里开始算「已启动」。应答里没有任何网络请求
      const { record, resumed, reset, runOptions } = prepared
      reply({ task: toTaskInfo(record), resumed, reset })

      const signal = entry.controller.signal
      if (signal.aborted) {
        // prepare 期间收到了 pause / cancel：已经照常应答，现在按中止原因收尾，不启动 run
        if (signal.reason === 'pause') {
          const snapshot = toTaskInfo(record)
          try {
            post({ type: 'paused', id, reason: 'user', task: snapshot })
          } finally {
            finish(entry, { outcome: 'paused', task: snapshot })
          }
        } else {
          // 清理由正在等它的 cancel 命令做，锁也归它（handover 已置真）
          finish(entry, { outcome: 'cancelled' })
        }
        return
      }

      const ctx = /** @type {RunContext} */ ({
        id,
        url: task.url,
        headers: task.headers,
        credentials: task.credentials,
        ...runOptions,
        store,
        now,
        sleep,
        setTimer,
        clearTimer,
        fetchImpl,
        emit: (
          /** @type {string} */ type,
          /** @type {Record<string, unknown>} */ extra = {},
        ) => post({ type, id, ...extra }),
      })
      // run 从这里起算启动过：之后以 cancelled 结束时，清理落库失败要补发终态事件
      entry.started = true
      run(record, ctx, signal).then(
        (result) => finish(entry, result),
        (/** @type {unknown} */ error) => {
          // 状态机失控：done 记为 crashed，错误作为未处理的 rejection 交给入口发 crash 通知
          finish(entry, { outcome: 'crashed' })
          throw error
        },
      )
    },

    async pause({ message, reply }) {
      const id = idOf(message)
      const entry = running.get(id)
      if (entry) {
        entry.controller.abort('pause')
        const outcome = await entry.done
        if (outcome.outcome === 'crashed') {
          throw new DownloadError(
            'ERR_WORKER',
            `Task ${id} crashed; its outcome is unknown`,
          )
        }
        // start 刚刚在本标签页失败：它放下的锁可能还没生效，此刻探测会得到假的「被占用」。
        // 不去探测，直接读记录回复
        if (outcome.outcome === 'not-started') {
          reply({ task: await snapshotOf(id) })
          return
        }
        if (outcome.outcome === 'cancelled') {
          reply({ task: null })
        } else if (outcome.outcome === 'completed') {
          reply({ task: outcome.task, outcome: 'completed' })
        } else {
          reply({ task: outcome.task })
        }
        return
      }

      // 未运行：先探测任务锁，拿得到才读记录
      const release = await acquireTaskLock(locks, id)
      if (release === null) throw alreadyRunning(id, 'in another tab')
      /** @type {TaskDetail | null} */
      let snapshot = null
      try {
        snapshot = await snapshotOf(id)
      } finally {
        release()
      }
      reply({ task: snapshot })
    },

    async cancel({ message, reply }) {
      const id = idOf(message)
      const removeFile = message.removeFile === true
      // 分块直写的记录缺省连分块目录一起删；只有拿不到目录权限时主线程才传 false
      const removeParts = message.removeParts !== false
      const entry = running.get(id)
      if (entry) {
        // 运行中的任务：锁已经在手里，交给这次清理，不重新取
        entry.handover = true
        entry.controller.abort('cancel')
        const outcome = await entry.done
        if (outcome.outcome === 'completed') {
          // 文件已经完整：不清理、不发事件。finish 因为 handover 没放锁，应答之后由这里放
          reply({ fileRemoved: false, outcome: 'completed' })
          entry.release?.()
          return
        }
        if (outcome.outcome === 'crashed') {
          entry.release?.()
          throw new DownloadError(
            'ERR_WORKER',
            `Task ${id} crashed; its outcome is unknown`,
          )
        }
        if (outcome.outcome !== 'not-started' || entry.release !== null) {
          await cleanup(id, {
            removeFile,
            removeParts,
            release: entry.release,
            reply,
            // 只有运行真的以取消结束时，这次运行才还没有终态事件；prepare 阶段就被取消的运行从未开始，不算
            interrupted:
              outcome.outcome === 'cancelled' && entry.started ? entry : null,
          })
          return
        }
        // start 没拿到锁，运行从未开始：走下面的未运行路径
      }

      const release = await acquireTaskLock(locks, id)
      if (release === null) throw alreadyRunning(id, 'in another tab')
      await cleanup(id, { removeFile, removeParts, release, reply })
    },

    async list({ reply }) {
      const records = await store.listTasks()
      /** @type {TaskInfo[]} */
      const tasks = []
      for (const record of records) {
        const writtenOut =
          record.fileSize !== null && record.mergedSize >= record.fileSize
        if (writtenOut && !running.has(record.id)) {
          // 范围齐了的记录（含 0 字节文件），且不在运行表里：是不是残留，按写入方式定
          const layout =
            record.writeMode === 'direct'
              ? (record.directLayout ?? null)
              : 'buffered'
          // 分块直写要拼接完成（assembled，方案 3.5 的 I10）才算残留：范围齐了但拼接没做成的记录留给 resume()。
          // 单文件直写每一次提交都整体替换目标文件，范围齐了文件就是完整的。这两种另核对目标文件现在的大小，
          // 之后被外部改动过的（或读不到的）不算；缓冲写盘的记录不碰文件
          const leftover =
            layout === 'buffered' ||
            ((layout !== 'chunked' || record.assembled === true) &&
              (await sizeMatches(record)))
          if (leftover) {
            // 分块直写先删分块目录：删干净（或本来就没有）才删记录、不进应答；没删干净记录留着，照常进应答，
            // 由使用方带着手势清掉（resume() 或 cancel()），下一次 list 再试
            const clean =
              layout !== 'chunked' ||
              (await removePartsDirectory(
                /** @type {FileSystemDirectoryHandle} */ (
                  record.directoryHandle
                ),
                /** @type {string} */ (record.partsName),
              ))
            if (clean) {
              try {
                await store.apply({
                  deleteTaskId: record.id,
                  deleteChunksOf: record.id,
                })
              } catch {
                // 单条删不掉就跳过：只删记录不动文件，下次 list 再试
              }
              continue
            }
          }
        }
        const chunks = await store.getChunks(record.id)
        tasks.push(toTaskInfo({ ...record, chunks }))
      }
      reply(tasks)
    },

    async get({ message, reply }) {
      const id = idOf(message)
      const record = await store.getTask(id)
      const chunks = record === undefined ? [] : await store.getChunks(id)
      reply({
        task:
          record === undefined
            ? null
            : toTaskInfo({ ...record, chunks }, { withHandle: true }),
        // 缓冲写盘给分片的位置；直接写盘给已提交的范围，时间取记录的 updatedAt
        chunks:
          record !== undefined && record.writeMode === 'direct'
            ? (record.written ?? []).map(({ start, end }) => ({
                start,
                end,
                updatedAt: record.updatedAt,
              }))
            : chunks.map(({ start, end, updatedAt }) => ({
                start,
                end,
                updatedAt,
              })),
      })
    },
  }

  return {
    handleMessage(/** @type {unknown} */ input) {
      const message = /** @type {Partial<RequestMessage>} */ (
        typeof input === 'object' && input !== null ? input : {}
      )
      const requestId = message.requestId ?? null
      if (!isCommand(message.type)) {
        post({
          type: 'reply',
          requestId,
          ok: false,
          error: serializeError(
            new DownloadError(
              'ERR_PROTOCOL',
              `Unknown command ${JSON.stringify(message.type) ?? 'undefined'}`,
            ),
          ),
        })
        return
      }
      let replied = false
      /** @param {unknown} error */
      const fail = (error) => {
        replied = true
        post({
          type: 'reply',
          requestId,
          ok: false,
          error: serializeError(error),
        })
      }
      /** @param {unknown} result */
      const reply = (result) => {
        replied = true
        post({ type: 'reply', requestId, ok: true, result })
      }
      handlers[message.type]({
        message: /** @type {RequestMessage} */ (message),
        reply,
      }).then(undefined, (/** @type {unknown} */ error) => {
        // 已应答之后再出错：不吞掉，作为未处理的 rejection 交给入口按崩溃处理
        if (replied) throw error
        fail(error)
      })
    },

    getRunningIds() {
      return [...running.keys()]
    },
  }
}
