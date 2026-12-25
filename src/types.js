/**
 * 全库共用的 JSDoc 类型。本文件只有注释与 `export {}`，不产生任何运行时代码，
 * 其他模块用 `import('./types.js').X` 引用这里的类型。
 *
 * 字段与取值规则以方案 3.3（数据模型）、3.5（消息协议）、3.6（主线程 API）为准。
 */

export {}

/* ------------------------------ 使用方可见的类型 ------------------------------ */

/**
 * 写入方式：`'direct'` 直接写盘（数据一到手就写进目标文件或它的分块文件），`'buffered'` 缓冲写盘
 * （分片先落进 IndexedDB，攒够一批再合并进目标文件）。
 *
 * @typedef {'direct' | 'buffered'} WriteMode
 */

/**
 * 直接写盘的落盘机制：`'chunked'` 分块直写（有目录句柄的任务，按 `chunkSize` 切成窗口分别写进分块文件，
 * 到齐后拼接一次），`'single-file'` 单文件直写（另存为与只给 `fileHandle` 的任务，按位置写进目标文件一个文件）。
 *
 * @typedef {'chunked' | 'single-file'} DirectLayout
 */

/**
 * 传给 `manager.start()` 的任务描述。
 *
 * @typedef {object} DownloadTask
 * @property {string} id 任务 id，续传时凭它找到记录
 * @property {string} url 下载地址。不进记录，所以续传时必须重新给
 * @property {string} [fileName] 目标文件名。新建任务必填；有记录时不用也不校验
 * @property {number | null} [fileSize] 文件字节数。未传时由首个响应推断
 * @property {Record<string, string>} [headers] 附加请求头，使用方自带的 `Range` 会被覆盖；必须可结构化克隆
 * @property {RequestInit['credentials']} [credentials] 与 `fetch` 的同名参数含义相同
 * @property {FileSystemFileHandle} [fileHandle] 直接指定目标文件
 * @property {FileSystemDirectoryHandle} [directoryHandle] 使用方自己持有的目录句柄；给了就不再弹目录选择器
 * @property {boolean} [overwrite] 目录里已有同名文件时是否覆盖，默认 `false`
 * @property {'directory' | 'save-file'} [pickerMode] 新建任务的保存方式，覆盖 manager 的同名选项
 * @property {number} [chunkSize] 分片大小（字节），默认 50 MiB。既进记录，也参与续传一致性校验
 * @property {number} [parallel] 每批并发的请求数，默认 5
 * @property {number} [maxRetries] 单个区间首次之外再试的次数，默认 3
 * @property {number} [retryDelayMs] 区间内首次重试前等待的毫秒数，默认 1000；之后指数增长，上限 30 s
 * @property {number} [idleTimeoutMs] 一个请求多久没有任何字节到达就放弃这次尝试，默认 30000
 * @property {number} [mergeThresholdBytes] 已缓冲达到多少字节就在批末合并写盘，默认 1 GiB
 * @property {number} [commitIntervalBytes] 单文件直写的提交间隔（字节）：未提交的字节达到多少就在批末提交，默认 1 GiB。
 *   只影响这一次运行，不进记录，续传时可以改
 * @property {number} [maxStallMs] 一个任务多久没有任何进展就暂停，默认 5 分钟
 * @property {WriteMode} [writeMode] 新建任务的写入方式，覆盖管理器的同名选项。有记录时不用；给了就必须与记录一致
 */

/**
 * `manager.resume()` 的第二个参数。续传时请求相关的东西都要重新给，`url` 必填。
 *
 * @typedef {object} ResumeOptions
 * @property {string} url
 * @property {Record<string, string>} [headers]
 * @property {RequestInit['credentials']} [credentials]
 * @property {number | null} [fileSize]
 */

