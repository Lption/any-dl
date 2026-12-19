/**
 * 假的文件句柄：`getFile`、`createWritable`、`remove` 都可观察、可注入失败。
 * `merge.js` 的测试用它当目标文件，Worker 侧的其它测试也用它。
 *
 * `createWritable()` 照 Chromium 的「交换文件」语义：写入先落在草稿里，`close()` 时才替换磁盘上的内容，
 * `abort()` 则全部丢弃。所以写盘中途失败时，磁盘上的文件原样不动。
 * `keepExistingData` 要求文件已经存在，否则是 `NotFoundError`，和真实的实现一致。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

/**
 * 一次被记录的调用。
 *
 * @typedef {object} FakeFsCall
 * @property {string} method `getFile`、`createWritable`、`write`、`close`、`abort`、`remove` 之一
 * @property {unknown[]} args 调用参数
 */

/**
 * 假文件的控制面。
 *
 * @typedef {object} FakeFile
 * @property {any} handle 当 `FileSystemFileHandle` 用
 * @property {Uint8Array} content 磁盘上的内容，读出来的是副本；给它赋值就是外部进程改写了这个文件
 * @property {boolean} exists 文件在不在；给它赋值就是外部进程删除或创建了它
 * @property {number} size 磁盘内容的字节数
 * @property {FakeFsCall[]} calls 按调用顺序的日志
 * @property {() => string[]} log 日志里的方法名序列
 * @property {Record<string, Error>} fail 让某个方法以这个错误 reject；每次调用时读取，删掉即恢复
 * @property {Record<string, Error>} throwSync 让某个方法同步抛出这个错误
 */

/**
 * @param {Uint8Array | string | undefined} content
 * @returns {Uint8Array}
 */
function toBytes(content) {
  if (typeof content === 'string') return new TextEncoder().encode(content)
  return content ? content.slice() : new Uint8Array(0)
}

/**
 * 造一个磁盘文件和它的句柄。
 *
 * @param {{ name?: string, content?: Uint8Array | string, exists?: boolean, log?: string[] }} [options]
 *     `exists` 为假表示文件还不存在；`log` 给了就往里推 `fs:<方法名>`，和别的假对象共用一条时间线
 * @returns {FakeFile}
 */
export function createFakeFile(options = {}) {
  const { name = 'download.bin', log } = options
  let bytes = toBytes(options.content)
  let present = options.exists ?? true
  /** @type {FakeFsCall[]} */
  const calls = []
  /** @type {Record<string, Error>} */
  const fail = {}
  /** @type {Record<string, Error>} */
  const throwSync = {}

  /**
   * 调用一进来就记日志。`throwSync` 必须在调用当场抛出，所以它在任何 `await` 之前。
   *
   * @param {string} method
   * @param {unknown[]} [args]
   */
  function enter(method, args = []) {
    calls.push({ method, args })
    log?.push(`fs:${method}`)
    if (throwSync[method]) throw throwSync[method]
  }

  /**
   * 注入的失败在前，真正的行为在后。
   *
   * @template T
   * @param {string} method
   * @param {() => Promise<T>} body
   * @returns {Promise<T>}
   */
  async function through(method, body) {
    if (fail[method]) throw fail[method]
    return body()
  }

  const notFound = () =>
    new DOMException(`A file named "${name}" was not found`, 'NotFoundError')

  /** @type {any} */
  const handle = {
    kind: 'file',
    name,

    getFile() {
      enter('getFile')
      return through('getFile', async () => {
        if (!present) throw notFound()
        return new File([bytes.slice()], name)
      })
    },

    createWritable(/** @type {any} */ writableOptions) {
      const args = writableOptions === undefined ? [] : [writableOptions]
      enter('createWritable', args)
      return through('createWritable', async () => {
        const keep = writableOptions?.keepExistingData === true
        if (keep && !present) throw notFound()
        /** 草稿：`close()` 之前磁盘上的内容不受它影响 */
        let draft = keep ? bytes.slice() : new Uint8Array(0)
        let open = true
        return {
          write(/** @type {any} */ params) {
            enter('write', [params])
            return through('write', async () => {
              if (!open) {
                throw new TypeError(
                  'Cannot write to a closing or closed writable stream',
                )
              }
              const data = new Uint8Array(await params.data.arrayBuffer())
              const end = params.position + data.byteLength
              if (end > draft.byteLength) {
                const grown = new Uint8Array(end)
                grown.set(draft)
                draft = grown
              }
              draft.set(data, params.position)
            })
          },
          close() {
            enter('close')
            return through('close', async () => {
              if (!open) return
              open = false
              bytes = draft
              present = true
            })
          },
          abort() {
            enter('abort')
            return through('abort', async () => {
              open = false
            })
          },
        }
      })
    },

    remove() {
      enter('remove')
      return through('remove', async () => {
        if (!present) throw notFound()
        present = false
        bytes = new Uint8Array(0)
      })
    },
  }

  return {
    handle,
    get content() {
      return bytes.slice()
    },
    set content(/** @type {Uint8Array} */ value) {
      bytes = value.slice()
      present = true
    },
    get exists() {
      return present
    },
    set exists(/** @type {boolean} */ value) {
      present = value
    },
    get size() {
      return bytes.byteLength
    },
    calls,
    log: () => calls.map((call) => call.method),
    fail,
    throwSync,
  }
}
