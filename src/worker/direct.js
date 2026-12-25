/**
 * 直接写盘共用的账本：两种落盘机制（分块直写、单文件直写）的全部记账与清场规则只在这里写一遍，
 * 两个写入端的差别只剩「写到哪个文件、什么时候提交」。不碰 `self`、IndexedDB 与锁，记录经注入的
 * `store` 写。
 *
 * 三条不变量是这里的规矩（方案 3.5）：
 * - I9：任何时刻 `written` 覆盖的字节都是 `received` 覆盖的字节的一部分。一段写完才记账——段并入槽位、
 *   范围并入 `received`；提交只是把已关闭待落库的段搬进 `written`。
 * - I11：中止即作废。一个流被中止，写进它而尚未提交的段随之作废——从 `received` 里一起去掉。
 *   `abort()` 丢弃的是交换文件里的全部写入，那些字节不在文件里，记录不能声称它们在。
 * - I12：失败之后不碰文件。写入端的一次失败之后，这次运行里它不再做任何文件系统操作，只剩
 *   「中止剩余的流、作废未提交的段、把已关闭待落库的段补一次落库」。
 *
 * 槽位的三种状态不单设字段，由成员推出：**无流**是 `stream === null` 且没有段；**打开**是 `stream !== null`；
 * **已关闭待落库**是 `stream === null` 而有段。`pending` 不是另存的一份，是各槽位 `segments` 的总和。
 *
 * `record.written`、`record.received` 一律用新数组替换、从不就地修改：内存 store 与 `fake-indexeddb` 存的都是
 * 浅拷贝，就地修改会改到库里的值。
 */

import { toDownloadError } from '../errors.js'
import { coalesce, coveredSize, prefixLength, subtract } from './ranges.js'

/** @typedef {import('../errors.js').DownloadError} DownloadError */
/** @typedef {import('../types.js').ByteRange} ByteRange */
/** @typedef {import('../types.js').RunContext} RunContext */
/** @typedef {import('../types.js').Slot} Slot */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

/**
 * 账本的返回值。
 *
 * @typedef {object} DirectAccount
 * @property {Map<number, Slot>} slots 键由写入端定：分块直写是窗口序号，单文件直写是 0
 * @property {DownloadError | null} failure 只读；这次运行里的第一个失败
 * @property {() => void} guard `failure` 已记下时抛它
 * @property {(slot: Slot, range: ByteRange) => void} receive 一段写完才记账：段并入 `slot.segments`，范围并入 `record.received`（I9）
 * @property {(slot: Slot) => void} voidSlot 作废这个槽位的段：从 `record.received` 里去掉，段清空，`stream` 置 `null`（I11）
 * @property {() => number} pendingSize 各槽位段的总字节数
 * @property {() => Promise<void>} abortOpen 清场的头两步：中止全部「打开」的流并等它们结束，它们的段随之作废、槽位回到无流；
 *   「已关闭待落库」的槽位不动
 * @property {(error: unknown) => Promise<never>} fail `abortOpen()` → 记下第一个失败 → 抛它（I12）。`error` 应是映射后的
 *   `DownloadError`；漏网的异常按写文件失败收场，不让任何 `DOMException` 裸抛
 * @property {(changes: Partial<TaskRecord>) => void} defer 记下一次没写成库的记录改动，下一次落库时一并写；写成即清空
 * @property {() => Promise<number>} commitClosed 「已关闭待落库」的段并入 `written`、`mergedSize = prefixLength(written)`、
 *   `updatedAt = now()`，连同 `defer` 的改动一次 `store.apply({ putTask })`；成功才改内存里的记录，返回落库的字节数；
 *   失败抛 `ERR_STORAGE`，内存不动、槽位停在已关闭待落库。没有待落库的段而 `defer` 非空时仍然落库
 *   （只写 `defer` 的改动，`updatedAt` 不动），返回 0；两者都没有时不碰库，返回 0
 */

/**
 * 建一本账。调用方（写入端）负责在 `open()` 里把 `record.received` 设成 `[...record.written]`。
 *
 * @param {TaskRecord} record 就地修改
 * @param {Pick<RunContext, 'store' | 'now'>} ctx
 * @returns {DirectAccount}
 */
