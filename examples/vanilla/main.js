/**
 * 示例页（方案 3.11）：手测的载体，不是库的一部分，也不进 npm 包。页面分三块：顶部的能力提示、
 * 「可下载文件」、「下载任务」。
 *
 * 任务行在三种情况下出现：点「下载」时、收到 `started` 时（手测在控制台里直接调 `start()` 的任务也有行）、页面加载时
 * 读到的未完成任务。之后它随 `progress`、`paused`、`completed`、`cancelled`、`error` 更新，终态的行保留。页面不做任何
 * 下载逻辑，出错之后也不自动续传。演示文件的 id 就是文件名，所以每个文件只有一行。
 *
 * 文件分两部分。上半部分是不碰 DOM 的纯函数：交给 `start()` 的任务描述、下载地址、页面的默认参数、任务行的状态
 * 与文案，`tests/example-server.test.js` 在 Node 里直接测它们。下半部分是 `boot()`，把纯函数接到 DOM 与 manager
 * 上，只在作为页面脚本加载时运行。
 */

import {
  createDownloadManager,
  DownloadError,
  isSupported,
} from '../../src/index.js'

/** @typedef {import('../../src/types.js').DownloadManager} DownloadManager */
/** @typedef {import('../../src/types.js').DownloadTask} DownloadTask */
/** @typedef {import('../../src/types.js').RunOptionDefaults} RunOptionDefaults */
/** @typedef {import('../../src/types.js').TaskInfo} TaskInfo */

const KiB = 1024
const MiB = 1024 * KiB
const GiB = 1024 * MiB

/** 示例页发给演示服务器的请求头。服务器只检查它有没有 */
const AUTH_HEADERS = { Authorization: 'Bearer demo-token' }

/** 地址栏上会被原样附加到每个下载地址后面的故障参数（方案 3.11） */
const FAULT_KEYS = [
  'throttle',
  'failEvery',
  'failRange',
  'maxRange',
  'stall',
  'noRange',
  'authFailFrom',
]

/**
 * 任务行上的四个按钮。
 *
 * @typedef {'pause' | 'resume' | 'cancel' | 'overwrite'} ButtonKind
 */

const BUTTON_KINDS = /** @type {ButtonKind[]} */ ([
  'pause',
  'resume',
  'cancel',
  'overwrite',
])

const BUTTON_LABELS = /** @type {Record<ButtonKind, string>} */ ({
  pause: '暂停',
  resume: '继续',
  cancel: '取消',
  overwrite: '覆盖并重试',
})

/* --------------------------------- 纯函数 --------------------------------- */

/**
 * 演示服务器报告的一个文件。
 *
 * @typedef {object} DemoFile
 * @property {string} name
 * @property {number} size 字节数
 * @property {string} sha256 小写的十六进制摘要
 */

/**
 * 核对 `/api/files` 的应答：应当是一个数组，每项是名字、字节数、64 位十六进制摘要。它来自网络，不默认它正确，
 * 不合规的条目跳过并说明原因。名字只允许字母、数字、点、下划线、连字符：它同时是任务 id 和下载地址的一部分。
 *
 * @param {unknown} input
 * @returns {{ files: DemoFile[], problems: string[] }}
 */
export function parseFileList(input) {
  /** @type {DemoFile[]} */
  const files = []
  /** @type {string[]} */
  const problems = []
  if (!Array.isArray(input)) {
    return { files, problems: ['文件列表不是一个数组'] }
  }
  input.forEach((item, index) => {
    const entry =
      typeof item === 'object' && item !== null
        ? /** @type {Record<string, unknown>} */ (item)
        : {}
    const { name, size, sha256 } = entry
    if (
      typeof name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
    ) {
      problems.push(`第 ${index + 1} 项的名字不合法`)
      return
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      problems.push(`${name} 的大小不合法`)
      return
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      problems.push(`${name} 的 sha-256 不合法`)
      return
    }
    files.push({ name, size, sha256 })
  })
  return { files, problems }
}

