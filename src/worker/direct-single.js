/**
 * 单文件直写的写入端：另存为与只给 `fileHandle` 的任务把所有字节按位置写进目标文件这一个文件，没有分块目录、
 * 没有拼接；靠「周期性提交、再重开」让已下载的部分及时可靠。
 *
 * 记账与清场的规则在 `direct.js` 的账本里，这里只管「什么时候提交」：
 * - 只有一个槽位（键 0），即目标文件。流在 `beforeBatch()` 里开，也就是只在两批之间重开：重开要把文件里已有的
 *   内容复制进新的交换文件，可能要几秒到几十秒，这期间没有请求在看门狗底下（`drive()` 在它返回真时刷新
 *   `lastProgressAt`）。流开着的时候同一时刻只有这一个（I8）。
 * - 有已提交的范围时流带 `keepExistingData: true` 打开，否则不带（I7）。
 * - 未提交的字节达到提交间隔 `ctx.commitIntervalBytes` 就在批末提交；暂停、出错暂停、全部到齐时也提交。
 * - 提交：先让流 `close()` 成功（★ 从这一刻起可靠），才把它的段落进 `written` 并落库（I3）。第一次提交就整体
 *   替换目标文件，所以 `owned` 在它之前落库置真（I6）。没写过字的流不能 `close()`、只能中止：那会把目标文件
 *   整体替换成空文件。
 *
 * 每一个文件系统调用失败都经账本的 `fail()` 收场，不让任何 `DOMException` 裸抛（I12）。
 * 不碰 `self`、IndexedDB 与锁，记录经注入的 `store` 写。
 */

import { DownloadError, toDownloadError } from '../errors.js'
import { createDirectAccount, truncateRanges } from './direct.js'
import { fileError, sizeOnDisk } from './merge.js'
import { covers, prefixLength } from './ranges.js'

/** @typedef {import('../types.js').Chunk} Chunk */
/** @typedef {import('../types.js').FinalizeResult} FinalizeResult */
/** @typedef {import('../types.js').RunContext} RunContext */
/** @typedef {import('../types.js').Sink} Sink */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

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
 * 造单文件直写的写入端。`record` 要有 `fileHandle`（`prepare()` 校验过）。
 *
 * @param {TaskRecord} record 就地修改
 * @param {RunContext} ctx 只用 `store`、`now` 与 `commitIntervalBytes`
 * @returns {Sink}
 */
