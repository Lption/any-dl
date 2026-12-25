/**
 * 假的文件句柄与目录句柄：`getFile`、`createWritable`、`remove`、`getFileHandle`、`queryPermission`、
 * `requestPermission`、`isSameEntry` 都可观察、可注入失败，文件句柄的方法也可以被挂住。
 * `merge.js`、`core.js` 和 `manager.js` 的测试用它们当目标文件、保存目录、记录里的句柄。
 *
 * `createWritable()` 照 Chromium 的「交换文件」语义：写入先落在草稿里，`close()` 时才替换磁盘上的内容，
 * `abort()` 则全部丢弃。所以写盘中途失败时，磁盘上的文件原样不动。
 * `keepExistingData` 要求文件已经存在，否则是 `NotFoundError`，和真实的实现一致。
 *
 * 权限：每个句柄记着 `read`、`readwrite` 两种模式的状态（缺省都是 `'granted'`）。`queryPermission()` 按模式
 * 返回它，`requestPermission()` 把那个模式改成 `requestOutcome`（缺省 `'granted'`）并返回同一个值。
 * `isSameEntry()` 只认句柄对象本身：目录对同一个名字始终给出同一个句柄对象，所以两条任务拿到的是「同一个文件」。
 *
 * I8：同一个文件上还有没关的流时，`createWritable()` 以 `NoModificationAllowedError` 拒绝，和 Chromium 一致。
 * `close()`、`abort()` 在主体里把计数减一；主体经 `through()` 执行，没有挂住时同步跑完，所以不等待的
 * `ignore(writable.abort())` 不会让紧接着的 `createWritable()` 误判。每个假文件的 `openStreams` 是此刻打开着的
 * 流的数目，假目录的 `openStreams()` 把它下面全部文件的加起来：一组用例结束时据此断言没有留下打开的流。
 *
 * 目录可以有子目录：`getDirectoryHandle(name, { create })` 取或建，`entries()` 列出文件与子目录，`removeEntry(name)`
 * 删文件或空目录（非空目录是 `InvalidModificationError`，名字不存在是 `NotFoundError`）。子目录有自己的控制面
 * （调用日志、注入失败、挂住），只共用 `log` 那条时间线。
 *
 * 本文件是测试辅助，不是测试文件（不匹配 `*.test.js`）。
 */

/**
 * 一次被记录的调用。
 *
 * @typedef {object} FakeFsCall
 * @property {string} method `getFile`、`createWritable`、`write`、`close`、`abort`、`remove`、`getFileHandle`、
 *     `getDirectoryHandle`、`entries`、`removeEntry`、`queryPermission`、`requestPermission`、`isSameEntry` 之一
 * @property {unknown[]} args 调用参数
 */

/**
 * `hold()` 的返回值。
 *
 * @typedef {object} FakeFsHold
 * @property {Promise<void>} entered 被挂住的那次调用到来时 resolve
 * @property {() => void} release 放行
 */

/**
 * 权限的初始状态：一个 `PermissionState` 对两种模式都生效，或者按模式给的对象（没给的模式是 `'granted'`）。
 *
 * @typedef {PermissionState | { read?: PermissionState, readwrite?: PermissionState }} PermissionSetup
 */

/**
 * 假对象共用的控制面：调用日志、注入失败、挂住。`fail` 对一个方法的每次调用都生效，`failWhen` 按调用参数决定。
 *
 * @typedef {object} FakeControl
 * @property {FakeFsCall[]} calls 按调用顺序的日志
 * @property {() => string[]} log 日志里的方法名序列
 * @property {Record<string, Error>} fail 让某个方法以这个错误 reject；每次调用时读取，删掉即恢复
 * @property {Record<string, Error>} throwSync 让某个方法同步抛出这个错误
 * @property {((method: string, args: unknown[]) => Error | undefined) | undefined} failWhen 返回一个错误时，那次调用以它 reject
 * @property {(method: string) => FakeFsHold} hold 挂住某个方法的下一次调用，直到放行；用来把一次调用停在中途
 * @property {Record<string, PermissionState>} permission 各模式当前的权限，可以直接改
 * @property {PermissionState} requestOutcome `requestPermission()` 的结果与它写入的状态，可以直接改
 */

