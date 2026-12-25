import 'fake-indexeddb/auto'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CONSTANTS } from '../src/defaults.js'
import { createStore, openDatabase } from '../src/worker/storage.js'
import { expectDownloadError } from './helpers/expect.js'

/** @typedef {import('../src/errors.js').DownloadError} DownloadError */
/** @typedef {import('../src/types.js').Store} Store */
/** @typedef {import('../src/types.js').TaskRecord} TaskRecord */
/** @typedef {import('../src/types.js').ChunkRecord & { id: string }} StoredChunk */

/**
 * 删掉一个库。还有连接没断开时删除会被挡住，所以 `blocked` 也按失败处理，免得用例挂住。
 *
 * @param {string} [name]
 * @returns {Promise<void>}
 */
function deleteDatabase(name = CONSTANTS.DB_NAME) {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    request.onblocked = () =>
      reject(
        new Error(
          `deleting the database "${name}" was blocked by an open connection`,
        ),
      )
  })
}

/**
 * 开一个全新的库造出 store，跑完 `body` 后断开并删掉这个库，用例之间互不影响。
 *
 * @template T
 * @param {(store: Store, db: IDBDatabase) => Promise<T>} body
 * @returns {Promise<T>}
 */
async function withStore(body) {
  const db = await openDatabase()
  try {
    return await body(createStore(db), db)
  } finally {
    db.close()
    await deleteDatabase()
  }
}

/**
 * 开一个没有任何 store 的库，模拟被别处动过、或别的程序留下的同名库。
 *
 * @param {string} name
 * @returns {Promise<IDBDatabase>}
 */
function openBareDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(name, 1)
    request.onupgradeneeded = () => {}
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/**
 * 一个 `IDBDatabase` 形状的假对象，用来注入 `fake-indexeddb` 造不出来的失败：
 * 请求发出之后才出错（`requestError`）、所有请求都成功之后事务仍然中止（`ending: 'abort'`）。
 *
 * 真实的 IndexedDB 里，请求的 `error` 事件会带着那个请求冒泡到事务；没有被 `preventDefault()` 时
 * 事务随即中止。这里照做，所以靠 `tx.error` 取错误是取不到的，得从发事件的请求上取。
 * `transactions` 记下每次开事务的范围与模式，`calls` 记下每个请求。
 *
 * @param {{ requestError?: DOMException, ending?: 'complete' | 'abort', transactionError?: DOMException }} [script]
 */
function fakeDatabase(script = {}) {
  const { requestError, ending = 'complete', transactionError } = script
  /** @type {{ scope: unknown, mode: unknown }[]} */
  const transactions = []
  /** @type {{ store: string, method: string, args: unknown[] }[]} */
  const calls = []
  /** @type {any} */
  const db = {
    transaction(/** @type {any} */ scope, /** @type {any} */ mode) {
      transactions.push({ scope, mode })
      /** @type {any} */
      const tx = { error: null, oncomplete: null, onabort: null, onerror: null }
      /** @type {any[]} */
      const requests = []
      tx.objectStore = (/** @type {string} */ name) => {
        /** @type {Record<string, (...args: any[]) => any>} */
        const store = {}
        for (const method of ['get', 'getAll', 'put', 'delete']) {
          store[method] = (/** @type {any[]} */ ...args) => {
            calls.push({ store: name, method, args })
            /** @type {any} */
            const request = {
              onsuccess: null,
              onerror: null,
              error: null,
              result: method === 'getAll' ? [] : undefined,
            }
            requests.push(request)
            return request
          }
        }
        return store
      }
      // 等调用方把请求都发完（它是同步发的），再逐个给出结局
      setImmediate(() => {
        let aborted = false
        for (const request of requests) {
          if (requestError && !aborted) {
            /** @type {any} */
            const event = { defaultPrevented: false, target: request }
            event.preventDefault = () => {
              event.defaultPrevented = true
            }
            request.error = requestError
            request.onerror?.(event)
            // 事件继续冒泡到事务
            tx.onerror?.(event)
            if (!event.defaultPrevented) aborted = true
          } else {
            request.onsuccess?.()
          }
        }
        if (aborted || ending === 'abort') {
          tx.error = aborted ? requestError : transactionError
          tx.onabort?.()
        } else {
          tx.oncomplete?.()
        }
      })
      return tx
    },
  }
  return { db, transactions, calls }
}

