# large-file-download-in-web

Resumable large file download for the web: parallel `Range` requests in a Worker, IndexedDB checkpoints and direct-to-disk writing through the File System Access API. Zero runtime dependencies, native ES Modules, no build step. Chromium 116 and later only.

一个零运行时依赖的原生 ES Module 库，用 `Range` 分片并行下载大文件：Worker 负责分片、重试和断点记录（IndexedDB），并通过 File System Access API 直接写入用户选定的目录。不依赖任何前端框架，克隆下来即可使用，没有构建步骤。

## 特性

- **并行分片**：按 `Range` 请求并行下载，分片大小与并发数可配。服务器限制单次 `Range` 的长度时，按实际长度重新规划，文件照样下得完。
- **断点续传**：每下载完一片就记进 IndexedDB，页面刷新或关闭之后可以接着下，已经拿到的分片不会重下。
- **直写磁盘**：分片先缓冲在 IndexedDB，达到 `mergeThresholdBytes` 再把连续的前缀写进目标文件，内存和浏览器存储的占用都有上界。
- **自己扛网络抖动**：单个分片失败会退避重试，重试用完的分片放回队尾、任务继续；只有 `maxStallMs` 内没有任何进展才暂停。
- **行为可预期**：每次运行有且只有一个终态事件；22 个稳定的错误码（`ERROR_CODES`），都装在同一个错误类型 `DownloadError` 上。
- **保守的默认值**：新建任务不覆盖同名文件；取消默认只删本库写出来的文件；下载地址与请求头不落盘。

## 浏览器支持

只在 Chromium 116 及以上（Chrome、Edge 等）的安全上下文（HTTPS 或 `localhost`）里工作，需要 `FileSystemFileHandle`、`showDirectoryPicker` 或 `showSaveFilePicker`、`Worker`、`indexedDB` 和 `AbortSignal.any`。Safari、Firefox 没有可写的 File System Access API，不支持，也没有回退方案。

`isSupported()` 检查的就是上面这几项。`start()` 的前置检查与它相同，不支持的环境里得到 `ERR_NOT_SUPPORTED`。

## 安装

本包不发布到 npm，通过 git 地址安装：

```sh
npm install git+https://github.com/Lption/large-file-download-in-web.git
```

仓库是公开的，HTTPS 与 SSH 地址都可以，SSH 写法是 `npm install git+ssh://git@github.com:Lption/large-file-download-in-web.git`。安装后没有构建步骤。

## 提供 Worker

下载都在一个 Worker 里进行，主线程只负责选文件、收发消息和转发事件。`createDownloadManager()` 的 `createWorker` 必须返回一个 Worker，它运行的是库的 Worker 入口（`large-file-download-in-web/worker`）。Worker 在第一次需要它时才创建，崩溃之后在下次调用时重建。

### Vite：`?worker` 直接指向包的 Worker 入口

```js
import DownloadWorker from 'large-file-download-in-web/worker?worker'

const manager = createDownloadManager({
  createWorker: () => new DownloadWorker(),
})
```

### Vite：自己的 Worker 文件

想在 Worker 里加自己的消息处理，或者想统一管理 Worker 入口时，把库的入口导入自己的 Worker 文件：

```js
// download.worker.js
// 只为了副作用导入：库的入口在模块尾部的顶层语句里完成自举
import 'large-file-download-in-web/worker'
```

```js
import DownloadWorker from './download.worker.js?worker'
```

包的 `sideEffects` 只把这个入口列为例外，所以这一行导入不会被构建摇掉；仓库的 `npm run check:bundler` 守着这两种接法。

Vite 默认把 `?worker` 打成经典 Worker（IIFE），库在经典 Worker 和模块 Worker 里都能工作；需要模块 Worker 时配置 `worker.format: 'es'`。

### 无打包器

把仓库里的 `src/` 目录原样拷到静态目录，保持相对结构，例如 `/vendor/large-file-download-in-web/src/`：

```js
import { createDownloadManager } from '/vendor/large-file-download-in-web/src/index.js'

const manager = createDownloadManager({
  createWorker: () =>
    new Worker(
      new URL(
        '/vendor/large-file-download-in-web/src/worker/index.js',
        location.origin,
      ),
      { type: 'module' },
    ),
})
```

仓库里的示例页（`examples/vanilla/`）用的是同一种接法。