/**
 * 任务快照。Worker 的 `get`、`list` 和事件里都带它，manager 原样转发给使用方。
 * `fileSize` 在首个成功响应之前是 `null`，进度百分比由使用方自己算。
 *
 * @typedef {object} TaskInfo
 * @property {string} id
 * @property {string} fileName
 * @property {number | null} fileSize
 * @property {number} chunkSize
 * @property {number} mergedSize 已确认写入文件的字节数，对应 `[0, mergedSize)`：缓冲写盘是已合并的连续前缀，直接写盘是已提交范围的连续前缀
 * @property {number} bufferedSize 缓冲写盘是已落库、尚未写盘的分片字节总和；直接写盘是 `loaded - mergedSize`（已接收但还不在连续前缀里的字节，含未提交的）
 * @property {number} loaded 已接收的字节总数：缓冲写盘等于 `mergedSize + bufferedSize`，直接写盘是 `received` 覆盖的字节总数
 * @property {number} savedSize 刷新或崩溃之后不会丢失、不需要重下的字节数：缓冲写盘等于 `loaded`，直接写盘是 `written` 覆盖的字节总数。恒有 `savedSize <= loaded`
 * @property {WriteMode} writeMode 这个任务实际使用的写入方式
 * @property {DirectLayout | null} directLayout 直接写盘的落盘机制；缓冲写盘为 `null`
 * @property {boolean} assembled 分块直写的任务：目标文件是否已经拼接完成；其余任务恒为 `false`
 * @property {number} createdAt
 * @property {number} updatedAt 缓冲写盘取任务记录与最后一片的较大者；直接写盘是记录最近一次改动并落库的时间（接收分片不刷新它）
 */

/**
 * `createDownloadManager()` 的选项。
 *
 * @typedef {object} ManagerOptions
 * @property {() => Worker} createWorker 必填，返回运行库 Worker 入口的 Worker，模块 Worker 或经典 Worker 都可以
 * @property {() => Promise<FileSystemDirectoryHandle>} [pickDirectory] 替换默认的目录选择器
 * @property {'directory' | 'save-file'} [pickerMode] 新建任务的默认保存方式，默认 `'directory'`
 * @property {RunOptionDefaults} [defaults] 运行参数的默认值，只影响之后新建的任务
 * @property {number} [requestTimeoutMs] 每个跨线程请求的超时（毫秒），默认 30000；`0` 表示不超时
 * @property {boolean} [debug] 为 `true` 时在控制台打印收发的消息；下载地址的查询串与请求头的值打成占位符
 * @property {WriteMode} [writeMode] 新建任务的默认写入方式，默认 `'direct'`
 * @property {ManagerEnv} [env] manager 读到的全局对象（定时器、控制台、能力探测），缺省是 `globalThis`。注入点，不进入公开文档
 */

/**
 * 主线程对外的七个事件，事件名到载荷类型的映射。
 * `started` 由 `start` 的应答转化而来，其余五个转发自 Worker 事件，`workererror` 来自 Worker 故障。
 *
 * @typedef {object} DownloadEventMap
 * @property {{ id: string, task: TaskInfo, resumed: boolean, reset: boolean }} started
 * @property {{ id: string, task: TaskInfo }} progress
 * @property {{ id: string, task: TaskInfo }} completed
 * @property {{ id: string, task: TaskInfo, reason: 'user' | 'error', error?: import('./errors.js').DownloadError }} paused
 * @property {{ id: string, fileRemoved: boolean, partsRemoved?: boolean }} cancelled `partsRemoved` 只在分块直写的任务上出现：分块目录有没有删干净
 * @property {{ id: string, task?: TaskInfo, error: import('./errors.js').DownloadError }} error
 * @property {{ error: import('./errors.js').DownloadError }} workererror
 */