/** 一段确定性的内容：第 i 个字节是 `(start + i) mod 251`，相邻分片的内容因此不会混 */
function bytesOf(/** @type {number} */ start, /** @type {number} */ end) {
  const bytes = new Uint8Array(end - start + 1)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (start + i) % 251
  return bytes
}

/** 把 Blob 读成字节，方便比较 */
async function bytesIn(/** @type {Blob} */ blob) {
  return new Uint8Array(await blob.arrayBuffer())
}

/** 纯数据的「文件句柄」。真句柄也能结构化克隆，测试里用纯数据对象代替 */
const handleOf = (/** @type {string} */ id) => ({
  kind: 'file',
  name: `${id}.bin`,
})

/**
 * @param {string} id
 * @param {Partial<TaskRecord>} [overrides]
 * @returns {TaskRecord}
 */
function task(id, overrides = {}) {
  return {
    version: 1,
    id,
    fileName: `${id}.bin`,
    fileSize: 1000,
    chunkSize: 100,
    fileHandle: /** @type {any} */ (handleOf(id)),
    owned: true,
    mergedSize: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

/**
 * @param {string} id
 * @param {number} start
 * @param {number} end
 * @param {Partial<StoredChunk>} [overrides]
 * @returns {StoredChunk}
 */
function chunk(id, start, end, overrides = {}) {
  return {
    id,
    start,
    end,
    blob: new Blob([bytesOf(start, end)]),
    updatedAt: 1000 + start,
    ...overrides,
  }
}

/** 一个无法结构化克隆的值：函数不能克隆，需要时直接把这个函数本身放进记录 */
const uncloneable = () => 'never called'

/** 任务记录落库的全部字段，按 `Object.keys().sort()` 的顺序 */
const RECORD_FIELDS = [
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
]

/** 分片记录落库的全部字段，按 `Object.keys().sort()` 的顺序 */
const CHUNK_FIELDS = ['blob', 'end', 'id', 'start', 'updatedAt']

/** 把一个错误（应当是 `DownloadError`）的 `cause` 当作原始错误取出来 */
const causeOf = (/** @type {unknown} */ error) =>
  /** @type {Error} */ (/** @type {DownloadError} */ (error).cause)

/** 四个方法各调一次，用来逐个断言失败 */
function callsOn(/** @type {Store} */ store) {
  /** @type {(() => Promise<unknown>)[]} */
  const calls = [
    () => store.getTask('A'),
    () => store.listTasks(),
    () => store.getChunks('A'),
    () => store.apply({ putTask: task('A'), putChunks: [chunk('A', 0, 99)] }),
  ]
  return calls
}

describe('openDatabase', () => {
  // TC-066
  it('creates the database at version 1 with two object stores and their key paths', async () => {
    await withStore(async (store, db) => {
      assert.equal(db.name, 'any-dl')
      assert.equal(db.version, 1)
      assert.deepEqual(await globalThis.indexedDB.databases(), [
        { name: CONSTANTS.DB_NAME, version: CONSTANTS.DB_VERSION },
      ])
      assert.deepEqual([...db.objectStoreNames].sort(), ['chunks', 'tasks'])

      const tx = db.transaction(['tasks', 'chunks'], 'readonly')
      const tasks = tx.objectStore('tasks')
      const chunks = tx.objectStore('chunks')
      assert.equal(tasks.keyPath, 'id')
      assert.deepEqual(chunks.keyPath, ['id', 'start'])
      assert.equal(tasks.autoIncrement, false)
      assert.equal(chunks.autoIncrement, false)
      // 按任务删除分片走主键范围，不需要索引
      assert.deepEqual([...tasks.indexNames], [])
      assert.deepEqual([...chunks.indexNames], [])
      // 顺手用一下这个事务再等它结束，不留悬空的事务
      tasks.getAll()
      chunks.getAll()
      await new Promise((resolve) => {
        tx.oncomplete = resolve
      })

      assert.deepEqual(await store.listTasks(), [])
    })
  })

  it('opens the database again without touching what it holds', async () => {
    const first = await openDatabase()
    await createStore(first).apply({
      putTask: task('A'),
      putChunks: [chunk('A', 0, 99)],
    })
    first.close()

    const second = await openDatabase()
    try {
      assert.equal(second.version, 1)
      assert.deepEqual([...second.objectStoreNames].sort(), ['chunks', 'tasks'])
      const store = createStore(second)
      assert.deepEqual(await store.listTasks(), [task('A')])
      assert.deepEqual(
        (await store.getChunks('A')).map((record) => record.start),
        [0],
      )
    } finally {
      second.close()
      await deleteDatabase()
    }
  })

  // TC-029
  it('does not read the tasks left in a database under the old name, and leaves that database alone', async () => {
    // 旧库名拼出来而不写全：改名提交之后仓库里不该再有写全的旧名字（同 tests/readme.test.js），
    // 而这条用例非它不可——上一版留下的记录就在这个名字的库里。新旧两版各用各的库，旧库不迁移也不删
    const oldName = ['large', 'file', 'download', 'in', 'web'].join('-')
    assert.notEqual(oldName, CONSTANTS.DB_NAME)

    // 上一版打开的是同一个函数、另一个库名：把 `open()` 引到旧库名上，建出来的库与当年一模一样
    const oldFactory = /** @type {any} */ ({
      open: (/** @type {string} */ _name, /** @type {number} */ version) =>
        globalThis.indexedDB.open(oldName, version),
    })
    const old = await openDatabase(oldFactory)
    try {
      await createStore(old).apply({
        putTask: task('legacy'),
        putChunks: [chunk('legacy', 0, 99)],
      })

      // 新代码照常打开自己的库：旧库里的任务读不到
      const db = await openDatabase()
      try {
        const store = createStore(db)
        assert.equal(db.name, CONSTANTS.DB_NAME)
        assert.deepEqual(await store.listTasks(), [])
        assert.equal(await store.getTask('legacy'), undefined)
      } finally {
        db.close()
      }

      // 旧库没有被删，也没有被动过：还在，名字没变，记录与分片都还在
      const names = (await globalThis.indexedDB.databases()).map(
        ({ name }) => name,
      )
      assert.deepEqual(names.sort(), [oldName, CONSTANTS.DB_NAME].sort())
      assert.equal(old.name, oldName)
      const untouched = createStore(old)
      assert.deepEqual(await untouched.getTask('legacy'), task('legacy'))
      assert.equal((await untouched.getChunks('legacy')).length, 1)
    } finally {
      old.close()
      await deleteDatabase(oldName)
      await deleteDatabase()
    }
  })

  it('rejects with ERR_STORAGE when IndexedDB is missing, throws, or fails the request', async () => {
    const missing = await expectDownloadError(
      openDatabase(/** @type {any} */ (null)),
      'ERR_STORAGE',
    )
    assert.match(missing.message, /not available/)

    const denied = new DOMException(
      'access to the Indexed Database API is denied in this context',
      'SecurityError',
    )
    const refused = await expectDownloadError(
      openDatabase(
        /** @type {any} */ ({
          open() {
            throw denied
          },
        }),
      ),
      'ERR_STORAGE',
    )
    assert.equal(refused.cause, denied)
    assert.match(refused.message, /SecurityError/)

    const stale = new DOMException(
      'The requested version is less than the existing version',
      'VersionError',
    )
    /** @type {any} */
    const request = {
      onupgradeneeded: null,
      onsuccess: null,
      onerror: null,
      error: stale,
    }
    const failed = await expectDownloadError(
      openDatabase(
        /** @type {any} */ ({
          open: () => {
            setImmediate(() => request.onerror?.())
            return request
          },
        }),
      ),
      'ERR_STORAGE',
    )
    assert.equal(causeOf(failed), stale)
  })
})

describe('createStore · reading', () => {
  // TC-067
  it('gives Blobs and plain handle objects back exactly as they were stored', async () => {
    await withStore(async (store) => {
      const record = task('A', { fileSize: null })
      const chunks = [chunk('A', 0, 99), chunk('A', 100, 149)]
      // 运行期的 `chunks` 挂在记录上，不该落库
      await store.apply({
        putTask: { ...record, chunks: [] },
        putChunks: chunks,
      })

      const stored = await store.getTask('A')
      assert.ok(stored)
      assert.deepEqual(stored, record)
      assert.equal('chunks' in stored, false)
      assert.deepEqual(stored.fileHandle, handleOf('A'))

      const back = await store.getChunks('A')
      assert.equal(back.length, 2)
      for (const [i, expected] of chunks.entries()) {
        const actual = back[i]
        assert.ok(actual.blob instanceof Blob)
        assert.equal(actual.blob.size, expected.blob.size)
        assert.deepEqual(
          await bytesIn(actual.blob),
          bytesOf(expected.start, expected.end),
        )
        assert.deepEqual(
          { start: actual.start, end: actual.end, updatedAt: actual.updatedAt },
          {
            start: expected.start,
            end: expected.end,
            updatedAt: expected.updatedAt,
          },
        )
      }
    })
  })

  it('returns undefined for an unknown task and no chunks for a task without any', async () => {
    await withStore(async (store) => {
      assert.equal(await store.getTask('nobody'), undefined)
      assert.deepEqual(await store.getChunks('nobody'), [])

      await store.apply({ putTask: task('A') })
      assert.equal(await store.getTask('nobody'), undefined)
      assert.deepEqual(await store.getChunks('A'), [])
      assert.deepEqual(await store.listTasks(), [task('A')])
    })
  })

  // TC-068
  it('lists tasks by createdAt, breaking ties by id', async () => {
    await withStore(async (store) => {
      assert.deepEqual(await store.listTasks(), [])
      // 乱序写入：创建时间有先有后，其中两个相同，而 id 靠后的那个先写
      const late = task('late', { createdAt: 3000 })
      const b = task('b', { createdAt: 2000 })
      const early = task('early', { createdAt: 1000 })
      const a = task('a', { createdAt: 2000 })
      await store.apply({ putTask: late })
      await store.apply({ putTask: b })
      await store.apply({ putTask: early })
      await store.apply({ putTask: a })

      const listed = await store.listTasks()
      assert.deepEqual(
        listed.map((record) => record.id),
        ['early', 'a', 'b', 'late'],
      )
      assert.deepEqual(listed, [early, a, b, late])
    })
  })

  // TC-068
  it('lists chunks by start however they were written', async () => {
    await withStore(async (store) => {
      for (const [start, end] of [
        [500, 599],
        [0, 99],
        [200, 299],
        [100, 199],
      ]) {
        await store.apply({ putChunks: [chunk('A', start, end)] })
      }
      await store.apply({
        putChunks: [chunk('B', 0, 49), chunk('B', 50, 99)],
      })

      const back = await store.getChunks('A')
      assert.deepEqual(
        back.map((record) => [record.start, record.end]),
        [
          [0, 99],
          [100, 199],
          [200, 299],
          [500, 599],
        ],
      )
      // 别的任务的分片不会混进来
      assert.deepEqual(
        (await store.getChunks('B')).map((record) => record.start),
        [0, 50],
      )
    })
  })

  it('hands out copies, so changing what it returned or passed in changes nothing', async () => {
    await withStore(async (store) => {
      const record = task('A')
      await store.apply({
        putTask: record,
        putChunks: [chunk('A', 0, 99)],
      })

      const stored = await store.getTask('A')
      assert.ok(stored)
      stored.mergedSize = 500
      /** @type {any} */
      const handle = stored.fileHandle
      handle.name = 'changed'
      const [first] = await store.getChunks('A')
      first.end = 0
      // 传进去的那个对象后来被改了也一样：写入时已经克隆
      record.updatedAt = 9999

      assert.deepEqual(await store.getTask('A'), task('A'))
      assert.deepEqual(
        (await store.getChunks('A')).map((piece) => [piece.start, piece.end]),
        [[0, 99]],
      )
    })
  })
})

describe('createStore · apply', () => {
  // TC-069
  it('stores nothing when one write of an apply cannot be cloned', async () => {
    await withStore(async (store) => {
      await store.apply({
        putTask: task('kept'),
        putChunks: [chunk('kept', 0, 99)],
      })

      // 先写分片、再写任务记录，任务记录里有一个无法结构化克隆的值
      const error = await expectDownloadError(
        store.apply({
          putChunks: [chunk('A', 0, 99), chunk('kept', 100, 199)],
          deleteChunks: [{ id: 'kept', start: 0 }],
          putTask: task('A', {
            fileHandle: /** @type {any} */ (uncloneable),
          }),
        }),
        'ERR_STORAGE',
      )
      assert.equal(causeOf(error).name, 'DataCloneError')
      assert.match(error.message, /DataCloneError/)

      // 整个事务回滚：新写的不在，同一次里要删的还在
      assert.equal(await store.getTask('A'), undefined)
      assert.deepEqual(await store.getChunks('A'), [])
      assert.deepEqual(
        (await store.getChunks('kept')).map((record) => record.start),
        [0],
      )
      assert.deepEqual(await store.getTask('kept'), task('kept'))
    })
  })

  it('rolls back every chunk of an apply when a later one cannot be cloned', async () => {
    await withStore(async (store) => {
      await expectDownloadError(
        store.apply({
          putTask: task('A'),
          putChunks: [
            chunk('A', 0, 99),
            chunk('A', 100, 199, { blob: /** @type {any} */ (uncloneable) }),
          ],
        }),
        'ERR_STORAGE',
      )
      assert.equal(await store.getTask('A'), undefined)
      assert.deepEqual(await store.getChunks('A'), [])
    })
  })

  it('keeps working after a failed apply', async () => {
    await withStore(async (store) => {
      await expectDownloadError(
        store.apply({
          putTask: task('A', { fileName: /** @type {any} */ (uncloneable) }),
        }),
        'ERR_STORAGE',
      )
      await store.apply({ putTask: task('A'), putChunks: [chunk('A', 0, 99)] })
      assert.deepEqual(await store.listTasks(), [task('A')])
      assert.equal((await store.getChunks('A')).length, 1)
    })
  })

  it('rejects with ERR_STORAGE for a record without a usable key', async () => {
    await withStore(async (store) => {
      const error = await expectDownloadError(
        store.apply({
          /** @type {any} */
          putChunks: [{ id: 'A', end: 99, blob: new Blob([]), updatedAt: 1 }],
        }),
        'ERR_STORAGE',
      )
      assert.match(error.message, /DataError/)
      assert.deepEqual(await store.getChunks('A'), [])
    })
  })

  // TC-070
  it('deletes every chunk of one task by key range and leaves other tasks alone', async () => {
    /** @type {[unknown, unknown][]} */
    const ranges = []
    /** @type {any} */
    const keyRange = {
      bound(/** @type {any} */ lower, /** @type {any} */ upper) {
        ranges.push([lower, upper])
        return globalThis.IDBKeyRange.bound(lower, upper)
      },
    }
    const db = await openDatabase()
    try {
      const store = createStore(db, { keyRange })
      await store.apply({
        putTask: task('A'),
        putChunks: [
          chunk('A', 0, 99),
          chunk('A', 100, 199),
          chunk('A', 500, 599),
        ],
      })
      await store.apply({
        putTask: task('B'),
        putChunks: [chunk('B', 0, 49), chunk('B', 50, 99)],
      })

      await store.apply({ deleteChunksOf: 'A' })

      // 主键范围 [A, 0] 到 [A, MAX_SAFE_INTEGER]，两端都含
      assert.deepEqual(ranges, [
        [
          ['A', 0],
          ['A', Number.MAX_SAFE_INTEGER],
        ],
      ])
      assert.deepEqual(await store.getChunks('A'), [])
      assert.deepEqual(
        (await store.getChunks('B')).map((record) => [
          record.start,
          record.end,
        ]),
        [
          [0, 49],
          [50, 99],
        ],
      )
      // 只删分片，任务记录还在
      assert.deepEqual(await store.getTask('A'), task('A'))
    } finally {
      db.close()
      await deleteDatabase()
    }
  })

  it('does not take chunks of an id that merely shares a prefix', async () => {
    await withStore(async (store) => {
      await store.apply({
        putChunks: [
          chunk('tas', 0, 99),
          chunk('task', 0, 99),
          chunk('task-2', 0, 99),
        ],
      })
      // 读取时的范围只圈住这一个 id 的分片，id 是它前缀或以它为前缀的都不算
      assert.deepEqual(
        (await store.getChunks('task')).map((record) => [
          record.start,
          record.end,
        ]),
        [[0, 99]],
      )

      await store.apply({ deleteChunksOf: 'task' })

      assert.deepEqual(await store.getChunks('task'), [])
      assert.equal((await store.getChunks('tas')).length, 1)
      assert.equal((await store.getChunks('task-2')).length, 1)
    })
  })

  it('deletes single chunks by key and a task record by id, each on its own', async () => {
    await withStore(async (store) => {
      await store.apply({
        putTask: task('A'),
        putChunks: [
          chunk('A', 0, 99),
          chunk('A', 100, 199),
          chunk('A', 200, 299),
        ],
      })
      await store.apply({
        putTask: task('B'),
        putChunks: [chunk('B', 0, 99)],
      })

      await store.apply({ deleteChunks: [{ id: 'A', start: 100 }] })
      assert.deepEqual(
        (await store.getChunks('A')).map((record) => record.start),
        [0, 200],
      )

      // 删任务记录不动它的分片：取消时两样都要删
      await store.apply({ deleteTaskId: 'B' })
      assert.equal(await store.getTask('B'), undefined)
      assert.equal((await store.getChunks('B')).length, 1)

      await store.apply({ deleteTaskId: 'A', deleteChunksOf: 'A' })
      assert.equal(await store.getTask('A'), undefined)
      assert.deepEqual(await store.getChunks('A'), [])
      assert.deepEqual(await store.getChunks('B'), [chunk('B', 0, 99)])
    })
  })

  it('updates the record and writes chunks in one apply, and accepts an empty change set', async () => {
    await withStore(async (store) => {
      await store.apply({ putTask: task('A', { fileSize: null }) })

      const updated = task('A', { fileSize: 1000, updatedAt: 2000 })
      await store.apply({ putTask: updated, putChunks: [chunk('A', 0, 99)] })
      assert.deepEqual(await store.getTask('A'), updated)
      assert.deepEqual(
        (await store.listTasks()).map((record) => record.fileSize),
        [1000],
      )

      assert.equal(await store.apply({}), undefined)
      assert.equal(
        await store.apply({ putChunks: [], deleteChunks: [] }),
        undefined,
      )
      assert.deepEqual(await store.listTasks(), [updated])
    })
  })

  it('persists only the fields that shape the data, nothing else', async () => {
    await withStore(async (store) => {
      const record = {
        ...task('A'),
        url: 'https://example.com/file.bin?token=secret',
        headers: { Authorization: 'Bearer secret' },
        credentials: 'include',
        chunks: [chunk('A', 0, 99)],
      }
      await store.apply({
        putTask: record,
        putChunks: [
          /** @type {any} */ ({ ...chunk('A', 0, 99), note: 'extra field' }),
        ],
      })

      const stored = await store.getTask('A')
      assert.ok(stored)
      assert.deepEqual(Object.keys(stored).sort(), RECORD_FIELDS)
      // 带鉴权的地址和请求头不落盘
      assert.equal(JSON.stringify(stored).includes('secret'), false)

      const [first] = await store.getChunks('A')
      assert.deepEqual(Object.keys(first).sort(), CHUNK_FIELDS)
    })
  })

  /** 直接写盘加的 6 个字段，按字母序 */
  const DIRECT_FIELDS = [
    'assembled',
    'directLayout',
    'directoryHandle',
    'partsName',
    'writeMode',
    'written',
  ]

  // TC-025
  it('stores and reads back the six fields a direct-writing record adds', async () => {
    await withStore(async (store, db) => {
      const directoryHandle = { kind: 'directory', name: 'downloads' }
      const written = [{ start: 0, end: 99 }]
      await store.apply({
        putTask: /** @type {TaskRecord} */ ({
          ...task('D'),
          writeMode: 'direct',
          directLayout: 'chunked',
          written,
          directoryHandle,
          partsName: 'd.12345678.parts',
          assembled: false,
          // 运行期的东西不落库
          received: [
            { start: 0, end: 99 },
            { start: 200, end: 299 },
          ],
        }),
      })

      const stored = await store.getTask('D')
      assert.ok(stored)
      assert.deepEqual(stored, {
        ...task('D'),
        writeMode: 'direct',
        directLayout: 'chunked',
        written,
        directoryHandle,
        partsName: 'd.12345678.parts',
        assembled: false,
      })
      assert.deepEqual(
        Object.keys(stored).sort(),
        [...RECORD_FIELDS, ...DIRECT_FIELDS].sort(),
      )
      // 原来的 10 个字段照旧，数据库版本不变
      assert.equal(db.version, 1)
    })
  })

  // TC-026：0.1.0 形状的记录没有这六个字段
  it('leaves the six new fields absent on a record that does not have them', async () => {
    await withStore(async (store) => {
      await store.apply({ putTask: task('A') })
      const legacy = await store.getTask('A')
      assert.ok(legacy)
      for (const field of DIRECT_FIELDS) {
        assert.equal(field in legacy, false, `${field} should be absent`)
      }
      assert.deepEqual(Object.keys(legacy).sort(), RECORD_FIELDS)

      // 只有其中几个的记录（单文件直写的形状）：有几个写几个，不多出值为 undefined 的键
      await store.apply({
        putTask: /** @type {TaskRecord} */ ({
          ...task('S'),
          writeMode: 'direct',
          directLayout: 'single-file',
          written: [],
        }),
      })
      const single = await store.getTask('S')
      assert.ok(single)
      assert.deepEqual(
        Object.keys(single).sort(),
        [...RECORD_FIELDS, 'directLayout', 'writeMode', 'written'].sort(),
      )
      assert.equal('directoryHandle' in single, false)
      assert.equal('partsName' in single, false)
      assert.equal('assembled' in single, false)
    })
  })

  it('runs applies in call order, so the last write to a key wins', async () => {
    await withStore(async (store) => {
      const second = chunk('A', 0, 9, { updatedAt: 5000 })
      await Promise.all([
        store.apply({ putTask: task('A'), putChunks: [chunk('A', 0, 9)] }),
        store.apply({ putChunks: [chunk('A', 10, 19)] }),
        store.apply({ putChunks: [second] }),
        store.apply({ deleteChunks: [{ id: 'A', start: 10 }] }),
      ])

      const back = await store.getChunks('A')
      assert.deepEqual(
        back.map((record) => [record.start, record.updatedAt]),
        [[0, 5000]],
      )
      assert.deepEqual(await store.getTask('A'), task('A'))
    })
  })

  it('issues one readwrite transaction over both stores and deletes before it writes', async () => {
    const fake = fakeDatabase()
    const store = createStore(/** @type {IDBDatabase} */ (fake.db))
    const written = chunk('A', 0, 99)

    await store.apply({
      putTask: task('A'),
      putChunks: [written],
      deleteChunks: [{ id: 'A', start: 50 }],
      deleteChunksOf: 'B',
      deleteTaskId: 'C',
    })

    assert.deepEqual(fake.transactions, [
      { scope: ['tasks', 'chunks'], mode: 'readwrite' },
    ])
    assert.deepEqual(
      fake.calls.map((call) => `${call.store}.${call.method}`),
      [
        'chunks.delete',
        'chunks.delete',
        'chunks.put',
        'tasks.put',
        'tasks.delete',
      ],
    )
    assert.deepEqual(fake.calls[0].args, [['A', 50]])
    const range = /** @type {IDBKeyRange} */ (fake.calls[1].args[0])
    assert.deepEqual(
      [range.lower, range.upper, range.lowerOpen, range.upperOpen],
      [['B', 0], ['B', Number.MAX_SAFE_INTEGER], false, false],
    )
    const piece = /** @type {any} */ (fake.calls[2].args[0])
    assert.deepEqual(Object.keys(piece).sort(), CHUNK_FIELDS)
    assert.equal(piece.blob, written.blob)
    const record = /** @type {any} */ (fake.calls[3].args[0])
    assert.deepEqual(Object.keys(record).sort(), RECORD_FIELDS)
    assert.deepEqual(fake.calls[4].args, ['C'])
  })

  it('reads each store in its own readonly transaction', async () => {
    const fake = fakeDatabase()
    const store = createStore(/** @type {IDBDatabase} */ (fake.db))

    await store.listTasks()
    assert.equal(await store.getTask('A'), undefined)
    assert.deepEqual(await store.getChunks('A'), [])

    assert.deepEqual(fake.transactions, [
      { scope: ['tasks'], mode: 'readonly' },
      { scope: ['tasks'], mode: 'readonly' },
      { scope: ['chunks'], mode: 'readonly' },
    ])
    assert.deepEqual(
      fake.calls.map((call) => `${call.store}.${call.method}`),
      ['tasks.getAll', 'tasks.get', 'chunks.getAll'],
    )
    assert.deepEqual(fake.calls[0].args, [])
    assert.deepEqual(fake.calls[1].args, ['A'])
    const range = /** @type {IDBKeyRange} */ (fake.calls[2].args[0])
    assert.deepEqual(
      [range.lower, range.upper],
      [
        ['A', 0],
        ['A', Number.MAX_SAFE_INTEGER],
      ],
    )
  })
})

describe('createStore · failures', () => {
  // TC-071
  it('rejects with ERR_STORAGE from every method once the connection is closed', async () => {
    const db = await openDatabase()
    const store = createStore(db)
    await store.apply({ putTask: task('A'), putChunks: [chunk('A', 0, 99)] })
    db.close()

    for (const call of callsOn(store)) {
      const error = await expectDownloadError(call(), 'ERR_STORAGE')
      assert.equal(causeOf(error).name, 'InvalidStateError')
      assert.equal(causeOf(error) instanceof Error, true)
    }
    await deleteDatabase()
  })

  it(
    'lets another context delete the database, then fails with ERR_STORAGE',
    { timeout: 5000 },
    async () => {
      const db = await openDatabase()
      const store = createStore(db)
      await store.apply({ putTask: task('A') })

      // 另一个标签页（或用户清除站点数据）删除这个库。连接不自己断开的话，删除会一直被挡住
      await deleteDatabase()

      const error = await expectDownloadError(store.getTask('A'), 'ERR_STORAGE')
      assert.equal(causeOf(error).name, 'InvalidStateError')
      await expectDownloadError(
        store.apply({ deleteTaskId: 'A' }),
        'ERR_STORAGE',
      )

      // 库删掉之后再打开，得到的是一个全新的空库
      const fresh = await openDatabase()
      try {
        assert.equal(fresh.version, 1)
        assert.deepEqual(await createStore(fresh).listTasks(), [])
      } finally {
        fresh.close()
        await deleteDatabase()
      }
    },
  )

  it('rejects with ERR_STORAGE when the database has no such store', async () => {
    const name = `${CONSTANTS.DB_NAME}-test-bare`
    const bare = await openBareDatabase(name)
    try {
      const store = createStore(bare)
      for (const call of callsOn(store)) {
        const error = await expectDownloadError(call(), 'ERR_STORAGE')
        assert.equal(causeOf(error).name, 'NotFoundError')
      }
    } finally {
      bare.close()
      await deleteDatabase(name)
    }
  })

  it('rejects with ERR_STORAGE when a request fails after it was issued', async () => {
    const quota = new DOMException(
      'The current transaction exceeded its size quota',
      'QuotaExceededError',
    )
    const fake = fakeDatabase({ requestError: quota })
    const store = createStore(/** @type {IDBDatabase} */ (fake.db))

    // 请求的 error 事件不被拦下，事务才会按默认行为中止
    for (const call of callsOn(store)) {
      const error = await expectDownloadError(call(), 'ERR_STORAGE')
      assert.equal(error.cause, quota)
      assert.match(error.message, /QuotaExceededError/)
    }
  })

  it('resolves only when the transaction commits, not when its requests merely succeed', async () => {
    const late = new DOMException(
      'The transaction was too large to commit',
      'QuotaExceededError',
    )
    const fake = fakeDatabase({ ending: 'abort', transactionError: late })
    const store = createStore(/** @type {IDBDatabase} */ (fake.db))

    for (const call of callsOn(store)) {
      const error = await expectDownloadError(call(), 'ERR_STORAGE')
      assert.equal(error.cause, late)
    }

    // 对照：事务正常提交时同样的调用都成功
    const healthy = createStore(/** @type {IDBDatabase} */ (fakeDatabase().db))
    assert.equal(await healthy.apply({ putTask: task('A') }), undefined)
    assert.equal(await healthy.getTask('A'), undefined)
    assert.deepEqual(await healthy.listTasks(), [])
    assert.deepEqual(await healthy.getChunks('A'), [])
  })
})
