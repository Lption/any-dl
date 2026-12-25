/**
 * IndexedDB 适配器：一个库、两个 object store，`apply()` 把一组改动放进同一个事务原子执行。
 *
 * 任务记录只有元数据，分片记录一片一条，所以逐片落库时每次只写自己那一片。
 * 这里是库里唯一碰 IndexedDB 的模块：浏览器全局经参数注入，不碰 `self`，也不碰锁；
 * IndexedDB 的一切失败在这里收敛成 `ERR_STORAGE`，原始错误留在 `cause` 里。
 */

import { CONSTANTS } from '../defaults.js'
import { DownloadError } from '../errors.js'

/** @typedef {import('../types.js').ChunkRecord} ChunkRecord */
/** @typedef {import('../types.js').Store} Store */
/** @typedef {import('../types.js').TaskRecord} TaskRecord */

/**
 * 落库的分片记录：分片本身加上所属任务的 id，主键是 `[id, start]`。
 *
 * @typedef {ChunkRecord & { id: string }} StoredChunk
 */

const TASKS = 'tasks'
const CHUNKS = 'chunks'
/** `apply()` 的事务范围固定为两个 store，不管这次改动碰到哪一个 */
const SCOPE = [TASKS, CHUNKS]

/**
 * 把一个错误写成「名字: 文案」。事务被中止时 IndexedDB 给的错误常常只有名字，所以文案可以为空。
 *
 * @param {unknown} error
 * @returns {string}
 */
function describe(error) {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const { name, message } = /** @type {Error} */ (error)
    return message ? `${name}: ${message}` : String(name)
  }
  return String(error)
}

/**
 * IndexedDB 的任何失败都收敛成 `ERR_STORAGE`，原始错误留在 `cause` 里。
 *
 * @param {unknown} error
 * @returns {DownloadError}
 */
function storageError(error) {
  return new DownloadError(
    'ERR_STORAGE',
    `IndexedDB operation failed (${describe(error)})`,
    { cause: error },
  )
}

/**
 * 在一个事务里执行 `body(tx)`，等事务结束才落定：提交成功时 resolve，其余一律以 `ERR_STORAGE` reject。
 *
 * `db.transaction()` 在调用时同步建事务，同一个库上的事务因此按调用顺序排队执行，
 * 两次 `apply()` 之间「谁先调用谁先落库」靠的就是这一条。
 *
 * 三种失败都算数：
 * - `transaction()` 同步抛错（连接已关闭、store 不存在）；
 * - `body` 同步抛错（例如要写入的值无法结构化克隆）。IndexedDB 不会因此中止事务，
 *   所以这里显式中止，这次改动一条也不落库；
 * - 事务自己出错或被中止（例如提交时超出配额）。请求的 `error` 事件冒泡到事务时不拦截，
 *   事务按默认行为中止；真正的错误在发事件的那个请求上，这里就把它取出来。
 *
 * @template T
 * @param {IDBDatabase} db
 * @param {string[]} scope
 * @param {IDBTransactionMode} mode
 * @param {(tx: IDBTransaction) => IDBRequest<T> | null | undefined | void} body 它返回的那一个请求的结果就是本函数的结果
 * @returns {Promise<T>}
 */
function transact(db, scope, mode, body) {
  return new Promise((resolve, reject) => {
    /** @type {IDBTransaction} */
    let tx
    try {
      tx = db.transaction(scope, mode)
    } catch (error) {
      reject(storageError(error))
      return
    }
    /** @type {unknown} `body` 同步抛出的错误。显式中止的事务 `tx.error` 是空的，所以得记在这里。 */
    let thrown = null
    /** @type {T} */
    let result
    tx.oncomplete = () => resolve(result)
    tx.onerror = (event) =>
      reject(
        storageError(thrown ?? /** @type {IDBRequest} */ (event.target).error),
      )
    tx.onabort = () => reject(storageError(thrown ?? tx.error))
    try {
      const request = body(tx)
      if (request)
        request.onsuccess = () => {
          result = request.result
        }
    } catch (error) {
      thrown = error
      try {
        tx.abort()
      } catch {
        // 事务已经结束，不会再发 abort 事件
        reject(storageError(error))
      }
    }
  })
}

/**
 * 任务记录落库的字段。前 10 个是第一期就有的；后 6 个是直接写盘加的，只在记录上有这个键时才写
 * （`'writeMode' in record`）——缓冲写盘的记录不该多出值为 `undefined` 的键。
 * `tests/helpers/memory-store.js` 的 `TASK_FIELDS` 与这里保持一致。
 */
const TASK_FIELDS = /** @type {(keyof import('../types.js').TaskRecord)[]} */ ([
  'version',
  'id',
  'fileName',
  'fileSize',
  'chunkSize',
  'fileHandle',
  'owned',
  'mergedSize',
  'createdAt',
  'updatedAt',
])
/** 有键才写的 6 个字段 */
const OPTIONAL_TASK_FIELDS =
  /** @type {(keyof import('../types.js').TaskRecord)[]} */ ([
    'writeMode',
    'directLayout',
    'written',
    'directoryHandle',
    'partsName',
    'assembled',
  ])