### 其它打包工具

Worker 入口是包的 `./worker` 子路径。按你的打包工具文档里加载 ES 模块 Worker 的写法，把它作为 Worker 的入口文件；或者像上面那样在自己的 Worker 文件里导入它。除 Vite 之外的工具没有逐一验证过。

## 快速上手

```js
import {
  createDownloadManager,
  DownloadError,
} from 'large-file-download-in-web'
import DownloadWorker from 'large-file-download-in-web/worker?worker'

const manager = createDownloadManager({
  // 必填：返回一个运行库 Worker 入口的 Worker，这里用 Vite 的 ?worker 写法
  createWorker: () => new DownloadWorker(),
})

manager.on('progress', ({ id, task }) => {
  // fileSize 在第一个成功响应之前是 null
  if (task.fileSize) console.log(id, `${task.loaded} / ${task.fileSize}`)
})
manager.on('completed', ({ id }) => console.log('done', id))
manager.on('paused', ({ id, reason, error }) => {
  if (reason === 'error') console.warn(id, 'paused:', error.code)
})
manager.on('error', ({ id, error }) => console.error(id, 'failed:', error.code))

async function download() {
  try {
    await manager.start({
      id: 'report-2026',
      url: 'https://example.com/files/report.bin',
      fileName: 'report.bin',
      headers: { Authorization: 'Bearer …' },
    })
  } catch (error) {
    // 用户关掉目录选择器是 ERR_PICKER_ABORTED，不是故障
    if (error instanceof DownloadError && error.code === 'ERR_PICKER_ABORTED')
      return
    throw error
  }
}

// 续传：url 必须重新给，headers 一样不进记录
async function resume(id, url) {
  await manager.resume(id, { url, headers: { Authorization: 'Bearer …' } })
}
```

`start()`、`resume()` 和一切会弹选择器或申请权限的调用都要放在点击处理器里：目录选择器、另存为对话框和权限请求都要求用户手势。

页面刷新之后，没下完的任务还在。加载时读出来，让用户点「继续」：

```js
for (const task of await manager.listTasks()) {
  renderPausedRow(task)
}
```

## 示例页

仓库自带一个不依赖任何框架的示例页和一台支持 `Range` 的演示服务器：

```sh
git clone https://github.com/Lption/large-file-download-in-web.git
cd large-file-download-in-web
npm install
npm run example
```

然后用 Chromium 116 及以上打开 `http://127.0.0.1:5173/`（`PORT` 环境变量可以改端口）。演示文件共五个，从空文件到 3 GiB；地址栏上的故障参数（例如 `?noRange=1`）可以演示各种失败路径，页面底部有说明。

### 效果图

一个 1200 MiB 的任务下载到一半时的样子，图在 `examples/vanilla/screenshot.png`：

![示例页：可下载文件列表，以及一个已合并 500 MiB、下载到一半的 1200 MiB 任务](examples/vanilla/screenshot.png)

## 工作方式

- **规划**：文件按 `chunkSize` 切成区间，每批并发 `parallel` 个 `Range` 请求。没传 `fileSize` 时先请求第一个分片，从它的 `Content-Range` 里读出总大小。
- **落库**：每个分片下载完就立刻写进 IndexedDB（库名 `large-file-download-in-web`，`tasks`、`chunks` 两个对象仓库），然后发一次 `progress`。
- **合并**：已缓冲的字节达到 `mergeThresholdBytes` 时，在批末把从文件开头算起连续的那一段写进目标文件，再删掉对应的分片记录。阈值在每批结束时检查，所以实际缓冲可以超过阈值至多一批，默认最多约 1.25 GiB（1 GiB 加一批 5 × 50 MiB）；服务器截短 `Range` 时一批按截短的长度计，更小；靠前的区间持续失败时一批只有一个请求（见下）。这些缓冲占用浏览器的存储配额。
- **重试**：网络错误、空闲超时（一个请求 `idleTimeoutMs` 内没有任何字节到达）、响应体比声明的短、408/425/429/5xx 都可以重试。一个区间重试 `maxRetries` 次仍失败（间隔从 `retryDelayMs` 起指数增长，上限 30 秒），就被放回队尾，任务继续；一个任务在 `maxStallMs` 内没有任何进展才暂停，带着最后一次失败的原因。靠前的区间一直失败时，后面下好的分片写不进文件，缓冲会越过阈值；这时每批只发排在最前面的那一个请求，直到合并重新写出字节。
- **不重试的失败**：401、403、404 这类状态不重试，同批其余分片下完后任务立即暂停，处理完由使用方 `resume()`。服务器忽略 `Range`、响应不合规这类不改服务器就没法继续的错误，任务直接以 `error` 结束。
- **收尾**：写满文件之后任务记录被删除。暂停、出错、取消各留下或清掉什么，见下面「API」和「限制」。

