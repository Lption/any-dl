import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { CONSTANTS } from '../src/defaults.js'
import { DownloadError } from '../src/errors.js'
import { fileError, sizeOnDisk } from '../src/worker/merge.js'
import { coveredSize } from '../src/worker/ranges.js'
import {
  createChunkedSink,
  removePartsDirectory,
} from '../src/worker/direct-chunked.js'
import { createFakeClock } from './helpers/fake-clock.js'
import { contentOf } from './helpers/fake-fetch.js'
import { createFakeDirectory, createFakeFile } from './helpers/fake-fs.js'
import { expectDownloadError } from './helpers/expect.js'
import { createMemoryStore } from './helpers/memory-store.js'

/** @typedef {import('../src/types.js').ByteRange} ByteRange */
/** @typedef {import('../src/types.js').Chunk} Chunk */
/** @typedef {import('../src/types.js').FsStep} FsStep */
/** @typedef {import('../src/types.js').RunContext} RunContext */
/** @typedef {import('../src/types.js').Sink} Sink */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {ReturnType<typeof createFakeDirectory>} FakeDirectory */
/** @typedef {ReturnType<typeof createFakeFile>} FakeFile */

/** 测试里统一的窗口大小：`chunkSize` */
const W = 1000
const PARTS = 'movie.bin.1a2b3c4d.parts'

/** 闭区间 `[start, end]` */
const closed = (/** @type {number} */ start, /** @type {number} */ end) => ({
  start,
  end,
})

/** 让微任务跑几轮 */
async function microtasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/**
 * 下载得到的一片：范围 `[start, start + length - 1]`，内容是确定性内容在那一段上的字节。
 *
 * @param {number} start
 * @param {number} length
 * @param {number} [total]
 * @returns {Chunk}
 */
function chunk(start, length, total = 2500) {
  return {
    blob: new Blob(
      /** @type {BlobPart[]} */ ([contentOf(start + length).subarray(start)]),
    ),
    start,
    end: start + length - 1,
    total,
  }
}

/** 分块直写的写入端：`Sink` 里的 `accept` 在它这里一定有 */
/** @typedef {Sink & { accept: (piece: Chunk) => Promise<void> }} ChunkedSink */

/** 确定性内容在 `[start, start + length)` 上的那一段 */
const bytes = (/** @type {number} */ start, /** @type {number} */ length) =>
  contentOf(start + length).subarray(start)

/** 比较两段字节 */
function sameBytes(
  /** @type {Uint8Array} */ actual,
  /** @type {Uint8Array} */ expected,
) {
  assert.equal(actual.byteLength, expected.byteLength)
  assert.ok(
    Buffer.from(actual).equals(Buffer.from(expected)),
    'the bytes on disk differ from the expected content',
  )
}

/** 某个假对象上某种方法的调用参数 */
function callsOf(
  /** @type {FakeFile | FakeDirectory} */ fake,
  /** @type {string} */ method,
) {
  return fake.calls.filter((call) => call.method === method)
}

/**
 * 一套被测现场。
 *
 * @typedef {object} SinkRig
 * @property {ReturnType<typeof createFakeClock>} clock
 * @property {ReturnType<typeof createMemoryStore>} memory
 * @property {FakeFile} target 目标文件
 * @property {FakeDirectory} directory 目标文件所在的目录
 * @property {string[]} timeline 文件系统调用与落库的先后顺序
 * @property {TaskRecord} record
 * @property {RunContext} ctx
 * @property {(record?: TaskRecord) => ChunkedSink} sink 造写入端
 * @property {(k: number, length?: number) => FakeFile | undefined} part 往分块目录里放（或取出）`part-<k>`；
 *   `length` 给了就放进去确定性内容在那一个窗口里的前 `length` 字节，没给只取出
 * @property {FakeDirectory} parts 分块目录（按需建出来）
 * @property {() => TaskRecord} stored 库里的那条记录
 * @property {() => ChunkedSink} resumed 按库里的记录新建一个写入端，相当于刷新之后续传
 */

/** `setup()` 的入参 */
/** @typedef {NonNullable<Parameters<typeof setup>[0]>} SinkShape */

/**
 * 造一套现场：目标文件 `movie.bin` 在目录里，分块目录按需建出来，记录一开始就落在内存 store 里。
 *
 * @param {{
 *   fileSize?: number,
 *   owned?: boolean,
 *   written?: [number, number][],
 *   mergedSize?: number,
 *   assembled?: boolean,
 *   parts?: { [k: number]: number },
 *   target?: number | Uint8Array,
 *   noParts?: boolean,
 * }} [shape] `parts` 是分块目录里已有的分块文件（窗口序号 → 字节数），`target` 是目标文件已有的内容
 *   （数字表示那么多个 0），`noParts` 为真时不预先建分块目录
 * @returns {Promise<SinkRig>}
 */