/**
 * `createControl()` 的返回值：共用的控制面，加上各方法内部用的两个函数（它们不出现在假对象的返回值上）。
 *
 * @typedef {FakeControl & {
 *   enter: (method: string, args?: unknown[]) => void,
 *   through: <T>(method: string, args: unknown[], body: () => Promise<T>) => Promise<T>,
 * }} FakeControlCore
 */

/**
 * 假文件的控制面：共用的控制面，加上文件本身。
 *
 * @typedef {FakeControl & {
 *   handle: any,
 *   content: Uint8Array,
 *   exists: boolean,
 *   size: number,
 *   slice: (start: number, end: number) => Uint8Array,
 *   openStreams: number,
 * }} FakeFile
 */

/**
 * 假目录的控制面：共用的控制面，加上目录本身。
 *
 * @typedef {FakeControl & {
 *   handle: any,
 *   files: Map<string, FakeFile>,
 *   directories: Map<string, FakeDirectory>,
 *   file: (fileName: string) => FakeFile | undefined,
 *   dir: (dirName: string) => FakeDirectory | undefined,
 *   add: (fileName: string, content?: Uint8Array | string) => FakeFile,
 *   addDirectory: (dirName: string) => FakeDirectory,
 *   onCreate: ((fileName: string) => FakeFile | undefined) | undefined,
 *   openStreams: () => number,
 * }} FakeDirectory
 */

/*
 * `FakeFile`、`FakeDirectory` 里与句柄、目录有关的成员：
 * - `handle`：当 `FileSystemFileHandle` 或 `FileSystemDirectoryHandle` 用。
 * - `content`（文件）：磁盘上的内容，读出来的是副本；给它赋值就是外部进程改写了这个文件。
 * - `exists`（文件）：文件在不在；给它赋值就是外部进程删除或创建了它。
 * - `size`、`slice(start, end)`（文件）：磁盘内容的字节数，以及它在 `[start, end)` 上的那一段。
 *   不拷贝整份文件；写入是整段替换内容，所以取出来的这一段不会被之后的写入改动。
 * - `openStreams`（文件）：此刻打开着、还没 `close()`/`abort()` 的流的数目（I8）。
 * - `files`、`file(name)`、`add(name, content)`（目录）：条目表、按名字取条目、往目录里放一个文件。
 * - `directories`、`dir(name)`、`addDirectory(name)`（目录）：子目录表、按名字取子目录、往目录里放一个空子目录。
 * - `onCreate`（目录）：`getFileHandle(..., { create: true })` 创建文件时返回哪个假文件；返回 `undefined`
 *   或没设时新建一个空文件。用它让「刚创建的文件」是测试手里已有的某个句柄。
 * - `openStreams()`（目录）：它下面（含子目录）全部文件此刻打开着的流的数目。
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
 * 造一个共用的控制面。
 *
 * @param {{ log?: string[], permission?: PermissionSetup, requestOutcome?: PermissionState }} options
 *     `log` 给了就往里推 `fs:<方法名>`，和别的假对象共用一条时间线
 * @returns {FakeControlCore}
 */
function createControl(options) {
  const { log } = options
  /** @type {FakeFsCall[]} */
  const calls = []
  /** @type {Record<string, Error>} */
  const fail = {}
  /** @type {Record<string, Error>} */
  const throwSync = {}
  /** @type {((method: string, args: unknown[]) => Error | undefined) | undefined} */
  let failWhen
  /** 被挂住的方法：`hold()` 放进来的门，每个方法至多一道，只拦下一次调用 */
  /** @type {Record<string, { entered: () => void, gate: Promise<void>}>} */
  const gates = {}
  const setup = options.permission ?? 'granted'
  /** @type {Record<string, PermissionState>} */
  const permission =
    typeof setup === 'string'
      ? { read: setup, readwrite: setup }
      : { read: 'granted', readwrite: 'granted', ...setup }
  /** @type {PermissionState} */
  let requestOutcome = options.requestOutcome ?? 'granted'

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
   * 注入的失败在前，挂住的调用停在门口，真正的行为在后。
   *
   * @template T
   * @param {string} method
   * @param {unknown[]} args
   * @param {() => Promise<T>} body
   * @returns {Promise<T>}
   */
  async function through(method, args, body) {
    if (fail[method]) throw fail[method]
    const injected = failWhen?.(method, args)
    if (injected) throw injected
    const gate = gates[method]
    if (gate) {
      delete gates[method]
      gate.entered()
      await gate.gate
    }
    return body()
  }

  /**
   * 挂住某个方法的下一次调用。
   *
   * @param {string} method
   * @returns {FakeFsHold}
   */
  function hold(method) {
    /** @type {() => void} */
    let enterGate = () => {}
    /** @type {() => void} */
    let open = () => {}
    const entered = new Promise((resolve) => {
      enterGate = () => resolve(undefined)
    })
    const gate = new Promise((resolve) => {
      open = () => resolve(undefined)
    })
    gates[method] = { entered: enterGate, gate }
    return { entered, release: open }
  }

  return {
    calls,
    fail,
    throwSync,
    hold,
    permission,
    enter,
    through,
    log: () => calls.map((call) => call.method),
    get failWhen() {
      return failWhen
    },
    set failWhen(/** @type {FakeControl['failWhen']} */ value) {
      failWhen = value
    },
    get requestOutcome() {
      return requestOutcome
    },
    set requestOutcome(/** @type {PermissionState} */ value) {
      requestOutcome = value
    },
  }
}