## API

### `createDownloadManager(options)`

返回一个下载管理器。选项在这里一次校验完：缺 `createWorker`，或者其余选项的类型不对，直接抛 `TypeError`。

| 选项               | 说明                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createWorker`     | 必填，返回一个运行库 Worker 入口的 Worker，见「提供 Worker」                                                                                                 |
| `pickerMode`       | 新建任务的默认保存方式：`'directory'`（默认，弹目录选择器）或 `'save-file'`（弹另存为对话框）。任务可以用自己的 `pickerMode` 覆盖                            |
| `pickDirectory`    | 替换默认的目录选择器，须返回目录句柄。默认是 `showDirectoryPicker({ mode: 'readwrite' })`                                                                    |
| `defaults`         | 运行参数的默认值，见下表。任务里给了的以任务为准；续传时除了 `chunkSize`（必须与记录一致）也都按那一次调用重新取值。同一个对象可以从 `manager.defaults` 读到 |
| `requestTimeoutMs` | 每个跨线程请求的超时，默认 `30000`；`0` 表示不超时                                                                                                           |
| `debug`            | 为 `true` 时在控制台打印与 Worker 收发的消息，默认 `false`。下载地址的查询串和请求头的值打成 `<redacted>`，凭证不进日志                                      |

### 方法

| 方法                         | 说明                                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(task)`                | 新建或继续一个任务。任务被接受后 resolve 一个 `TaskInfo`（此时 `started` 事件已经发出），否则 reject 一个 `DownloadError`。同一个 `id` 已有记录时按记录续传     |
| `resume(id, opts)`           | 按记录续传，`opts` 是 `{ url, headers?, credentials?, fileSize? }`，`url` 必填。它就是 `start({ id, ...opts })`，区别只在没有记录时 reject `ERR_TASK_NOT_FOUND` |
| `pause(id)`                  | 运行中的任务等它真正停下才 resolve：以 `completed` 结束给最终快照，以 `cancelled` 结束给 `null`，其余给当前快照。未运行的任务直接给当前快照，没有记录给 `null`  |
| `cancel(id, { removeFile })` | 清理完成后 resolve `{ fileRemoved, outcome? }`，见下                                                                                                            |
| `listTasks()`                | resolve 未完成任务的 `TaskInfo[]`，按创建时间升序                                                                                                               |
| `getTask(id)`                | resolve 一条 `TaskInfo`，没有记录时 `null`                                                                                                                      |
| `on(event, listener)`        | 订阅事件，返回取消监听的函数。监听器抛出的异常不会打断其它监听器，会写到 `console.error`                                                                        |
| `destroy()`                  | 对运行中的任务发 `paused`（`reason: 'user'`），终止 Worker，清空监听。记录保留，可以新建管理器后续传；之后再调用返回 Promise 的方法都 reject `ERR_DESTROYED`    |

关于 `cancel()`：

- `removeFile` 没有显式传入时，只有文件内容归本库所有才删：文件是本库新建的，或者本库已经往里写过内容。要保留半截文件就传 `{ removeFile: false }`。
- 删文件需要读写权限。没有用户手势或用户拒绝授权时，只删记录、不删文件，`fileRemoved` 是 `false`，不会 reject。
- 取消到达时文件恰好已经写完，运行照常以 `completed` 结束，什么都不删，返回值里多一个 `outcome: 'completed'`，这时不会有 `cancelled` 事件。
- 启动中的任务（`start()` 还没有返回）以及另一个标签页里正在运行的任务，reject `ERR_ALREADY_RUNNING`。
- 没有记录的 `id` 直接 resolve `{ fileRemoved: false }`，不发事件。

### 任务参数

传给 `start()` 的对象。`resume()` 只接受其中标了 ★ 的四项。

