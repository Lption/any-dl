import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createSingleFileSink } from '../src/worker/direct-single.js'
import { coveredSize } from '../src/worker/ranges.js'
import { createFakeClock } from './helpers/fake-clock.js'
import { contentOf } from './helpers/fake-fetch.js'
import { createFakeFile } from './helpers/fake-fs.js'
import { expectDownloadError } from './helpers/expect.js'
import { createMemoryStore } from './helpers/memory-store.js'

/** @typedef {import('../src/types.js').ByteRange} ByteRange */
/** @typedef {import('../src/types.js').Chunk} Chunk */
/** @typedef {import('../src/types.js').RunContext} RunContext */
/** @typedef {import('../src/types.js').Sink} Sink */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {ReturnType<typeof createFakeFile>} FakeFile */

/** 测试里统一的文件大小 */
const SIZE = 3000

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
function chunk(start, length, total = SIZE) {
  return {
    blob: new Blob(
      /** @type {BlobPart[]} */ ([contentOf(start + length).subarray(start)]),
    ),
    start,
    end: start + length - 1,
    total,
  }
}

/** 单文件直写的写入端：`Sink` 里的 `accept` 在它这里一定有 */
/** @typedef {Sink & { accept: (piece: Chunk) => Promise<void> }} SingleFileSink */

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

/** 目标文件上某种方法的调用参数 */
function callsOf(/** @type {FakeFile} */ file, /** @type {string} */ method) {
  return file.calls.filter((call) => call.method === method)
}

/** 目标文件上 `createWritable()` 的每次调用的参数 */
const opens = (/** @type {FakeFile} */ file) =>
  callsOf(file, 'createWritable').map((call) => call.args)

/** 没有中止过的信号 */
const notAborted = () => new AbortController().signal

/**
 * 一套被测现场。
 *
 * @typedef {object} SinkRig
 * @property {ReturnType<typeof createFakeClock>} clock
 * @property {ReturnType<typeof createMemoryStore>} memory
 * @property {FakeFile} file 目标文件
 * @property {string[]} timeline 文件系统调用与落库的先后顺序
 * @property {TaskRecord} record
 * @property {RunContext} ctx
 * @property {() => TaskRecord} stored 库里的那条记录
 * @property {(record?: TaskRecord) => SingleFileSink} sink 造写入端
 * @property {() => SingleFileSink} resumed 按库里的记录新建一个写入端，相当于刷新之后续传
 */

/**
 * 造一套现场：目标文件 `movie.bin`，记录一开始就落在内存 store 里。
 *
 * @param {{
 *   fileSize?: number,
 *   owned?: boolean,
 *   written?: [number, number][],
 *   mergedSize?: number,
 *   commitIntervalBytes?: number,
 *   target?: number | Uint8Array,
 *   exists?: boolean,
 * }} [shape] `target` 是目标文件已有的内容（数字表示那么多个 0），`exists` 为假表示文件还不存在
 * @returns {Promise<SinkRig>}
 */
async function setup(shape = {}) {
  const { fileSize = SIZE, owned = false, written = [] } = shape
  const clock = createFakeClock()
  /** @type {string[]} */
  const timeline = []
  const memory = createMemoryStore({ log: timeline })
  const existing =
    typeof shape.target === 'number'
      ? new Uint8Array(shape.target)
      : (shape.target ?? new Uint8Array(0))
  const file = createFakeFile({
    name: 'movie.bin',
    content: existing,
    exists: shape.exists ?? true,
    log: timeline,
  })
  const mergedSize =
    shape.mergedSize ??
    (written.length > 0 && written[0][0] === 0 ? written[0][1] + 1 : 0)
  /** @type {TaskRecord} */
  const record = {
    version: 1,
    id: 'T',
    fileName: 'movie.bin',
    fileSize,
    chunkSize: 1000,
    fileHandle: file.handle,
    owned,
    mergedSize,
    createdAt: 1,
    updatedAt: 1,
    writeMode: 'direct',
    directLayout: 'single-file',
    written: written.map(([start, end]) => closed(start, end)),
  }
  // 放一份副本：内存 store 的 applies 存的是传入对象的引用，别让它跟着活记录一起变
  await memory.store.apply({ putTask: { ...record } })
  const ctx = /** @type {RunContext} */ ({
    store: memory.store,
    now: clock.now,
    commitIntervalBytes: shape.commitIntervalBytes ?? 1000,
  })
  files.push(file)
  return {
    clock,
    memory,
    file,
    timeline,
    record,
    ctx,
    /** 库里的那条记录 */
    stored: () => /** @type {TaskRecord} */ (memory.task('T')),
    /** 按库里的记录新建一个写入端，相当于刷新之后续传 */
    resumed: () =>
      /** @type {SingleFileSink} */ (
        createSingleFileSink(
          /** @type {TaskRecord} */ ({ ...memory.task('T') }),
          ctx,
        )
      ),
    sink: (given = record) =>
      /** @type {SingleFileSink} */ (createSingleFileSink(given, ctx)),
  }
}