/**
 * 下载地址：`/api/download/<文件名>`，后面跟上地址栏里的故障参数。只挑 `FAULT_KEYS` 这几个键，出现的顺序与值都不改；
 * 一个都没有时不带查询串。
 *
 * @param {string} base 页面地址，用来把相对路径补全
 * @param {string} fileName
 * @param {string} search 地址栏上的查询串，含开头的问号
 * @returns {string}
 */
export function downloadUrl(base, fileName, search) {
  const url = new URL(`/api/download/${encodeURIComponent(fileName)}`, base)
  const kept = [...new URLSearchParams(search)].filter(([key]) =>
    FAULT_KEYS.includes(key),
  )
  if (kept.length > 0) {
    const query = new URLSearchParams()
    for (const [key, value] of kept) query.append(key, value)
    url.search = query.toString()
  }
  return url.href
}

/**
 * 页面给 manager 的默认参数：合并阈值 300 MiB、单文件直写的提交间隔 300 MiB、停滞预算 10 秒，便于在 1.2 GiB 的文件上
 * 观察多次合并、多次提交与停滞暂停。地址栏上的 `maxStallMs`、`idleTimeoutMs`（毫秒）与 `chunkSize`、`commitIntervalBytes`
 * （字节）覆盖它们；写了但不是正整数的值忽略，并给出提醒。
 * `chunkSize` 与 `commitIntervalBytes` 是给自动化检查用的：把分片改成 5 MiB，200 MiB 的文件才有足够多的批，可以在中途
 * 暂停、刷新、取消；提交间隔调小，另存为的下载才看得到多次提交。
 *
 * @param {string} search
 * @returns {{ defaults: RunOptionDefaults, warnings: string[] }}
 */
export function pageDefaults(search) {
  const params = new URLSearchParams(search)
  /** @type {string[]} */
  const warnings = []
  /**
   * @param {string} key
   * @param {number | undefined} fallback
   * @returns {number | undefined}
   */
  const positiveInteger = (key, fallback) => {
    const raw = params.get(key)
    if (raw === null) return fallback
    const value = Number(raw)
    if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value > 0) {
      return value
    }
    warnings.push(`地址栏参数 ${key}=${raw} 不是正整数，已忽略`)
    return fallback
  }
  /** @type {RunOptionDefaults} */
  const defaults = {
    mergeThresholdBytes: 300 * MiB,
    commitIntervalBytes: positiveInteger('commitIntervalBytes', 300 * MiB),
    maxStallMs: positiveInteger('maxStallMs', 10 * 1000),
  }
  const idleTimeoutMs = positiveInteger('idleTimeoutMs', undefined)
  if (idleTimeoutMs !== undefined) defaults.idleTimeoutMs = idleTimeoutMs
  const chunkSize = positiveInteger('chunkSize', undefined)
  if (chunkSize !== undefined) defaults.chunkSize = chunkSize
  return { defaults, warnings }
}

/**
 * 一次下载在点击时的选项。
 *
 * @typedef {object} LaunchOptions
 * @property {DemoFile} file
 * @property {boolean} noSize 不传 `fileSize`，演示自动推断
 * @property {boolean} saveAs 用「另存为」对话框：任务传 `pickerMode: 'save-file'`，不传 `directoryHandle`
 * @property {boolean} buffered 用缓冲写盘（先存 IndexedDB，再合并进文件）：任务传 `writeMode: 'buffered'`
 */

/**
 * 交给 `start()` 的任务描述。写入方式不勾「用缓冲写盘」时不传，用库的默认（直接写盘，落盘机制由库按任务
 * 拿不拿得到目录句柄选）。
 *
 * @param {LaunchOptions} launch
 * @param {{ base: string, search: string, directoryHandle: FileSystemDirectoryHandle | null, overwrite: boolean }} context
 * @returns {DownloadTask}
 */