| 字段               | 说明                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `id`               | 必填，非空字符串，续传时凭它找到记录                                                                                   |
| `url`              | 必填，下载地址。不进记录，所以续传时必须重新给 ★                                                                       |
| `fileName`         | 新建任务必填，直接给 `fileHandle` 时也要给：非空字符串，不含 `/` 或 `\`，不是 `.` 或 `..`。已有记录时不用，也不校验    |
| `fileSize`         | 文件字节数，不传时从首个成功响应推断。续传时传了且与记录不同，进度作废、从头下载，`started` 事件的 `reset` 为 `true` ★ |
| `headers`          | 附加请求头，自带的 `Range` 会被库的覆盖。不进记录，续传时重新给。必须可以结构化克隆 ★                                  |
| `credentials`      | 与 `fetch` 的同名参数含义相同，不传时就是 `fetch` 的默认值。不进记录 ★                                                 |
| `fileHandle`       | 直接指定目标文件，例如已经用 `showSaveFilePicker()` 拿到了句柄                                                         |
| `directoryHandle`  | 自己持有的目录句柄。给了它就不再弹目录选择器，`pickerMode` 也不看                                                      |
| `overwrite`        | 目录里已有同名文件时是否覆盖，默认 `false`                                                                             |
| `pickerMode`       | 这个任务的保存方式，覆盖管理器的同名选项                                                                               |
| `chunkSize` 等七个 | 运行参数，见下表                                                                                                       |

### 运行参数与默认值

任务里给了的以任务为准，其次取管理器的 `defaults`，最后是内置默认值。除了 `maxRetries` 和 `retryDelayMs` 可以是 `0`，其余都必须是正整数，否则 `start()` reject `ERR_INVALID_TASK`。

| 参数                  | 默认值                | 说明                                                                                              |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------- |
| `chunkSize`           | `52428800`（50 MiB）  | 分片大小，字节。它进记录，续传时不能改                                                            |
| `parallel`            | `5`                   | 每批并发的请求数。服务器截短 `Range` 时每个请求按截短的长度计；前段区间持续失败时一批只发一个请求 |
| `maxRetries`          | `3`                   | 一个区间首次失败之外再试几次，之后放回队尾                                                        |
| `retryDelayMs`        | `1000`                | 第一次重试前等待的毫秒数，之后指数增长，单次不超过 30 秒                                          |
| `idleTimeoutMs`       | `30000`               | 一个请求多久没有任何字节到达就放弃这次尝试                                                        |
| `mergeThresholdBytes` | `1073741824`（1 GiB） | 已缓冲多少字节就在批末合并写盘                                                                    |
| `maxStallMs`          | `300000`（5 分钟）    | 一个任务多久没有任何进展就暂停。进展指有字节到达、分片落库、合并写盘或进度归零                    |
| `requestTimeoutMs`    | `30000`               | 只在管理器选项里：每个跨线程请求的超时                                                            |

### `TaskInfo`

任务的快照。`progress`、`completed` 等事件和 `getTask()`、`listTasks()` 给的都是它。

| 字段                          | 说明                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `id`、`fileName`、`createdAt` | 任务 id、目标文件名、创建时间（毫秒时间戳）                                                                          |
| `fileSize`                    | 文件字节数；第一个成功响应之前是 `null`，进度百分比要自己判断                                                        |
| `chunkSize`                   | 这个任务的分片大小                                                                                                   |
| `mergedSize`                  | 已经确认写进文件的字节数，对应文件开头 `[0, mergedSize)` 这一段                                                      |
| `bufferedSize`                | 已落库、还没写盘的分片字节总和                                                                                       |
| `loaded`                      | 等于 `mergedSize + bufferedSize`                                                                                     |
| `updatedAt`                   | 任务记录最近一次变动的时间：进度归零、合并写盘、确定文件大小等；缓冲里有分片时，不早于其中位置最靠后那一片的落库时间 |

## 事件

每次运行有且只有一个终态事件：`completed`、`paused`、`cancelled` 或 `error`。终态事件发出时任务已经不在运行中，监听器里可以直接对同一个 `id` 调 `start()`。

| 事件          | 载荷                           | 说明                                                                                                                                                                                                                             |
| ------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `started`     | `{ id, task, resumed, reset }` | 任务被接受并开始运行。`resumed` 为 `true` 表示接着已有记录续传，`reset` 为 `true` 表示续传时发现文件大小变了、进度已重置                                                                                                         |
| `progress`    | `{ id, task }`                 | 开始时、每片落库后、每次合并之后各发一次，进度归零的那次合并也算                                                                                                                                                                 |
| `completed`   | `{ id, task }`                 | 终态。文件写完，任务记录随之删除                                                                                                                                                                                                 |
| `paused`      | `{ id, task, reason, error? }` | 终态。`reason` 是 `'user'`（`pause()` 或 `destroy()`）或 `'error'`（带 `error`；运行中的任务被取消而清理落库失败时也是它，见「限制」的「取消与存储故障」）                                                                       |
| `cancelled`   | `{ id, fileRemoved }`          | 终态。记录已删除；`fileRemoved` 说明目标文件是否真的删掉了                                                                                                                                                                       |
| `error`       | `{ id, task?, error }`         | 终态。不改服务器或参数、`resume()` 也不会成功的错误；记录保留                                                                                                                                                                    |
| `workererror` | `{ error }`                    | 不是任务的终态事件：Worker 脚本加载失败、发生未捕获的异常，或者收到了它理解不了、无法反序列化的消息。此时在途的请求以 `ERR_WORKER` reject，运行中的任务收到 `paused`（`reason: 'error'`，`ERR_WORKER`），Worker 在下次调用时重建 |

## 错误码

所有错误都是 `DownloadError`，用 `error.code` 与导出的 `ERROR_CODES` 比较。除 `message` 外可能带 `httpStatus`、`expectedSize`、`actualSize`。

| 错误码                    | 何时出现                                                                                                                                                                                                                                                                      | 出现位置                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ERR_NOT_SUPPORTED`       | 浏览器缺少库需要的 API，见「浏览器支持」                                                                                                                                                                                                                                      | `start()` reject                                   |
| `ERR_INVALID_TASK`        | 任务或参数不合法：缺 `id`、`url`、`fileName`；`fileName` 含路径分隔符或是 `.`、`..`，或浏览器拒绝这个名字；`fileSize`、运行参数不是合法的整数；续传时 `chunkSize` 与记录不一致；`cancel()` 的选项不是对象或 `removeFile` 不是布尔值；发给 Worker 的命令里有无法结构化克隆的值 | `start()`、`resume()`、`cancel()` reject           |
| `ERR_PICKER_ABORTED`      | 用户关闭了目录选择器或另存为对话框                                                                                                                                                                                                                                            | `start()` reject                                   |
| `ERR_PERMISSION_DENIED`   | 用户拒绝目录或文件的读写权限，或在权限框里选了只读；Worker 写文件时遇到 `NotAllowedError` 或 `SecurityError`                                                                                                                                                                  | `start()` reject；`paused` 事件                    |
| `ERR_FILE_EXISTS`         | 新建任务时目录里已有同名文件，且没有传 `overwrite: true`                                                                                                                                                                                                                      | `start()` reject                                   |
| `ERR_FILE_IN_USE`         | 目标文件正被同一个管理器里另一个运行中或启动中的任务写入                                                                                                                                                                                                                      | `start()` reject                                   |
| `ERR_ALREADY_RUNNING`     | 同一个任务已经在本页运行或正在启动（`start()`）；`pause()` 遇到本页正在启动的任务，或另一个标签页里正在运行的任务；`cancel()` 遇到本页正在启动的任务，或另一个标签页里正在运行的任务。「另一个标签页里正在运行」的判断依赖 Web Locks，见「限制」                              | `start()`、`pause()`、`cancel()` reject            |
| `ERR_TASK_NOT_FOUND`      | `resume()` 时没有这个任务的记录                                                                                                                                                                                                                                               | `resume()` reject                                  |
| `ERR_DESTROYED`           | `destroy()` 之后调用返回 Promise 的方法                                                                                                                                                                                                                                       | 方法 reject                                        |
| `ERR_WORKER`              | Worker 脚本加载失败或发生未捕获的异常，随之在途的请求被 reject、运行中的任务被暂停；任务的状态机失控、申请任务锁的操作本身出错时也是它                                                                                                                                        | `workererror` 事件；方法 reject；`paused` 事件     |
| `ERR_TIMEOUT`             | 跨线程请求在 `requestTimeoutMs` 内没有应答。操作本身未必失败，以事件为准                                                                                                                                                                                                      | 方法 reject                                        |
| `ERR_STORAGE`             | IndexedDB 读写失败：分片落库失败且批末重试后仍失败，合并或取消时落库失败，载入的分片记录不满足不变量                                                                                                                                                                          | `start()` reject；`paused` 事件；`cancel()` reject |
| `ERR_RANGE_NOT_SUPPORTED` | 服务器忽略了 `Range` 请求，回了 `200`                                                                                                                                                                                                                                         | `error` 事件                                       |
| `ERR_SIZE_MISMATCH`       | 服务器报告的总大小与已知大小不一致。记录已重置为新的大小，下次续传从头下载                                                                                                                                                                                                    | `paused` 事件，带 `expectedSize`、`actualSize`     |
| `ERR_SIZE_UNKNOWN`        | 没传 `fileSize`，响应里也推断不出总大小：没有 `Content-Range`，或它的总大小是 `*`                                                                                                                                                                                             | `error` 事件                                       |
| `ERR_BAD_RESPONSE`        | `Range` 响应不合规：`Content-Range` 解析不了、没有范围、与请求的范围不符、长度超出，非空文件回了 `416`，分片与已有分片重叠等                                                                                                                                                  | `error` 事件                                       |
| `ERR_HTTP`                | 不可重试的 HTTP 状态（401、403、404 等）。不重试，同批其余请求结束后任务立即暂停                                                                                                                                                                                              | `paused` 事件，带 `httpStatus`                     |
| `ERR_CHUNK_FAILED`        | 可重试的失败（网络错误、空闲超时、响应体比声明的短、408/425/429/5xx）在一个区间内用尽了重试；任务因此在 `maxStallMs` 内没有进展而暂停时，`paused` 带的就是它。最后一次失败是 HTTP 状态时带 `httpStatus`                                                                       | `paused` 事件                                      |
| `ERR_WRITE_FAILED`        | `createWritable()`、`write()` 或 `close()` 失败                                                                                                                                                                                                                               | `paused` 事件                                      |
| `ERR_FILE_CHANGED`        | 一次运行内目标文件被截短或删除超过 2 次                                                                                                                                                                                                                                       | `paused` 事件                                      |
| `ERR_INCOMPLETE`          | 下载结束时写进文件的字节数与文件大小不一致                                                                                                                                                                                                                                    | `error` 事件                                       |
| `ERR_PROTOCOL`            | Worker 收到了它理解不了或无法反序列化的消息；Worker 发回的应答形状不对                                                                                                                                                                                                        | `workererror` 事件                                 |

