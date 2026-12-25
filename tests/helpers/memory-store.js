/**
 * 内存的 `Store`：语义照 `storage.js`，但每次调用都可以观察、按次注入失败。
 * `core` 的测试用它代替 `fake-indexeddb`，才能统计写入的字节、精确地让某一次落库失败。
 *
 * 落库时对任务记录和分片做浅拷贝（只取会持久化的字段），和真实的 IndexedDB 一样：
 * 调用方之后再改传进来的对象，不影响库里的值。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

import { DownloadError } from '../../src/errors.js'

/** @typedef {import('../../src/types.js').Store} Store */
/** @typedef {import('../../src/types.js').StoreChanges} StoreChanges */
/** @typedef {import('../../src/types.js').TaskRecord} TaskRecord */
/** @typedef {import('../../src/types.js').ChunkRecord & { id: string }} StoredChunk */

/**
 * 任务记录里会持久化的字段，与 `storage.js` 的白名单一致（16 个）；运行期的 `chunks`、`received` 不在其中。
 * 只拷贝记录上存在的键：缓冲写盘的记录没有 `writeMode` 之外的几个新字段时，库里也就没有它们。
 */
const TASK_FIELDS = /** @type {(keyof TaskRecord)[]} */ ([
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
  'writeMode',
  'directLayout',
  'written',
  'directoryHandle',
  'partsName',
  'assembled',
])

/** @type {(keyof StoredChunk)[]} */
const CHUNK_FIELDS = ['id', 'start', 'end', 'blob', 'updatedAt']

/**
 * @template T
 * @param {T} source
 * @param {(keyof T)[]} fields
 * @param {{ onlyPresent?: boolean }} [options] 为真时只拷贝 `source` 上存在的键
 * @returns {Partial<T>}
 */
function pick(source, fields, { onlyPresent = false } = {}) {
  /** @type {Partial<T>} */
  const out = {}
  for (const field of fields) {
    if (onlyPresent && !(field in /** @type {object} */ (source))) continue
    out[field] = source[field]
  }
  return out
}

/**
 * @param {Map<string, Map<number, StoredChunk>>} table
 * @param {string} id
 * @returns {Map<number, StoredChunk>}
 */
function bucketFor(table, id) {
  let bucket = table.get(id)
  if (!bucket) {
    bucket = new Map()
    table.set(id, bucket)
  }
  return bucket
}

/**
 * 一次 `apply` 的记录：传进来的改动，以及它是否按注入失败了。
 *
 * @typedef {object} ApplyRecord
 * @property {StoreChanges} changes
 * @property {boolean} failed
 */

/**
 * @param {{ log?: string[] }} [options] `log` 给了就往里推 `store:apply`，和别的假对象共用一条时间线
 */
export function createMemoryStore({ log } = {}) {
  /** @type {Map<string, TaskRecord>} */
  let tasks = new Map()
  /** @type {Map<string, Map<number, StoredChunk>>} */
  let chunks = new Map()
  /** @type {ApplyRecord[]} */
  const applies = []
  /** 应当失败的 `apply` 的序号，从 1 数 */
  const failApplies = new Set()
  let putChunksBytes = 0

  /** @type {Store} */
  const store = {
    getTask: (id) => Promise.resolve(tasks.get(id)),

    async listTasks() {
      return [...tasks.values()].sort(
        (a, b) =>
          a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
    },

    async getChunks(id) {
      return [...(chunks.get(id)?.values() ?? [])].sort(
        (a, b) => a.start - b.start,
      )
    },

    apply(changes) {
      const index = applies.length + 1
      /** @type {ApplyRecord} */
      const entry = { changes, failed: false }
      applies.push(entry)
      log?.push('store:apply')
      return Promise.resolve().then(() => {
        if (failApplies.has(index)) {
          entry.failed = true
          throw new DownloadError(
            'ERR_STORAGE',
            `Injected failure on apply #${index}`,
          )
        }
        // 先在副本上算出新状态，最后一次性替换：任何一步出错都不会留下写了一半的状态
        const nextTasks = new Map(tasks)
        const nextChunks = new Map(
          [...chunks].map(([id, bucket]) => [id, new Map(bucket)]),
        )
        for (const { id, start } of changes.deleteChunks ?? []) {
          nextChunks.get(id)?.delete(start)
        }
        if (changes.deleteChunksOf !== undefined) {
          nextChunks.set(changes.deleteChunksOf, new Map())
        }
        let added = 0
        for (const chunk of changes.putChunks ?? []) {
          bucketFor(nextChunks, chunk.id).set(
            chunk.start,
            /** @type {StoredChunk} */ (pick(chunk, CHUNK_FIELDS)),
          )
          added += chunk.blob.size
        }
        if (changes.putTask !== undefined) {
          nextTasks.set(
            changes.putTask.id,
            /** @type {TaskRecord} */ (
              pick(changes.putTask, TASK_FIELDS, { onlyPresent: true })
            ),
          )
        }
        if (changes.deleteTaskId !== undefined) {
          nextTasks.delete(changes.deleteTaskId)
        }
        tasks = nextTasks
        chunks = nextChunks
        putChunksBytes += added
      })
    },
  }

  return {
    store,
    applies,
    failApplies,
    get putChunksBytes() {
      return putChunksBytes
    },
    /** @param {string} id */
    task: (id) => tasks.get(id),
    /** @param {string} id */
    chunkStarts: (id) =>
      [...(chunks.get(id)?.keys() ?? [])].sort((a, b) => a - b),
  }
}
