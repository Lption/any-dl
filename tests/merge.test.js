import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { flush, removeTargetFile } from '../src/worker/merge.js'
import { expectDownloadError } from './helpers/expect.js'
import { createFakeFile } from './helpers/fake-fs.js'
import { createMemoryStore } from './helpers/memory-store.js'
import { contentOf } from './helpers/fake-fetch.js'

/** @typedef {import('../src/types.js').ChunkRecord} ChunkRecord */
/** @typedef {import('../src/types.js').StoreChanges} StoreChanges */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {import('../src/worker/merge.js').FlushOptions} FlushOptions */

const MiB = 1024 * 1024
const GiB = 1024 * MiB

/** `setup()` 的 `pieces` 的一项：起点与长度（字节数） */
/** @typedef {[start: number, length: number]} PieceSpec */

/**
 * `setup()` 造出来的一整套：内存里的记录、假文件、内存 store，以及一条共用的时间线。
 *
 * @typedef {object} Fixture
 * @property {TaskRecord} record
 * @property {import('./helpers/fake-fs.js').FakeFile} file
 * @property {ReturnType<typeof createMemoryStore>} memory
 * @property {string[]} timeline 文件系统调用与落库的先后顺序
 * @property {number[]} nows `now()` 被调用时的取值
 * @property {(overrides?: Partial<FlushOptions>) => Promise<{ written: number, reset: boolean }>} run 调 `flush(record, …)`
 */

/**
 * 把几段字节首尾相接。
 *
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array}
 */
function concat(parts) {
  const whole = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  )
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.byteLength
  }
  return whole
}