## 限制与后续

### 限制

**服务器**

- 服务器必须按 RFC 9110 回应 `Range` 请求：`206` 加 `Content-Range`。忽略 `Range` 回 `200` 时任务以 `ERR_RANGE_NOT_SUPPORTED` 结束，不会写出一个坏文件。
- 跨域部署时服务器必须暴露这个头：`Access-Control-Expose-Headers: Content-Range`。没有它时文件大小推断不可用：没传 `fileSize` 的任务以 `ERR_SIZE_UNKNOWN` 结束；传了 `fileSize` 时照常下载，总大小校验降级为长度校验。
- 服务器限制单次 `Range` 的长度时，并发数不变，但请求数按该长度相应增多。这个长度不设下限，也不持久化，续传后重新探测一次。截得极短时代价很大：待下载的区间和已缓冲的分片记录都按「字节数除以该长度」增多，几百字节的上限配上一两个 GiB 的文件就可能耗尽 Worker 的内存，任务崩溃，同一个 Worker 里的其它任务一起暂停。常见的上限（1–10 MiB）不会触发。
- 文件大小必须可知：传了 `fileSize`，或者能从 `Content-Range` 读出来。读不出来时任务以 `ERR_SIZE_UNKNOWN` 结束。

**浏览器与页面**

- 只支持 Chromium 116 及以上的安全上下文，其它浏览器没有回退方案。
- 页面刷新或关闭时，运行中的任务不会有终态事件。记录还在，重新打开后用 `listTasks()` 读出来续传。续传要重新申请读写权限，所以库不做自动续传，`resume()` 必须在点击处理器里调用。
- `url`、`headers`、`credentials` 都不进记录，续传时请求相关的东西要重新给。
- 传给 `start()`、`resume()` 的 `headers`、`fileHandle` 等必须可以结构化克隆，不能带函数、DOM 节点之类。带了无法克隆的值时，这次调用 reject `ERR_INVALID_TASK`。极少数情况下消息发得出去、Worker 却无法反序列化，这时按 Worker 故障处理：`workererror` 带 `ERR_PROTOCOL`，在途的请求 reject `ERR_WORKER`，运行中的任务暂停。
- 每个跨线程请求都有超时。`pause()` 要等任务真正停下，碰上一段耗时的合并时可能超过 `requestTimeoutMs`：`ERR_TIMEOUT` 之后任务未必没停，以事件为准。