export function buildTask(launch, context) {
  const { file, noSize, saveAs, buffered } = launch
  /** @type {DownloadTask} */
  const task = {
    id: file.name,
    url: downloadUrl(context.base, file.name, context.search),
    fileName: file.name,
    headers: { ...AUTH_HEADERS },
  }
  if (!noSize) task.fileSize = file.size
  if (saveAs) task.pickerMode = 'save-file'
  else if (context.directoryHandle)
    task.directoryHandle = context.directoryHandle
  if (context.overwrite) task.overwrite = true
  if (buffered) task.writeMode = 'buffered'
  return task
}

/**
 * 任务行的状态。`idle` 是启动失败之后的样子（还没有记录，可以重新点「下载」）；`failed` 是 `error` 终态事件之后的
 * 样子，记录还在，可以「继续」或「取消」。
 *
 * @typedef {'idle' | 'starting' | 'downloading' | 'paused' | 'failed' | 'completed' | 'cancelled'} RowState
 */

/**
 * 任务行的全部状态，渲染只读它。
 *
 * @typedef {object} RowModel
 * @property {string} id
 * @property {string} fileName
 * @property {RowState} state
 * @property {TaskInfo | null} task 最近一次快照
 * @property {string | null} error 最近一次错误的文案
 * @property {boolean} fileExists 上次启动撞上了 `ERR_FILE_EXISTS`
 * @property {string | null} note 附带说明（文件或分块目录没有删除、记录被重置、文件已完整的残留任务）
 * @property {number} attempt 最近一次启动尝试的编号
 * @property {RowState} beforeStart 那次尝试之前的状态，失败时回到它
 * @property {boolean} busy 有一个 `pause()` 或 `cancel()` 还没返回
 * @property {LaunchOptions | null} launch 从文件列表发起时记下的选项，再次 `start` 时照它重建任务
 */

/**
 * 让任务行变化的事情。前两个由页面在调 manager 时发出，其余对应 manager 的事件。
 *
 * @typedef {
 *   | { type: 'attempt', attempt: number }
 *   | { type: 'start-failed', attempt: number, error: unknown }
 *   | { type: 'started', task: TaskInfo, reset: boolean }
 *   | { type: 'progress' | 'completed', task: TaskInfo }
 *   | { type: 'paused', task: TaskInfo, reason: 'user' | 'error', error?: unknown }
 *   | { type: 'cancelled', fileRemoved: boolean, partsRemoved?: boolean }
 *   | { type: 'error', task: TaskInfo | null, error: unknown }
 *   | { type: 'restored', task: TaskInfo }
 * } RowEvent
 */

/**
 * @param {string} id
 * @param {string} fileName
 * @returns {RowModel}
 */
export function newRow(id, fileName) {
  return {
    id,
    fileName,
    state: 'idle',
    task: null,
    error: null,
    fileExists: false,
    note: null,
    attempt: 0,
    beforeStart: 'idle',
    busy: false,
    launch: null,
  }
}

/**
 * 一件事作用在任务行上，返回新的状态，不改变传入的对象。与这一行无关的事（别的启动尝试的失败）原样返回。
 *
 * @param {RowModel} row
 * @param {RowEvent} event
 * @returns {RowModel}
 */