/**
 * `createDownloadManager()` 的返回值。
 *
 * @typedef {object} DownloadManager
 * @property {RunOptionDefaults} defaults 运行参数的默认值，随每条 `start` 消息发给 Worker；改它只影响之后新建的任务
 * @property {(task: DownloadTask) => Promise<TaskInfo>} start 新建或继续一个任务，任务启动后 resolve
 * @property {(id: string, opts: ResumeOptions) => Promise<TaskInfo>} resume 按记录续传
 * @property {(id: string) => Promise<TaskInfo | null>} pause 运行中：任务结束后 resolve。以 `completed` 结束给最终快照；以 `cancelled` 结束或记录已不存在给 `null`；其余给当前快照。未运行：当前快照或 `null`
 * @property {(id: string, options?: { removeFile?: boolean }) => Promise<{ fileRemoved: boolean, partsRemoved?: boolean, outcome?: 'completed' }>} cancel 清理完成后 resolve；`removeFile` 缺省等于记录的 `owned`，`outcome` 只在 `'completed'` 时出现，`partsRemoved` 只在分块直写的任务上出现
 * @property {() => Promise<TaskInfo[]>} listTasks 未完成的任务
 * @property {(id: string) => Promise<TaskInfo | null>} getTask
 * @property {<K extends keyof DownloadEventMap>(event: K, listener: (payload: DownloadEventMap[K]) => void) => () => void} on 订阅事件，返回取消监听的函数
 * @property {() => void} destroy 对运行中的任务发 `paused(reason: 'user')`，终止 Worker，清空监听；记录保留
 */

/* -------------------------- 运行参数与 Worker 内部类型 -------------------------- */

/**
 * 一次运行用到的 8 个运行参数，全部已填好默认值。`requestTimeoutMs` 是 manager 选项，不在此列。
 *
 * @typedef {object} RunOptions
 * @property {number} chunkSize
 * @property {number} parallel
 * @property {number} maxRetries
 * @property {number} retryDelayMs
 * @property {number} idleTimeoutMs
 * @property {number} mergeThresholdBytes
 * @property {number} commitIntervalBytes 单文件直写的提交间隔（字节）
 * @property {number} maxStallMs
 */

/**
 * 运行参数的默认值，即 `manager.defaults`：8 个运行参数里给了哪些就算哪些。
 *
 * @typedef {Partial<RunOptions>} RunOptionDefaults
 */

/**
 * 一次运行里注入的依赖和回调，即 `RunContext` 里 8 个运行参数之外的部分。
 * 时钟、等待、定时器都以参数注入，测试里换成假的。
 *
 * @typedef {object} RunDeps
 * @property {string} id
 * @property {string} url
 * @property {Record<string, string> | undefined} headers
 * @property {RequestInit['credentials'] | undefined} credentials
 * @property {Store} store
 * @property {(type: string, extra?: Record<string, unknown>) => void} emit 发出一个 Worker 事件，即 `post({ type, id, ...extra })`
 * @property {() => number} now 单调时钟，真实实现是 `performance.now()`
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} sleep 可被 `signal` 中止的等待，中止时以 `signal.reason` reject
 * @property {(fn: () => void, ms: number) => unknown} setTimer 一次性定时器，返回句柄
 * @property {(id: unknown) => void} clearTimer
 * @property {typeof fetch} fetchImpl
 */

/**
 * 一次运行的上下文：`prepare` 解析好的运行参数，加上注入的依赖和回调。
 *
 * @typedef {RunOptions & RunDeps} RunContext
 */