export function createSingleFileSink(record, ctx) {
  const account = createDirectAccount(record, ctx)
  const fileHandle = record.fileHandle
  /** 提交间隔 */
  const C = ctx.commitIntervalBytes
  /** 目标文件这一个槽位 */
  /** @type {import('../types.js').Slot} */
  const slot = { stream: null, segments: [] }
  account.slots.set(0, slot)
  /** 串行化 `accept()`：同一个目标文件不能并发地开流、写入（状态机那边本来就有入账队列，这里是写入端自己的保证） */
  let accepting = Promise.resolve()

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
   * 校验：按目标文件在磁盘上现在的长度，丢掉 `written` 里已经不在了的范围（文件被截短或删除），丢了就落库。
   * `open()` 与 `finalize()` 各做一次。
   *
   * @returns {Promise<number>} 丢掉的范围数
   */
  async function verify() {
    // sizeOnDisk() 抛出的已经是映射后的 DownloadError：经外层的 fail(e) 原样记下并上抛
    const { kept, dropped } = truncateRanges(
      record.written ?? [],
      0,
      await sizeOnDisk(fileHandle),
    )
    if (dropped === 0) return 0
    await persist({
      written: kept,
      mergedSize: prefixLength(kept),
      updatedAt: ctx.now(),
    })
    return dropped
  }

  /**
   * 打开目标文件的流。有已提交的范围时保留文件里现有的内容（I7），复制的量是文件当前的全部大小。
   *
   * @returns {Promise<FileSystemWritableFileStream>}
   */
  async function openStream() {
    try {
      return await fileHandle.createWritable(
        (record.written ?? []).length > 0
          ? { keepExistingData: true }
          : undefined,
      )
    } catch (error) {
      throw fileError(error, 'createWritable')
    }
  }

  /**
   * 提交目标槽位，按它的状态分四种：
   * - 无流 → 什么都不提交；
   * - 打开而没有段 → 中止并等它结束，什么都不提交（没写过字的流不能 `close()`）；
   * - 打开而有段 → `owned` 为假先落库置真 → `close()`（★ 从这一刻起可靠，槽位变成已关闭待落库）→ 落库；
   * - 已关闭待落库 → 只落库，不再 `close()`。
   * 任何一步失败都经 `fail()` 清场。
   *
   * @returns {Promise<number>} 落库的字节数
   */
  async function commit() {
    account.guard()
    try {
      if (slot.stream !== null) {
        const stream = slot.stream
        if (slot.segments.length === 0) {
          // 没写过字的流不能 close()：会把目标文件整体替换成空文件、还要把 owned 置真。只能中止
          account.voidSlot(slot)
          await stopStream(stream)
          return 0
        }
        // owned 在第一次提交之前落库置真（I6）：close() 会整体替换目标文件，与缓冲写盘 merge.js 是同一个时机
        if (!record.owned) await persist({ owned: true })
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
   * `accept()` 的本体：按位置写进目标文件的流，写完才记账。
   *
   * @param {Chunk} chunk
   */
  async function acceptNow(chunk) {
    account.guard()
    try {
      // 防御：正常流程下 beforeBatch() 已经打开
      if (slot.stream === null) slot.stream = await openStream()
      try {
        await /** @type {FileSystemWritableFileStream} */ (slot.stream).write({
          type: 'write',
          position: chunk.start,
          data: chunk.blob,
        })
      } catch (error) {
        throw fileError(error, 'write')
      }
      // 这一段写完才记账（I9）
      account.receive(slot, { start: chunk.start, end: chunk.end })
    } catch (error) {
      return account.fail(error)
    }
  }

  /** `open()`：校验，返回这次校验丢掉的范围数。流不在这里开，留给第一批之前的 `beforeBatch()` */
  async function open() {
    try {
      const dropped = await verify()
      record.received = [...(record.written ?? [])]
      return dropped
    } catch (error) {
      // 以错误退出时还没有流；failure 记下，received 没设上
      return account.fail(error)
    }
  }

  return {
    get failure() {
      return account.failure
    },

    open,

    async beforeBatch() {
      account.guard()
      // 流开着：什么都不做
      if (slot.stream !== null) return false
      try {
        slot.stream = await openStream()
      } catch (error) {
        // 打开失败时没有流被留下：上一次运行留下的流会在这里挡住 createWritable()（I8）
        return account.fail(error)
      }
      // 做了重开：drive() 据此刷新 lastProgressAt，复制文件的这段时间不算停滞
      return true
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
      // 提交间隔在批末检查，实际间隔是 C 向上取整到批的边界，与 mergeThresholdBytes 的检查时机相同。
      // 靠前的范围一直失败时，后面到的字节都堆在这一个流里：这一步保证刷新后最多重下「一个提交间隔加一批」
      const committed = account.pendingSize() >= C ? await commit() : 0
      return {
        committed,
        progress: committed > 0,
        reset: false,
        done: false,
        drain: false,
      }
    },

    /**
     * 全程不看 `signal`：这里只剩一次 `close()`，写盘早在 `accept()` 里做完了。它之前到达的 `pause()`/`cancel()`
     * 等它结束，之后照常以 `completed` 收尾。
     */
    async finalize() {
      account.guard()
      // 这里的每一步失败都经 fail() 收场：校验读目标文件、核对目标文件大小都是文件系统调用
      try {
        // 有 pending 就提交；开着而没写过字的流（防御）由 commit() 中止
        const committed = await commit()
        /** @type {FinalizeResult} */
        const result = {
          committed,
          progress: committed > 0,
          outcome: 'done',
        }
        if ((record.fileSize ?? 0) === 0) {
          // 没有字节可提交，文件还没有被本库创建：owned 为假先落库置真，再 createWritable() 加 close() 创建它。
          // close() 会把同名旧文件替换成空文件，所以与提交是同一个规则（I6）
          if (!record.owned) await persist({ owned: true })
          /** @type {FileSystemWritableFileStream} */
          let writable
          try {
            writable = await fileHandle.createWritable()
          } catch (error) {
            throw fileError(error, 'createWritable')
          }
          try {
            await writable.close()
          } catch (error) {
            // 流已经坏了：中止并等它结束，不留打开的流
            await stopStream(writable)
            throw fileError(error, 'close')
          }
        }
        // 再校验一遍（同 open()）。此时 pending 已经是空的，丢了范围之后不会有旧的范围再并回来
        if ((await verify()) > 0) {
          // received 同步改掉，'refill' 之后这些范围才会被重新请求
          record.received = [...(record.written ?? [])]
          return { ...result, outcome: 'refill' }
        }
        if (!covers(record.written ?? [], 0, record.fileSize ?? 0)) {
          return { ...result, outcome: 'refill' }
        }
        // 收尾校验：目标文件的大小
        if ((await sizeOnDisk(fileHandle)) !== record.fileSize) {
          throw new DownloadError('ERR_WRITE_FAILED')
        }
        return result
      } catch (error) {
        // commit() 自己已经清过场：再清一次是无害的，failure 留的是第一个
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
      const failure = account.failure
      if (failure) {
        // 这次运行里已经失败过：不再 close() 任何流。仍然打开的流一律中止并等它们结束、段作废
        // （清场通常已经做过，这里是防御）
        await account.abortOpen()
        // cancelled 不落库，记录随取消删除
        if (kind === 'cancelled') return null
        try {
          // 只给已关闭待落库的段补一次落库；再失败就到此为止，不改变终态
          await account.commitClosed()
        } catch {
          // 见上
        }
        return kind === 'paused' ? failure : null
      }
      // 取消不是失败：打开的流中止并等它结束，什么也不提交（紧接着 cancel 的清理就要删目标文件）
      if (kind === 'cancelled') {
        await account.abortOpen()
        return null
      }
      // 没失败过：照常提交，提交本身失败就清场，按原有的规则改终态
      try {
        await commit()
      } catch (error) {
        // 清场之后以它结束：paused 改成带错误的 paused。commit() 抛出的一定是记下的 failure
        return /** @type {DownloadError} */ (account.failure ?? error)
      }
      return null
    },

    /**
     * 文件大小变了，进度作废。不受 `failure` 影响，自己也不记 `failure`：它写的是 IndexedDB 而不是文件，
     * 落库失败由 `classify()` 按原规则吞掉。
     */
    async reset(newSize) {
      // 中止打开的流（它的交换文件里是旧文件的字节）；作废槽位的段，已关闭待落库的也在其列（文件变了它们一概作废）
      await account.abortOpen()
      account.voidSlot(slot)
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