/**
 * 给句柄装上权限查询、申请与 `isSameEntry`。
 *
 * @param {any} handle
 * @param {FakeControlCore} control
 */
function addAccess(handle, control) {
  handle.queryPermission = (/** @type {any} */ descriptor) => {
    control.enter('queryPermission', [descriptor])
    return control.through('queryPermission', [descriptor], async () => {
      const mode = descriptor?.mode ?? 'read'
      return control.permission[mode] ?? 'prompt'
    })
  }
  handle.requestPermission = (/** @type {any} */ descriptor) => {
    control.enter('requestPermission', [descriptor])
    return control.through('requestPermission', [descriptor], async () => {
      control.permission[descriptor?.mode ?? 'read'] = control.requestOutcome
      return control.requestOutcome
    })
  }
  handle.isSameEntry = (/** @type {any} */ other) => {
    control.enter('isSameEntry', [other])
    return control.through('isSameEntry', [other], async () => other === handle)
  }
}

/**
 * 浏览器接受的文件名：非空字符串，不带路径分隔符，不是 `.` 或 `..`。
 *
 * @param {unknown} name
 * @returns {boolean}
 */
function isAllowedName(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\')
  )
}

/**
 * 造一个磁盘文件和它的句柄。
 *
 * @param {{
 *   name?: string,
 *   content?: Uint8Array | string,
 *   exists?: boolean,
 *   log?: string[],
 *   permission?: PermissionSetup,
 *   requestOutcome?: PermissionState,
 * }} [options]
 *     `exists` 为假表示文件还不存在
 * @returns {FakeFile}
 */