/**
 * 任务记录。`tasks` store 里存的只有元数据，不含 blob；
 * `chunks` 只在运行期附着在内存里的记录上，不落库。
 *
 * @typedef {object} TaskRecord
 * @property {1} version 记录结构的版本
 * @property {string} id
 * @property {string} fileName
 * @property {number | null} fileSize 字节数；新建时未传则为 `null`，首个成功响应后写入
 * @property {number} chunkSize 任务参数，全程不变；规划粒度正常情况下等于它
 * @property {FileSystemFileHandle} fileHandle 续传时用
 * @property {boolean} owned 目标文件当前的内容（如果有）是本库写入的；只从假变真
 * @property {number} mergedSize 已确认写入文件的字节数：缓冲写盘是已合并进文件的连续前缀；直接写盘是已提交范围里从 0 起的连续前缀，提交时推导出来一并落库
 * @property {number} createdAt
 * @property {number} updatedAt 最近一次改动记录并落库的时间：合并、提交、重置或确定大小
 * @property {ChunkRecord[]} [chunks] 仅运行期、仅缓冲写盘：按 `start` 升序、两两不重叠的分片
 * @property {WriteMode} [writeMode] 写入方式。新建的记录一律显式写；读到缺失按 `'buffered'`，`prepare()` 会在内存里补齐
 * @property {DirectLayout | null} [directLayout] 落盘机制；缓冲写盘写 `null`
 * @property {ByteRange[]} [written] 已提交的范围：升序、两两不相交的闭区间（不变量 I2）；缓冲写盘恒为 `[]`。
 *   它只在流的 `close()` 成功**并且**记录落库之后改变（I1、I3），一律用新数组替换、不就地修改
 * @property {FileSystemDirectoryHandle} [directoryHandle] 只有分块直写有：目标文件所在的目录，续传时凭它找回分块目录
 * @property {string} [partsName] 只有分块直写有：分块目录的名字
 * @property {boolean} [assembled] 只有分块直写有：拼接流 `close()` 成功之后与 `owned` 同一次落库置真，之后不会变回假（I10）
 * @property {ByteRange[]} [received] 仅运行期、仅直接写盘：已接收的范围，含写进了流还没提交的那部分。`run` 开始时等于 `written`；
 *   `written` 覆盖的字节恒是它覆盖的字节的一部分（I9）。不落库，一律用新数组替换
 */

/**
 * 一个闭区间 `[start, end]`，两端都是字节偏移，恒有 `start <= end`。
 * 规划出来的待下载区间用它表示；已落库的分片（`ChunkRecord`）在区间运算里也当它用。
 *
 * @typedef {object} ByteRange
 * @property {number} start
 * @property {number} end
 */

/**
 * 一个已落库的分片。`end` 是闭区间的右端点，以服务器 `Content-Range` 的实际范围为准。
 *
 * @typedef {object} ChunkRecord
 * @property {number} start
 * @property {number} end
 * @property {Blob} blob 大小恒等于 `end - start + 1`
 * @property {number} updatedAt
 */

/**
 * `downloadChunk()` 的返回值，`start`、`end` 是实际拿到的闭区间。
 * `total` 在被接受的路径上总是一个非负整数；`end` 为 `-1` 表示没有分片（空文件）。
 *
 * @typedef {object} Chunk
 * @property {Blob} blob
 * @property {number} start
 * @property {number} end
 * @property {number} total
 */

/**
 * 文件系统调用出错的步骤名，写进 `fileError()` 的文案里。
 *
 * @typedef {'getFile' | 'createWritable' | 'write' | 'close' | 'getFileHandle' | 'getDirectoryHandle'
 *          | 'entries' | 'removeEntry' | 'read'} FsStep
 */

/**
 * 一个流（槽位）：分块直写一个窗口一个，单文件直写只有目标文件这一个。
 *
 * 槽位的三种状态不单设字段，由成员推出：**无流**是 `stream === null` 且没有段；**打开**是 `stream !== null`；
 * **已关闭待落库**是 `stream === null` 而有段。
 *
 * @typedef {object} Slot
 * @property {FileSystemWritableFileStream | null} stream 打开的流；没有流时为 `null`
 * @property {ByteRange[]} segments 写进这个流、尚未提交的段
 */

/**
 * `afterBatch()` 的返回值。前四个字段与缓冲写盘一期 `merge()` 之后的几条语句一一对应。
 *
 * @typedef {object} BatchResult
 * @property {number} committed 这次新提交（合并）的字节数
 * @property {boolean} reset 磁盘文件不可信、进度已归零（只有缓冲写盘会为真）
 * @property {boolean} progress 要不要发一次 `progress`：缓冲写盘做过一次合并就发（含 0 字节），直接写盘是 `committed > 0`
 * @property {boolean} done 文件已写满，循环直接结束（只有缓冲写盘「阈值合并恰好写满」为真）
 * @property {boolean} drain 进入缺口优先（只有缓冲写盘会为真）
 */

