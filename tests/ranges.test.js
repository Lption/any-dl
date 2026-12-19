import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  contiguousPrefix,
  pendingRanges,
  planRanges,
  subtract,
} from '../src/worker/ranges.js'

/** @typedef {import('../src/types.js').ByteRange} ByteRange */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */

const MiB = 1024 * 1024

/** 闭区间 `[start, end]` */
const closed = (/** @type {number} */ start, /** @type {number} */ end) => ({
  start,
  end,
})

/**
 * 一条内存形态的任务记录。区间规划不读 `fileHandle`、`chunkSize` 以外的字段，这里只把用到的填成有意义的值。
 *
 * @param {{ fileSize?: number, mergedSize?: number, chunks?: [number, number][] }} [shape]
 * @returns {TaskRecord}
 */
function makeRecord({ fileSize = 0, mergedSize = 0, chunks = [] } = {}) {
  return {
    version: 1,
    id: 'task',
    fileName: 'file.bin',
    fileSize,
    chunkSize: 1,
    fileHandle: /** @type {any} */ ({}),
    owned: false,
    mergedSize,
    createdAt: 0,
    updatedAt: 0,
    chunks: chunks.map(([start, end]) => ({
      start,
      end,
      blob: new Blob(),
      updatedAt: 0,
    })),
  }
}

/** @param {ByteRange[]} ranges @returns {Set<number>} 这些区间覆盖的全部字节偏移 */
function bytesOf(ranges) {
  /** @type {Set<number>} */
  const bytes = new Set()
  for (const { start, end } of ranges) {
    for (let byte = start; byte <= end; byte++) bytes.add(byte)
  }
  return bytes
}

/**
 * `pendingRanges` 的逐字节参考：`[0, fileSize)` 里既没写进文件、也没缓冲的字节。
 *
 * @param {TaskRecord} record
 * @returns {Set<number>}
 */
function missingBytes(record) {
  const missing = bytesOf([closed(0, (record.fileSize ?? 0) - 1)])
  for (let byte = 0; byte < record.mergedSize; byte++) missing.delete(byte)
  for (const byte of bytesOf(record.chunks ?? [])) missing.delete(byte)
  return missing
}

/**
 * `subtract` 的逐字节参考：把没被覆盖的字节并成极大的连续区间。
 *
 * @param {ByteRange} range
 * @param {ByteRange[]} covered
 * @returns {ByteRange[]}
 */
function referenceSubtract(range, covered) {
  const hidden = bytesOf(covered)
  /** @type {ByteRange[]} */
  const runs = []
  for (let byte = range.start; byte <= range.end; byte++) {
    if (hidden.has(byte)) continue
    const last = runs.at(-1)
    if (last && last.end === byte - 1) last.end = byte
    else runs.push({ start: byte, end: byte })
  }
  return runs
}

