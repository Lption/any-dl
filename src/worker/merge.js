/**
 * 合并写盘：把缓冲里从 `mergedSize` 起的连续分片写进目标文件，以及删除目标文件。
 *
 * 「先写文件、后更新记录」：任何时刻崩溃，磁盘上的内容只会多于记录声明的进度，重跑时重写同一段即可。
 * 记录的改动先落库，成功之后才写回内存。文件系统异常到错误码的映射全库只在这里做（`fileError()`），
 * 直接写盘的三个文件经导入复用它。
 * 不碰 `self`、IndexedDB 与锁。
 */

import { DownloadError, ignore } from '../errors.js'
import { contiguousPrefix } from './ranges.js'

/** @typedef {import('../types.js').PermFileHandle} PermFileHandle */
/** @typedef {import('../types.js').Store} Store */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

/**
 * `flush()` 的返回值。
 *
 * @typedef {object} FlushResult
 * @property {number} written 这次写进文件的字节数
 * @property {boolean} reset 磁盘文件比 `mergedSize` 短，进度已归零、本次没有写
 */

/** @typedef {{ force?: boolean, store: Store, now: () => number }} FlushOptions */

/**
 * 一个异常的名字；不是对象的值没有名字。
 *
 * @param {unknown} error
 * @returns {string}
 */
function nameOf(error) {
  return typeof error === 'object' && error !== null && 'name' in error
    ? String(/** @type {Error} */ (error).name)
    : ''
}

/**
 * 文件系统异常的映射，全库只在这里做：权限类（`NotAllowedError`、`SecurityError`）是
 * `ERR_PERMISSION_DENIED`，其余都是 `ERR_WRITE_FAILED`。原始错误留在 `cause` 里。
 *
 * 主线程只能收到错误码和文案（`serializeError` 不带 `cause`），所以文案在默认文案后面
 * 带上出错的步骤和浏览器给的名字、原因。
 *
 * @param {unknown} error
 * @param {import('../types.js').FsStep} step
 * @returns {DownloadError}
 */
export function fileError(error, step) {
  const name = nameOf(error)
  const permission = name === 'NotAllowedError' || name === 'SecurityError'
  const mapped = new DownloadError(
    permission ? 'ERR_PERMISSION_DENIED' : 'ERR_WRITE_FAILED',
    undefined,
    { cause: error },
  )
  const reason =
    typeof error === 'object' && error !== null && 'message' in error
      ? String(/** @type {Error} */ (error).message)
      : String(error)
  mapped.message += ` (${step}(): ${[name, reason].filter(Boolean).join(': ')})`
  return mapped
}

/**
 * 目标文件在磁盘上有多少字节；文件不存在时为 `-1`。直接写盘的两个写入端校验已提交范围时也用它，
 * 所以导出：不另写一遍。
 *
 * @param {FileSystemFileHandle} fileHandle
 * @returns {Promise<number>}
 * @throws {DownloadError} 读不到文件时抛 `ERR_PERMISSION_DENIED` 或 `ERR_WRITE_FAILED`
 */
export async function sizeOnDisk(fileHandle) {
  try {
    return (await fileHandle.getFile()).size
  } catch (error) {
    if (nameOf(error) === 'NotFoundError') return -1
    throw fileError(error, 'getFile')
  }
}

/**
 * 把记录的改动先落库，成功之后才写回内存里的 `record`。落库失败时 `record` 原样不动。
 *
 * `changes` 里可以带运行期的 `chunks`：存储只持久化任务记录的字段，不会把它写进库里。
 *
 * @param {Store} store
 * @param {TaskRecord} record
 * @param {Partial<TaskRecord>} changes
 * @param {Pick<import('../types.js').StoreChanges, 'deleteChunks'>} [extra] 同一次 `apply` 里顺带要做的其它改动
 */
async function commit(store, record, changes, extra = {}) {
  await store.apply({ ...extra, putTask: { ...record, ...changes } })
  Object.assign(record, changes)
}