/**
 * `finalize()` 的返回值。
 *
 * @typedef {object} FinalizeResult
 * @property {number} committed
 * @property {boolean} progress
 * @property {'refill' | 'done' | 'done-leftover' | 'incomplete'} outcome
 *   `refill`：交还范围重新下载；`done-leftover`：文件已完整、分块目录没删干净，记录留给 `list` 重试；
 *   `incomplete`：只有缓冲写盘会返回，`drive()` 发完 `progress` 再抛 `ERR_INCOMPLETE`
 */

/**
 * 写入端。状态机只认这七个成员；`accept` 只有直接写盘的写入端实现（缓冲写盘的入账在 `persistChunk` 里）。
 * 写入端不碰 `emit`：进度事件一律由 `drive()` 按返回值发。钩子以异常退出时返回值就丢了，
 * 所以它们不在抛错之前做需要发事件的提交。
 *
 * @typedef {object} Sink
 * @property {() => Promise<number>} open `run` 开始时调用一次，在初始进度之前；返回这次校验丢掉的范围数
 * @property {() => Promise<boolean>} beforeBatch 每一批请求发出之前；返回它有没有做磁盘操作
 * @property {((chunk: Chunk) => Promise<void>) | undefined} [accept]
 * @property {() => Promise<BatchResult>} afterBatch 一批结束之后
 * @property {(signal: AbortSignal) => Promise<FinalizeResult>} finalize 所有字节都到手之后；单文件直写不看 `signal`
 * @property {(kind: 'paused' | 'error' | 'cancelled') => Promise<import('./errors.js').DownloadError | null>} settle
 *   永不 reject，返回值只在「用户原因的 `paused`」时被采用
 * @property {(newSize: number) => Promise<void>} reset 运行中文件大小变了；缓冲写入端不会被调用
 * @property {import('./errors.js').DownloadError | null} failure 这次运行里写入端的第一个失败；缓冲写入端恒为 `null`
 */

/**
 * `parseContentRange()` 的返回值。
 *
 * @typedef {object} ContentRange
 * @property {number | null} start 416 响应里范围位置写的是星号时为 `null`
 * @property {number | null} end 同上
 * @property {number | null} total complete-length 为星号时为 `null`
 */

/**
 * 一次 `apply()` 要原子执行的改动。各字段可以任意组合。
 *
 * @typedef {object} StoreChanges
 * @property {TaskRecord} [putTask] 写入或替换一条任务记录（`chunks` 不落库）
 * @property {string} [deleteTaskId] 删除一条任务记录
 * @property {(ChunkRecord & { id: string })[]} [putChunks] 写入分片记录
 * @property {{ id: string, start: number }[]} [deleteChunks] 按主键删除分片记录
 * @property {string} [deleteChunksOf] 按主键范围删除某个任务的全部分片
 */

/**
 * `storage.js` 的 `createStore()` 的返回值。任何失败都抛 `DownloadError('ERR_STORAGE')`。
 *
 * @typedef {object} Store
 * @property {(id: string) => Promise<TaskRecord | undefined>} getTask
 * @property {() => Promise<TaskRecord[]>} listTasks 按 `createdAt` 升序，相同按 `id`
 * @property {(id: string) => Promise<ChunkRecord[]>} getChunks 按 `start` 升序
 * @property {(changes: StoreChanges) => Promise<void>} apply 在单个 readwrite 事务里原子执行
 */

/**
 * 句柄在非标准成员上的补充类型。`queryPermission`、`requestPermission` 在 Chromium 里文件句柄与目录句柄
 * 都有，但 lib.dom 没有声明。两个成员都按可能缺失处理，调用前要判断。
 *
 * @typedef {object} PermissionMethods
 * @property {(descriptor: { mode: string }) => Promise<PermissionState>} [queryPermission]
 * @property {(descriptor: { mode: string }) => Promise<PermissionState>} [requestPermission]
 */

/**
 * 文件句柄加上它的非标准成员：权限查询与申请，以及句柄自己的 `remove`（只有文件句柄有）。
 * 用到时把 `FileSystemFileHandle` 断言成它。
 *
 * @typedef {FileSystemFileHandle & PermissionMethods & { remove?: (options?: object) => Promise<void> }} PermFileHandle
 */