/** 把 Blob 读成字节，方便比较 */
async function bytesIn(/** @type {Blob} */ blob) {
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * 一片分片：范围 `[start, start + length - 1]`，内容是确定性内容的前 `length` 个字节。
 *
 * @param {number} start
 * @param {number} length
 * @returns {ChunkRecord}
 */
function piece(start, length) {
  return {
    start,
    end: start + length - 1,
    blob: new Blob(/** @type {BlobPart[]} */ ([contentOf(length)])),
    updatedAt: 1000 + start,
  }
}

/** 把一条记录的某几个字段挑出来比较（记录上还挂着句柄和分片，不方便整体比较） */
function fields(
  /** @type {TaskRecord} */ record,
  /** @type {(keyof TaskRecord)[]} */ keys,
) {
  return Object.fromEntries(keys.map((key) => [key, record[key]]))
}

/** 一次 `apply` 里的 `putTask`；没带就是测试写错了 */
function taskOf(/** @type {{ changes: StoreChanges }} */ entry) {
  const record = entry.changes.putTask
  assert.ok(record, 'this apply was expected to carry a putTask')
  return record
}

/** 库里那条任务记录；不在就是测试写错了 */
async function storedTask(/** @type {Fixture['memory']} */ memory) {
  const record = await memory.store.getTask('A')
  assert.ok(record, 'the task record should be stored')
  return record
}

/**
 * 造一份记录，配好磁盘文件与内存 store。记录和分片先落进 store，之后好对照 `flush` 改了什么。
 *
 * @param {{ disk?: Uint8Array, exists?: boolean, mergedSize?: number, owned?: boolean, pieces?: PieceSpec[], fileSize?: number | null }} [options]
 *     `disk` 是磁盘上原有的内容；`exists` 为假表示文件还不存在；`pieces` 是缓冲里的分片
 * @returns {Promise<Fixture>}
 */
async function setup({
  disk,
  exists = true,
  mergedSize = 0,
  owned = true,
  pieces = [],
  fileSize = null,
} = {}) {
  /** @type {string[]} */
  const timeline = []
  /** @type {number[]} */
  const nows = []
  const file = createFakeFile({ content: disk, exists, log: timeline })
  const memory = createMemoryStore({ log: timeline })
  const chunks = pieces.map(([start, length]) => piece(start, length))
  /** @type {TaskRecord} */
  const record = {
    version: 1,
    id: 'A',
    fileName: 'A.bin',
    fileSize,
    chunkSize: 100,
    fileHandle: /** @type {any} */ (file.handle),
    owned,
    mergedSize,
    createdAt: 1,
    updatedAt: 1,
    chunks,
  }
  await memory.store.apply({
    putTask: record,
    putChunks: chunks.map((chunk) => ({ id: 'A', ...chunk })),
  })
  // 准备数据的那一次落库不算
  timeline.length = 0
  file.calls.length = 0
  memory.applies.length = 0
  return {
    record,
    file,
    memory,
    timeline,
    nows,
    run: (overrides) =>
      flush(record, {
        store: memory.store,
        now: () => {
          nows.push(5000)
          return 5000
        },
        ...overrides,
      }),
  }
}

/** `flush` 正常写入时文件系统与落库的先后顺序 */
const WRITE_SEQUENCE = [
  'fs:getFile',
  'fs:createWritable',
  'fs:write',
  'fs:close',
  'store:apply',
]

describe('flush · writing the contiguous prefix', () => {
  // TC-054
  it('writes the chunks that follow mergedSize at one position and advances the record', async () => {
    // 前两片从 mergedSize 起连续相接，第三片前面有缺口
    const { run, record, file, memory } = await setup({
      disk: contentOf(1000),
      mergedSize: 1000,
      pieces: [
        [1000, 100],
        [1100, 100],
        [1300, 100],
      ],
    })
    assert.equal(record.mergedSize, 1000)

    const result = await run()

    assert.deepEqual(result, { written: 200, reset: false })
    assert.deepEqual(file.log(), [
      'getFile',
      'createWritable',
      'write',
      'close',
    ])
    assert.deepEqual(file.calls[1].args, [{ keepExistingData: true }])
    const written = /** @type {any} */ (file.calls[2].args[0])
    assert.equal(written.type, 'write')
    assert.equal(written.position, 1000)
    assert.deepEqual(
      await bytesIn(written.data),
      concat([contentOf(100), contentOf(100)]),
    )
    assert.deepEqual(
      file.content,
      concat([contentOf(1000), contentOf(100), contentOf(100)]),
    )
    // 内存里的记录：合并了 200 字节，只移除真正写进去的两片
    assert.equal(record.mergedSize, 1200)
    assert.equal(record.updatedAt, 5000)
    assert.deepEqual(
      record.chunks?.map((chunk) => [chunk.start, chunk.end]),
      [[1300, 1399]],
    )
    // 库里也是一样
    assert.deepEqual(
      fields(await storedTask(memory), ['mergedSize', 'updatedAt', 'owned']),
      { mergedSize: 1200, updatedAt: 5000, owned: true },
    )
    assert.deepEqual(memory.chunkStarts('A'), [1300])
  })

  // TC-055
  it('does not keep the old data when mergedSize is 0, so a same-named file is truncated', async () => {
    const { run, record, file } = await setup({
      disk: contentOf(500),
      mergedSize: 0,
      pieces: [[0, 120]],
    })

    assert.deepEqual(await run(), { written: 120, reset: false })

    // createWritable() 不带 keepExistingData
    assert.deepEqual(file.calls[1].args, [])
    assert.deepEqual(file.content, contentOf(120))
    assert.equal(record.mergedSize, 120)
  })

  // TC-056
  it('resets to zero without writing when the file on disk is shorter than mergedSize', async () => {
    const mergedSize = 1 * GiB
    const { run, record, file, memory, nows } = await setup({
      disk: new Uint8Array(100 * MiB),
      mergedSize,
      pieces: [[mergedSize, 100]],
    })
    const chunks = record.chunks

    assert.deepEqual(await run(), { written: 0, reset: true })

    // 本次不调用 createWritable，磁盘上的文件原样不动
    assert.deepEqual(file.log(), ['getFile'])
    assert.equal(file.size, 100 * MiB)
    assert.equal(record.mergedSize, 0)
    assert.equal(record.updatedAt, 5000)
    // 分片原样保留：还是同一批对象
    assert.equal(record.chunks, chunks)
    assert.deepEqual(
      chunks?.map((chunk) => [chunk.start, chunk.end]),
      [[mergedSize, mergedSize + 99]],
    )
    assert.equal(memory.applies.length, 1)
    const changes = memory.applies[0].changes
    assert.equal(taskOf(memory.applies[0]).mergedSize, 0)
    assert.equal(changes.deleteChunks, undefined)
    assert.equal((await storedTask(memory)).mergedSize, 0)
    assert.deepEqual(memory.chunkStarts('A'), [mergedSize])
    assert.deepEqual(nows, [5000])
  })

  // TC-057
  it('also resets to zero when mergedSize is positive and the file is gone', async () => {
    const { run, record, file, memory } = await setup({
      exists: false,
      mergedSize: 300,
      pieces: [[300, 100]],
    })

    assert.deepEqual(await run(), { written: 0, reset: true })

    assert.deepEqual(file.log(), ['getFile'])
    assert.equal(file.exists, false)
    assert.equal(record.mergedSize, 0)
    assert.equal(record.chunks?.length, 1)
    assert.equal((await storedTask(memory)).mergedSize, 0)
  })

  it('takes a file exactly as long as mergedSize as intact', async () => {
    const disk = contentOf(300)
    const { run, record, file } = await setup({
      disk,
      mergedSize: 300,
      pieces: [[300, 100]],
    })

    assert.deepEqual(await run(), { written: 100, reset: false })

    assert.equal(record.mergedSize, 400)
    assert.deepEqual(file.content, concat([disk, contentOf(100)]))
  })

  // TC-058
  it('creates the file when mergedSize is 0 and it does not exist, without reporting a reset', async () => {
    const { run, file, record } = await setup({
      exists: false,
      mergedSize: 0,
      pieces: [[0, 80]],
    })

    assert.deepEqual(await run(), { written: 80, reset: false })

    assert.deepEqual(file.calls[1].args, [])
    assert.equal(file.exists, true)
    assert.deepEqual(file.content, contentOf(80))
    assert.equal(record.mergedSize, 80)
  })

  // TC-059
  it('writes over the existing data from mergedSize when the file is longer', async () => {
    const disk = contentOf(800)
    const { run, file } = await setup({
      disk,
      mergedSize: 500,
      pieces: [[500, 100]],
    })

    assert.deepEqual(await run(), { written: 100, reset: false })

    assert.deepEqual(file.calls[1].args, [{ keepExistingData: true }])
    assert.equal(/** @type {any} */ (file.calls[2].args[0]).position, 500)
    // 比合并结果更长的旧尾部原样留着，不做特殊处理
    assert.deepEqual(
      file.content,
      concat([disk.subarray(0, 500), contentOf(100), disk.subarray(600)]),
    )
  })

  it('writes nothing when the first chunk does not start at mergedSize', async () => {
    const { run, file, record, memory } = await setup({
      mergedSize: 100,
      pieces: [[200, 100]],
    })

    assert.deepEqual(await run(), { written: 0, reset: false })

    assert.deepEqual(file.log(), [])
    assert.equal(record.mergedSize, 100)
    assert.equal(record.chunks?.length, 1)
    assert.equal(memory.applies.length, 0)
  })

  it('does not touch the file or the store when there is nothing to write', async () => {
    const { run, file, memory, record } = await setup({ disk: contentOf(300) })

    assert.deepEqual(await run(), { written: 0, reset: false })

    assert.deepEqual(file.log(), [])
    assert.equal(memory.applies.length, 0)
    // 记录上没有 chunks 数组也一样
    delete record.chunks
    assert.deepEqual(await run(), { written: 0, reset: false })
    assert.deepEqual(record.chunks, undefined)
  })
})

describe('flush · owned and persistence', () => {
  // TC-063
  it('stores owned = true before it first changes the file', async () => {
    const { run, record, timeline, memory } = await setup({
      disk: contentOf(50),
      owned: false,
      mergedSize: 0,
      pieces: [[0, 100]],
    })

    await run()

    assert.deepEqual(timeline, [
      'fs:getFile',
      'store:apply',
      'fs:createWritable',
      'fs:write',
      'fs:close',
      'store:apply',
    ])
    // 第一次落库只改 owned
    assert.equal(memory.applies.length, 2)
    assert.deepEqual(
      fields(taskOf(memory.applies[0]), ['owned', 'mergedSize']),
      { owned: true, mergedSize: 0 },
    )
    assert.equal(memory.applies[0].changes.deleteChunks, undefined)
    assert.equal((await storedTask(memory)).owned, true)
    assert.equal(record.owned, true)
    assert.equal(taskOf(memory.applies[1]).mergedSize, 100)
  })

  it('leaves owned alone and the file untouched when storing owned fails', async () => {
    const disk = contentOf(50)
    const { run, record, file, memory } = await setup({
      disk,
      owned: false,
      mergedSize: 0,
      pieces: [[0, 100]],
    })
    memory.failApplies.add(1)

    await expectDownloadError(run(), 'ERR_STORAGE')

    assert.deepEqual(file.log(), ['getFile'])
    assert.deepEqual(file.content, disk)
    assert.equal(record.owned, false)
    assert.equal((await storedTask(memory)).owned, false)
  })

  it('does not store owned again once it is true', async () => {
    const { run, timeline } = await setup({
      owned: true,
      mergedSize: 0,
      pieces: [[0, 100]],
    })

    await run()

    assert.deepEqual(timeline, WRITE_SEQUENCE)
  })

  it('stores owned before an empty forced write too, because that truncates the file', async () => {
    const { run, timeline, file, record } = await setup({
      disk: contentOf(300),
      owned: false,
      mergedSize: 0,
    })

    assert.deepEqual(await run({ force: true }), { written: 0, reset: false })

    assert.deepEqual(timeline, [
      'fs:getFile',
      'store:apply',
      'fs:createWritable',
      'fs:close',
      'store:apply',
    ])
    assert.equal(file.size, 0)
    assert.equal(record.owned, true)
  })

  it('does not touch owned on a reset, since no file content changes', async () => {
    const { run, record, timeline } = await setup({
      disk: contentOf(10),
      owned: false,
      mergedSize: 300,
      pieces: [[300, 100]],
    })

    assert.deepEqual(await run(), { written: 0, reset: true })

    assert.equal(record.owned, false)
    assert.deepEqual(timeline, ['fs:getFile', 'store:apply'])
  })

  // TC-064
  it('advances mergedSize and deletes the written chunk records in the same apply', async () => {
    const { run, memory } = await setup({
      mergedSize: 0,
      pieces: [
        [0, 100],
        [100, 100],
        [300, 100],
      ],
    })

    await run()

    assert.equal(memory.applies.length, 1)
    const { changes } = memory.applies[0]
    assert.equal(taskOf(memory.applies[0]).mergedSize, 200)
    assert.deepEqual(changes.deleteChunks, [
      { id: 'A', start: 0 },
      { id: 'A', start: 100 },
    ])
    assert.deepEqual(memory.chunkStarts('A'), [300])
    assert.equal((await storedTask(memory)).mergedSize, 200)
  })

  it('leaves the in-memory record alone when it cannot be stored after the file was written', async () => {
    const { run, record, file, memory } = await setup({
      mergedSize: 0,
      pieces: [[0, 100]],
    })
    memory.failApplies.add(1)

    await expectDownloadError(run(), 'ERR_STORAGE')

    // 文件已经写进去了：磁盘上的内容只会多于记录声明的进度
    assert.deepEqual(file.content, contentOf(100))
    assert.equal(record.mergedSize, 0)
    assert.equal(record.chunks?.length, 1)
    assert.equal((await storedTask(memory)).mergedSize, 0)
    assert.deepEqual(memory.chunkStarts('A'), [0])

    // 落库恢复后再合并一次：从 mergedSize 重写同一段，结果一样正确
    memory.failApplies.clear()
    assert.deepEqual(await run(), { written: 100, reset: false })
    assert.deepEqual(file.content, contentOf(100))
    assert.equal(record.mergedSize, 100)
    assert.deepEqual(record.chunks, [])
    assert.deepEqual(memory.chunkStarts('A'), [])
  })

  it('keeps mergedSize when the reset cannot be stored', async () => {
    const { run, record, file, memory } = await setup({
      disk: contentOf(50),
      mergedSize: 300,
      pieces: [[300, 100]],
    })
    memory.failApplies.add(1)

    await expectDownloadError(run(), 'ERR_STORAGE')

    assert.equal(record.mergedSize, 300)
    assert.deepEqual(file.log(), ['getFile'])
    assert.equal((await storedTask(memory)).mergedSize, 300)
  })

  it('refreshes updatedAt from now() once per merge', async () => {
    const { run, nows, record } = await setup({
      mergedSize: 0,
      pieces: [[0, 100]],
    })

    await run()

    assert.deepEqual(nows, [5000])
    assert.equal(record.updatedAt, 5000)
  })
})

describe('flush · failures', () => {
  // TC-060
  it('aborts the stream and throws ERR_WRITE_FAILED when write or close fails', async () => {
    for (const step of ['write', 'close']) {
      const disk = contentOf(100)
      const { run, record, file, memory } = await setup({
        disk,
        mergedSize: 100,
        pieces: [[100, 50]],
      })
      file.fail[step] = new DOMException(
        'The disk is full',
        'QuotaExceededError',
      )

      const error = await expectDownloadError(run(), 'ERR_WRITE_FAILED')

      assert.ok(error.message.includes(`${step}()`), error.message)
      assert.equal(
        /** @type {Error} */ (error.cause).name,
        'QuotaExceededError',
      )
      // 出错后 abort() 经 ignore() 调用，是这次写的最后一个调用
      assert.equal(file.log().at(-1), 'abort')
      assert.deepEqual(file.content, disk)
      // 记录保留、可续传
      assert.equal(record.mergedSize, 100)
      assert.equal(record.chunks?.length, 1)
      assert.equal(memory.applies.length, 0)

      // 故障消失后重试成功
      delete file.fail[step]
      assert.deepEqual(await run(), { written: 50, reset: false })
      assert.deepEqual(file.content, concat([disk, contentOf(50)]))
      assert.equal(record.mergedSize, 150)
    }
  })

  it('leaves no unhandled rejection when abort() itself rejects', async () => {
    const { run, file } = await setup({
      disk: contentOf(100),
      mergedSize: 100,
      pieces: [[100, 50]],
    })
    file.fail.write = new DOMException('The disk is full', 'QuotaExceededError')
    file.fail.abort = new TypeError('the stream is already errored')

    await expectDownloadError(run(), 'ERR_WRITE_FAILED')
    // 给 unhandledrejection 一个触发的机会：有的话 node:test 会判本文件失败
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('maps synchronous throws from the file API the same way as rejections', async () => {
    for (const [method, code] of [
      ['createWritable', 'ERR_WRITE_FAILED'],
      ['write', 'ERR_PERMISSION_DENIED'],
      ['close', 'ERR_WRITE_FAILED'],
    ]) {
      const { run, file, record } = await setup({
        disk: contentOf(100),
        mergedSize: 100,
        pieces: [[100, 50]],
      })
      const cause = new DOMException(
        'denied',
        method === 'write' ? 'NotAllowedError' : 'AbortError',
      )
      file.throwSync[method] = cause

      const error = await expectDownloadError(run(), code)

      assert.equal(error.cause, cause)
      assert.equal(record.mergedSize, 100)
    }
  })

  // TC-061
  it('maps permission errors to ERR_PERMISSION_DENIED and every other failure to ERR_WRITE_FAILED', async () => {
    const denied = new DOMException(
      'The request was not allowed by the user agent or the platform in the current context',
      'NotAllowedError',
    )
    /** @type {[string, Error, string][]} */
    const cases = [
      ['getFile', denied, 'ERR_PERMISSION_DENIED'],
      [
        'getFile',
        new DOMException('blocked', 'SecurityError'),
        'ERR_PERMISSION_DENIED',
      ],
      [
        'getFile',
        new DOMException('locked', 'NoModificationAllowedError'),
        'ERR_WRITE_FAILED',
      ],
      ['createWritable', denied, 'ERR_PERMISSION_DENIED'],
      [
        'createWritable',
        new TypeError('not a FileSystemHandle'),
        'ERR_WRITE_FAILED',
      ],
      ['write', denied, 'ERR_PERMISSION_DENIED'],
      [
        'write',
        new DOMException('blocked', 'SecurityError'),
        'ERR_PERMISSION_DENIED',
      ],
      [
        'close',
        new DOMException('blocked', 'SecurityError'),
        'ERR_PERMISSION_DENIED',
      ],
      [
        'close',
        new Error('the connection to the file was lost'),
        'ERR_WRITE_FAILED',
      ],
    ]
    for (const [method, cause, code] of cases) {
      const disk = contentOf(100)
      const { run, record, file, memory } = await setup({
        disk,
        mergedSize: 100,
        pieces: [[100, 50]],
      })
      file.fail[method] = cause

      const error = await expectDownloadError(run(), code)

      assert.equal(error.cause, cause)
      assert.ok(error.message.includes(`${method}()`), error.message)
      assert.deepEqual(file.content, disk)
      assert.equal(record.mergedSize, 100)
      assert.equal(memory.applies.length, 0)
      // 读文件或打开流就失败时，后面的事都没发生；写入阶段失败则多一个 abort()
      const reached = file.log().indexOf(method)
      const early = method === 'getFile' || method === 'createWritable'
      assert.equal(file.log().length, reached + (early ? 1 : 2), method)
    }
  })
})

describe('flush · force', () => {
  // TC-062
  it('creates an empty file when force is set and there are no chunks', async () => {
    const { run, file, record, memory, nows } = await setup({
      disk: contentOf(300),
      mergedSize: 0,
    })

    assert.deepEqual(await run({ force: true }), { written: 0, reset: false })

    assert.deepEqual(file.log(), ['getFile', 'createWritable', 'close'])
    assert.deepEqual(file.calls[1].args, [])
    assert.equal(file.exists, true)
    assert.equal(file.size, 0)
    // 写了 0 字节不算一次合并：不刷新时间
    assert.deepEqual(nows, [])
    assert.equal(record.updatedAt, 1)
    assert.equal(memory.applies.length, 1)
    assert.equal(taskOf(memory.applies[0]).mergedSize, 0)
  })

  it('does the same when the file does not exist yet', async () => {
    const { run, file } = await setup({ exists: false, mergedSize: 0 })

    assert.deepEqual(await run({ force: true }), { written: 0, reset: false })

    assert.equal(file.exists, true)
    assert.equal(file.size, 0)
  })

  it('leaves the content alone when force is set, nothing is buffered and mergedSize is positive', async () => {
    const disk = contentOf(300)
    const { run, file, record } = await setup({ disk, mergedSize: 300 })

    assert.deepEqual(await run({ force: true }), { written: 0, reset: false })

    assert.deepEqual(file.calls[1].args, [{ keepExistingData: true }])
    assert.deepEqual(file.log(), ['getFile', 'createWritable', 'close'])
    assert.deepEqual(file.content, disk)
    assert.equal(record.mergedSize, 300)
  })
})

describe('removeTargetFile', () => {
  // TC-065
  it('returns true when the file is removed, and when it was already gone', async () => {
    const file = createFakeFile({ content: contentOf(10) })

    assert.equal(await removeTargetFile(file.handle), true)

    assert.equal(file.exists, false)
    assert.deepEqual(file.log(), ['remove'])

    file.fail.remove = new DOMException(
      'A file named "download.bin" was not found',
      'NotFoundError',
    )
    assert.equal(await removeTargetFile(file.handle), true)
  })

  it('returns false on any other failure instead of throwing', async () => {
    const file = createFakeFile({ content: contentOf(10) })
    const failures = [
      new DOMException('The user did not grant permission', 'NotAllowedError'),
      new DOMException('The file is in use', 'NoModificationAllowedError'),
      new Error('something else went wrong'),
    ]
    for (const failure of failures) {
      file.fail.remove = failure
      assert.equal(await removeTargetFile(file.handle), false)
    }
    file.throwSync.remove = new TypeError('thrown on the spot')
    assert.equal(await removeTargetFile(file.handle), false)

    // 文件还在，没被当成「已删除」
    assert.equal(file.exists, true)
    assert.deepEqual(file.content, contentOf(10))
  })

  it('returns false when this browser cannot remove files at all', async () => {
    const bare = { kind: 'file', name: 'download.bin' }

    assert.equal(await removeTargetFile(/** @type {any} */ (bare)), false)
  })
})

describe('test helpers', () => {
  it('fake file: the disk only changes at close(), and abort() throws the draft away', async () => {
    const disk = contentOf(10)
    const file = createFakeFile({ content: disk })

    const writable = await file.handle.createWritable({
      keepExistingData: true,
    })
    await writable.write({
      type: 'write',
      position: 4,
      data: new Blob([Uint8Array.of(9, 9)]),
    })
    // close 之前磁盘上的内容不受影响
    assert.deepEqual(file.content, disk)
    await writable.close()
    assert.deepEqual(
      file.content,
      concat([disk.subarray(0, 4), Uint8Array.of(9, 9), disk.subarray(6)]),
    )
    const committed = file.content

    const discarded = await file.handle.createWritable({
      keepExistingData: true,
    })
    await discarded.write({
      type: 'write',
      position: 0,
      data: new Blob([Uint8Array.of(7)]),
    })
    await discarded.abort()
    assert.deepEqual(file.content, committed)

    // 流关上之后不能再写；keepExistingData 要求文件已经存在
    await assert.rejects(
      writable.write({ type: 'write', position: 0, data: new Blob() }),
      TypeError,
    )
    const missing = createFakeFile({ exists: false })
    await assert.rejects(
      missing.handle.createWritable({ keepExistingData: true }),
      { name: 'NotFoundError' },
    )
    assert.equal(missing.exists, false)
  })

  it('memory store: keeps only persisted fields, copies what it stores, and fails an apply as a whole', async () => {
    const memory = createMemoryStore()
    const source = {
      version: 1,
      id: 'A',
      fileName: 'A.bin',
      fileSize: null,
      chunkSize: 100,
      fileHandle: /** @type {any} */ ({ kind: 'file' }),
      owned: false,
      mergedSize: 0,
      createdAt: 1,
      updatedAt: 1,
      url: 'https://example.com/f?token=secret',
    }
    await memory.store.apply({
      putTask: /** @type {TaskRecord} */ (source),
      putChunks: [{ id: 'A', ...piece(0, 30) }],
    })
    // 传进去的对象后来被改了，库里的值不变
    source.owned = true
    const stored = memory.task('A')
    assert.ok(stored)
    assert.deepEqual(Object.keys(stored).sort(), [
      'chunkSize',
      'createdAt',
      'fileHandle',
      'fileName',
      'fileSize',
      'id',
      'mergedSize',
      'owned',
      'updatedAt',
      'version',
    ])
    assert.equal(stored.owned, false)
    assert.equal(memory.putChunksBytes, 30)

    memory.failApplies.add(2)
    await expectDownloadError(
      memory.store.apply({
        putTask: /** @type {TaskRecord} */ ({ ...source, mergedSize: 30 }),
        putChunks: [{ id: 'A', ...piece(30, 40) }],
        deleteChunks: [{ id: 'A', start: 0 }],
      }),
      'ERR_STORAGE',
    )
    // 整批不生效
    assert.equal((await storedTask(memory)).mergedSize, 0)
    assert.deepEqual(memory.chunkStarts('A'), [0])
    assert.equal(memory.putChunksBytes, 30)
    assert.deepEqual(
      memory.applies.map((entry) => entry.failed),
      [false, true],
    )
  })
})