/**
 * 把缓冲里从 `mergedSize` 起的连续分片写进目标文件，返回 `{ written, reset }`，就地修改 `record`。
 *
 * 写之前先看磁盘上的文件：
 * - `mergedSize > 0` 而文件比它短或不存在：磁盘内容不再可信，把 `mergedSize` 归零并立即返回
 *   `{ written: 0, reset: true }`，本次不写。`parts` 是从旧 `mergedSize` 起的那一段内容，归零后
 *   要是接着写，它会落到错误的偏移上，而文件长度与 `mergedSize` 都自洽，收尾校验发现不了。
 *   调用方把队列置空重新规划，在本次运行内补齐 `[0, 旧 mergedSize)`。
 * - `mergedSize === 0` 而文件不存在：正常状态（占位文件被删、另存为模式下文件要到首次合并才创建），
 *   直接创建。
 *
 * `owned` 在第一次改动文件内容之前先落库为真。`mergedSize === 0` 时的写入不保留旧数据，
 * 同名旧文件会被截断。
 *
 * `force` 为假而没有可写的分片时什么都不做。`force` 为真时即使没有分片也走一遍
 * `createWritable()` 与 `close()`，用途只有一个：创建 0 字节文件。
 *
 * 写入失败不删记录，任务可以续传。
 *
 * @param {TaskRecord} record
 * @param {FlushOptions} options
 * @returns {Promise<FlushResult>}
 * @throws {DownloadError} `ERR_PERMISSION_DENIED`、`ERR_WRITE_FAILED`（文件系统失败）；`ERR_STORAGE`（落库失败，此时内存里的记录没变）
 */
export async function flush(record, { force = false, store, now }) {
  const parts = contiguousPrefix(record)
  if (parts.length === 0 && !force) return { written: 0, reset: false }

  const size = await sizeOnDisk(record.fileHandle)

  if (record.mergedSize > 0 && size < record.mergedSize) {
    await commit(store, record, { mergedSize: 0, updatedAt: now() })
    return { written: 0, reset: true }
  }

  if (!record.owned) await commit(store, record, { owned: true })

  /** @type {FileSystemWritableFileStream} */
  let writable
  try {
    // 不保留旧数据时文件从空开始，不存在则创建；保留旧数据才能从 mergedSize 接着写
    writable =
      record.mergedSize === 0
        ? await record.fileHandle.createWritable()
        : await record.fileHandle.createWritable({ keepExistingData: true })
  } catch (error) {
    throw fileError(error, 'createWritable')
  }

  /** 出错时正在做的步骤，写进错误文案里 */
  let step = /** @type {'write' | 'close'} */ ('write')
  try {
    if (parts.length > 0) {
      await writable.write({
        type: 'write',
        position: record.mergedSize,
        data: new Blob(parts.map((part) => part.blob)),
      })
    }
    step = 'close'
    await writable.close()
  } catch (error) {
    // 流已经出错时 abort() 可能 reject，不吞掉就是 unhandledrejection
    ignore(writable.abort())
    throw fileError(error, step)
  }

  const written = parts.reduce((sum, part) => sum + part.blob.size, 0)
  await commit(
    store,
    record,
    {
      mergedSize: record.mergedSize + written,
      // 写了 0 字节的合并不算一次合并，不刷新时间
      updatedAt: written > 0 ? now() : record.updatedAt,
      chunks: (record.chunks ?? []).slice(parts.length),
    },
    {
      deleteChunks: parts.map((part) => ({ id: record.id, start: part.start })),
    },
  )
  return { written, reset: false }
}

/**
 * 删除目标文件。删掉了，或文件本来就不存在（`NotFoundError`），都算成功，返回 `true`；
 * 其余失败（没有权限、文件被占用、这个浏览器不支持删除）返回 `false`，不抛错——
 * 取消流程不因为删不掉文件而中断，调用方据返回值告诉使用方手动清理。
 *
 * @param {FileSystemFileHandle} fileHandle
 * @returns {Promise<boolean>}
 */
export async function removeTargetFile(fileHandle) {
  const handle = /** @type {PermFileHandle} */ (fileHandle)
  if (typeof handle.remove !== 'function') return false
  try {
    await handle.remove()
    return true
  } catch (error) {
    return nameOf(error) === 'NotFoundError'
  }
}