/**
 * 目录句柄加上它的非标准成员：权限查询与申请。用到时把 `FileSystemDirectoryHandle` 断言成它。
 *
 * @typedef {FileSystemDirectoryHandle & PermissionMethods} PermDirectoryHandle
 */

/**
 * 目录句柄加上 `entries()`：`lib.dom` 没有声明这个成员，它在 Chromium 116 起就有（API 一开始就有）。
 * 逐条产出 `[名字, 句柄]`。用到时把目录句柄断言成它。
 *
 * @typedef {FileSystemDirectoryHandle & {
 *   entries(): AsyncIterable<[string, FileSystemHandle]>,
 * }} IterableDirectoryHandle
 */

/**
 * `start` 命令里的 `task`：使用方的原始字段，加上 manager 算出的 `fileHandle` 与 `owned`，
 * 以及分块直写需要的 `directLayout`、`directoryHandle`、`partsName`（由 manager 按任务拿不拿得到目录句柄定，
 * 只读）。8 个运行参数保持使用方给的原始值，没传的键不存在。
 *
 * @typedef {DownloadTask & {
 *   fileHandle: FileSystemFileHandle,
 *   owned: boolean,
 *   directLayout?: DirectLayout,
 *   partsName?: string,
 * }} StartTask
 */

/**
 * `start` 命令的载荷。填默认值的解析只发生在 Worker 的 `prepare` 里。
 *
 * @typedef {object} StartPayload
 * @property {StartTask} task
 * @property {RunOptionDefaults} defaults 即 `manager.defaults`
 */

/**
 * 一次运行的结局，`RunEntry.done` 的 resolve 值。`completed` 带最终快照，`paused`、`error` 带结束时的快照。
 *
 * @typedef {object} RunOutcome
 * @property {'completed' | 'paused' | 'error' | 'cancelled' | 'not-started' | 'crashed'} outcome
 * @property {TaskInfo} [task]
 */

/**
 * 运行中任务表的一个条目，`start` 一进入就登记完整。
 *
 * @typedef {object} RunEntry
 * @property {string} id
 * @property {AbortController} controller 以 `'pause'`、`'cancel'` 中止这次运行；看门狗判定的 `'stall'` 是 `run` 在内部产生的，不经过它
 * @property {Promise<RunOutcome>} done 永不 reject，由 `settle` resolve
 * @property {(outcome: RunOutcome) => void} settle
 * @property {(() => void) | null} release 任务锁的释放函数，取到锁后赋值，没取到为 `null`
 * @property {boolean} handover 锁已经交给正在等待的 `cancel` 命令
 * @property {boolean} started `run` 已经启动过。`prepare` 阶段就被取消的任务结局虽然记为 `cancelled`，但从来没有运行，不该有终态事件
 * @property {boolean} interruptClaimed 这次运行清理落库失败时的补发已经被认领。重叠的两条 `cancel` 命令各做一次清理，只有认领到的那条补发
 */

/* -------------------------------- 跨线程消息 -------------------------------- */

/**
 * @typedef {'start' | 'pause' | 'cancel' | 'list' | 'get'} CommandType
 */

/**
 * 错误对象跨线程时的形状。只带这五个字段，`cause`、`name`、`stack` 都不跨线程。
 *
 * @typedef {object} SerializedError
 * @property {string} code
 * @property {string} message
 * @property {number} [httpStatus]
 * @property {number} [expectedSize]
 * @property {number} [actualSize]
 */

/**
 * 主线程 → Worker 的请求，形如 `{ type, requestId, ...payload }`。
 *
 * @typedef {object} RequestMessage
 * @property {CommandType} type
 * @property {number} requestId
 * @property {StartTask} [task] 仅 `start`
 * @property {RunOptionDefaults} [defaults] 仅 `start`
 * @property {string} [id] `pause`、`cancel`、`get` 的任务 id
 * @property {boolean} [removeFile] 仅 `cancel`
 * @property {boolean} [removeParts] 仅 `cancel`：分块直写的任务要不要连分块目录一起删；缺省为真
 */