async function setup(shape = {}) {
  const { fileSize = 2500, owned = false, written = [], parts = {} } = shape
  const clock = createFakeClock()
  /** @type {string[]} */
  const timeline = []
  const memory = createMemoryStore({ log: timeline })
  const existing =
    typeof shape.target === 'number'
      ? new Uint8Array(shape.target)
      : (shape.target ?? new Uint8Array(0))
  const directory = createFakeDirectory({
    files: [{ name: 'movie.bin', content: existing }],
    log: timeline,
  })
  const target = /** @type {FakeFile} */ (directory.file('movie.bin'))
  let partsDir = shape.noParts ? undefined : directory.addDirectory(PARTS)

  /**
   * @param {number} k
   * @param {number} [length]
   */
  const part = (k, length) => {
    if (length !== undefined) {
      // 建分块目录（或取出已有的那个）
      partsDir ??= /** @type {FakeDirectory} */ (directory.dir(PARTS))
      partsDir.add(`part-${k}`, bytes(k * W, length))
    }
    return partsDir?.file(`part-${k}`)
  }
  for (const [k, length] of Object.entries(parts)) part(Number(k), length)

  const mergedSize =
    shape.mergedSize ??
    (written.length > 0 && written[0][0] === 0 ? written[0][1] + 1 : 0)
  /** @type {TaskRecord} */
  const record = {
    version: 1,
    id: 'T',
    fileName: 'movie.bin',
    fileSize,
    chunkSize: W,
    fileHandle: target.handle,
    owned,
    mergedSize,
    createdAt: 1,
    updatedAt: 1,
    writeMode: 'direct',
    directLayout: 'chunked',
    written: written.map(([start, end]) => closed(start, end)),
    directoryHandle: directory.handle,
    partsName: PARTS,
    ...(shape.assembled !== undefined ? { assembled: shape.assembled } : {}),
  }
  // 放一份副本：内存 store 的 applies 存的是传入对象的引用，别让它跟着活记录一起变
  await memory.store.apply({ putTask: { ...record } })
  const ctx = /** @type {RunContext} */ ({
    store: memory.store,
    now: clock.now,
  })
  rigs.push(directory)
  return {
    clock,
    memory,
    target,
    directory,
    timeline,
    record,
    ctx,
    /** 分块目录；还没有时是 `undefined` */
    get parts() {
      return /** @type {FakeDirectory} */ (partsDir ?? directory.dir(PARTS))
    },
    part,
    /** 库里的那条记录 */
    stored: () => /** @type {TaskRecord} */ (memory.task('T')),
    /** 按库里的记录新建一个写入端，相当于刷新之后续传 */
    resumed: () =>
      /** @type {ChunkedSink} */ (
        createChunkedSink(
          /** @type {TaskRecord} */ ({ ...memory.task('T') }),
          ctx,
        )
      ),
    sink: (given = record) =>
      /** @type {ChunkedSink} */ (createChunkedSink(given, ctx)),
  }
}

/** 本组用例建出来的目录：每条用例结束时核对没有留下打开的流（TC-071） */
const rigs = /** @type {FakeDirectory[]} */ ([])
afterEach(() => {
  const opened = rigs.reduce(
    (sum, directory) => sum + directory.openStreams(),
    0,
  )
  rigs.length = 0
  assert.equal(opened, 0, 'a stream was left open when the test ended')
})

/** `ctx.now()` 推进 `ms` */
async function later(/** @type {SinkRig} */ rig, /** @type {number} */ ms) {
  await rig.clock.advance(ms)
}

describe('merge.js: the exports the writing sinks use', () => {
  // TC-038
  it('maps a file system error of every step to an error code, naming the step', () => {
    const steps = /** @type {FsStep[]} */ ([
      'getFile',
      'createWritable',
      'write',
      'close',
      'getFileHandle',
      'getDirectoryHandle',
      'entries',
      'removeEntry',
      'read',
    ])
    for (const step of steps) {
      const denied = fileError(new DOMException('x', 'NotAllowedError'), step)
      assert.equal(denied.code, 'ERR_PERMISSION_DENIED', step)
      assert.equal(
        denied.message,
        `${new DownloadError('ERR_PERMISSION_DENIED').message} (${step}(): NotAllowedError: x)`,
      )
      const failed = fileError(
        new DOMException('disk full', 'QuotaExceededError'),
        step,
      )
      assert.equal(failed.code, 'ERR_WRITE_FAILED', step)
      assert.match(
        failed.message,
        new RegExp(`\\(${step}\\(\\): QuotaExceededError: disk full\\)$`),
      )
    }
  })

  it('sizeOnDisk() is -1 for a file that does not exist and throws a mapped error otherwise', async () => {
    assert.equal(await sizeOnDisk(createFakeFile({ exists: false }).handle), -1)
    const denied = createFakeFile({ permission: 'denied' })
    // getFile() 本身不查权限，这里让它在调用上出错
    denied.fail.getFile = new DOMException('denied', 'NotAllowedError')
    const error = await expectDownloadError(
      sizeOnDisk(denied.handle),
      'ERR_PERMISSION_DENIED',
    )
    assert.match(error.message, /\(getFile\(\): NotAllowedError: denied\)/)
  })
})

