/**
 * 区间规划：把文件切成闭区间、做区间差集、算出还缺哪些字节、找出可以写盘的连续前缀。
 * 全部是纯函数，不 import 任何模块，也不碰 IndexedDB 与锁。
 *
 * 两端都是字节偏移的闭区间 `[start, end]`，恒有 `start <= end`。
 */

/** @typedef {import('../types.js').ByteRange} ByteRange */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

/**
 * 把若干闭区间整理成升序、互不相交的列表。入参可以乱序、可以互相重叠；
 * 相接的区间也并成一个。返回的是新对象，不改动入参。
 *
 * @param {ByteRange[]} covered
 * @returns {ByteRange[]}
 */
export function coalesce(covered) {
  const sorted = [...covered].sort((a, b) => a.start - b.start || a.end - b.end)
  /** @type {ByteRange[]} */
  const merged = []
  for (const piece of sorted) {
    const last = merged.at(-1)
    if (last && piece.start <= last.end + 1) {
      if (piece.end > last.end) last.end = piece.end
    } else {
      merged.push({ start: piece.start, end: piece.end })
    }
  }
  return merged
}

/**
 * 求 `range` 去掉 `covered` 覆盖的字节之后剩下的部分。`covered` 必须已经整理过
 * （升序、互不相交），扫描从下标 `index` 开始。
 *
 * 返回的 `index` 是下一轮扫描的起点：待裁切的区间按 `start` 升序、首尾相接地逐个到来时，
 * 整体落在 `range` 之前的区间以后用不上，可以略过；伸到 `range` 末尾或更后面的那一段
 * 可能还盖着后面的区间，下标要停在它身上。
 *
 * @param {ByteRange} range
 * @param {ByteRange[]} covered
 * @param {number} index
 * @returns {{ rest: ByteRange[], index: number }}
 */
function subtractFrom(range, covered, index) {
  /** @type {ByteRange[]} */
  const rest = []
  let cursor = range.start
  while (index < covered.length && covered[index].end < cursor) index++
  for (; index < covered.length; index++) {
    const piece = covered[index]
    if (piece.start > range.end) break
    if (cursor < piece.start) rest.push({ start: cursor, end: piece.start - 1 })
    cursor = piece.end + 1
    if (piece.end >= range.end) break
  }
  if (cursor <= range.end) rest.push({ start: cursor, end: range.end })
  return { rest, index }
}

/**
 * 把 `[0, fileSize)` 切成每段不超过 `chunkSize` 字节的闭区间，最后一段取剩余的长度。
 * 空文件没有分片。原实现把最后一片的 `end` 写成了 `fileSize`，这里恒为 `fileSize - 1`。
 *
 * @param {number} fileSize
 * @param {number} chunkSize
 * @returns {ByteRange[]}
 * @throws {RangeError} `chunkSize` 不是正整数时抛出，否则循环永远结束不了
 */
export function planRanges(fileSize, chunkSize) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(
      `chunkSize must be a positive integer, got ${chunkSize}`,
    )
  }
  /** @type {ByteRange[]} */
  const ranges = []
  for (let start = 0; start < fileSize; start += chunkSize) {
    ranges.push({ start, end: Math.min(start + chunkSize, fileSize) - 1 })
  }
  return ranges
}

/**
 * 区间差集：`range` 去掉 `covered` 覆盖的字节之后，剩下的升序闭区间。
 * `covered` 可以乱序、可以互相重叠，落到 `range` 之外的部分不影响结果。
 *
 * 「已合并」「已缓冲」都靠它从规划里扣掉，所以不再需要原实现的整片包含判断，
 * 也不会多扣那 1 个字节。
 *
 * @param {ByteRange} range
 * @param {ByteRange[]} covered
 * @returns {ByteRange[]}
 */
export function subtract(range, covered) {
  return subtractFrom(range, coalesce(covered), 0).rest
}