/**
 * Worker → 主线程的应答。成功时带 `result`，失败时带 `error`。
 * `requestId` 为 `null` 只出现在「无法反序列化的请求得到的 `ERR_PROTOCOL` 应答」上。
 *
 * @typedef {object} ReplyMessage
 * @property {'reply'} type
 * @property {number | null} requestId
 * @property {boolean} ok
 * @property {unknown} [result]
 * @property {SerializedError} [error]
 */

/**
 * Worker → 主线程的事件。`paused` 带 `reason` 与可选的 `error`，`cancelled` 带 `fileRemoved`；
 * 运行以取消结束、清理落库失败时 Worker 补发的 `paused` 可以不带 `task`，由 manager 用运行集合里的快照补上。
 * 每次运行有且只有一个终态事件（`completed`、`paused`、`cancelled`、`error`）。
 *
 * @typedef {object} WorkerEventMessage
 * @property {'progress' | 'completed' | 'paused' | 'cancelled' | 'error'} type
 * @property {string} id
 * @property {TaskInfo} [task]
 * @property {'user' | 'error'} [reason]
 * @property {SerializedError} [error]
 * @property {boolean} [fileRemoved]
 * @property {boolean} [partsRemoved] 仅 `cancelled`、仅分块直写的任务：分块目录有没有删干净
 */

/**
 * Worker 状态机失控时的通知，连同仍登记为运行中的任务 id。
 *
 * @typedef {object} CrashNotice
 * @property {'crash'} type
 * @property {string[]} ids
 * @property {SerializedError} error
 */

/**
 * `get` 应答的 `result`：任务快照（没有记录时为 `null`）与分片的位置信息（不带 blob）。
 * Worker 内部以它读取记录，manager 的 `readRecord()` 拿到的也是它。
 *
 * @typedef {object} RecordReply
 * @property {TaskDetail | null} task
 * @property {{ start: number, end: number, updatedAt: number }[]} chunks 按 `start` 升序
 */

/**
 * `start` 应答的 `result`：任务已进入运行，这里是应答时的快照与两条来源标记。
 *
 * @typedef {object} StartResult
 * @property {TaskInfo} task
 * @property {boolean} resumed 接着已有记录续传
 * @property {boolean} reset 记录因文件大小变化被重置
 */

/**
 * `pause` 应答的 `result`：运行中的任务等到结束才应答，`task` 是结束时的快照；以 `cancelled` 结束时为 `null`。
 * `outcome` 只在运行以 `completed` 结束时出现，此时 `task` 是最终快照。
 *
 * @typedef {object} PauseReply
 * @property {TaskInfo | null} task
 * @property {'completed'} [outcome]
 */

/**
 * `cancel` 应答的 `result`：`fileRemoved` 是目标文件是否真的删掉了。
 * `outcome` 只在运行以 `completed` 结束时出现：文件已经写完，什么都没删。
 *
 * @typedef {object} CancelReply
 * @property {boolean} fileRemoved
 * @property {'completed'} [outcome]
 * @property {boolean} [partsRemoved] 仅分块直写的任务：分块目录有没有删干净
 */

/* ------------------------------ manager 内部类型 ------------------------------ */

/**
 * `get` 应答里的完整快照：`TaskInfo` 加上目标文件句柄与 `owned`，分块直写的记录另有目录句柄与分块目录的名字。
 * 只有读取记录用得到，manager 对外（`getTask()`）时剥离这些字段。
 *
 * @typedef {TaskInfo & Partial<Pick<TaskRecord, 'fileHandle' | 'owned' | 'directoryHandle' | 'partsName'>>} TaskDetail
 */

/**
 * 运行集合的一个条目。Worker 失控或 manager 销毁时，任务以最近一次快照收到 `paused`；
 * Worker 补发的、不带 `task` 的 `paused` 也用 `lastTask` 补上快照。
 *
 * @typedef {object} RunningEntry
 * @property {TaskInfo} lastTask
 */