export function applyEvent(row, event) {
  switch (event.type) {
    case 'attempt':
      return {
        ...row,
        state: 'starting',
        beforeStart: row.state,
        attempt: event.attempt,
        error: null,
        fileExists: false,
        note: null,
      }
    case 'start-failed': {
      // 过时的尝试（例如对运行中的行又点了一次下载）不动这一行
      if (event.attempt !== row.attempt || row.state !== 'starting') return row
      return {
        ...row,
        state: row.beforeStart,
        error: describeError(event.error),
        fileExists:
          event.error instanceof DownloadError &&
          event.error.code === 'ERR_FILE_EXISTS',
      }
    }
    case 'started':
      return {
        ...row,
        state: 'downloading',
        fileName: event.task.fileName,
        task: event.task,
        error: null,
        fileExists: false,
        busy: false,
        note: event.reset ? '文件大小与记录里的不同，已从头开始' : null,
      }
    case 'progress':
      return { ...row, task: event.task }
    case 'completed':
      return {
        ...row,
        state: 'completed',
        task: event.task,
        error: null,
        busy: false,
      }
    case 'paused':
      return {
        ...row,
        state: 'paused',
        task: event.task,
        error: event.reason === 'error' ? describeError(event.error) : null,
        busy: false,
      }
    case 'cancelled': {
      // 目标文件、分块目录没删掉的各留一句，可以同时出现；都删了（或不是分块直写的任务）没有附注
      const notes = [
        event.fileRemoved ? null : '未完成的文件没有删除',
        event.partsRemoved === false ? '分块目录没有删除' : null,
      ].filter((/** @type {string | null} */ note) => note !== null)
      return {
        ...row,
        state: 'cancelled',
        busy: false,
        note: notes.length === 0 ? null : notes.join('；'),
      }
    }
    case 'error':
      return {
        ...row,
        state: 'failed',
        task: event.task ?? row.task,
        error: describeError(event.error),
        busy: false,
      }
    case 'restored':
      return {
        ...row,
        state: 'paused',
        task: event.task,
        note:
          event.task.assembled === true
            ? '文件已完整，点『继续』只清理分块目录（不需要网络）；『取消』会连同文件一起删除'
            : null,
      }
    default:
      // `RowEvent` 列全了全部事件，到这里只会是事件类型写错了：行保持不变
      return row
  }
}

/**
 * 错误的一行文案：`code`、`message`，带 `httpStatus` 时加上它，大小不符时加上两个大小。401 提示重新登录。
 * 不是 `DownloadError` 的值只留文案。
 *
 * @param {unknown} error
 * @returns {string}
 */
export function describeError(error) {
  if (!(error instanceof DownloadError)) {
    return error instanceof Error ? error.message : String(error)
  }
  let text = `${error.code}: ${error.message}`
  if (error.httpStatus !== undefined) text += `（HTTP ${error.httpStatus}）`
  if (error.expectedSize !== undefined && error.actualSize !== undefined) {
    text += `（应为 ${formatBytes(error.expectedSize)}，实际 ${formatBytes(error.actualSize)}）`
  }
  if (error.httpStatus === 401) text += '。登录已过期，请重新登录后继续'
  return text
}

/**
 * 能整除时用最大的单位（`3 GiB`、`300 MiB`），其余折成带两位小数的 MiB。
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes === 0) return '0 B'
  if (bytes % GiB === 0) return `${bytes / GiB} GiB`
  if (bytes % MiB === 0) return `${bytes / MiB} MiB`
  if (bytes % KiB === 0) return `${bytes / KiB} KiB`
  return `${(bytes / MiB).toFixed(2)} MiB`
}

const STATUS_TEXT = /** @type {Record<RowState, string>} */ ({
  idle: '',
  starting: '启动中…',
  downloading: '下载中',
  paused: '已暂停',
  failed: '出错',
  completed: '已完成',
  cancelled: '已取消',
})

/**
 * @param {RowModel} row
 * @returns {string}
 */
export function statusText(row) {
  if (row.state === 'paused' && row.error !== null) return '已暂停（出错）'
  return STATUS_TEXT[row.state]
}

/**
 * 进度文案：大小还不知道时是「正在获取文件大小…」；字节已到齐、任务还没完成时是「正在写入磁盘」
 * （收尾合并期间）；其余是 `已下载 / 总大小（百分比）`。
 *
 * @param {RowState} state
 * @param {TaskInfo | null} task
 * @returns {string}
 */
export function progressText(state, task) {
  if (task === null) return ''
  const { fileSize, loaded } = task
  if (fileSize === null) return '正在获取文件大小…'
  if (state === 'downloading' && loaded === fileSize) {
    return '正在写入磁盘'
  }
  const percent =
    fileSize === 0 ? 100 : Math.floor((loaded / fileSize) * 1000) / 10
  return `${formatBytes(loaded)} / ${formatBytes(fileSize)}（${percent}%）`
}