describe('chunked direct writing: the sink', () => {
  // TC-040
  it('writes each piece into the window it belongs to, cutting at the window boundary', async () => {
    const rig = await setup()
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)

    await sink.accept(chunk(0, 1000))
    sameBytes(rig.part(0)?.content ?? new Uint8Array(), bytes(0, 1000))
    // 没写到的位置不产生分块文件
    assert.equal(rig.part(1), undefined)
    assert.equal(rig.part(2), undefined)
  })

  // TC-040 ②：跨窗口的一片被切成两截
  it('cuts a piece that straddles a window boundary into one segment per window', async () => {
    const rig = await setup()
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)

    await sink.accept(chunk(950, 100))
    // 两个窗口都没收齐：没有提交，数据还在交换文件里。received 是整理过的：相接的两截并成一段
    assert.deepEqual(rig.record.received, [closed(950, 1049)])
    assert.deepEqual(rig.record.written, [])
    await sink.settle('paused')

    // 窗口 0 只写了 [950,999]：文件长度到了 1000，前面是空的
    assert.equal(rig.part(0)?.size, 1000)
    sameBytes(
      (rig.part(0)?.content ?? new Uint8Array()).subarray(950),
      bytes(950, 50),
    )
    sameBytes(rig.part(1)?.content ?? new Uint8Array(), bytes(1000, 50))
    // position 各自在自己的窗口里
    const [first, second] = [rig.part(0), rig.part(1)].map(
      (part) => callsOf(/** @type {FakeFile} */ (part), 'write')[0]?.args[0],
    )
    assert.equal(/** @type {any} */ (first).position, 950)
    assert.equal(/** @type {any} */ (second).position, 0)
    assert.deepEqual(rig.record.written, [closed(950, 1049)])
  })

  // TC-041
  it('creates no part file until the first piece arrives', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    assert.deepEqual([...rig.parts.files.keys()], [])
    assert.equal(rig.parts.calls.length, 0)

    assert.deepEqual(await sink.afterBatch(), {
      committed: 0,
      progress: false,
      reset: false,
      done: false,
      drain: false,
    })
    assert.deepEqual([...rig.parts.files.keys()], [])
    assert.equal(callsOf(rig.parts, 'getFileHandle').length, 0)

    await sink.accept(chunk(1000, 100))
    assert.deepEqual([...rig.parts.files.keys()], ['part-1'])
    assert.equal(
      /** @type {any} */ (callsOf(rig.parts, 'getFileHandle')[0]?.args[1])
        ?.create,
      true,
    )
    await sink.settle('paused')
  })

  // TC-042、变异一必做：close() 先于记录落库
  it('closes the stream before it commits the window to the store', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await later(rig, 50)
    rig.timeline.length = 0

    await sink.accept(chunk(0, 1000))

    const closedAt = rig.timeline.indexOf('fs:close')
    const appliedAt = rig.timeline.indexOf('store:apply')
    assert.ok(closedAt >= 0, 'close() was expected')
    assert.ok(appliedAt >= 0, 'a store apply was expected')
    assert.ok(
      closedAt < appliedAt,
      `close() must come first: ${rig.timeline.join(', ')}`,
    )
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    assert.equal(rig.record.mergedSize, 1000)
    assert.equal(rig.record.updatedAt, 50)
    assert.deepEqual(rig.memory.task('T')?.written, [closed(0, 999)])
  })

  // TC-043
  it('keeps the memory record untouched and the slot closed-awaiting-commit when the commit cannot be stored', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    const failing = rig.memory.applies.length + 1
    rig.memory.failApplies.add(failing)

    const error = await expectDownloadError(
      sink.accept(chunk(0, 1000)),
      'ERR_STORAGE',
    )

    assert.match(error.message, /Injected failure/)
    // 数据已在分块文件里
    sameBytes(rig.part(0)?.content ?? new Uint8Array(), bytes(0, 1000))
    assert.deepEqual(rig.record.written, [])
    assert.equal(rig.record.mergedSize, 0)
    assert.deepEqual(rig.memory.task('T')?.written, [])
    // 已关闭待落库：没有流，有段；settle('paused') 只补落库，不再 close()
    assert.equal(rig.part(0)?.openStreams, 0)
    assert.equal(sink.failure?.code, 'ERR_STORAGE')
    rig.timeline.length = 0
    assert.equal(await sink.settle('paused'), sink.failure)
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.ok(rig.timeline.includes('store:apply'))
  })

  // TC-044：I7
  it('reopens a part with keepExistingData only when the window already holds committed bytes', async () => {
    const rig = await setup({
      written: [[1000, 1099]],
      mergedSize: 0,
      parts: { 1: 100 },
    })
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)

    await sink.accept(chunk(0, 100))
    await sink.accept(chunk(1100, 100))
    await sink.settle('paused')

    assert.deepEqual(
      callsOf(/** @type {FakeFile} */ (rig.part(0)), 'createWritable')[0]?.args,
      [],
    )
    assert.deepEqual(
      callsOf(/** @type {FakeFile} */ (rig.part(1)), 'createWritable')[0]?.args,
      [{ keepExistingData: true }],
    )
    // 原有的 100 字节还在，新写的接在后面
    sameBytes(rig.part(1)?.content ?? new Uint8Array(), bytes(1000, 200))
  })

  // TC-045：I8
  it('reuses the open stream of a window instead of opening a second one', async () => {
    const rig = await setup()
    const part0 = createFakeFile({ name: 'part-0' })
    rig.parts.onCreate = () => part0
    const sink = rig.sink()
    await sink.open()
    const hold = part0.hold('write')

    const first = sink.accept(chunk(0, 400))
    await hold.entered
    const second = sink.accept(chunk(400, 300))
    await microtasks()
    assert.equal(callsOf(part0, 'createWritable').length, 1)
    hold.release()
    await Promise.all([first, second])
    await sink.settle('paused')

    assert.equal(callsOf(part0, 'createWritable').length, 1)
    sameBytes(part0.content, bytes(0, 700))
    assert.deepEqual(rig.record.written, [closed(0, 699)])
  })

  // TC-046
  it('afterBatch() commits nothing under a window, and everything once pending reaches a window', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()

    await sink.accept(chunk(0, 500))
    assert.deepEqual(await sink.afterBatch(), {
      committed: 0,
      progress: false,
      reset: false,
      done: false,
      drain: false,
    })
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(rig.memory.applies.length, 1)

    await sink.accept(chunk(1000, 500))
    rig.timeline.length = 0
    assert.deepEqual(await sink.afterBatch(), {
      committed: 1000,
      progress: true,
      reset: false,
      done: false,
      drain: false,
    })
    // 打开的流逐个 close()，然后一次落库
    assert.equal(rig.timeline.filter((entry) => entry === 'fs:close').length, 2)
    assert.equal(
      rig.timeline.filter((entry) => entry === 'store:apply').length,
      1,
    )
    assert.deepEqual(rig.record.written, [closed(0, 499), closed(1000, 1499)])
    assert.equal(rig.record.mergedSize, 500)
    assert.equal(
      (rig.part(0)?.openStreams ?? 0) + (rig.part(1)?.openStreams ?? 0),
      0,
    )
  })

  // TC-047
  it('settle(): paused and error commit what is open, cancelled only aborts it', async () => {
    for (const kind of /** @type {('paused' | 'error')[]} */ ([
      'paused',
      'error',
    ])) {
      const rig = await setup()
      const sink = rig.sink()
      await sink.open()
      await sink.accept(chunk(0, 500))
      assert.equal(await sink.settle(kind), null)
      assert.deepEqual(rig.record.written, [closed(0, 499)])
      assert.deepEqual(rig.memory.task('T')?.written, [closed(0, 499)])
      assert.equal(rig.part(0)?.openStreams, 0)
    }
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.accept(chunk(0, 500))
    assert.equal(await sink.settle('cancelled'), null)
    assert.deepEqual(rig.record.written, [])
    assert.deepEqual(rig.memory.task('T')?.written, [])
    assert.equal(rig.part(0)?.openStreams, 0)
    assert.equal(rig.memory.applies.length, 1)
  })

  // TC-048
  it('settle() waits for the abort of an open stream before it returns', async () => {
    const rig = await setup()
    const part0 = createFakeFile({ name: 'part-0' })
    rig.parts.onCreate = () => part0
    const sink = rig.sink()
    await sink.open()
    await sink.accept(chunk(0, 500))
    const hold = part0.hold('abort')

    let returned = false
    const settling = sink.settle('cancelled').then(() => {
      returned = true
    })
    await hold.entered
    await microtasks()
    assert.equal(returned, false)
    hold.release()
    await settling
    assert.equal(part0.openStreams, 0)
  })

  // TC-058
  it('beforeBatch() does nothing and returns false', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    const before = rig.directory.calls.length + (rig.parts?.calls.length ?? 0)
    assert.equal(await sink.beforeBatch(), false)
    assert.equal(
      rig.directory.calls.length + (rig.parts?.calls.length ?? 0),
      before,
    )
  })

  // TC-049、TC-050
  it('open() drops the committed ranges whose part file was truncated or removed, or whose directory is gone', async () => {
    // ① part-1 被截短一半：窗口 1 里超出其现有长度的范围被丢掉并落库
    const truncated = await setup({
      written: [
        [0, 199],
        [1000, 1199],
        [2000, 2099],
      ],
      parts: { 0: 200, 1: 100, 2: 100 },
    })
    await later(truncated, 30)
    assert.equal(await truncated.sink().open(), 1)
    assert.deepEqual(truncated.record.written, [
      closed(0, 199),
      closed(2000, 2099),
    ])
    // received 是丢掉之后的 written
    assert.deepEqual(truncated.record.received, truncated.record.written)
    assert.deepEqual(truncated.stored().written, [
      closed(0, 199),
      closed(2000, 2099),
    ])
    assert.equal(truncated.record.mergedSize, 200)
    assert.equal(truncated.record.updatedAt, 30)

    // ② part-2 被删：窗口 2 的范围整个丢掉
    const removed = await setup({
      written: [
        [0, 199],
        [2000, 2099],
      ],
      parts: { 0: 200 },
    })
    assert.equal(await removed.sink().open(), 1)
    assert.deepEqual(removed.record.written, [closed(0, 199)])

    // ③ 整个分块目录没了：以 { create: true } 重建一个空的，written 全部丢光
    const gone = await setup({
      written: [
        [0, 199],
        [2000, 2099],
      ],
      parts: { 0: 200 },
    })
    // 外部删除
    gone.directory.directories.delete(PARTS)
    assert.equal(await gone.sink().open(), 2)
    assert.deepEqual(gone.record.written, [])
    assert.equal(gone.record.mergedSize, 0)
    assert.deepEqual(gone.record.received, [])
    assert.deepEqual(gone.directory.calls[0]?.args, [PARTS, { create: true }])
    assert.equal(gone.directory.dir(PARTS)?.files.size, 0)
    assert.deepEqual(gone.stored().written, [])

    // 一段已提交范围横跨两个窗口：前半个分块文件在、后半个没了，只丢后半截
    const split = await setup({
      written: [[0, 1999]],
      mergedSize: 2000,
      parts: { 0: 1000 },
    })
    assert.equal(await split.sink().open(), 1)
    assert.deepEqual(split.record.written, [closed(0, 999)])
    assert.equal(split.record.mergedSize, 1000)
  })

  // TC-051
  it('open() fails with ERR_PERMISSION_DENIED when the parts directory cannot be reached', async () => {
    const rig = await setup({ noParts: true })
    rig.directory.fail.getDirectoryHandle = new DOMException(
      'denied',
      'NotAllowedError',
    )
    const sink = rig.sink()
    const before = rig.stored()

    const error = await expectDownloadError(
      sink.open(),
      'ERR_PERMISSION_DENIED',
    )

    assert.match(
      error.message,
      /getDirectoryHandle\(\): NotAllowedError: denied/,
    )
    assert.equal(sink.failure?.code, 'ERR_PERMISSION_DENIED')
    // 还没有流；received 没设上；库里的记录与调用前相同；没有新建分块目录
    assert.equal(rig.record.received, undefined)
    assert.deepEqual(rig.stored(), before)
    assert.equal(rig.directory.dir(PARTS), undefined)
  })

  // TC-052
  it('assembles the part files window by window into the target file', async () => {
    const rig = await setup({
      fileSize: 2250,
      written: [
        [0, 1999],
        [2000, 2249],
      ],
      mergedSize: 2000,
      parts: { 0: 1000, 1: 1000, 2: 250 },
    })
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)

    assert.deepEqual(await sink.finalize(new AbortController().signal), {
      committed: 0,
      progress: false,
      outcome: 'done',
    })

    // 含不满的末尾窗口，内容逐字节一致
    sameBytes(rig.target.content, contentOf(2250))
    // 逐窗口顺序写入，每次读写不超过 ASSEMBLY_READ_BYTES；拼接用的流是全新的
    const writes = callsOf(rig.target, 'write').map((call) => call.args[0])
    assert.deepEqual(
      writes.map((write) => /** @type {any} */ (write).position),
      [0, 1000, 2000],
    )
    assert.deepEqual(
      writes.map((write) => /** @type {any} */ (write).data.size),
      [1000, 1000, 250],
    )
    for (const write of writes) {
      assert.ok(
        /** @type {any} */ (write).data.size <= CONSTANTS.ASSEMBLY_READ_BYTES,
      )
    }
    assert.deepEqual(callsOf(rig.target, 'createWritable')[0]?.args, [])
    assert.equal(rig.record.owned, true)
    assert.equal(rig.record.assembled, true)
    assert.equal(rig.directory.dir(PARTS), undefined)
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-053
  it('leaves the target file and the parts untouched when cancelled half way through the assembly', async () => {
    const original = new Uint8Array(2250).fill(7)
    const rig = await setup({
      fileSize: 2250,
      written: [
        [0, 1999],
        [2000, 2249],
      ],
      mergedSize: 2000,
      parts: { 0: 1000, 1: 1000, 2: 250 },
      target: original,
    })
    const sink = rig.sink()
    await sink.open()
    const hold = rig.target.hold('write')
    const controller = new AbortController()

    const finishing = sink.finalize(controller.signal).then(
      () => 'resolved',
      (/** @type {unknown} */ reason) => reason,
    )
    await hold.entered
    controller.abort('cancel')
    hold.release()

    // 中止原因原样上抛，不映射成 ERR_WRITE_FAILED
    assert.equal(await finishing, 'cancel')
    sameBytes(rig.target.content, original)
    assert.equal(rig.part(0)?.size, 1000)
    assert.equal(rig.part(2)?.size, 250)
    // 拼接流被中止并等到结束；取消不是失败
    assert.ok(rig.target.log().includes('abort'))
    assert.equal(rig.target.openStreams, 0)
    assert.equal(sink.failure, null)
    assert.equal(rig.record.owned, false)
    assert.equal(rig.directory.dir(PARTS)?.files.size, 3)
  })

  // TC-054
  it('rethrows the pause as it is half way through the assembly, and assembles on the next finalize()', async () => {
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    })
    const sink = rig.sink()
    await sink.open()
    const hold = rig.target.hold('write')
    const controller = new AbortController()
    const finishing = sink.finalize(controller.signal).then(
      () => 'resolved',
      (/** @type {unknown} */ reason) => reason,
    )
    await hold.entered
    controller.abort('pause')
    hold.release()
    assert.equal(await finishing, 'pause')
    assert.equal(sink.failure, null)
    assert.equal(rig.target.size, 0)
    assert.equal(rig.directory.dir(PARTS)?.files.size, 3)

    // 分块完好：第二次 finalize() 不发任何请求，直接重新拼接成功
    assert.equal(
      (await sink.finalize(new AbortController().signal)).outcome,
      'done',
    )
    sameBytes(rig.target.content, contentOf(2500))
    assert.equal(rig.directory.dir(PARTS), undefined)
  })

  // TC-055：I6、I10
  it('sets owned and assembled in one store write after the assembly closed and before the parts go', async () => {
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    })
    const sink = rig.sink()
    await sink.open()
    rig.timeline.length = 0

    assert.equal(
      (await sink.finalize(new AbortController().signal)).outcome,
      'done',
    )

    const closedAt = rig.timeline.lastIndexOf('fs:close')
    const appliedAt = rig.timeline.indexOf('store:apply')
    const removedAt = rig.timeline.indexOf('fs:removeEntry')
    assert.ok(
      closedAt >= 0 && appliedAt >= 0 && removedAt >= 0,
      rig.timeline.join(', '),
    )
    assert.ok(
      closedAt < appliedAt && appliedAt < removedAt,
      `close() → putTask → removeEntry expected: ${rig.timeline.join(', ')}`,
    )
    // 恰好一次，两个字段在同一次落库里
    const marked = rig.memory.applies.filter(
      (apply) => apply.changes.putTask?.assembled === true,
    )
    assert.equal(marked.length, 1)
    assert.equal(marked[0]?.changes.putTask?.owned, true)
    assert.equal(rig.stored().owned, true)
    assert.equal(rig.stored().assembled, true)
    // 置真后不会变回假
    assert.equal(await sink.settle('paused'), null)
    assert.equal(rig.stored().assembled, true)
  })

  // TC-056
  it('fails with ERR_WRITE_FAILED when the target file does not have the expected size after assembling', async () => {
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    })
    // getFile() 报出比 fileSize 小的大小
    rig.record.fileHandle = {
      ...rig.target.handle,
      getFile: async () => new File([new Uint8Array(999)], 'movie.bin'),
    }
    const sink = rig.sink()
    await sink.open()

    const error = await expectDownloadError(
      sink.finalize(new AbortController().signal),
      'ERR_WRITE_FAILED',
    )

    assert.equal(error, sink.failure)
    assert.equal(error.message, new DownloadError('ERR_WRITE_FAILED').message)
    // owned / assembled 尚未落库；分块目录还在
    assert.equal(rig.stored().owned, false)
    assert.equal('assembled' in rig.stored(), false)
    assert.equal(rig.directory.dir(PARTS)?.files.size, 3)
    assert.equal(rig.target.openStreams, 0)
  })

  // TC-057
  it('removePartsDirectory(): removes the files, never recurses, and says whether the directory is gone', async () => {
    const rig = await setup({ parts: { 0: 1000, 1: 1000 } })
    rig.parts?.add('part-0.crswap', new Uint8Array(10))
    rig.parts?.addDirectory('leftover')

    // 子目录让最终的 removeEntry 失败：返回 false，不算错、不抛
    assert.equal(await removePartsDirectory(rig.directory.handle, PARTS), false)
    assert.deepEqual([...(rig.parts?.files.keys() ?? [])], [])
    assert.ok(rig.directory.dir(PARTS))

    // 删掉子目录之后再来一次：全部删掉，上级目录里不再有这个名字
    rig.parts?.directories.delete('leftover')
    assert.equal(await removePartsDirectory(rig.directory.handle, PARTS), true)
    assert.equal(rig.directory.dir(PARTS), undefined)

    // 本来就不存在：算删干净
    assert.equal(
      await removePartsDirectory(rig.directory.handle, 'nope.parts'),
      true,
    )
    // 读不到目录（比如授权失效）：false
    rig.directory.fail.getDirectoryHandle = new DOMException(
      'denied',
      'NotAllowedError',
    )
    assert.equal(
      await removePartsDirectory(rig.directory.handle, 'nope.parts'),
      false,
    )
  })

  // TC-059
  it('reset() aborts the open streams, drops every segment, and stores the new size', async () => {
    const shape = /** @type {SinkShape} */ ({
      written: [[1000, 1499]],
      mergedSize: 0,
      parts: { 1: 500 },
    })
    const rig = await setup(shape)
    const sink = rig.sink()
    await sink.open()
    // 窗口 0 的流开着、pending 非空；written 已有已提交范围
    await sink.accept(chunk(0, 500))
    await later(rig, 20)

    await sink.reset(3000)

    assert.ok(rig.part(0)?.log().includes('abort'))
    assert.equal(rig.directory.openStreams(), 0)
    assert.deepEqual(rig.record.received, [])
    assert.deepEqual(rig.record.written, [])
    assert.equal(rig.record.mergedSize, 0)
    assert.equal(rig.record.fileSize, 3000)
    assert.equal(rig.record.updatedAt, 20)
    assert.deepEqual(rig.stored().written, [])
    assert.equal(rig.stored().fileSize, 3000)
    // settle('paused') 没有东西可提交
    assert.equal(await sink.settle('paused'), null)
    assert.deepEqual(rig.stored().written, [])

    // ② 落库失败：抛 ERR_STORAGE，内存里 written、mergedSize 保持原值，received 恢复成 [...written]；
    // 不记 failure
    const failing = await setup(shape)
    const stubborn = failing.sink()
    await stubborn.open()
    await stubborn.accept(chunk(0, 500))
    failing.memory.failApplies.add(failing.memory.applies.length + 1)
    await expectDownloadError(stubborn.reset(3000), 'ERR_STORAGE')
    assert.deepEqual(failing.record.written, [closed(1000, 1499)])
    assert.equal(failing.record.mergedSize, 0)
    assert.equal(failing.record.fileSize, 2500)
    assert.deepEqual(failing.record.received, [closed(1000, 1499)])
    assert.equal(stubborn.failure, null)

    // ③ 不受已记下的 failure 影响
    const broken = await setup(shape)
    const hurt = broken.sink()
    const part0 = createFakeFile({ name: 'part-0' })
    broken.parts.onCreate = () => part0
    part0.fail.write = new Error('disk full')
    await hurt.open()
    await expectDownloadError(hurt.accept(chunk(0, 500)), 'ERR_WRITE_FAILED')
    assert.ok(hurt.failure)
    await hurt.reset(3000)
    assert.equal(broken.record.fileSize, 3000)
    assert.equal(hurt.failure?.code, 'ERR_WRITE_FAILED')
  })

  // TC-060
  it('finalize() waits for the aborted assembly stream and rethrows the abort reason unchanged', async () => {
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    })
    const sink = rig.sink()
    await sink.open()
    const writing = rig.target.hold('write')
    const stopping = rig.target.hold('abort')
    const controller = new AbortController()
    const finishing = sink.finalize(controller.signal).then(
      () => 'resolved',
      (/** @type {unknown} */ reason) => reason,
    )
    await writing.entered
    controller.abort('pause')
    writing.release()
    // 拼接流的 abort() 结束之前 finalize() 不返回
    await stopping.entered
    let returned = false
    finishing.then(() => {
      returned = true
    })
    await microtasks()
    assert.equal(returned, false)

    stopping.release()
    assert.equal(await finishing, 'pause')
    assert.equal(rig.target.openStreams, 0)
    assert.equal(sink.failure, null)
  })

  // TC-061
  it("finalize() ends with 'done-leftover' when the parts directory cannot be removed", async () => {
    const shape = {
      written: /** @type {[number, number][]} */ ([[0, 2499]]),
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    }
    const clean = await setup(shape)
    const first = clean.sink()
    await first.open()
    assert.equal(
      (await first.finalize(new AbortController().signal)).outcome,
      'done',
    )
    assert.equal(clean.directory.dir(PARTS), undefined)

    // 种一个子目录让删除失败
    const stuck = await setup(shape)
    const second = stuck.sink()
    await second.open()
    stuck.parts?.addDirectory('leftover')
    assert.deepEqual(await second.finalize(new AbortController().signal), {
      committed: 0,
      progress: false,
      outcome: 'done-leftover',
    })
    // 文件已完整、记录带着标记留给 list 重试
    sameBytes(stuck.target.content, contentOf(2500))
    assert.equal(stuck.stored().owned, true)
    assert.equal(stuck.stored().assembled, true)
    assert.ok(stuck.directory.dir(PARTS))
  })

  // TC-062、变异二必做：清场里的「作废段」
  it('voids the segment written before a failed write, across the window boundary too', async () => {
    const rig = await setup()
    const part0 = createFakeFile({ name: 'part-0' })
    const part1 = createFakeFile({ name: 'part-1' })
    rig.parts.onCreate = (name) => (name === 'part-0' ? part0 : part1)
    const sink = rig.sink()
    await sink.open()
    // 第二截（窗口 1）的 write() 失败
    part1.fail.write = new DOMException('disk full', 'QuotaExceededError')

    const error = await expectDownloadError(
      sink.accept(chunk(950, 100)),
      'ERR_WRITE_FAILED',
    )

    assert.match(error.message, /write\(\): QuotaExceededError: disk full/)
    assert.equal(sink.failure, error)
    // 清场把第一截也作废：窗口 0 的流一并中止并等到结束
    assert.ok(part0.log().includes('abort'))
    assert.equal(part0.openStreams + part1.openStreams, 0)
    // 第一截不在 pending 与 received 里
    assert.deepEqual(rig.record.received, [])
    assert.deepEqual(rig.record.written, [])
    // settle('paused') 之后 savedSize <= loaded
    assert.equal(await sink.settle('paused'), error)
    assert.ok(
      coveredSize(rig.record.written ?? []) <=
        coveredSize(rig.record.received ?? []),
    )
    assert.deepEqual(rig.stored().written, [])

    // 续传（磁盘不再满）：两截都被重新接收，内容逐字节正确
    delete part1.fail.write
    const next = rig.resumed()
    assert.equal(await next.open(), 0)
    await next.accept(chunk(950, 100))
    assert.equal(await next.settle('paused'), null)
    sameBytes(part0.content.subarray(950), bytes(950, 50))
    sameBytes(part1.content, bytes(1000, 50))
    assert.deepEqual(rig.stored().written, [closed(950, 1049)])
  })

  // TC-063
  it('does not touch updatedAt while it only receives pieces', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await later(rig, 40)

    await sink.accept(chunk(0, 500))
    assert.equal(rig.record.updatedAt, 1)
    await sink.accept(chunk(500, 500))
    // 这一片让窗口 0 收齐、提交了一次
    assert.equal(rig.record.updatedAt, 40)
  })

  // TC-064：写入失败之后的完整流程（洞在已提交高水位之下）
  it('refuses later pieces after a failed write, and the lost segment is requested again on resume', async () => {
    const rig = await setup()
    const part0 = createFakeFile({ name: 'part-0' })
    rig.parts.onCreate = (name) => (name === 'part-0' ? part0 : undefined)
    const sink = rig.sink()
    await sink.open()
    // 窗口 0 的 [500,999] 与窗口 1 的 [1000,1499] 经 afterBatch 提交
    await sink.accept(chunk(500, 500))
    await sink.accept(chunk(1000, 500))
    assert.equal((await sink.afterBatch()).committed, 1000)
    assert.deepEqual(rig.record.written, [closed(500, 1499)])
    assert.deepEqual(part0.log(), ['createWritable', 'write', 'close'])

    // r1 写进流；r2 的 write() 失败
    await sink.accept(chunk(0, 100))
    part0.fail.write = new Error('disk full')
    const error = await expectDownloadError(
      sink.accept(chunk(100, 100)),
      'ERR_WRITE_FAILED',
    )
    // ① 出错的流被中止并等到结束；r1 从 pending 与 received 里去掉；failure 记下第一个错误
    assert.deepEqual(part0.log().slice(-2), ['write', 'abort'])
    assert.equal(part0.openStreams, 0)
    assert.deepEqual(rig.record.received, [closed(500, 1499)])
    assert.equal(sink.failure, error)

    // ② 之后的 accept() 以同一个错误拒绝，没有新的 createWritable
    const opened = callsOf(part0, 'createWritable').length
    const refused = await expectDownloadError(
      sink.accept(chunk(200, 100)),
      'ERR_WRITE_FAILED',
    )
    assert.equal(refused, error)
    assert.equal(callsOf(part0, 'createWritable').length, opened)
    assert.deepEqual(rig.record.received, [closed(500, 1499)])

    // ③ 落库的 written 不含 r1：savedSize 可以小于之前最后一次 progress
    assert.equal(await sink.settle('paused'), error)
    assert.deepEqual(rig.stored().written, [closed(500, 1499)])

    // ④ 续传（磁盘不再满）：r1、r2 被重新接收，直到拼完，内容逐字节正确，没有打开的流
    delete part0.fail.write
    const next = rig.resumed()
    assert.equal(await next.open(), 0)
    for (const [start, length] of [
      [0, 100],
      [100, 400],
      [1500, 500],
      [2000, 500],
    ]) {
      await next.accept(chunk(start, length))
    }
    assert.equal(
      (await next.finalize(new AbortController().signal)).outcome,
      'done',
    )
    sameBytes(rig.target.content, contentOf(2500))
    assert.equal(rig.directory.openStreams(), 0)
  })

  // TC-065
  it('settle() retries only the store write of a window whose stream closed but could not be committed', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    rig.memory.failApplies.add(rig.memory.applies.length + 1)
    const error = await expectDownloadError(
      sink.accept(chunk(0, 1000)),
      'ERR_STORAGE',
    )

    // 只补落库（putTask），日志里没有第二个 close()
    rig.timeline.length = 0
    assert.equal(await sink.settle('paused'), error)
    assert.deepEqual(rig.stored().written, [closed(0, 999)])
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(
      rig.timeline.filter((entry) => entry === 'store:apply').length,
      1,
    )

    // 再失败就到此为止、不改终态
    const worse = await setup()
    const twice = worse.sink()
    await twice.open()
    worse.memory.failApplies
      .add(worse.memory.applies.length + 1)
      .add(worse.memory.applies.length + 2)
    const first = await expectDownloadError(
      twice.accept(chunk(0, 1000)),
      'ERR_STORAGE',
    )
    assert.equal(await twice.settle('paused'), first)
    assert.deepEqual(worse.stored().written, [])
    // 数据在分块文件里，下一次补落库能补上
    assert.equal(await twice.settle('paused'), first)
    assert.deepEqual(worse.stored().written, [closed(0, 999)])
  })

  // TC-066
  it('checkpoint(): a later close() failure still commits the stream that closed, and leaves nothing open', async () => {
    const rig = await setup()
    const part1 = createFakeFile({ name: 'part-1' })
    rig.parts.onCreate = (name) => (name === 'part-1' ? part1 : undefined)
    const sink = rig.sink()
    await sink.open()
    await sink.accept(chunk(0, 500))
    part1.fail.close = new Error('close failed')
    await sink.accept(chunk(1000, 500))

    const error = await expectDownloadError(
      sink.afterBatch(),
      'ERR_WRITE_FAILED',
    )

    assert.match(error.message, /close\(\): Error: close failed/)
    // 第一个流（已 close() 成功）的段在 settle 里补落库；第二个流的段作废、不在 written 里；没有流留着
    assert.equal(await sink.settle('paused'), error)
    assert.equal(rig.directory.openStreams(), 0)
    assert.ok(part1.log().includes('abort'))
    assert.deepEqual(rig.record.written, [closed(0, 499)])
    assert.deepEqual(rig.stored().written, [closed(0, 499)])
  })

  // TC-067
  it("ends with ERR_STORAGE and nothing left open when settle('paused') cannot store its own commit", async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.accept(chunk(0, 500))
    rig.memory.failApplies.add(rig.memory.applies.length + 1)

    const returned = await sink.settle('paused')

    assert.equal(returned?.code, 'ERR_STORAGE')
    assert.equal(returned, sink.failure)
    assert.equal(rig.directory.openStreams(), 0)
    assert.deepEqual(rig.record.written, [])
    // 数据已在分块文件里：下一次补落库能补上
    assert.equal(await sink.settle('paused'), returned)
    assert.deepEqual(rig.record.written, [closed(0, 499)])
  })

  // TC-068、TC-069
  it('trusts the assembled flag: open() checks no part file and finalize() does not assemble again', async () => {
    // 目标文件已完整；分块目录缺了 part-0 与 part-2
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      assembled: true,
      owned: true,
      parts: { 1: 1000 },
      target: contentOf(2500),
    })
    const sink = rig.sink()
    rig.timeline.length = 0

    assert.equal(await sink.open(), 0)
    assert.deepEqual(rig.record.received, [closed(0, 2499)])
    assert.equal(rig.parts?.log().includes('getFileHandle'), false)

    assert.deepEqual(await sink.finalize(new AbortController().signal), {
      committed: 0,
      progress: false,
      outcome: 'done',
    })
    assert.equal(callsOf(rig.target, 'createWritable').length, 0)
    assert.equal(rig.directory.dir(PARTS), undefined)
    sameBytes(rig.target.content, contentOf(2500))

    // 范围不齐也照样删
    const partial = await setup({
      written: [[0, 1999]],
      mergedSize: 2000,
      assembled: true,
      owned: true,
      parts: { 1: 1000 },
      target: contentOf(2500),
    })
    const second = partial.sink()
    await second.open()
    assert.equal(
      (await second.finalize(new AbortController().signal)).outcome,
      'done',
    )
    assert.equal(callsOf(partial.target, 'createWritable').length, 0)
    assert.equal(partial.directory.dir(PARTS), undefined)
  })

  // TC-070、变异四必做：commitClosed() 在只有 defer 时也落库
  it('keeps the assembled file and retries the owned/assembled store write in settle()', async () => {
    const rig = await setup({
      written: [[0, 2499]],
      mergedSize: 2500,
      parts: { 0: 1000, 1: 1000, 2: 500 },
    })
    const sink = rig.sink()
    await sink.open()
    // owned/assembled 那一次落库失败
    rig.memory.failApplies.add(rig.memory.applies.length + 1)

    const error = await expectDownloadError(
      sink.finalize(new AbortController().signal),
      'ERR_STORAGE',
    )

    // ① 目标文件已完整
    assert.equal(sink.failure, error)
    sameBytes(rig.target.content, contentOf(2500))

    // ② 补落库写的是 defer 的改动：没有待落库的段；日志里没有新的 close()
    rig.timeline.length = 0
    assert.equal(await sink.settle('paused'), error)
    assert.equal(rig.stored().owned, true)
    assert.equal(rig.stored().assembled, true)
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(
      rig.timeline.filter((entry) => entry === 'store:apply').length,
      1,
    )

    // ③ 同一份假文件系统上续传：全程没有目标文件的 createWritable，分块目录删掉，返回 'done'
    const next = rig.resumed()
    assert.equal(await next.open(), 0)
    assert.equal(
      (await next.finalize(new AbortController().signal)).outcome,
      'done',
    )
    assert.equal(callsOf(rig.target, 'createWritable').length, 1)
    assert.equal(rig.directory.dir(PARTS), undefined)
    sameBytes(rig.target.content, contentOf(2500))
  })
})