export function createDirectAccount(record, ctx) {
  /** @type {Map<number, Slot>} */
  const slots = new Map()
  /** @type {DownloadError | null} 这次运行里的第一个失败 */
  let failure = null
  /** @type {Partial<TaskRecord>} 没写成库的记录改动，下一次落库时一并写 */
  let deferred = {}

  /** 「已关闭待落库」的槽位：没有流而有段 */
  const closedSlots = () =>
    [...slots.values()].filter(
      (slot) => slot.stream === null && slot.segments.length > 0,
    )

  /**
   * @param {Slot} slot
   * @param {ByteRange} range
   */
  function receive(slot, range) {
    slot.segments.push(range)
    record.received = coalesce([...(record.received ?? []), range])
  }

  /**
   * @param {Slot} slot
   */
  function voidSlot(slot) {
    const gone = slot.segments
    slot.segments = []
    slot.stream = null
    // 段两两不重叠（I2），从 received 里正好去掉它们
    if (gone.length > 0) {
      record.received = coalesce(
        (record.received ?? []).flatMap((piece) => subtract(piece, gone)),
      )
    }
  }

  async function abortOpen() {
    // 先同步作废全部打开的槽位，再等它们的中止结束：中止失败也不影响记账。
    // 这是有等待的 abort()：之后取消要删文件，不留打开的流
    const stopping = [...slots.values()]
      .filter((slot) => slot.stream !== null)
      .map((slot) => {
        const stream = /** @type {FileSystemWritableFileStream} */ (slot.stream)
        voidSlot(slot)
        // 流已经出错时 abort() 会 reject，吞掉它
        return Promise.resolve()
          .then(() => stream.abort())
          .catch(() => {})
      })
    await Promise.all(stopping)
  }

  /**
   * @param {unknown} error 映射后的错误；不是 `DownloadError` 的按写文件失败收场
   * @returns {Promise<never>}
   */
  async function fail(error) {
    await abortOpen()
    failure ??= toDownloadError(error, 'ERR_WRITE_FAILED')
    throw failure
  }

  async function commitClosed() {
    const closed = closedSlots()
    const segments = closed.flatMap((slot) => slot.segments)
    const hasDefer = Object.keys(deferred).length > 0
    if (segments.length === 0 && !hasDefer) return 0

    /** @type {Partial<TaskRecord>} */
    const next = {}
    if (segments.length > 0) {
      const written = coalesce([...(record.written ?? []), ...segments])
      next.written = written
      next.mergedSize = prefixLength(written)
      next.updatedAt = ctx.now()
    }
    // 没有待落库的段而 defer 非空：只写 defer 的改动，updatedAt 不动
    Object.assign(next, deferred)
    // 先落库，成功才改内存。落库失败时内存里的记录原样不动，槽位停在已关闭待落库
    try {
      await ctx.store.apply({ putTask: { ...record, ...next } })
    } catch (error) {
      throw toDownloadError(error, 'ERR_STORAGE')
    }
    Object.assign(record, next)
    for (const slot of closed) slot.segments = []
    deferred = {}
    return coveredSize(segments)
  }

  return {
    slots,
    get failure() {
      return failure
    },
    guard() {
      if (failure) throw failure
    },
    receive,
    voidSlot,
    pendingSize: () =>
      coveredSize([...slots.values()].flatMap((slot) => slot.segments)),
    abortOpen,
    fail,
    defer(changes) {
      deferred = { ...deferred, ...changes }
    },
    commitClosed,
  }
}

/**
 * 按一个容器在磁盘上现在的长度丢掉已提交的范围：容器是分块直写的一个分块文件，或单文件直写的目标文件。
 * `[from, from + size)` 是它装着的那一段文件；`size` 为 `-1` 表示它已经不存在。
 * 一个范围的末尾 `end` 落到它现有长度之外（`end − from >= size`）就整个丢掉——文件被截短或删除时，
 * 超出部分已经不在了。没有半丢：丢掉的范围由 `pendingRanges()` 重新排进队列，整段重下。
 *
 * @param {ByteRange[]} ranges 已经整理过的列表
 * @param {number} from 容器装着的那一段的起点
 * @param {number} size 容器现有的字节数；`-1` 表示不存在
 * @returns {{ kept: ByteRange[], dropped: number }} 留下的范围（新数组）与丢掉的范围数
 */
export function truncateRanges(ranges, from, size) {
  /** @type {ByteRange[]} */
  const kept = []
  let dropped = 0
  for (const piece of ranges) {
    if (size < 0 || piece.end - from >= size) dropped++
    else kept.push({ start: piece.start, end: piece.end })
  }
  return { kept, dropped }
}