export function createFakeFile(options = {}) {
  const { name = 'download.bin' } = options
  let bytes = toBytes(options.content)
  let present = options.exists ?? true
  const control = createControl(options)
  const notFound = () =>
    new DOMException(`A file named "${name}" was not found`, 'NotFoundError')
  /** 此刻打开着、还没 `close()`/`abort()` 的流的数目（I8） */
  let openStreams = 0

  /** @type {any} */
  const handle = {
    kind: 'file',
    name,

    getFile() {
      control.enter('getFile')
      return control.through('getFile', [], async () => {
        if (!present) throw notFound()
        return new File([bytes.slice()], name)
      })
    },

    createWritable(/** @type {any} */ writableOptions) {
      const args = writableOptions === undefined ? [] : [writableOptions]
      control.enter('createWritable', args)
      return control.through('createWritable', args, async () => {
        const keep = writableOptions?.keepExistingData === true
        if (keep && !present) throw notFound()
        // I8：同一个文件同一时刻至多一个打开的可写流，与 Chromium 一致
        if (openStreams > 0) {
          throw new DOMException(
            `Another writable stream is still open on "${name}"`,
            'NoModificationAllowedError',
          )
        }
        /** 草稿：`close()` 之前磁盘上的内容不受它影响 */
        let draft = keep ? bytes.slice() : new Uint8Array(0)
        let open = true
        openStreams++
        return {
          write(/** @type {any} */ params) {
            control.enter('write', [params])
            return control.through('write', [params], async () => {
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
            control.enter('close')
            return control.through('close', [], async () => {
              if (!open) return
              open = false
              openStreams--
              bytes = draft
              present = true
            })
          },
          abort() {
            control.enter('abort')
            return control.through('abort', [], async () => {
              if (!open) return
              open = false
              openStreams--
            })
          },
        }
      })
    },

    remove() {
      control.enter('remove')
      return control.through('remove', [], async () => {
        if (!present) throw notFound()
        present = false
        bytes = new Uint8Array(0)
      })
    },
  }
  addAccess(handle, control)

  // `failWhen`、`requestOutcome` 是存取器，不能靠展开复制，逐个转接
  return {
    handle,
    calls: control.calls,
    fail: control.fail,
    throwSync: control.throwSync,
    hold: control.hold,
    permission: control.permission,
    log: () => control.log(),
    get failWhen() {
      return control.failWhen
    },
    set failWhen(/** @type {FakeControl['failWhen']} */ value) {
      control.failWhen = value
    },
    get requestOutcome() {
      return control.requestOutcome
    },
    set requestOutcome(/** @type {PermissionState} */ value) {
      control.requestOutcome = value
    },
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
    /** 此刻打开着的流的数目（I8） */
    get openStreams() {
      return openStreams
    },
    /** @param {number} start @param {number} end */
    slice: (start, end) => bytes.subarray(start, end),
  }
}

/**
 * 造一个目录和它的句柄。`getFileHandle(name)` 只找目录里现成的条目，找不到是 `NotFoundError`；
 * 带 `{ create: true }` 时没有就创建一个空文件。`getDirectoryHandle(name)` 同理，创建的是空目录。
 * 名字不合法抛 `TypeError`。都与 Chromium 一致。
 *
 * @param {{
 *   name?: string,
 *   files?: { name: string, content?: Uint8Array | string }[],
 *   directories?: string[],
 *   log?: string[],
 *   permission?: PermissionSetup,
 *   requestOutcome?: PermissionState,
 * }} [options] `files` 是目录里已有的文件，`directories` 是已有的（空）子目录
 * @returns {FakeDirectory}
 */
export function createFakeDirectory(options = {}) {
  const { name = 'downloads', log } = options
  const control = createControl(options)
  /** @type {Map<string, FakeFile>} */
  const files = new Map()
  /** @type {Map<string, FakeDirectory>} */
  const directories = new Map()
  /** @type {((fileName: string) => FakeFile | undefined) | undefined} */
  let onCreate

  /**
   * @param {string} fileName
   * @param {Uint8Array | string} [content]
   * @returns {FakeFile}
   */
  function add(fileName, content) {
    const file = createFakeFile({ name: fileName, content, log })
    files.set(fileName, file)
    return file
  }

  /**
   * 造一个空的子目录并放进来。
   *
   * @param {string} dirName
   * @returns {FakeDirectory}
   */
  function addDirectory(dirName) {
    const child = createFakeDirectory({ name: dirName, log })
    directories.set(dirName, child)
    return child
  }
  for (const entry of options.files ?? []) add(entry.name, entry.content)
  for (const dirName of options.directories ?? []) addDirectory(dirName)

  const notFound = (/** @type {string} */ entryName) =>
    new DOMException(
      `An entry named "${entryName}" was not found`,
      'NotFoundError',
    )

  /** @type {any} */
  const handle = {
    kind: 'directory',
    name,

    getFileHandle(
      /** @type {any} */ fileName,
      /** @type {any} */ createOptions,
    ) {
      const args =
        createOptions === undefined ? [fileName] : [fileName, createOptions]
      control.enter('getFileHandle', args)
      return control.through('getFileHandle', args, async () => {
        if (!isAllowedName(fileName)) {
          throw new TypeError(
            `Name "${String(fileName)}" is not a valid file name`,
          )
        }
        // 条目在、文件却已被删除（`remove()` 或外部删除）：与从来没有过一样
        const existing = files.get(fileName)
        if (existing?.exists) return existing.handle
        if (!createOptions?.create) throw notFound(fileName)
        const created = existing ?? onCreate?.(fileName) ?? add(fileName)
        if (!created.exists) created.content = new Uint8Array(0)
        files.set(fileName, created)
        return created.handle
      })
    },

    getDirectoryHandle(
      /** @type {any} */ dirName,
      /** @type {any} */ createOptions,
    ) {
      const args =
        createOptions === undefined ? [dirName] : [dirName, createOptions]
      control.enter('getDirectoryHandle', args)
      return control.through('getDirectoryHandle', args, async () => {
        if (!isAllowedName(dirName)) {
          throw new TypeError(
            `Name "${String(dirName)}" is not a valid directory name`,
          )
        }
        const existing = directories.get(dirName)
        if (existing) return existing.handle
        if (!createOptions?.create) throw notFound(dirName)
        return addDirectory(dirName).handle
      })
    },

    /**
     * 目录里的条目：文件在前、子目录在后，各按放进去的先后。已被删除的文件不列。
     */
    async *entries() {
      control.enter('entries')
      // 经 through()：注入的失败与挂住对它同样生效
      await control.through('entries', [], async () => {})
      for (const [fileName, file] of files) {
        if (file.exists) yield [fileName, file.handle]
      }
      for (const [dirName, child] of directories) {
        yield [dirName, child.handle]
      }
    },

    removeEntry(/** @type {any} */ entryName) {
      control.enter('removeEntry', [entryName])
      return control.through('removeEntry', [entryName], async () => {
        const child = directories.get(entryName)
        if (child) {
          // 非空目录删不掉，与真实的实现一致（它不递归）
          if (child.files.size > 0 || child.directories.size > 0) {
            throw new DOMException(
              `The directory "${String(entryName)}" is not empty`,
              'InvalidModificationError',
            )
          }
          directories.delete(entryName)
          return
        }
        const file = files.get(entryName)
        if (!file?.exists) throw notFound(entryName)
        files.delete(entryName)
      })
    },
  }
  addAccess(handle, control)

  // `failWhen`、`requestOutcome` 是存取器，不能靠展开复制，逐个转接
  return {
    handle,
    calls: control.calls,
    fail: control.fail,
    throwSync: control.throwSync,
    hold: control.hold,
    permission: control.permission,
    log: () => control.log(),
    get failWhen() {
      return control.failWhen
    },
    set failWhen(/** @type {FakeControl['failWhen']} */ value) {
      control.failWhen = value
    },
    get requestOutcome() {
      return control.requestOutcome
    },
    set requestOutcome(/** @type {PermissionState} */ value) {
      control.requestOutcome = value
    },
    files,
    directories,
    file: (/** @type {string} */ fileName) => files.get(fileName),
    dir: (/** @type {string} */ dirName) => directories.get(dirName),
    add,
    addDirectory,
    get onCreate() {
      return onCreate
    },
    set onCreate(
      /** @type {((fileName: string) => FakeFile | undefined) | undefined} */ value,
    ) {
      onCreate = value
    },
    /** 它下面（含子目录）全部文件此刻打开着的流的数目 */
    openStreams() {
      let count = 0
      for (const file of files.values()) count += file.openStreams
      for (const child of directories.values()) {
        count += child.openStreams()
      }
      return count
    },
  }
}

/**
 * 假的两个文件选择器，装到 `env.showDirectoryPicker`、`env.showSaveFilePicker` 上。
 * 返回哪个句柄由 `directory`、`file` 决定，测试随时可以改；设成一个 `Error` 就以它拒绝。
 *
 * @param {{ log?: string[] }} [options]
 */
export function createFakePickers({ log } = {}) {
  /** @type {any} */
  let directory = null
  /** @type {any} */
  let file = null
  /** @type {any[][]} */
  const directoryCalls = []
  /** @type {any[][]} */
  const fileCalls = []
  /** @param {any} target */
  const outcome = (target) =>
    target instanceof Error ? Promise.reject(target) : Promise.resolve(target)
  return {
    showDirectoryPicker(/** @type {any[]} */ ...args) {
      directoryCalls.push(args)
      log?.push('picker:directory')
      return outcome(directory)
    },
    showSaveFilePicker(/** @type {any[]} */ ...args) {
      fileCalls.push(args)
      log?.push('picker:file')
      return outcome(file)
    },
    get directory() {
      return directory
    },
    set directory(/** @type {any} */ value) {
      directory = value
    },
    get file() {
      return file
    },
    set file(/** @type {any} */ value) {
      file = value
    },
    directoryCalls,
    fileCalls,
  }
}