/** 本组用例建出来的目标文件：每条用例结束时核对没有留下打开的流（TC-094） */
const files = /** @type {FakeFile[]} */ ([])
afterEach(() => {
  const opened = files.reduce((sum, file) => sum + file.openStreams, 0)
  files.length = 0
  assert.equal(opened, 0, 'a stream was left open when the test ended')
})

/** `ctx.now()` 推进 `ms` */
async function later(/** @type {SinkRig} */ rig, /** @type {number} */ ms) {
  await rig.clock.advance(ms)
}

describe('single-file direct writing: the sink', () => {
  // TC-072
  it('writes each piece at its position; pieces arriving out of order leave zeros in the holes and the file comes out byte for byte', async () => {
    const rig = await setup()
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)

    await sink.accept(chunk(2000, 1000))
    await sink.accept(chunk(0, 1000))
    await sink.accept(chunk(1000, 1000))

    // 每片按 position 定位写入
    assert.deepEqual(
      callsOf(rig.file, 'write').map((call) => {
        const params = /** @type {any} */ (call.args[0])
        return [params.type, params.position]
      }),
      [
        ['write', 2000],
        ['write', 0],
        ['write', 1000],
      ],
    )
    // 一次运行里自始至终只有一个流
    assert.equal(opens(rig.file).length, 1)
    assert.equal(rig.file.openStreams, 1)
    assert.deepEqual(rig.record.received, [closed(0, 2999)])
    // 数据还在交换文件里：磁盘上的文件没变
    assert.equal(rig.file.size, 0)

    const result = await sink.finalize(notAborted())
    assert.equal(result.outcome, 'done')
    assert.deepEqual(rig.record.written, [closed(0, 2999)])
    assert.equal(rig.file.size, SIZE)
    sameBytes(rig.file.content, contentOf(SIZE))
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-072：没写到的位置是 0，文件长到最靠后已写的位置
  it('leaves zeros where nothing was written, and the file grows to the furthest position written', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.accept(chunk(2000, 1000))
    assert.equal(await sink.settle('paused'), null)

    assert.equal(rig.file.size, SIZE)
    sameBytes(rig.file.content.subarray(0, 2000), new Uint8Array(2000))
    sameBytes(rig.file.content.subarray(2000), bytes(2000, 1000))
    assert.deepEqual(rig.record.written, [closed(2000, 2999)])
    assert.equal(rig.record.mergedSize, 0)
  })

  // TC-073：I7
  it('opens the stream with keepExistingData only when the file already holds committed bytes', async () => {
    // ① 还没有已提交的范围：不带，close() 时截断同名旧文件
    const fresh = await setup()
    const first = fresh.sink()
    await first.open()
    assert.equal(await first.beforeBatch(), true)
    await first.settle('cancelled')
    assert.deepEqual(opens(fresh.file), [[]])

    // ② 提交过一次：带，文件里现有的内容保留
    const rig = await setup({
      written: [[0, 999]],
      target: bytes(0, 1000),
      owned: true,
    })
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)
    assert.equal(await sink.beforeBatch(), true)
    await sink.accept(chunk(1000, 200))
    assert.equal(await sink.settle('paused'), null)

    assert.deepEqual(opens(rig.file), [[{ keepExistingData: true }]])
    // 原有的 1000 字节还在，新写的接在后面
    sameBytes(rig.file.content, bytes(0, 1200))
    assert.deepEqual(rig.record.written, [closed(0, 1199)])
  })

  // TC-074：I8
  it('keeps a single open stream: the next one opens only after the previous one closed', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    let commits = 0
    for (let k = 0; k < 3; k++) {
      assert.equal(await sink.beforeBatch(), true)
      // 此刻只有这一个流开着
      assert.equal(rig.file.openStreams, 1)
      await sink.accept(chunk(k * 1000, 1000))
      const after = await sink.afterBatch()
      assert.equal(after.committed, 1000)
      commits++
      assert.equal(rig.file.openStreams, 0)
    }
    await sink.finalize(notAborted())

    // 一次运行里 createWritable 的次数等于提交次数；日志上每一次打开都在上一次的 close() 之后
    assert.equal(commits, 3)
    assert.equal(opens(rig.file).length, commits)
    assert.deepEqual(
      rig.file
        .log()
        .filter((entry) =>
          ['createWritable', 'close', 'abort'].includes(entry),
        ),
      [
        'createWritable',
        'close',
        'createWritable',
        'close',
        'createWritable',
        'close',
      ],
    )
    assert.equal(rig.file.openStreams, 0)
    sameBytes(rig.file.content, contentOf(SIZE))
  })

  // TC-075：提交间隔与提交的次序
  it('afterBatch() commits nothing under the interval, and once pending reaches it: owned is stored, the stream closes, then the record is stored', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await later(rig, 50)
    await sink.beforeBatch()
    rig.timeline.length = 0

    await sink.accept(chunk(0, 600))
    assert.deepEqual(await sink.afterBatch(), {
      committed: 0,
      progress: false,
      reset: false,
      done: false,
      drain: false,
    })
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(rig.timeline.includes('store:apply'), false)
    // 流还开着，等后面的片
    assert.equal(rig.file.openStreams, 1)

    await sink.accept(chunk(600, 400))
    rig.timeline.length = 0
    assert.deepEqual(await sink.afterBatch(), {
      committed: 1000,
      progress: true,
      reset: false,
      done: false,
      drain: false,
    })
    // owned 落库 → close() → 记录落库，按日志顺序
    assert.deepEqual(rig.timeline, ['store:apply', 'fs:close', 'store:apply'])
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    assert.equal(rig.record.mergedSize, 1000)
    assert.equal(rig.record.updatedAt, 50)
    assert.equal(rig.stored().owned, true)
    assert.equal(rig.stored().updatedAt, 50)
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-075：落库失败
  it('keeps the memory record untouched and the slot closed-awaiting-commit when the commit cannot be stored', async () => {
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000))
    rig.memory.failApplies.add(rig.memory.applies.length + 1)

    const error = await expectDownloadError(sink.afterBatch(), 'ERR_STORAGE')

    assert.match(error.message, /Injected failure/)
    assert.equal(sink.failure, error)
    // 数据已在目标文件里
    sameBytes(rig.file.content, bytes(0, 1000))
    assert.deepEqual(rig.record.written, [])
    assert.equal(rig.record.mergedSize, 0)
    assert.deepEqual(rig.stored().written, [])
    // 已关闭待落库：没有流；settle('paused') 只补落库，不再 close()
    assert.equal(rig.file.openStreams, 0)
    rig.timeline.length = 0
    assert.equal(await sink.settle('paused'), error)
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(
      rig.timeline.filter((entry) => entry === 'store:apply').length,
      1,
    )
  })

  // TC-076
  it('reopens only in beforeBatch(), and only after the previous commit: one createWritable per commit', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    assert.equal(opens(rig.file).length, 0)

    // 三批，每批两片、批末提交一次
    for (let k = 0; k < 3; k++) {
      assert.equal(await sink.beforeBatch(), true)
      await sink.accept(chunk(k * 1000, 600))
      await sink.accept(chunk(k * 1000 + 600, 400))
      // 同一批里的第二片不重开：写的还是刚才那个流
      assert.equal((await sink.afterBatch()).committed, 1000)
    }
    assert.equal((await sink.finalize(notAborted())).outcome, 'done')

    assert.equal(opens(rig.file).length, 3)
    assert.deepEqual(
      rig.file.log().filter((entry) => entry === 'createWritable').length,
      3,
    )
    sameBytes(rig.file.content, contentOf(SIZE))
  })

  // TC-077：I6
  it('stores owned before the first commit closes the stream, and never again', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000))
    rig.timeline.length = 0

    assert.equal((await sink.afterBatch()).committed, 1000)

    assert.deepEqual(rig.timeline, ['store:apply', 'fs:close', 'store:apply'])
    // 第一次落库只写 owned；此时文件还没有被替换（流没关）
    const claiming = rig.memory.applies[1]?.changes.putTask
    assert.equal(claiming?.owned, true)
    assert.deepEqual(claiming?.written, [])
    assert.equal(rig.stored().owned, true)

    // 第二次提交不再有 owned 那次落库
    await sink.beforeBatch()
    await sink.accept(chunk(1000, 1000))
    rig.timeline.length = 0
    assert.equal((await sink.afterBatch()).committed, 1000)
    assert.deepEqual(rig.timeline, ['fs:close', 'store:apply'])
    assert.equal(rig.stored().owned, true)
    await sink.finalize(notAborted())
  })

  // TC-078
  it('settle(): paused and error commit what is pending, cancelled only aborts the stream and waits for it', async () => {
    for (const kind of /** @type {('paused' | 'error')[]} */ ([
      'paused',
      'error',
    ])) {
      const rig = await setup({ owned: true })
      const sink = rig.sink()
      await sink.open()
      await sink.beforeBatch()
      await sink.accept(chunk(0, 500))
      assert.equal(await sink.settle(kind), null)
      assert.deepEqual(rig.record.written, [closed(0, 499)])
      assert.deepEqual(rig.stored().written, [closed(0, 499)])
      sameBytes(rig.file.content, bytes(0, 500))
      assert.equal(rig.file.openStreams, 0)
    }
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 500))
    rig.timeline.length = 0
    assert.equal(await sink.settle('cancelled'), null)
    assert.deepEqual(rig.record.written, [])
    assert.deepEqual(rig.stored().written, [])
    // 中止：磁盘上的文件没变，也没有落库
    assert.equal(rig.file.size, 0)
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(rig.timeline.includes('store:apply'), false)
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-079
  it("settle('cancelled') does not return before the abort of the open stream has ended", async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 500))
    const hold = rig.file.hold('abort')

    let returned = false
    const settling = sink.settle('cancelled').then(() => {
      returned = true
    })
    await hold.entered
    await microtasks()
    assert.equal(returned, false)
    hold.release()
    await settling
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-080
  it("settle('paused') with an open stream that wrote nothing only aborts it: no close(), owned unchanged, the file untouched", async () => {
    const old = new TextEncoder().encode('the file the user picked before')
    const rig = await setup({ target: old })
    const sink = rig.sink()
    await sink.open()
    assert.equal(await sink.beforeBatch(), true)
    // 一片都没写入就暂停
    assert.equal(await sink.settle('paused'), null)

    const log = rig.file.log()
    assert.equal(log.includes('close'), false)
    assert.equal(log.includes('abort'), true)
    assert.equal(rig.record.owned, false)
    assert.equal(rig.stored().owned, false)
    assert.deepEqual(rig.record.written, [])
    sameBytes(rig.file.content, old)
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-081
  it('retries only the store write of a slot whose stream closed but could not be committed', async () => {
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000))
    rig.memory.failApplies.add(rig.memory.applies.length + 1)
    const error = await expectDownloadError(sink.afterBatch(), 'ERR_STORAGE')

    // 再一次提交：只落库，不再 createWritable() / close()
    rig.timeline.length = 0
    assert.equal(await sink.settle('paused'), error)
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    assert.equal(rig.record.mergedSize, 1000)
    assert.deepEqual(rig.stored().written, [closed(0, 999)])
    assert.equal(rig.timeline.includes('fs:close'), false)
    assert.equal(rig.timeline.includes('fs:createWritable'), false)
    assert.equal(
      rig.timeline.filter((entry) => entry === 'store:apply').length,
      1,
    )
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-082
  it("open() drops the committed ranges beyond the file's current size, or all of them when the file is gone; no stream is opened", async () => {
    // ① 文件被截短到 1500 字节：[2000,2999] 不在了
    const truncated = await setup({
      written: [
        [0, 999],
        [2000, 2999],
      ],
      mergedSize: 1000,
      target: 1500,
    })
    await later(truncated, 30)
    assert.equal(await truncated.sink().open(), 1)
    assert.deepEqual(truncated.record.written, [closed(0, 999)])
    // received 是丢掉之后的 written
    assert.deepEqual(truncated.record.received, truncated.record.written)
    assert.deepEqual(truncated.stored().written, [closed(0, 999)])
    assert.equal(truncated.record.mergedSize, 1000)
    assert.equal(truncated.record.updatedAt, 30)
    assert.equal(truncated.stored().updatedAt, 30)
    // open() 之后还没有流
    assert.equal(opens(truncated.file).length, 0)

    // ② 文件被删：全部丢光
    const gone = await setup({
      written: [
        [0, 999],
        [2000, 2999],
      ],
      mergedSize: 1000,
      exists: false,
    })
    assert.equal(await gone.sink().open(), 2)
    assert.deepEqual(gone.record.written, [])
    assert.equal(gone.record.mergedSize, 0)
    assert.deepEqual(gone.record.received, [])
    assert.deepEqual(gone.stored().written, [])
    assert.equal(opens(gone.file).length, 0)

    // 没有丢：返回 0，不落库
    const intact = await setup({ written: [[0, 999]], target: 1000 })
    const applies = intact.memory.applies.length
    assert.equal(await intact.sink().open(), 0)
    assert.equal(intact.memory.applies.length, applies)
  })

  // TC-083：open() 对 getFile 的 NotAllowedError
  it('fails with ERR_PERMISSION_DENIED when the size of the file cannot be read, leaving received unset and the record untouched', async () => {
    const rig = await setup({
      written: [[0, 999]],
      target: bytes(0, 1000),
    })
    rig.file.fail.getFile = new DOMException('denied', 'NotAllowedError')
    const sink = rig.sink()
    const before = rig.stored()

    const error = await expectDownloadError(
      sink.open(),
      'ERR_PERMISSION_DENIED',
    )

    assert.match(error.message, /\(getFile\(\): NotAllowedError: denied\)/)
    assert.equal(sink.failure, error)
    // 还没有流；received 没设上；库里的记录与调用前相同；文件内容不变
    assert.equal(rig.record.received, undefined)
    assert.deepEqual(rig.stored(), before)
    sameBytes(rig.file.content, bytes(0, 1000))
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-084
  it('fails with ERR_WRITE_FAILED when the file does not have the expected size at the end', async () => {
    const rig = await setup({ fileSize: 2000, owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000, 2000))
    assert.equal((await sink.afterBatch()).committed, 1000)
    await sink.accept(chunk(1000, 1000, 2000))
    // 装上之后第二次读文件是收尾校验（第一次是 finalize() 开头的校验）：报出一个错误的大小
    const read = rig.file.handle.getFile.bind(rig.file.handle)
    let reads = 0
    rig.file.handle.getFile = async () => {
      const got = await read()
      reads += 1
      return reads === 2 ? new File([got.slice(0, 10)], 'movie.bin') : got
    }

    const error = await expectDownloadError(
      sink.finalize(notAborted()),
      'ERR_WRITE_FAILED',
    )

    assert.equal(sink.failure, error)
    // 提交本身做成了：已提交的范围在
    assert.deepEqual(rig.record.written, [closed(0, 1999)])
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-085
  it('creates an empty file for a 0-byte download: owned is stored first, then createWritable() and close()', async () => {
    // 文件还不存在
    const fresh = await setup({ fileSize: 0, exists: false })
    const sink = fresh.sink()
    assert.equal(await sink.open(), 0)
    fresh.timeline.length = 0

    assert.deepEqual(await sink.finalize(notAborted()), {
      committed: 0,
      progress: false,
      outcome: 'done',
    })
    // owned 落库 → 创建；随后的两次读大小（校验、收尾校验）都在文件建出来之后
    assert.deepEqual(
      fresh.timeline.filter((entry) => entry !== 'fs:getFile'),
      ['store:apply', 'fs:createWritable', 'fs:close'],
    )
    assert.ok(
      fresh.timeline.indexOf('fs:close') < fresh.timeline.indexOf('fs:getFile'),
    )
    assert.equal(
      fresh.timeline.filter((entry) => entry === 'fs:getFile').length,
      2,
    )
    assert.equal(fresh.stored().owned, true)
    assert.equal(fresh.file.exists, true)
    assert.equal(fresh.file.size, 0)

    // 使用方给的句柄里有旧内容：被替换成空文件（与提交同一个规则）
    const old = await setup({
      fileSize: 0,
      target: new TextEncoder().encode('old content'),
    })
    const next = old.sink()
    await next.open()
    assert.equal((await next.finalize(notAborted())).outcome, 'done')
    assert.equal(old.stored().owned, true)
    assert.equal(old.file.size, 0)
  })

  // TC-085：创建失败同样清场
  it('cleans up when the empty file cannot be created', async () => {
    const rig = await setup({ fileSize: 0, exists: false })
    const sink = rig.sink()
    await sink.open()
    rig.file.fail.createWritable = new Error('cannot create')

    const error = await expectDownloadError(
      sink.finalize(notAborted()),
      'ERR_WRITE_FAILED',
    )

    assert.match(error.message, /\(createWritable\(\): Error: cannot create\)/)
    assert.equal(sink.failure, error)
    // owned 已经落库置真（它先于创建）；没有流留着
    assert.equal(rig.stored().owned, true)
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-086
  it('ends a failed reopen with the mapped error and leaves the committed ranges untouched', async () => {
    // ① 上一次运行留下的流挡住了它
    const busy = await setup({ owned: true })
    const first = busy.sink()
    await first.open()
    await first.beforeBatch()
    await first.accept(chunk(0, 1000))
    assert.equal((await first.afterBatch()).committed, 1000)
    busy.file.fail.createWritable = new DOMException(
      'busy',
      'NoModificationAllowedError',
    )
    const error = await expectDownloadError(
      first.beforeBatch(),
      'ERR_WRITE_FAILED',
    )
    assert.match(
      error.message,
      /createWritable\(\): NoModificationAllowedError: busy/,
    )
    assert.equal(first.failure, error)
    assert.deepEqual(busy.record.written, [closed(0, 999)])
    assert.deepEqual(busy.stored().written, [closed(0, 999)])
    assert.equal(busy.file.openStreams, 0)

    // ② 权限失效
    const denied = await setup({ owned: true })
    const second = denied.sink()
    await second.open()
    denied.file.fail.createWritable = new DOMException(
      'denied',
      'NotAllowedError',
    )
    const refused = await expectDownloadError(
      second.beforeBatch(),
      'ERR_PERMISSION_DENIED',
    )
    assert.match(refused.message, /createWritable\(\): NotAllowedError: denied/)
    assert.equal(denied.file.openStreams, 0)
  })

  // TC-087
  it('beforeBatch() returns true when it reopened the stream, and false while the stream is open', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()

    assert.equal(await sink.beforeBatch(), true)
    assert.equal(opens(rig.file).length, 1)
    assert.equal(await sink.beforeBatch(), false)
    assert.equal(await sink.beforeBatch(), false)
    assert.equal(opens(rig.file).length, 1)
    await sink.settle('cancelled')
  })

  // TC-088
  it('reset() aborts the open stream, drops every segment and stores the new size; the stream afterwards opens without keepExistingData', async () => {
    const rig = await setup({
      written: [[0, 999]],
      target: bytes(0, 1000),
      owned: true,
    })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(1000, 500))
    assert.deepEqual(rig.record.received, [closed(0, 1499)])
    await later(rig, 20)

    await sink.reset(4000)

    // 流中止并等到结束，没有 close
    const log = rig.file.log()
    assert.equal(log.includes('abort'), true)
    assert.equal(log.includes('close'), false)
    assert.equal(rig.file.openStreams, 0)
    // pending 清空、received 清空；落库 written 为空、大小是新的
    assert.deepEqual(rig.record.received, [])
    assert.deepEqual(rig.record.written, [])
    assert.equal(rig.record.mergedSize, 0)
    assert.equal(rig.record.fileSize, 4000)
    assert.deepEqual(
      {
        written: rig.stored().written,
        mergedSize: rig.stored().mergedSize,
        fileSize: rig.stored().fileSize,
        updatedAt: rig.stored().updatedAt,
      },
      { written: [], mergedSize: 0, fileSize: 4000, updatedAt: 20 },
    )
    // 不记 failure
    assert.equal(sink.failure, null)
    // 之后的流不带 keepExistingData
    assert.equal(await sink.beforeBatch(), true)
    assert.deepEqual(opens(rig.file), [[{ keepExistingData: true }], []])
    await sink.settle('cancelled')

    // 落库失败：抛 ERR_STORAGE，内存里保持原值，received 恢复成 [...written]；不记 failure
    const worse = await setup({
      written: [[0, 999]],
      target: bytes(0, 1000),
      owned: true,
    })
    const next = worse.sink()
    await next.open()
    await next.beforeBatch()
    await next.accept(chunk(1000, 500))
    worse.memory.failApplies.add(worse.memory.applies.length + 1)
    await expectDownloadError(next.reset(4000), 'ERR_STORAGE')
    assert.deepEqual(worse.record.written, [closed(0, 999)])
    assert.equal(worse.record.mergedSize, 1000)
    assert.deepEqual(worse.record.received, [closed(0, 999)])
    assert.equal(next.failure, null)
    assert.equal(worse.file.openStreams, 0)
  })

  // TC-089：写入失败之后（洞在已提交高水位之下，按比例缩小：1250 MiB → 500 字节，2500 MiB → 2500 字节）
  it('after a failed write the whole pending leaves received, later pieces are refused, and the lost piece is requested again on resume', async () => {
    const committed = [closed(0, 499), closed(1000, 2499)]
    // 磁盘上：两段已提交的在，洞 [500,999] 里是 0
    const disk = contentOf(2500).slice()
    disk.fill(0, 500, 1000)
    const rig = await setup({
      fileSize: 2500,
      written: [
        [0, 499],
        [1000, 2499],
      ],
      mergedSize: 500,
      target: disk,
      owned: true,
    })
    const sink = rig.sink()
    assert.equal(await sink.open(), 0)
    assert.equal(await sink.beforeBatch(), true)
    // 洞里的那一片最后才到，写进了流
    await sink.accept(chunk(500, 100))
    assert.deepEqual(rig.record.received, [closed(0, 599), closed(1000, 2499)])
    // 同批靠后的一次 write() 失败
    rig.file.fail.write = new Error('disk full')
    const error = await expectDownloadError(
      sink.accept(chunk(600, 100)),
      'ERR_WRITE_FAILED',
    )

    // ① 流被中止并等到了结束；整个 pending（含那一片）从 received 里去掉
    assert.deepEqual(rig.file.log().slice(-2), ['write', 'abort'])
    assert.equal(rig.file.openStreams, 0)
    assert.deepEqual(rig.record.received, committed)
    assert.equal(sink.failure, error)

    // ② 之后的 accept() 以同一个错误拒绝，不重开流；其余钩子一进来也以它拒绝，不碰文件
    const opened = opens(rig.file).length
    const calls = rig.file.calls.length
    for (const later of /** @type {(() => Promise<unknown>)[]} */ ([
      () => sink.accept(chunk(700, 100)),
      () => sink.beforeBatch(),
      () => sink.afterBatch(),
      () => sink.finalize(notAborted()),
    ])) {
      assert.equal(
        await expectDownloadError(later(), 'ERR_WRITE_FAILED'),
        error,
      )
    }
    assert.equal(opens(rig.file).length, opened)
    assert.equal(rig.file.calls.length, calls)
    assert.deepEqual(rig.record.received, committed)

    // ③ 落库的 written 不含那一片：savedSize 不含它
    assert.equal(await sink.settle('paused'), error)
    assert.deepEqual(rig.stored().written, committed)
    assert.equal(coveredSize(rig.record.written ?? []), 2000)

    // ④ 续传（磁盘不再满）：那一片被重新接收，直到写完，内容逐字节正确；没有打开的流
    delete rig.file.fail.write
    const next = rig.resumed()
    assert.equal(await next.open(), 0)
    for (const [start, length] of [
      [500, 100],
      [600, 200],
      [800, 200],
    ]) {
      await next.accept(chunk(start, length, 2500))
    }
    assert.equal((await next.finalize(notAborted())).outcome, 'done')
    sameBytes(rig.file.content, contentOf(2500))
    assert.equal(rig.file.openStreams, 0)
  })

  // TC-090
  it('ends with ERR_STORAGE and nothing left open when the owned store write of a commit fails; the file can be opened again right after', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000))
    // owned 那次落库失败
    rig.memory.failApplies.add(rig.memory.applies.length + 1)

    const error = await expectDownloadError(sink.afterBatch(), 'ERR_STORAGE')

    assert.equal(sink.failure, error)
    // 流被中止并等到结束、段作废
    const log = rig.file.log()
    assert.equal(log.includes('abort'), true)
    assert.equal(log.includes('close'), false)
    assert.equal(rig.file.openStreams, 0)
    assert.deepEqual(rig.record.received, [])
    assert.deepEqual(rig.record.written, [])
    assert.equal(rig.record.owned, false)
    assert.deepEqual(rig.stored().written, [])
    assert.equal(rig.file.size, 0)

    // 紧接着在同一份假文件系统上重开：没有流挡着（I8）
    const next = rig.resumed()
    assert.equal(await next.beforeBatch(), true)
    assert.equal(rig.file.openStreams, 1)
    assert.equal(await next.settle('cancelled'), null)
  })

  // TC-091
  it("cleans up and ends with the error when settle('paused') cannot make its own commit", async () => {
    // ① close() 失败
    const closing = await setup({ owned: true })
    const first = closing.sink()
    await first.open()
    await first.beforeBatch()
    await first.accept(chunk(0, 500))
    closing.file.fail.close = new Error('close failed')

    const failed = await first.settle('paused')

    assert.equal(failed?.code, 'ERR_WRITE_FAILED')
    assert.equal(first.failure, failed)
    assert.equal(closing.file.openStreams, 0)
    assert.deepEqual(closing.record.written, [])
    assert.deepEqual(closing.stored().written, [])
    assert.equal(closing.file.log().includes('abort'), true)

    // ② close() 成功而落库失败：段停在已关闭待落库，下一次补落库能补上
    const storing = await setup({ owned: true })
    const second = storing.sink()
    await second.open()
    await second.beforeBatch()
    await second.accept(chunk(0, 500))
    storing.memory.failApplies.add(storing.memory.applies.length + 1)

    const unstored = await second.settle('paused')

    assert.equal(unstored?.code, 'ERR_STORAGE')
    assert.equal(storing.file.openStreams, 0)
    assert.deepEqual(storing.record.written, [])
    assert.equal(await second.settle('paused'), unstored)
    assert.deepEqual(storing.record.written, [closed(0, 499)])
    assert.equal(
      storing.file.log().filter((entry) => entry === 'close').length,
      1,
    )
  })

  // TC-092
  it('does not touch updatedAt while it only receives pieces', async () => {
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await later(rig, 40)

    await sink.accept(chunk(0, 500))
    assert.equal(rig.record.updatedAt, 1)
    await sink.accept(chunk(500, 400))
    assert.equal(rig.record.updatedAt, 1)
    await sink.accept(chunk(900, 100))
    assert.equal(rig.record.updatedAt, 1)
    // 批末提交了一次
    assert.equal((await sink.afterBatch()).committed, 1000)
    assert.equal(rig.record.updatedAt, 40)
    assert.equal(rig.stored().updatedAt, 40)
    await sink.finalize(notAborted())
  })

  // TC-093
  it('maps a file system error of every step to an error code, naming the step', async () => {
    // open() 里读不到文件
    const reading = await setup()
    reading.file.fail.getFile = new DOMException('x', 'SecurityError')
    const read = await expectDownloadError(
      reading.sink().open(),
      'ERR_PERMISSION_DENIED',
    )
    assert.match(read.message, /\(getFile\(\): SecurityError: x\)$/)

    // 重开失败
    const opening = await setup()
    const opener = opening.sink()
    await opener.open()
    opening.file.fail.createWritable = new Error('cannot open')
    const opened = await expectDownloadError(
      opener.beforeBatch(),
      'ERR_WRITE_FAILED',
    )
    assert.match(opened.message, /\(createWritable\(\): Error: cannot open\)$/)

    // 写入失败
    const writing = await setup()
    const writer = writing.sink()
    await writer.open()
    await writer.beforeBatch()
    writing.file.fail.write = new DOMException('full', 'QuotaExceededError')
    const written = await expectDownloadError(
      writer.accept(chunk(0, 100)),
      'ERR_WRITE_FAILED',
    )
    assert.match(written.message, /\(write\(\): QuotaExceededError: full\)$/)
    await writer.settle('paused')

    // 提交时 close() 失败
    const closing = await setup({ owned: true })
    const closer = closing.sink()
    await closer.open()
    await closer.beforeBatch()
    await closer.accept(chunk(0, 500))
    closing.file.fail.close = new DOMException('e', 'NotAllowedError')
    // settle() 不 reject：它把错误作为返回值交回
    const closedError = await closer.settle('paused')
    assert.equal(closedError?.code, 'ERR_PERMISSION_DENIED')
    assert.match(
      String(closedError?.message),
      /\(close\(\): NotAllowedError: e\)$/,
    )
    assert.equal(closing.file.log().includes('abort'), true)
    assert.equal(closing.file.openStreams, 0)
  })

  // 提交的时机：全部到齐
  it("finalize() commits what is pending, ends 'done', and does not look at the signal", async () => {
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 2000))
    await sink.accept(chunk(2000, 1000))
    const controller = new AbortController()
    controller.abort(new Error('stop'))

    const result = await sink.finalize(controller.signal)

    assert.deepEqual(result, {
      committed: 3000,
      progress: true,
      outcome: 'done',
    })
    assert.deepEqual(rig.record.written, [closed(0, 2999)])
    assert.equal(rig.record.mergedSize, SIZE)
    sameBytes(rig.file.content, contentOf(SIZE))
    assert.equal(rig.file.openStreams, 0)
  })

  it("hands back the ranges that vanished after the last commit ('refill') and syncs received", async () => {
    const rig = await setup({ owned: true })
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()
    await sink.accept(chunk(0, 1000))
    assert.equal((await sink.afterBatch()).committed, 1000)
    await sink.accept(chunk(2000, 1000))
    assert.equal((await sink.afterBatch()).committed, 1000)
    assert.deepEqual(rig.record.written, [closed(0, 999), closed(2000, 2999)])
    // 两次提交之后目标文件被截短到 1500 字节：靠后那一段已经不在了
    rig.file.content = rig.file.content.subarray(0, 1500)

    const result = await sink.finalize(notAborted())

    assert.equal(result.outcome, 'refill')
    assert.equal(result.committed, 0)
    assert.deepEqual(rig.record.written, [closed(0, 999)])
    // received 同步改掉：'refill' 之后丢掉的范围才会被重新请求
    assert.deepEqual(rig.record.received, [closed(0, 999)])
    assert.deepEqual(rig.stored().written, [closed(0, 999)])
    assert.equal(rig.record.mergedSize, 1000)

    // 相接的两段整理成了一段：截短落在它的中间时整段丢掉，没有半丢
    const joined = await setup({ owned: true })
    const other = joined.sink()
    await other.open()
    await other.beforeBatch()
    await other.accept(chunk(0, 1000))
    await other.afterBatch()
    await other.accept(chunk(1000, 1000))
    await other.afterBatch()
    assert.deepEqual(joined.record.written, [closed(0, 1999)])
    joined.file.content = joined.file.content.subarray(0, 1500)
    assert.equal((await other.finalize(notAborted())).outcome, 'refill')
    assert.deepEqual(joined.record.written, [])
    assert.deepEqual(joined.record.received, [])
  })

  it('finalize() with nothing written only aborts the open stream and hands the whole file back', async () => {
    const rig = await setup()
    const sink = rig.sink()
    await sink.open()
    await sink.beforeBatch()

    const result = await sink.finalize(notAborted())

    assert.deepEqual(result, {
      committed: 0,
      progress: false,
      outcome: 'refill',
    })
    const log = rig.file.log()
    assert.equal(log.includes('close'), false)
    assert.equal(log.includes('abort'), true)
    assert.equal(rig.file.openStreams, 0)
    assert.equal(rig.stored().owned, false)
  })

  // 两个流之间：提交之后、下一批之前，drive() 靠 beforeBatch() 的返回值刷新 lastProgressAt
  it('keeps committing across several intervals within one run, each commit followed by a reopen', async () => {
    const rig = await setup({ commitIntervalBytes: 1000 })
    const sink = rig.sink()
    await sink.open()
    /** 每一批之前 `beforeBatch()` 的返回值 */
    const reopened = []
    for (let k = 0; k < 3; k++) {
      reopened.push(await sink.beforeBatch())
      await sink.accept(chunk(k * 1000, 1000))
      assert.equal((await sink.afterBatch()).committed, 1000)
    }
    assert.deepEqual(reopened, [true, true, true])
    assert.equal((await sink.finalize(notAborted())).outcome, 'done')
    assert.equal(opens(rig.file).length, 3)
    sameBytes(rig.file.content, contentOf(SIZE))
  })
})