/** 升序比较用的字符串序，与 IndexedDB 的主键顺序一致 */
function ascending(/** @type {string} */ a, /** @type {string} */ b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 打开（或新建）数据库。首次打开时在升级事务里建两个 store。
 *
 * @param {IDBFactory} [indexedDB] 浏览器全局；Worker 入口从 `env` 传入
 * @returns {Promise<IDBDatabase>}
 * @throws {DownloadError} 打不开时抛 `ERR_STORAGE`
 */
export function openDatabase(indexedDB = globalThis.indexedDB) {
  return new Promise((resolve, reject) => {
    /** @type {IDBOpenDBRequest} */
    let request
    try {
      if (!indexedDB || typeof indexedDB.open !== 'function') {
        throw new Error('IndexedDB is not available in this context')
      }
      request = indexedDB.open(CONSTANTS.DB_NAME, CONSTANTS.DB_VERSION)
    } catch (error) {
      reject(storageError(error))
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(TASKS)) {
        db.createObjectStore(TASKS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(CHUNKS)) {
        db.createObjectStore(CHUNKS, { keyPath: ['id', 'start'] })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      // 别的标签页要删除或升级这个库时，这里先收到 versionchange：立刻断开，对方的请求才不会永远等着。
      // 之后的操作因为连接已关闭而以 ERR_STORAGE 失败，比两边互相卡住要好。
      db.onversionchange = () => db.close()
      resolve(db)
    }
    // 只有一个版本，打开时没有别的连接需要让路，所以不处理 blocked
    request.onerror = () => reject(storageError(request.error))
  })
}

/**
 * 把一个打开的数据库包成 `Store`：`getTask`、`listTasks`、`getChunks`、`apply`。
 * 四个方法都返回 promise，任何失败都是 `DownloadError('ERR_STORAGE')`。
 *
 * `apply()` 的几种改动可以任意组合。同一次里删除先于写入，所以既删又写的键最终以写入的为准。
 *
 * @param {IDBDatabase} db `openDatabase()` 的结果
 * @param {{ keyRange?: typeof IDBKeyRange }} [options] 构造主键范围的全局对象，默认取浏览器的
 * @returns {Store}
 */
export function createStore(db, { keyRange = globalThis.IDBKeyRange } = {}) {
  /** 某个任务的全部分片：主键 `[id, start]` 落在 `[id, 0]` 到 `[id, MAX_SAFE_INTEGER]` 之间 */
  const chunksOf = (/** @type {string} */ id) =>
    keyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])

  /** 读取走只读事务，范围只含用到的那个 store */
  const read = (
    /** @type {string} */ storeName,
    /** @type {(store: IDBObjectStore) => IDBRequest} */ query,
  ) =>
    transact(db, [storeName], 'readonly', (tx) =>
      query(tx.objectStore(storeName)),
    )

  return {
    getTask: (id) => read(TASKS, (store) => store.get(id)),

    async listTasks() {
      const records = /** @type {TaskRecord[]} */ (
        await read(TASKS, (store) => store.getAll())
      )
      return records.sort(
        (a, b) => a.createdAt - b.createdAt || ascending(a.id, b.id),
      )
    },

    getChunks: (id) => read(CHUNKS, (store) => store.getAll(chunksOf(id))),

    apply: (changes) =>
      transact(db, SCOPE, 'readwrite', (tx) => {
        const tasks = tx.objectStore(TASKS)
        const chunks = tx.objectStore(CHUNKS)
        for (const { id, start } of changes.deleteChunks ?? []) {
          chunks.delete([id, start])
        }
        if (changes.deleteChunksOf !== undefined) {
          chunks.delete(chunksOf(changes.deleteChunksOf))
        }
        for (const chunk of changes.putChunks ?? []) {
          chunks.put({
            id: chunk.id,
            start: chunk.start,
            end: chunk.end,
            blob: chunk.blob,
            updatedAt: chunk.updatedAt,
          })
        }
        if (changes.putTask !== undefined) {
          // 只写白名单里的字段：运行期附着的 `chunks`、`received`、调用方顺手挂在记录对象上的其它字段
          // （例如带签名的 `url`、`headers`）都不落库；6 个新字段有键才写
          const record = changes.putTask
          /** @type {Record<string, unknown>} */
          const stored = {}
          for (const field of TASK_FIELDS) stored[field] = record[field]
          for (const field of OPTIONAL_TASK_FIELDS) {
            if (field in record) stored[field] = record[field]
          }
          tasks.put(stored)
        }
        if (changes.deleteTaskId !== undefined) {
          tasks.delete(changes.deleteTaskId)
        }
        return null
      }),
  }
}