/**
 * 还缺的字节：按 `chunkSize` 这个「规划粒度」铺满 `[0, fileSize)`，再扣掉已经覆盖的部分。
 *
 * 「已经覆盖」按写入方式取：缓冲写盘是已经写进文件的 `[0, mergedSize)` 加已经缓冲的分片；
 * 直接写盘是 `record.received`——已接收的范围，含写进了流还没提交的那部分（没提交的刷新之后本来就不算数，
 * 但在同一次运行里它们在途或已在交换文件里，不必再请求）。记录上没有 `received` 时（没有运行的时候）
 * 按 `written` 算，与 `[...written]` 相同。
 *
 * 规划粒度与记录里的 `chunkSize` 是两回事：后者是任务参数，全程不变；这里的 `chunkSize`
 * 正常情况下等于它，服务器截短 Range 时取 `min(record.chunkSize, rangeLimit)`。结果对任何
 * 粒度都成立，因为已覆盖的部分都是用差集扣掉的，分片边界不必落在网格上。
 *
 * 输出按 `start` 升序，第一个区间就是从 0 起的那个缺口（缺口优先调度依赖这一点）。
 * 差集切出来的小区间原样保留，不再按 `chunkSize` 重切。
 *
 * @param {TaskRecord} record
 * @param {number} chunkSize 规划粒度，不是 `record.chunkSize`
 * @returns {ByteRange[]}
 * @throws {RangeError} `record.fileSize` 未知时抛出：大小未知时只有探测区间可规划，不该走到这里
 */
export function pendingRanges(record, chunkSize) {
  const { fileSize, mergedSize, chunks } = record
  if (fileSize == null) {
    throw new RangeError('pendingRanges needs a record whose fileSize is known')
  }
  const covered = coalesce(
    record.writeMode === 'direct'
      ? (record.received ?? record.written ?? [])
      : [
          ...(mergedSize > 0 ? [{ start: 0, end: mergedSize - 1 }] : []),
          ...(chunks ?? []),
        ],
  )
  /** @type {ByteRange[]} */
  const pending = []
  let index = 0
  for (const piece of planRanges(fileSize, chunkSize)) {
    const result = subtractFrom(piece, covered, index)
    pending.push(...result.rest)
    index = result.index
  }
  return pending
}

/**
 * 从 `mergedSize` 起连续相接的分片前缀，即现在就可以写进文件的那一段。
 * 分片按 `start` 升序、两两不重叠（不变量 I2），所以遇到第一个接不上的就停。
 * 返回的是 `record.chunks` 里的原对象，调用方据此决定移除哪几片。
 *
 * @param {TaskRecord} record
 * @returns {import('../types.js').ChunkRecord[]}
 */
export function contiguousPrefix(record) {
  const prefix = []
  let cursor = record.mergedSize
  for (const chunk of record.chunks ?? []) {
    if (chunk.start !== cursor) break
    prefix.push(chunk)
    cursor = chunk.end + 1
  }
  return prefix
}

/**
 * 从 0 起连续覆盖了多少字节。`ranges` 是已经整理过的列表（升序、互不相交）；第一段不从 0 起就是 0。
 * 直接写盘的 `mergedSize` 就是 `prefixLength(written)`。
 *
 * @param {ByteRange[]} ranges
 * @returns {number}
 */
export function prefixLength(ranges) {
  let end = 0
  for (const piece of ranges) {
    if (piece.start !== end) break
    end = piece.end + 1
  }
  return end
}

/**
 * 覆盖的字节总数。`ranges` 是已经整理过的列表；互相重叠的输入要先 `coalesce()` 再算，否则会重复计。
 * 不改动入参。
 *
 * @param {ByteRange[]} ranges
 * @returns {number}
 */
export function coveredSize(ranges) {
  return ranges.reduce((sum, piece) => sum + (piece.end - piece.start + 1), 0)
}

/**
 * 是否完整覆盖 `[start, end)`（左闭右开）。`end <= start` 时没有字节要覆盖，为真。
 * 写入端用它判断一个窗口、整个文件是否已经收齐。`ranges` 是升序、互不相交的列表，相接的几段连起来算。
 *
 * @param {ByteRange[]} ranges 已经整理过的列表
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
export function covers(ranges, start, end) {
  if (end <= start) return true
  let cursor = start
  for (const piece of ranges) {
    // 整段落在游标之前的不用看
    if (piece.end + 1 <= cursor) continue
    // 游标处有缺口
    if (piece.start > cursor) return false
    cursor = piece.end + 1
    if (cursor >= end) return true
  }
  return false
}