/**
 * 任务行的字节一行，按写入方式显示。缓冲写盘：「已合并 A · 已缓冲 B」；直接写盘：「分块直写 · 已保存 A · 未保存 B」
 * 或「单文件直写 · 已保存 A · 未保存 B」（按 `directLayout`）。A 是 `savedSize`（刷新或崩溃之后不会丢的字节），
 * B 是 `loaded - savedSize`；已全部保存（`savedSize === loaded`）时只显示「已保存 A」。
 *
 * @param {TaskInfo} task
 * @returns {string}
 */
export function bytesText(task) {
  if (task.writeMode !== 'direct') {
    return `已合并 ${formatBytes(task.mergedSize)} · 已缓冲 ${formatBytes(task.bufferedSize)}`
  }
  const layout = task.directLayout === 'single-file' ? '单文件直写' : '分块直写'
  const saved = `已保存 ${formatBytes(task.savedSize)}`
  if (task.savedSize === task.loaded) return `${layout} · ${saved}`
  const unsaved = formatBytes(task.loaded - task.savedSize)
  return `${layout} · ${saved} · 未保存 ${unsaved}`
}

/**
 * 取消确认框里说后果的那半句。「文件已完整、分块目录没删干净」的任务（`assembled` 为真）取消时缺省连下载完整的
 * 目标文件一起删，文案要对它属实。判定只看 `assembled`，不看 `loaded === fileSize`：范围齐了而拼接没做成的记录
 * 也是 `loaded === fileSize`，但它的目标文件还没写出来、取消时缺省不删。
 *
 * @param {TaskInfo | null} task
 * @returns {string}
 */
export function cancelConsequence(task) {
  return task?.assembled === true
    ? '会删除已经下载完整的文件（只想清理残留，请返回后点『继续』）。'
    : '会删除未完成的文件。'
}

/**
 * 按状态该显示的按钮：下载中「暂停」「取消」；已暂停或出错「继续」「取消」；启动中与终态没有按钮。
 * 上次启动撞上了同名文件（`ERR_FILE_EXISTS`）时，不论这一行回到了哪个状态，都只给「覆盖并重试」。
 *
 * @param {RowModel} row
 * @returns {ButtonKind[]}
 */
export function buttonsFor(row) {
  if (row.fileExists) return ['overwrite']
  switch (row.state) {
    case 'downloading':
      return ['pause', 'cancel']
    case 'paused':
    case 'failed':
      return ['resume', 'cancel']
    default:
      return []
  }
}

/* --------------------------------- 页面 --------------------------------- */

/**
 * 页面上用得到、lib.dom 没有声明的两个全局：目录选择器（File System Access API），以及手测用的 manager
 * （手测清单第 13、22 条在控制台里直接调它）。
 *
 * @typedef {object} PageWindow
 * @property {(options: { mode: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>} [showDirectoryPicker]
 * @property {DownloadManager} [__dlManager]
 */

/**
 * 任务行的 DOM。元素只建一次，渲染时只改文字与属性：进度事件很密，整行重建会吃掉按钮上的点击。
 *
 * @typedef {object} RowView
 * @property {HTMLElement} element
 * @property {RowModel} model
 * @property {{ kind: ButtonKind, button: HTMLButtonElement }[]} actions
 * @property {{
 *   name: HTMLElement,
 *   status: HTMLElement,
 *   bar: HTMLProgressElement,
 *   progress: HTMLElement,
 *   bytes: HTMLElement,
 *   error: HTMLElement,
 *   note: HTMLElement,
 * }} parts
 */

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function byId(id) {
  const element = document.getElementById(id)
  if (!element) throw new Error(`The page is missing #${id}`)
  return element
}