/** 确定性的伪随机数（mulberry32），让随机用例每次跑的都是同一批输入 */
function mulberry32(/** @type {number} */ seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 随机生成一条满足不变量 I2 的记录：分片按 `start` 升序、互不重叠、都在 `mergedSize` 之后。
 *
 * @param {() => number} random
 * @returns {TaskRecord}
 */
function randomRecord(random) {
  const fileSize = 1 + Math.floor(random() * 40)
  const mergedSize = Math.floor(random() * (fileSize + 1))
  /** @type {[number, number][]} */
  const chunks = []
  let cursor = mergedSize
  while (cursor < fileSize && random() < 0.55) {
    const start = cursor + Math.floor(random() * (fileSize - cursor))
    const end = Math.min(fileSize - 1, start + Math.floor(random() * 8))
    chunks.push([start, end])
    cursor = end + 1
  }
  return makeRecord({ fileSize, mergedSize, chunks })
}

describe('planRanges', () => {
  // TC-026
  it('cuts the file into closed ranges of chunkSize with a shorter last one', () => {
    assert.deepEqual(planRanges(100, 30), [
      closed(0, 29),
      closed(30, 59),
      closed(60, 89),
      closed(90, 99),
    ])
  })

  it('divides an exact multiple without an empty trailing range', () => {
    assert.deepEqual(planRanges(90, 30), [
      closed(0, 29),
      closed(30, 59),
      closed(60, 89),
    ])
  })

  it('yields a single range for a file smaller than a chunk', () => {
    assert.deepEqual(planRanges(10, 50), [closed(0, 9)])
  })

  it('yields nothing for an empty file', () => {
    assert.deepEqual(planRanges(0, 30), [])
  })

  // TC-027：原实现把最后一片的 end 写成了 fileSize
  it('ends the last range at fileSize - 1, never at fileSize', () => {
    const cases = [
      [1, 1],
      [1, 50],
      [10, 50],
      [100, 30],
      [90, 30],
      [1000, 7],
      [50 * MiB, 50 * MiB],
      [50 * MiB + 1, 50 * MiB],
      [50 * MiB - 1, 50 * MiB],
    ]
    for (const [fileSize, chunkSize] of cases) {
      const ranges = planRanges(fileSize, chunkSize)
      assert.equal(ranges.at(-1)?.end, fileSize - 1)
      // 首尾相接，恰好覆盖 [0, fileSize)，每段不超过 chunkSize
      let expectedStart = 0
      for (const { start, end } of ranges) {
        assert.equal(start, expectedStart)
        assert.ok(end >= start && end - start + 1 <= chunkSize)
        expectedStart = end + 1
      }
      assert.equal(expectedStart, fileSize)
    }
  })

  it('refuses a chunkSize that would never let the loop advance', () => {
    for (const chunkSize of [0, -1, NaN, Infinity, 1.5]) {
      assert.throws(() => planRanges(100, chunkSize), RangeError)
    }
  })
})

describe('subtract', () => {
  // TC-028
  it('returns nothing when the range is fully covered', () => {
    assert.deepEqual(subtract(closed(0, 9), [closed(0, 9)]), [])
    assert.deepEqual(subtract(closed(0, 9), [closed(0, 4), closed(5, 9)]), [])
    assert.deepEqual(subtract(closed(3, 6), [closed(0, 20)]), [])
  })

  it('returns the whole range when nothing covers it', () => {
    assert.deepEqual(subtract(closed(5, 9), []), [closed(5, 9)])
    assert.deepEqual(subtract(closed(5, 9), [closed(0, 4)]), [closed(5, 9)])
  })

  it('cuts the covered parts out and keeps the rest in ascending order', () => {
    assert.deepEqual(
      subtract(closed(0, 100), [closed(40, 50), closed(20, 30)]),
      [closed(0, 19), closed(31, 39), closed(51, 100)],
    )
    assert.deepEqual(subtract(closed(0, 100), [closed(20, 79)]), [
      closed(0, 19),
      closed(80, 100),
    ])
  })

  it('leaves the remainder of a range the server cut short', () => {
    // 请求的是 [0, 50 MiB)，服务器只给了前 10 MiB
    assert.deepEqual(
      subtract(closed(0, 50 * MiB - 1), [closed(0, 10 * MiB - 1)]),
      [closed(10 * MiB, 50 * MiB - 1)],
    )
  })

  it('trims a planning piece that straddles mergedSize', () => {
    // mergedSize 是 25，规划分片 [0, 29] 里只有后 5 个字节还没写
    assert.deepEqual(subtract(closed(0, 29), [closed(0, 24)]), [closed(25, 29)])
    assert.deepEqual(subtract(closed(0, 29), [closed(0, 34)]), [])
  })

  it('ignores covered ranges that fall outside, whatever their order or overlap', () => {
    const covered = [
      closed(70, 90),
      closed(30, 45),
      closed(40, 60),
      closed(95, 120),
    ]
    assert.deepEqual(subtract(closed(50, 100), covered), [
      closed(61, 69),
      closed(91, 94),
    ])
    assert.deepEqual(subtract(closed(200, 210), covered), [closed(200, 210)])
  })

  it('agrees with a byte-by-byte reference on random inputs', () => {
    const random = mulberry32(0xc0ffee)
    for (let round = 0; round < 1000; round++) {
      const from = Math.floor(random() * 20)
      const range = closed(from, from + Math.floor(random() * 30))
      const covered = Array.from({ length: Math.floor(random() * 6) }, () => {
        const a = Math.floor(random() * 50) - 10
        const b = a + Math.floor(random() * 12) - 3
        return closed(Math.min(a, b), Math.max(a, b))
      })
      assert.deepEqual(
        subtract(range, covered),
        referenceSubtract(range, covered),
        `round ${round}`,
      )
    }
  })
})

describe('pendingRanges', () => {
  // TC-029：原实现的覆盖判断上界多算了 1 个字节，会把这片误判成已下载
  it('leaves exactly [100,100] for a planning piece [0,100] over an existing chunk [0,99]', () => {
    const record = makeRecord({ fileSize: 101, chunks: [[0, 99]] })
    assert.deepEqual(pendingRanges(record, 101), [closed(100, 100)])
  })

  // TC-030
  it('lists what is missing in ascending order, starting with the gap at mergedSize', () => {
    const record = makeRecord({
      fileSize: 1000,
      mergedSize: 300,
      chunks: [
        [350, 399],
        [500, 599],
        [800, 809],
      ],
    })
    assert.deepEqual(pendingRanges(record, 100), [
      closed(300, 349),
      closed(400, 499),
      closed(600, 699),
      closed(700, 799),
      closed(810, 899),
      closed(900, 999),
    ])
  })

  it('returns nothing once the whole file is written or buffered', () => {
    const written = makeRecord({ fileSize: 300, mergedSize: 300 })
    assert.deepEqual(pendingRanges(written, 100), [])
    const buffered = makeRecord({
      fileSize: 300,
      mergedSize: 100,
      chunks: [
        [100, 199],
        [200, 299],
      ],
    })
    assert.deepEqual(pendingRanges(buffered, 100), [])
  })

  it('only fills the gaps when boundaries sit off the chunkSize grid', () => {
    // mergedSize 是 35（不在 30 的网格上），已缓冲 [50,64] 与 [90,99]
    const record = makeRecord({
      fileSize: 100,
      mergedSize: 35,
      chunks: [
        [50, 64],
        [90, 99],
      ],
    })
    assert.deepEqual(pendingRanges(record, 30), [
      closed(35, 49),
      closed(65, 89),
    ])
  })

  it('treats a record without chunks as having buffered nothing', () => {
    const record = makeRecord({ fileSize: 50, mergedSize: 20 })
    delete record.chunks
    assert.deepEqual(pendingRanges(record, 25), [
      closed(20, 24),
      closed(25, 49),
    ])
  })

  // TC-031：规划粒度 10 MiB，record.chunkSize 是 50 MiB
  it('plans at a granularity finer than record.chunkSize without using its grid', () => {
    const record = makeRecord({
      fileSize: 200 * MiB,
      chunks: [
        [0, 10 * MiB - 1],
        [50 * MiB, 60 * MiB - 1],
      ],
    })
    record.chunkSize = 50 * MiB

    const pending = pendingRanges(record, 10 * MiB)

    // 从 [10 MiB, 20 MiB) 起，不按 50 MiB 的网格
    assert.deepEqual(pending[0], closed(10 * MiB, 20 * MiB - 1))
    // 20 个 10 MiB 的规划分片，扣掉第 1 片和第 6 片：按字节顺序稠密排列，跳过已覆盖的部分
    const expected = Array.from({ length: 20 }, (_, piece) =>
      closed(piece * 10 * MiB, (piece + 1) * 10 * MiB - 1),
    ).filter((_, piece) => piece !== 0 && piece !== 5)
    assert.deepEqual(pending, expected)
  })

  it('keeps a sub-chunk remainder as one range instead of re-splitting it', () => {
    // 服务器把 [0, 100) 截成了 [0, 40)：剩余的 [40,100) 原样是一个待下载区间
    const record = makeRecord({ fileSize: 150, chunks: [[0, 39]] })
    assert.deepEqual(pendingRanges(record, 100), [
      closed(40, 99),
      closed(100, 149),
    ])
  })

  it('does not touch the record or its chunks', () => {
    const record = makeRecord({
      fileSize: 300,
      mergedSize: 100,
      chunks: [
        [150, 199],
        [250, 274],
      ],
    })
    const snapshot = structuredClone({ ...record, chunks: record.chunks })
    pendingRanges(record, 100)
    assert.deepEqual({ ...record, chunks: record.chunks }, snapshot)
  })

  it('refuses a record whose fileSize is still unknown', () => {
    const record = makeRecord({ fileSize: 0 })
    record.fileSize = null
    assert.throws(() => pendingRanges(record, 10), RangeError)
  })

  it('names exactly the bytes that are neither merged nor buffered', () => {
    const random = mulberry32(0x5eed)
    for (let round = 0; round < 1000; round++) {
      const record = randomRecord(random)
      const chunkSize = 1 + Math.floor(random() * 8)
      const missing = missingBytes(record)

      const pending = pendingRanges(record, chunkSize)

      // 升序、互不相接、非空、落在同一个规划分片里
      let previousEnd = -1
      for (const { start, end } of pending) {
        assert.ok(
          start > previousEnd,
          `round ${round}: ranges overlap or are out of order`,
        )
        assert.ok(
          end >= start && end - start + 1 <= chunkSize,
          `round ${round}: bad size`,
        )
        assert.equal(Math.floor(start / chunkSize), Math.floor(end / chunkSize))
        previousEnd = end
      }
      // 覆盖的字节恰好是缺失的字节，第一个区间从第一个缺口起
      assert.deepEqual(bytesOf(pending), missing, `round ${round}`)
      if (pending.length > 0) {
        assert.equal(pending[0].start, Math.min(...missing), `round ${round}`)
      }
    }
  })
})

describe('contiguousPrefix', () => {
  // TC-032
  it('takes every chunk when there is no gap', () => {
    const record = makeRecord({
      chunks: [
        [0, 9],
        [10, 19],
        [20, 29],
      ],
    })
    assert.deepEqual(contiguousPrefix(record), record.chunks)
  })

  it('stops before a gap', () => {
    const record = makeRecord({
      mergedSize: 100,
      chunks: [
        [100, 149],
        [150, 199],
        [300, 349],
        [350, 399],
      ],
    })
    assert.deepEqual(contiguousPrefix(record), record.chunks?.slice(0, 2))
  })

  it('returns nothing when the first chunk does not start at mergedSize', () => {
    const record = makeRecord({ mergedSize: 50, chunks: [[60, 69]] })
    assert.deepEqual(contiguousPrefix(record), [])
    const ahead = makeRecord({ mergedSize: 50, chunks: [[40, 49]] })
    assert.deepEqual(contiguousPrefix(ahead), [])
  })

  it('returns nothing without chunks', () => {
    const record = makeRecord({ mergedSize: 10 })
    delete record.chunks
    assert.deepEqual(contiguousPrefix(record), [])
  })

  it('returns the chunk objects themselves, so the caller can drop exactly those', () => {
    const record = makeRecord({
      mergedSize: 7,
      chunks: [
        [7, 20],
        [21, 30],
      ],
    })
    const [first, second] = contiguousPrefix(record)
    assert.equal(first, record.chunks?.[0])
    assert.equal(second, record.chunks?.[1])
  })
})