/**
 * `start` 请求的清理上下文。发出 `start` 消息之前按 `requestId` 登记；`start()` 的 promise 落定时删除，
 * `ERR_TIMEOUT` 除外——它保留到迟到的应答被处理为止；`handleCrash` 与 `destroy()` 清空整个 Map。
 *
 * @typedef {object} StartContext
 * @property {string} id
 * @property {FileSystemFileHandle} fileHandle
 * @property {boolean} createdNow 目标文件是这次 `start()` 创建的占位文件，失败时要删
 * @property {FileSystemDirectoryHandle | null} partsDirectory 目标文件所在的目录，分块目录建在它里面；分块直写的新任务才有。
 *   启动失败时对它 `removeEntry(partsName)`，所以这里记的是上一级，不是分块目录自己的句柄
 * @property {string | null} partsName 分块目录的名字。非空就表示这个目录是这次 `start()` 建的，启动失败时要删——
 *   只看它，不看 `createdNow`（`overwrite: true` 与「同时给两个句柄」的任务 `createdNow` 是假，分块目录照样是自己建的）
 */

/**
 * manager 读到的全局对象：定时器、控制台，以及 `isSupported()` 探测的那几项能力。
 * 生产环境就是 `globalThis`，测试里给一个替身。
 *
 * @typedef {object} ManagerEnv
 * @property {(fn: () => void, ms: number) => unknown} setTimeout 请求超时用
 * @property {(id: unknown) => void} clearTimeout
 * @property {{ log?: (...args: unknown[]) => void, error?: (...args: unknown[]) => void }} [console] `debug` 日志与监听器异常的上报
 * @property {unknown} [FileSystemFileHandle]
 * @property {unknown} [showDirectoryPicker]
 * @property {unknown} [showSaveFilePicker]
 * @property {unknown} [Worker]
 * @property {unknown} [indexedDB]
 * @property {{ any?: unknown } | undefined} [AbortSignal]
 * @property {Crypto} [crypto] 生成随机 uuid 用（分块目录的名字）；缺省用全局的 `crypto`
 */

/* --------------------------- 两个共用小工具的返回类型 --------------------------- */

/**
 * `protocol.js` 的 `createRequestTracker()` 的返回值。
 *
 * @typedef {object} RequestTracker
 * @property {(type: CommandType) => { requestId: number, promise: Promise<unknown> }} issue 登记一个请求并启动超时计时；应答成功时 resolve `result`，失败时 reject `DownloadError`
 * @property {(reply: ReplyMessage) => boolean} settle 交一条应答：在途请求就此结束；已超时的请求删掉登记并交给 `onLateReply`。返回是否匹配到了登记
 * @property {(error: unknown) => void} rejectAll 让全部在途请求（含已超时、仍登记的）以 `error` reject
 * @property {number} size 已登记、尚未被应答或撤销的请求数，含已超时的
 * @property {((type: CommandType, reply: ReplyMessage) => void) | null} onLateReply 迟到应答的处理器
 */

/**
 * 运行中请求在跟踪器里的登记。
 *
 * @typedef {object} PendingRequest
 * @property {CommandType} type
 * @property {number} requestId
 * @property {(result: unknown) => void} resolve
 * @property {(error: unknown) => void} reject
 * @property {boolean} timedOut 已经因超时被 reject；登记保留到迟到的应答到达
 * @property {unknown} timer 超时定时器的句柄；没有计时或已经触发时为 `null`
 */

/**
 * `emitter.js` 的 `createEmitter()` 的返回值。
 *
 * @typedef {object} Emitter
 * @property {(event: string, listener: (payload: unknown) => void) => () => void} on 订阅，返回取消监听的函数
 * @property {(event: string, listener: (payload: unknown) => void) => void} off
 * @property {(event: string, payload?: unknown) => void} emit 同步按注册顺序调用；listener 抛错不中断 `emit`、不传播给调用方
 * @property {() => void} clear 清空全部监听
 */
