/**
 * 分块直写的写入端：有目录句柄的任务把文件按 `chunkSize` 切成窗口，每个窗口写进目标目录里本任务的
 * 分块目录（`part-<k>`），窗口写满就 `close()` 提交，全部到齐后拼接一次。
 *
 * 记账与清场的规则在 `direct.js` 的账本里，这里只管「写到哪个分块文件、什么时候提交」：
 * - 窗口 k 是 `[k·W, min((k+1)·W, fileSize))`，`W = record.chunkSize`；一个范围跨过窗口边界时切开、分别写。
 * - 分块文件的流在 `accept()` 里按需打开：窗口里有已经在磁盘上的内容（已提交的、或已关闭待落库的段）时带
 *   `keepExistingData: true`，否则不带（I7）；同一时刻每个分块文件至多一个打开的流（I8）。
 * - 一个窗口被 `received` 完整覆盖就提交：`close()` 成功之后才把它的段落进 `written` 并落库（I3）。
 * - 拼接是唯一一次改动目标文件的内容：拼接流 `close()` 成功之后，`owned` 与 `assembled` 同一次落库置真（I6、I10）。
 *
 * 每一个文件系统调用失败都经账本的 `fail()` 收场，不让任何 `DOMException` 裸抛（I12）。
 * 不碰 `self`、IndexedDB 与锁，记录经注入的 `store` 写。
 */

import { CONSTANTS } from '../defaults.js'
import { DownloadError, toDownloadError } from '../errors.js'
import { createDirectAccount, truncateRanges } from './direct.js'
import { fileError, sizeOnDisk } from './merge.js'
import { covers, prefixLength, subtract } from './ranges.js'

/** @typedef {import('../types.js').ByteRange} ByteRange */
/** @typedef {import('../types.js').Chunk} Chunk */
/** @typedef {import('../types.js').FinalizeResult} FinalizeResult */
/** @typedef {import('../types.js').RunContext} RunContext */
/** @typedef {import('../types.js').Sink} Sink */
/** @typedef {import('../types.js').Slot} Slot */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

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
 * 等一个流中止：流已经出错时 `abort()` 会 reject，吞掉它。这是有等待的 `abort()`——之后取消要删文件，
 * 不留打开的流。
 *
 * @param {FileSystemWritableFileStream} stream
 * @returns {Promise<void>}
 */
function stopStream(stream) {
  return Promise.resolve()
    .then(() => stream.abort())
    .catch(() => {})
}

/**
 * 删掉分块目录。库里唯一删分块目录的地方：`finalize()`、`core.js` 的 `cleanup` 与 `list` 都调它。
 *
 * 逐个 `removeEntry` 目录里的条目（只删文件，失败跳过，上次崩溃留下的 `.crswap` 一并删；不递归——
 * 分块目录里只有文件），最后由上一级目录删掉这个（此时是空的）目录。目录已经不存在算删干净。
 *
 * @param {FileSystemDirectoryHandle} directoryHandle 目标文件所在的目录
 * @param {string} partsName 分块目录的名字
 * @returns {Promise<boolean>} 全部删掉了是 `true`；有任何一个条目没删掉、或读不到这个目录（比如授权失效）是 `false`。不算错
 */
export async function removePartsDirectory(directoryHandle, partsName) {
  /** @type {FileSystemDirectoryHandle} */
  let partsDirectory
  try {
    partsDirectory = await directoryHandle.getDirectoryHandle(partsName)
  } catch (error) {
    return nameOf(error) === 'NotFoundError'
  }
  let clean = true
  try {
    const entries =
      /** @type {import('../types.js').IterableDirectoryHandle} */ (
        partsDirectory
      ).entries()
    for await (const [name, entry] of entries) {
      // 只删文件，不递归：分块目录里本来只有文件。多出来的子目录留给使用方手动删，这里算没删干净
      if (entry.kind !== 'file') {
        clean = false
        continue
      }
      try {
        await partsDirectory.removeEntry(name)
      } catch {
        // 单个条目删不掉就跳过：目录留着，下次再试
        clean = false
      }
    }
    await directoryHandle.removeEntry(partsName)
  } catch {
    // 非空（有删不掉的条目或子目录）、没有权限：目录留着
    clean = false
  }
  return clean
}