**目标文件**

- 新建任务遇到目录里已有的同名文件，默认 reject `ERR_FILE_EXISTS`；传 `overwrite: true` 才覆盖。覆盖发生在第一次合并写盘时，在那之前原文件不动。
- 取消默认只删除内容归本库所有的文件。一个已知的边角：`overwrite: true` 的任务在第一次合并写盘失败之后被取消，会把原文件删掉。「归本库所有」的标记在动文件之前就已记下；据 Chromium 的交换文件语义推断，这时磁盘上的原文件应该还完好（没有在真实浏览器里验证过）。需要保住原文件时传 `cancel(id, { removeFile: false })`。
- 目标文件不与同一个管理器里其它运行中或启动中的任务重复（`ERR_FILE_IN_USE`）。跨标签页无法比较句柄，没有这种检测。
- 一次运行内目标文件被外部截短或删除超过 2 次，任务暂停（`ERR_FILE_CHANGED`）。
- 写文件用的是 `createWritable()`，合并期间目标目录里会有一个 `.crswap` 交换文件。`destroy()`，或页面正在写入时被刷新、关闭，目标目录里可能残留 `.crswap`，可以手动删除。合并要不要复制文件里已有的内容、代价多大，与平台实现有关：本包没有在用户目录下做过这方面的实测，`.crswap` 的大小与合并耗时取决于浏览器实现和文件大小。