function boot() {
  const view = /** @type {Window & typeof globalThis & PageWindow} */ (window)
  const search = location.search
  const supported = isSupported()
  const { defaults, warnings } = pageDefaults(search)

  const supportLine = byId('support')
  const noticeList = byId('notices')
  const fileList = byId('files')
  const taskList = byId('tasks')
  const noSizeBox = /** @type {HTMLInputElement} */ (byId('opt-no-size'))
  const saveAsBox = /** @type {HTMLInputElement} */ (byId('opt-save-as'))
  const bufferedBox = /** @type {HTMLInputElement} */ (byId('opt-buffered'))
  const dialog = /** @type {HTMLDialogElement} */ (byId('cancel-dialog'))
  const dialogName = byId('cancel-name')
  const dialogConsequence = byId('cancel-consequence')

  /** 缓存的目录句柄：页面生命周期内只弹一次目录选择器 */
  let directoryHandle = /** @type {FileSystemDirectoryHandle | null} */ (null)
  /** 启动尝试的编号：一次尝试的失败只作用于它自己那一行、当时的状态 */
  let attempts = 0
  /** 确认框要取消的那一行 */
  let cancelTarget = /** @type {RowView | null} */ (null)
  /** @type {Map<string, RowView>} */
  const rows = new Map()

  supportLine.textContent = supported
    ? '当前浏览器具备所需的全部能力。'
    : '当前浏览器不支持：需要 Chromium 116 及以上，并在 localhost 或 HTTPS 下打开。'
  supportLine.classList.toggle('unsupported', !supported)

  /**
   * 页面级的提示（不属于任何一行），最多留 5 条。
   *
   * @param {string} text
   */
  function notify(text) {
    noticeList.append(el('li', '', text))
    while (noticeList.children.length > 5) {
      noticeList.firstElementChild?.remove()
    }
  }

  /** manager 的 `pickDirectory`：弹目录选择器，并把句柄缓存在页面变量里 */
  async function pickDirectory() {
    if (!view.showDirectoryPicker) throw new DownloadError('ERR_NOT_SUPPORTED')
    directoryHandle = await view.showDirectoryPicker({ mode: 'readwrite' })
    return directoryHandle
  }

  const manager = createDownloadManager({
    createWorker: () =>
      new Worker(new URL('./src/worker/index.js', import.meta.url), {
        type: 'module',
      }),
    pickDirectory,
    defaults,
    debug: new URLSearchParams(search).has('debug'),
  })
  view.__dlManager = manager

  /**
   * `start()` 要用的页面上下文：地址、地址栏参数、缓存的目录句柄。
   *
   * @param {boolean} overwrite
   */
  function launchContext(overwrite = false) {
    return {
      base: location.href,
      search: location.search,
      directoryHandle,
      overwrite,
    }
  }

  /** @param {RowView} row */
  function render(row) {
    const { model, parts } = row
    const task = model.task
    parts.name.textContent = model.fileName
    parts.status.textContent = statusText(model)
    parts.status.className = `status ${model.state}`
    parts.progress.textContent = progressText(model.state, task)
    parts.bytes.textContent = task === null ? '' : bytesText(task)
    if (task !== null && task.fileSize !== null) {
      // 空文件把进度条画满：max 为 0 的进度条显示的是不确定状态
      parts.bar.max = Math.max(task.fileSize, 1)
      parts.bar.value = task.loaded
    } else {
      parts.bar.removeAttribute('value')
    }
    const error =
      model.error === null
        ? null
        : model.fileExists
          ? `目录里已有同名文件。${model.error}`
          : model.error
    parts.error.textContent = error ?? ''
    parts.error.hidden = error === null
    parts.note.textContent = model.note ?? ''
    parts.note.hidden = model.note === null
    /** @type {Set<ButtonKind>} */
    const shown = new Set(buttonsFor(model))
    for (const { kind, button } of row.actions) {
      button.hidden = !shown.has(kind)
      button.disabled = !supported || model.busy
    }
  }

  /**
   * 一个任务的第一行；已经有这个 id 的行时返回它。
   *
   * @param {string} id
   * @param {string} fileName
   * @returns {RowView}
   */
  function ensureRow(id, fileName) {
    const existing = rows.get(id)
    if (existing) return existing
    // 每个按钮带着自己种类的类名（取消另加 secondary），手测时可以在控制台里按类名点到它
    const actions = BUTTON_KINDS.map((kind) => {
      const button = el('button', kind === 'cancel' ? 'cancel secondary' : kind)
      button.type = 'button'
      button.textContent = BUTTON_LABELS[kind]
      button.hidden = true
      return { kind, button }
    })
    const parts = {
      name: el('span', 'name'),
      status: el('span', 'status'),
      bar: el('progress'),
      progress: el('span', 'progress'),
      bytes: el('span', 'bytes'),
      error: el('p', 'error'),
      note: el('p', 'note'),
    }
    const detail = el('div', 'detail')
    detail.append(parts.progress, parts.status, parts.bytes)
    const body = el('div', 'body')
    body.append(parts.bar, detail, parts.error, parts.note)
    const actionBox = el('div', 'actions')
    for (const { button } of actions) actionBox.append(button)
    const element = el('li', 'task')
    element.append(parts.name, body, actionBox)
    /** @type {RowView} */
    const row = { element, model: newRow(id, fileName), actions, parts }
    for (const { kind, button } of actions) {
      button.addEventListener('click', () => {
        if (kind === 'pause') void pauseTask(row)
        else if (kind === 'resume') void launch(row)
        else if (kind === 'overwrite') void launch(row, { overwrite: true })
        else askCancel(row)
      })
    }
    taskList.querySelector('.empty')?.remove()
    taskList.append(element)
    rows.set(id, row)
    render(row)
    return row
  }

  /**
   * @param {string} id
   * @param {RowEvent} event
   */
  function update(id, event) {
    const row = rows.get(id)
    if (!row) return
    row.model = applyEvent(row.model, event)
    render(row)
  }

  /**
   * 文件列表上的「下载」。
   *
   * @param {DemoFile} file
   */
  async function download(file) {
    const row = ensureRow(file.name, file.name)
    const options = {
      file,
      noSize: noSizeBox.checked,
      saveAs: saveAsBox.checked,
      buffered: bufferedBox.checked,
    }
    if (row.model.state === 'starting' || row.model.state === 'downloading') {
      // 已经在启动或运行（例如双击）：照样调用，让库给出 ERR_ALREADY_RUNNING。行不动，结果只在通知区提示
      try {
        await manager.start(buildTask(options, launchContext()))
      } catch (error) {
        notify(`${file.name}：${describeError(error)}`)
      }
      return
    }
    row.model = { ...row.model, launch: options }
    await launch(row, { start: true })
  }

  /**
   * 启动一个任务。「覆盖并重试」与文件列表上的「下载」按记下的选项重新 `start`；「继续」走 `resume`。
   *
   * @param {RowView} row
   * @param {{ start?: boolean, overwrite?: boolean }} [how]
   */
  async function launch(row, { start = false, overwrite = false } = {}) {
    const attempt = ++attempts
    row.model = applyEvent(row.model, { type: 'attempt', attempt })
    render(row)
    try {
      if ((start || overwrite) && row.model.launch) {
        await manager.start(
          buildTask(row.model.launch, launchContext(overwrite)),
        )
      } else {
        await manager.resume(row.model.id, {
          url: downloadUrl(location.href, row.model.fileName, location.search),
          headers: { ...AUTH_HEADERS },
        })
      }
    } catch (error) {
      const next = applyEvent(row.model, {
        type: 'start-failed',
        attempt,
        error,
      })
      if (next === row.model) {
        notify(`${row.model.fileName}：${describeError(error)}`)
      } else {
        row.model = next
      }
    }
    render(row)
  }

  /** @param {RowView} row */
  async function pauseTask(row) {
    row.model = { ...row.model, busy: true }
    render(row)
    try {
      await manager.pause(row.model.id)
    } catch (error) {
      row.model = { ...row.model, error: describeError(error) }
    } finally {
      row.model = { ...row.model, busy: false }
      render(row)
    }
  }

  /** @param {RowView} row */
  async function cancelTask(row) {
    row.model = { ...row.model, busy: true }
    render(row)
    try {
      const reply = await manager.cancel(row.model.id)
      if (reply.outcome === 'completed') {
        row.model = {
          ...row.model,
          note: '取消时任务已经完成，文件没有删除',
        }
      }
    } catch (error) {
      row.model = { ...row.model, error: describeError(error) }
    } finally {
      row.model = { ...row.model, busy: false }
      render(row)
    }
  }

  /**
   * 「取消」先弹确认框，文案按这一行的任务说清楚后果（「文件已完整」的残留任务缺省连文件一起删）。
   * 确认之后 `cancel()` 是在确认按钮的点击这个手势里申请删除文件要的权限。
   *
   * @param {RowView} row
   */
  function askCancel(row) {
    cancelTarget = row
    dialogName.textContent = row.model.fileName
    dialogConsequence.textContent = cancelConsequence(row.model.task)
    dialog.returnValue = ''
    dialog.showModal()
  }

  /** @param {DemoFile} file */
  function renderFile(file) {
    const button = el('button', '', '下载')
    button.type = 'button'
    button.disabled = !supported
    button.addEventListener('click', () => void download(file))
    const item = el('li')
    item.append(
      el('span', 'name', file.name),
      el('span', 'size', formatBytes(file.size)),
      el('code', 'sha', file.sha256.slice(0, 12)),
      button,
    )
    fileList.append(item)
  }

  async function loadFiles() {
    try {
      const response = await fetch(new URL('/api/files', location.href))
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const { files, problems } = parseFileList(await response.json())
      fileList.querySelector('.empty')?.remove()
      for (const file of files) renderFile(file)
      if (files.length === 0) {
        fileList.append(el('li', 'empty', '服务器没有报告任何文件'))
      }
      for (const problem of problems) notify(`文件列表有问题：${problem}`)
    } catch (error) {
      notify(`读取文件列表失败：${describeError(error)}`)
    }
  }

  dialog.addEventListener('close', () => {
    const row = cancelTarget
    cancelTarget = null
    if (dialog.returnValue === 'confirm' && row) void cancelTask(row)
  })

  manager.on('started', ({ id, task, reset }) => {
    ensureRow(id, task.fileName)
    update(id, { type: 'started', task, reset })
  })
  manager.on('progress', ({ id, task }) =>
    update(id, { type: 'progress', task }),
  )
  manager.on('completed', ({ id, task }) =>
    update(id, { type: 'completed', task }),
  )
  manager.on('paused', ({ id, task, reason, error }) =>
    update(id, { type: 'paused', task, reason, error }),
  )
  manager.on('cancelled', ({ id, fileRemoved, partsRemoved }) =>
    update(id, { type: 'cancelled', fileRemoved, partsRemoved }),
  )
  manager.on('error', ({ id, task, error }) =>
    update(id, { type: 'error', task: task ?? null, error }),
  )
  manager.on('workererror', ({ error }) =>
    notify(`Worker 故障：${describeError(error)}`),
  )

  for (const warning of warnings) notify(warning)
  void loadFiles()
  manager
    .listTasks()
    .then((tasks) => {
      // 上次没下完的任务渲染成「已暂停」行；点「继续」时按 fileName 组出下载地址
      for (const task of tasks) {
        ensureRow(task.id, task.fileName)
        update(task.id, { type: 'restored', task })
      }
    })
    .catch((error) => notify(`读取未完成的任务失败：${describeError(error)}`))
}

// 作为页面脚本加载时启动；被测试导入时（Node 里没有 document）只有上面的纯函数可用
if (typeof document !== 'undefined') void boot()