/**
 * 造分块直写的写入端。`record` 要有 `directoryHandle` 与 `partsName`（`prepare()` 校验过）。
 *
 * @param {TaskRecord} record 就地修改
 * @param {RunContext} ctx 只用 `store` 与 `now`
 * @returns {Sink}
 */
export function createChunkedSink(record, ctx) {
  const account = createDirectAccount(record, ctx)
  const directoryHandle = /** @type {FileSystemDirectoryHandle} */ (
    record.directoryHandle
  )
  const partsName = /** @type {string} */ (record.partsName)
  /** 窗口大小 */
  const W = record.chunkSize
  /** 分块目录，`open()` 取到之后才有 */
  let partsDirectory = /** @type {FileSystemDirectoryHandle | null} */ (null)
  /** 串行化 `accept()`：同一个分块文件的流不能并发地开（状态机那边本来就有入账队列，这里是写入端自己的保证） */
  let accepting = Promise.resolve()

  const partName = (/** @type {number} */ k) =>
    `${CONSTANTS.PART_FILE_PREFIX}${k}`
  /** 窗口 k 在文件里的起点与终点（终点不含） */
  const windowStart = (/** @type {number} */ k) => k * W
  const windowEnd = (/** @type {number} */ k) =>
    Math.min((k + 1) * W, record.fileSize ?? (k + 1) * W)

  /** 这个窗口里有没有已经在磁盘上的内容：已提交的范围，或已关闭待落库的段（它们 `close()` 成功过） */
  const onDisk = (/** @type {number} */ k) => {
    const from = windowStart(k)
    const to = windowEnd(k)
    if (
      (record.written ?? []).some(
        (piece) => piece.start < to && piece.end >= from,
      )
    ) {
      return true
    }
    const slot = account.slots.get(k)
    return Boolean(slot && slot.stream === null && slot.segments.length > 0)
  }

  /**
   * 先落库，成功之后才改内存里的 `record`。落库失败抛 `ERR_STORAGE`，`record` 原样不动。
   *
   * @param {Partial<TaskRecord>} changes
   */
  async function persist(changes) {
    const next = { ...record, ...changes }
    try {
      await ctx.store.apply({ putTask: next })
    } catch (error) {
      throw toDownloadError(error, 'ERR_STORAGE')
    }
    Object.assign(record, next)
  }

  /**
   * `part-<k>` 现在有多少字节；文件不存在（或已被删）记 `-1`。
   *
   * @param {number} k
   * @returns {Promise<number>}
   */
  async function partSize(k) {
    /** @type {FileSystemFileHandle} */
    let handle
    try {
      handle = await /** @type {FileSystemDirectoryHandle} */ (
        partsDirectory
      ).getFileHandle(partName(k))
    } catch (error) {
      if (nameOf(error) === 'NotFoundError') return -1
      throw fileError(error, 'getFileHandle')
    }
    return sizeOnDisk(handle)
  }

  /**
   * 一段范围落在 `[from, to)` 里的那一截；不相交时没有。
   *
   * @param {ByteRange} piece
   * @param {number} from
   * @param {number} to 终点不含
   * @returns {ByteRange[]}
   */
  const clip = (piece, from, to) => {
    const start = Math.max(piece.start, from)
    const end = Math.min(piece.end, to - 1)
    return start <= end ? [{ start, end }] : []
  }

  /**
   * 校验：按每个分块文件在磁盘上现在的长度，丢掉 `written` 里已经不在了的范围，丢了就落库。
   * 一段已提交的范围经整理后可能横跨几个窗口，所以对「落在每个窗口里的那一截」分别核对它自己的分块文件。
   *
   * @returns {Promise<number>} 丢掉的范围数（按 `written` 里的整段数）
   */
  async function verifyParts() {
    const fileSize = record.fileSize ?? 0
    const written = record.written ?? []
    /** @type {ByteRange[]} 各窗口里已经不在磁盘上的那一截截 */
    const gone = []
    for (let k = 0; windowStart(k) < fileSize; k++) {
      const from = windowStart(k)
      const to = windowEnd(k)
      const inside = written.flatMap((piece) => clip(piece, from, to))
      if (inside.length === 0) continue
      const { kept } = truncateRanges(inside, from, await partSize(k))
      for (const piece of inside) {
        const intact = kept.some(
          (range) => range.start === piece.start && range.end === piece.end,
        )
        if (!intact) gone.push(piece)
      }
    }
    if (gone.length === 0) return 0
    const kept = written.flatMap((piece) => subtract(piece, gone))
    await persist({
      written: kept,
      mergedSize: prefixLength(kept),
      updatedAt: ctx.now(),
    })
    return written.filter((piece) =>
      gone.some((part) => part.start <= piece.end && part.end >= piece.start),
    ).length
  }

  /**
   * 取或建窗口 k 的槽位，流没开着就打开它（文件第一次写时才创建）。
   *
   * @param {number} k
   * @returns {Promise<Slot>}
   */
  async function streamFor(k) {
    let slot = account.slots.get(k)
    if (!slot) {
      slot = { stream: null, segments: [] }
      account.slots.set(k, slot)
    }
    if (slot.stream === null) slot.stream = await openPartStream(k)
    return slot
  }

  /**
   * 打开 `part-<k>` 的流。有已经在磁盘上的内容时保留它（I7），复制的量不超过一个窗口。
   *
   * @param {number} k
   * @returns {Promise<FileSystemWritableFileStream>}
   */
  async function openPartStream(k) {
    /** @type {FileSystemFileHandle} */
    let handle
    try {
      handle = await /** @type {FileSystemDirectoryHandle} */ (
        partsDirectory
      ).getFileHandle(partName(k), { create: true })
    } catch (error) {
      throw fileError(error, 'getFileHandle')
    }
    try {
      return await handle.createWritable(
        onDisk(k) ? { keepExistingData: true } : undefined,
      )
    } catch (error) {
      throw fileError(error, 'createWritable')
    }
  }

  /**
   * 提交一个窗口：`close()` 成功（这一段从这一刻起可靠，槽位变成已关闭待落库）之后才落库（I3）。
   *
   * @param {number} k
   * @returns {Promise<number>} 落库的字节数
   */
  async function commitWindow(k) {
    const slot = account.slots.get(k)
    if (slot && slot.stream !== null) {
      const stream = slot.stream
      try {
        await stream.close()
      } catch (error) {
        throw fileError(error, 'close')
      }
      slot.stream = null
    }
    return account.commitClosed()
  }

  /**
   * 把打开的流逐个 `close()`（没写过字的只中止并等它结束），全部关成之后一次落库。
   * 中途任何一步失败都清场：已关成的停在已关闭待落库，没关成的与其余打开的一律中止并作废。
   *
   * @returns {Promise<number>} 落库的字节数
   */
  async function checkpoint() {
    account.guard()
    try {
      for (const slot of account.slots.values()) {
        if (slot.stream === null) continue
        const stream = slot.stream
        if (slot.segments.length === 0) {
          // 没写过字的流不能 close()：会把分块文件整体替换成空文件。只能中止
          account.voidSlot(slot)
          await stopStream(stream)
          continue
        }
        try {
          await stream.close()
        } catch (error) {
          throw fileError(error, 'close')
        }
        slot.stream = null
      }
      return await account.commitClosed()
    } catch (error) {
      return account.fail(error)
    }
  }

  /**
   * `accept()` 的本体：把 `[start, end]` 在窗口边界上切开，每一截写进所属窗口的流；窗口收齐就提交。
   *
   * @param {Chunk} chunk
   */
  async function acceptNow(chunk) {
    account.guard()
    try {
      const { start, end, blob } = chunk
      for (let k = Math.floor(start / W); windowStart(k) <= end; k++) {
        const a = Math.max(start, windowStart(k))
        const b = Math.min(end, windowEnd(k) - 1)
        const slot = await streamFor(k)
        try {
          await /** @type {FileSystemWritableFileStream} */ (slot.stream).write(
            {
              type: 'write',
              position: a - windowStart(k),
              data: blob.slice(a - start, b - start + 1),
            },
          )
        } catch (error) {
          throw fileError(error, 'write')
        }
        // 这一段写完才记账（I9）
        account.receive(slot, { start: a, end: b })
        if (covers(record.received ?? [], windowStart(k), windowEnd(k))) {
          await commitWindow(k)
        }
      }
    } catch (error) {
      return account.fail(error)
    }
  }

  /** `open()`：取分块目录、校验，返回这次校验丢掉的范围数 */
  async function open() {
    try {
      // 没有了就重建一个空的：原来已提交的范围在下面校验时自然丢光；带 assembled 标记的记录重建出来的
      // 空目录由 finalize() 删掉。目录授权失效时这里是 NotAllowedError，映射成 ERR_PERMISSION_DENIED
      try {
        partsDirectory = await directoryHandle.getDirectoryHandle(partsName, {
          create: true,
        })
      } catch (error) {
        throw fileError(error, 'getDirectoryHandle')
      }
      if (record.assembled === true) {
        // 上一次运行已经把目标文件写完整：分块文件只是待删除的残留，不校验
        // （上一次清理可能已经删掉了一部分分块，校验会把对应的范围丢掉、白重下一遍）
        const size = await sizeOnDisk(record.fileHandle)
        if (size === record.fileSize) {
          record.received = [...(record.written ?? [])]
          return 0
        }
      }
      const dropped = await verifyParts()
      record.received = [...(record.written ?? [])]
      return dropped
    } catch (error) {
      // 以错误退出时还没有流；failure 记下，received 没设上
      return account.fail(error)
    }
  }

  /**
   * `finalize()` 的拼接部分：逐窗口按 `CONSTANTS.ASSEMBLY_READ_BYTES` 读分块文件写进目标文件。
   * `signal` 已中止就抛出中止原因（拼接流先中止并等它结束），中止原因原样上抛、不经过 `fileError()`。
   *
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async function assemble(signal) {
    /** @type {FileSystemWritableFileStream} */
    let writable
    try {
      // 全新：不保留旧数据
      writable = await record.fileHandle.createWritable()
    } catch (error) {
      return account.fail(fileError(error, 'createWritable'))
    }
    /** 出错时正在做的步骤 */
    let step = /** @type {'getFileHandle' | 'getFile' | 'write' | 'close'} */ (
      'getFileHandle'
    )
    /** 是否因为 signal 已中止而抛出 */
    let interrupted = false
    try {
      const fileSize = /** @type {number} */ (record.fileSize)
      const read = CONSTANTS.ASSEMBLY_READ_BYTES
      for (let k = 0; windowStart(k) < fileSize; k++) {
        step = 'getFileHandle'
        const partHandle = await /** @type {FileSystemDirectoryHandle} */ (
          partsDirectory
        ).getFileHandle(partName(k))
        step = 'getFile'
        const file = await partHandle.getFile()
        step = 'write'
        const length = windowEnd(k) - windowStart(k)
        // 内存里一次只有一个片段
        for (let at = 0; at < length; at += read) {
          if (signal.aborted) {
            interrupted = true
            throw signal.reason
          }
          await writable.write({
            type: 'write',
            position: windowStart(k) + at,
            data: file.slice(at, Math.min(at + read, length)),
          })
        }
      }
      step = 'close'
      // ★ 目标文件在这一刻被整体替换。之后不再看信号：文件已经完整
      await writable.close()
    } catch (error) {
      // 拼接流没有未提交的段，分块完好：中止并等它结束，不记 failure
      await stopStream(writable)
      // pause / cancel：中止原因原样上抛，不经过 fileError()
      if (interrupted) throw error
      return account.fail(fileError(error, step))
    }
  }

  return {
    get failure() {
      return account.failure
    },

    open,

    async beforeBatch() {
      account.guard()
      // 分块文件的流在 accept 里按需打开，每个都不大
      return false
    },

    accept(chunk) {
      const run = accepting.then(
        () => acceptNow(chunk),
        () => acceptNow(chunk),
      )
      accepting = run.then(
        () => {},
        () => {},
      )
      return run
    },

    async afterBatch() {
      account.guard()
      // 正常流程下窗口随分片完成就提交了，pending 几乎总是 0；这一步管的是靠前的范围一直失败、
      // 后面的范围堆在没写满的窗口里的情形：保证刷新后最多重下「一个窗口加一批」
      const committed = account.pendingSize() >= W ? await checkpoint() : 0
      return {
        committed,
        progress: committed > 0,
        reset: false,
        done: false,
        drain: false,
      }
    },

    async finalize(signal) {
      account.guard()
      // 这里的每一步失败都经 fail() 收场：校验读分块文件、核对目标文件大小都是文件系统调用
      try {
        const committed = await checkpoint()
        /** @type {FinalizeResult} */
        const result = {
          committed,
          progress: committed > 0,
          outcome: 'done',
        }
        if (record.assembled === true) {
          // 上一次运行已经把目标文件写完整：不重新拼接。范围不齐也照样跳——拼接完成的记录里
          // 分块文件已经没有用处，不必为它们重下
          if ((await sizeOnDisk(record.fileHandle)) === record.fileSize) {
            result.outcome = (await removePartsDirectory(
              directoryHandle,
              partsName,
            ))
              ? 'done'
              : 'done-leftover'
            return result
          }
        }
        // 再校验一遍分块（同 open()）。此时 pending 已经是空的，丢了范围之后不会有旧的范围再并回来
        if ((await verifyParts()) > 0) {
          // received 同步改掉，'refill' 之后这些范围才会被重新请求
          record.received = [...(record.written ?? [])]
          return { ...result, outcome: 'refill' }
        }
        if (!covers(record.written ?? [], 0, record.fileSize ?? 0)) {
          return { ...result, outcome: 'refill' }
        }
        await assemble(signal)
        // 收尾校验：目标文件的大小
        if ((await sizeOnDisk(record.fileHandle)) !== record.fileSize) {
          throw new DownloadError('ERR_WRITE_FAILED')
        }
        if (!record.owned || record.assembled !== true) {
          // owned（原来为假时）与 assembled 同一次落库置真（I6、I10），在删除分块之前。
          // 落库失败：数据已经在文件里，记下这次改动，结束时补一次落库
          const next = { owned: true, assembled: true }
          try {
            await ctx.store.apply({ putTask: { ...record, ...next } })
          } catch (error) {
            account.defer(next)
            throw toDownloadError(error, 'ERR_STORAGE')
          }
          Object.assign(record, next)
        }
        // 尽力而为，不算错
        result.outcome = (await removePartsDirectory(
          directoryHandle,
          partsName,
        ))
          ? 'done'
          : 'done-leftover'
        return result
      } catch (error) {
        // pause / cancel 中止了拼接：中止原因原样上抛（拼接流已经在 assemble() 里中止并等到结束），不是失败
        if (signal.aborted && error === signal.reason) throw error
        // checkpoint() 自己已经清过场：再清一次是无害的，failure 留的是第一个
        return account.fail(error)
      }
    },

    /**
     * 以 `paused`、`error`、`cancelled` 结束时的收尾。永不 reject；返回值只在用户原因的 `paused` 时被采用。
     *
     * @param {'paused' | 'error' | 'cancelled'} kind
     * @returns {Promise<DownloadError | null>}
     */
    async settle(kind) {
      if (account.failure) {
        // 这次运行里已经失败过：不再 close() 任何流。仍然打开的流一律中止并等它们结束、段作废
        // （清场通常已经做过，这里是防御）
        await account.abortOpen()
        // cancelled 不落库，记录随取消删除
        if (kind === 'cancelled') return null
        try {
          // 只给已关闭待落库的段（和 defer 的改动）补一次落库；再失败就到此为止，不改变终态
          await account.commitClosed()
        } catch {
          // 见上
        }
        return kind === 'paused' ? account.failure : null
      }
      // 取消不是失败：所有打开的流中止并等它们结束，什么也不提交（紧接着 cancel 的清理就要删分块目录）
      if (kind === 'cancelled') {
        await account.abortOpen()
        return null
      }
      // 没失败过：照常提交，提交本身失败就清场，按原有的规则改终态
      try {
        await checkpoint()
      } catch (error) {
        // 清场之后以它结束：paused 改成带错误的 paused。checkpoint() 抛出的一定是记下的 failure
        return /** @type {DownloadError} */ (account.failure ?? error)
      }
      return null
    },

    /**
     * 文件大小变了，进度作废。不受 `failure` 影响，自己也不记 `failure`：它写的是 IndexedDB 而不是文件，
     * 落库失败由 `classify()` 按原规则吞掉。
     */
    async reset(newSize) {
      // 中止全部打开的流；作废全部槽位的段，已关闭待落库的也在其列（文件变了它们一概作废）
      await account.abortOpen()
      for (const slot of account.slots.values()) account.voidSlot(slot)
      try {
        await persist({
          written: [],
          mergedSize: 0,
          fileSize: newSize,
          updatedAt: ctx.now(),
        })
        record.received = []
      } catch (error) {
        // 内存里 written、mergedSize 保持原值（与库里一致）；received 恢复成 [...written]，I9 仍然成立
        record.received = [...(record.written ?? [])]
        throw error
      }
    },
  }
}