**IndexedDB**

- 缓冲的分片放在 IndexedDB 里，占用浏览器的存储配额，上限见「工作方式」。配额不足时任务以 `ERR_STORAGE` 暂停。
- 暂停和出错的任务记录一直保留，直到完成或取消。清除站点数据会丢掉这些记录，目标目录里已经写入的部分不会被清理。
- 别的标签页删除或升级这个库时，本页到数据库的连接会自动断开，之后的存储操作都以 `ERR_STORAGE` 失败，直到刷新页面。库里没有代码会删除或升级它，正常使用碰不到这一条。

**多个标签页**

- 有 Web Locks 时，同一个任务不能在两个标签页里同时运行：后到的 `start()`、`resume()` 得到 `ERR_ALREADY_RUNNING`。
- 没有 Web Locks 的环境里，跨标签页的互斥和 `cancel` 的保护都不可用：对另一个标签页里正在运行的任务，`pause()` 是空操作，只返回当前快照；`cancel()` 没有跨标签页保护。
- 对另一个标签页里正在运行的任务调 `cancel()`，会先按流程确认一次文件权限（权限尚未授予且处在点击处理器里时，会先弹一次权限框），然后才 reject `ERR_ALREADY_RUNNING`。

**取消与存储故障**

- 取消时读记录或删记录的那一步遇到 IndexedDB 故障，`cancel()` reject `ERR_STORAGE`，任务以 `paused`（`ERR_STORAGE`）结束，记录还在，再调一次 `cancel()` 可以完成。任务在启动阶段（`start()` 还没有返回）被取消的不算一次运行，这种情况下清理失败没有终态事件，以 `cancel()` 的 reject 为准。

### 暂不提供

以下不在本版的范围内，其中一部分可能在后续版本考虑：

字节级的进度回调；库内的自动续传；校验和、哈希校验；随文件增长的合并阈值；把服务器截短的长度持久化到记录；OPFS 中转或单连接流式顺序直写；非 Chromium 浏览器的回退方案；预先打好的经典（非模块）Worker 产物；发布到 npm；多文件批量下载的调度；跨标签页的「同一文件」检测；记住上次选过的目录。

## 开发

```sh
npm install
npm run check            # lint、格式检查、类型检查、测试
npm run check:bundler    # 用 Vite 构建两种接入方式，并加载打出来的 worker chunk 验证
```

`npm run check` 与 `npm run check:bundler` 需要 Node 20.3 及以上，CI 用的是 Node 22。
