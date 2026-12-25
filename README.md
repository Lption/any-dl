# any-dl

Resumable large file download for the web: parallel `Range` requests in a Worker, resumable task records in IndexedDB and direct-to-disk writing through the File System Access API. Zero runtime dependencies, native ES Modules, no build step. Chromium 116 and later only.

一个零运行时依赖的原生 ES Module 库，用 `Range` 分片并行下载大文件：Worker 负责分片、重试和断点记录（IndexedDB 里只存任务记录，不存分片数据），并通过 File System Access API 直接写入用户选定的文件。不依赖任何前端框架，克隆下来即可使用，没有构建步骤。

## 特性

- **并行分片**：按 `Range` 请求并行下载，分片大小与并发数可配。服务器限制单次 `Range` 的长度时，按实际长度重新规划，文件照样下得完。
- **断点续传**：任务记录和「哪些字节已经写进文件」记在 IndexedDB，页面刷新或关闭之后可以接着下，已经提交的字节不会重下（刷新那一刻还没提交的一小段会重新下载）。
- **直写磁盘（默认）**：分片一下完就写进目标文件，不再把分片数据存进 IndexedDB，浏览器存储的配额基本不再被占用。拿得到目录句柄的任务（目录模式、自己给了 `directoryHandle`）用分块直写：写进目标目录里的分块文件，全部到齐后拼接一次；另存为与只给 `fileHandle` 的任务用单文件直写：按位置直接写进目标文件。要沿用 0.1.0 的做法（先缓冲在 IndexedDB、攒够再合并），传 `writeMode: 'buffered'`。
- **自己扛网络抖动**：单个分片失败会退避重试，重试用完的分片放回队尾、任务继续；只有 `maxStallMs` 内没有任何进展才暂停。
- **行为可预期**：每次运行有且只有一个终态事件；22 个稳定的错误码（`ERROR_CODES`），都装在同一个错误类型 `DownloadError` 上。
- **保守的默认值**：新建任务不覆盖同名文件；取消默认只删本库写出来的文件；下载地址与请求头不落盘。

## 升级须知

从 0.1.0 升级之后，**新任务默认直接写盘**（`writeMode` 缺省是 `'direct'`）：拿得到目录句柄的任务（目录模式、自己给了 `directoryHandle`）下载期间目标目录里会有一个分块目录；另存为与只给 `fileHandle` 的任务目录里不新增文件，但刷新页面最多重下一个提交间隔加一批。要沿用原来的做法（先存 IndexedDB、攒够再合并），在管理器上传 `writeMode: 'buffered'`，或只在某个任务上传。另有五件事会影响到使用方：

1. 目录模式下 `start()` 多一类失败：在目标目录里建不了分块目录时以 `ERR_INVALID_TASK` 或 `ERR_PERMISSION_DENIED` 结束，这时占位文件一并清掉。
2. 取消分块直写的任务会顺带删分块目录，为此要先对目录句柄确认权限、再对文件句柄确认（页面刷新之后取消这类任务要重新确认目录权限；`removeFile` 为真或缺省为真时，文件权限是否再弹一个框取决于浏览器实现）。`cancel()` 的返回值与 `cancelled` 事件多一个可选的 `partsRemoved`，`fileRemoved` 的含义不变。
3. 「正在写入磁盘」那一段变长了：分块直写要把整个文件再写一遍（读一遍、写一遍），耗时与文件大小成正比，原来最多是「合并阈值加一批」。
4. 页面刷新之后续传一个分块直写的任务，要重新确认目录权限（比 0.1.0 多一个权限框），然后才确认文件权限——后者是否还弹框取决于浏览器实现。
5. 包名改成 `any-dl`（原 `large-file-download-in-web`）：安装地址、`import` 的写法（含 `any-dl/worker` 子路径）、`debug` 日志的前缀都跟着改；IndexedDB 的库名也从 `large-file-download-in-web` 改成了 `any-dl`，这是不兼容的改动——旧库名下的任务记录不再被读取，`listTasks()` 里不再出现它们，`resume()` 得到 `ERR_TASK_NOT_FOUND`；目录里已写入的半截文件与浏览器存储里旧库的数据（最多约「合并阈值加一批」）不会被清理，需要手动删除（清除站点数据会删掉旧库）。要把它们下完只能重新下载。

## 浏览器支持

只在 Chromium 116 及以上（Chrome、Edge 等）的安全上下文（HTTPS 或 `localhost`）里工作，需要 `FileSystemFileHandle`、`showDirectoryPicker` 或 `showSaveFilePicker`、`Worker`、`indexedDB` 和 `AbortSignal.any`。Safari、Firefox 没有可写的 File System Access API，不支持，也没有回退方案。

`isSupported()` 检查的就是上面这几项。`start()` 的前置检查与它相同，不支持的环境里得到 `ERR_NOT_SUPPORTED`。

## 安装

本包不发布到 npm，通过 git 地址安装：

```sh
npm install git+https://github.com/Lption/any-dl.git
```

仓库是公开的，HTTPS 与 SSH 地址都可以，SSH 写法是 `npm install git+ssh://git@github.com:Lption/any-dl.git`。安装后没有构建步骤。

## 提供 Worker

下载都在一个 Worker 里进行，主线程只负责选文件、收发消息和转发事件。`createDownloadManager()` 的 `createWorker` 必须返回一个 Worker，它运行的是库的 Worker 入口（`any-dl/worker`）。Worker 在第一次需要它时才创建，崩溃之后在下次调用时重建。

### Vite：`?worker` 直接指向包的 Worker 入口

```js
import DownloadWorker from 'any-dl/worker?worker'

const manager = createDownloadManager({
  createWorker: () => new DownloadWorker(),
})
```

### Vite：自己的 Worker 文件

想在 Worker 里加自己的消息处理，或者想统一管理 Worker 入口时，把库的入口导入自己的 Worker 文件：

```js
// download.worker.js
// 只为了副作用导入：库的入口在模块尾部的顶层语句里完成自举
import 'any-dl/worker'
```

```js
import DownloadWorker from './download.worker.js?worker'
```

包的 `sideEffects` 只把这个入口列为例外，所以这一行导入不会被构建摇掉；仓库的 `npm run check:bundler` 守着这两种接法。

Vite 默认把 `?worker` 打成经典 Worker（IIFE），库在经典 Worker 和模块 Worker 里都能工作；需要模块 Worker 时配置 `worker.format: 'es'`。

### 无打包器

把仓库里的 `src/` 目录原样拷到静态目录，保持相对结构，例如 `/vendor/any-dl/src/`：

```js
import { createDownloadManager } from '/vendor/any-dl/src/index.js'

const manager = createDownloadManager({
  createWorker: () =>
    new Worker(new URL('/vendor/any-dl/src/worker/index.js', location.origin), {
      type: 'module',
    }),
})
```

仓库里的示例页（`examples/vanilla/`）用的是同一种接法。

### 其它打包工具

Worker 入口是包的 `./worker` 子路径。按你的打包工具文档里加载 ES 模块 Worker 的写法，把它作为 Worker 的入口文件；或者像上面那样在自己的 Worker 文件里导入它。除 Vite 之外的工具没有逐一验证过。

## 快速上手

```js
import { createDownloadManager, DownloadError } from 'any-dl'
import DownloadWorker from 'any-dl/worker?worker'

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
git clone https://github.com/Lption/any-dl.git
cd any-dl
npm install
npm run example
```

然后用 Chromium 116 及以上打开 `http://127.0.0.1:5173/`（`PORT` 环境变量可以改端口）。演示文件共五个，从空文件到 3 GiB；地址栏上的故障参数（例如 `?noRange=1`）可以演示各种失败路径，页面底部有说明。

「下载选项」里的「用缓冲写盘」勾上时任务带 `writeMode: 'buffered'`，不勾时用库的默认（直接写盘，落盘机制由库按任务拿不拿得到目录句柄选）。任务行的字节一栏按写入方式显示：缓冲写盘是「已合并 A · 已缓冲 B」，分块直写与单文件直写是「已保存 A · 未保存 B」，A 是刷新之后不会丢的字节（`savedSize`）。页面把合并阈值与单文件直写的提交间隔都设成 300 MiB、停滞预算设成 10 秒，便于在 1200 MiB 的文件上观察多次合并、提交与停滞暂停；地址栏上的 `commitIntervalBytes`（字节数）可以把它调小，边下边看已保存的字节分几次长上去。

### 效果图

目录模式下分块直写的任务下载到四分之一时的样子（不勾任何选项），图在 `examples/vanilla/screenshot.png`，由 `npm run check:browser -- --screenshot examples/vanilla/screenshot.png` 生成：

![示例页：可下载文件列表、三个下载选项，以及一个已保存 50 MiB、下载到四分之一的 200 MiB 分块直写任务](examples/vanilla/screenshot.png)

## 工作方式

写入方式是任务的属性，建任务时定下、进记录，续传时不能改（理由与 `chunkSize` 相同：它决定数据放在哪里）。`writeMode` 缺省是 `'direct'`（直接写盘），可以由管理器选项或任务字段改成 `'buffered'`（缓冲写盘，0.1.0 的做法）。直接写盘用哪一种落盘机制由库按任务拿不拿得到目录句柄自动选：拿得到的是分块直写，拿不到的是单文件直写；使用方不能直接指定，从 `start()` 的返回值和 `started` 事件的 `task.writeMode`、`task.directLayout` 读到实际用的那一种。三种写法共用下面这些流程：

- **规划**：文件按 `chunkSize` 切成区间，每批并发 `parallel` 个 `Range` 请求。没传 `fileSize` 时先请求第一个分片，从它的 `Content-Range` 里读出总大小。
- **记录**：任务记录存在 IndexedDB（库名 `any-dl`，`tasks`、`chunks` 两个对象仓库），`progress`、`completed` 等事件给的都是它的快照。下载地址、请求头不进记录，续传时要重新给。
- **重试**：网络错误、空闲超时（一个请求 `idleTimeoutMs` 内没有任何字节到达）、响应体比声明的短、408/425/429/5xx 都可以重试。一个区间重试 `maxRetries` 次仍失败（间隔从 `retryDelayMs` 起指数增长，上限 30 秒），就被放回队尾，任务继续；一个任务在 `maxStallMs` 内没有任何进展才暂停，带着最后一次失败的原因。进展指有字节到达、写入端提交了字节（合并写盘与直接写盘的提交都算）、单文件直写重开成功或进度归零。
- **不重试的失败**：401、403、404 这类状态不重试，同批其余分片下完后任务立即暂停，处理完由使用方 `resume()`。服务器忽略 `Range`、响应不合规这类不改服务器就没法继续的错误，任务直接以 `error` 结束。
- **收尾**：写满文件之后任务记录被删除。暂停、出错、取消各留下或清掉什么，见下面「API」和「限制」。

### 缓冲写盘（`writeMode: 'buffered'`）

0.1.0 的做法，行为不变。

- **落库**：每个分片下载完就立刻写进 IndexedDB 的 `chunks` 表，然后发一次 `progress`。这些缓冲占用浏览器的存储配额。
- **合并**：已缓冲的字节达到 `mergeThresholdBytes` 时，在批末把从文件开头算起连续的那一段写进目标文件，再删掉对应的分片记录。阈值在每批结束时检查，所以实际缓冲可以超过阈值至多一批，默认最多约 1.25 GiB（1 GiB 加一批 5 × 50 MiB）；服务器截短 `Range` 时一批按截短的长度计，更小。`mergeThresholdBytes` 只对缓冲写盘起作用。
- **缺口优先**：靠前的区间一直失败时，后面下好的分片写不进文件，缓冲会越过阈值；这时每批只发排在最前面的那一个请求，直到合并重新写出字节。
- **刷新会丢的量**：在途的一批；已合并的前缀与已落库的分片都不用重下（`savedSize` 等于 `loaded`）。

### 分块直写（`writeMode: 'direct'`，`directLayout: 'chunked'`）

拿得到目录句柄的任务用这一种：目录模式、自己给了 `directoryHandle`，或者 `fileHandle` 与 `directoryHandle` 同时给了（意思是在这个目录里用这个文件，分块目录建在那个目录里）。

- **分块窗口**：文件按 `chunkSize` 切成窗口，每个分片一下完就写进它所在窗口的分块文件（`part-<窗口序号>`），放在目标目录里本任务的分块目录（`<文件名前缀>.<8 位十六进制>.parts`）中。窗口写满就提交，没写满的在批末未提交的字节达到一个窗口时、以及运行结束时提交。全部到齐后把分块文件拼接成目标文件（读一遍、写一遍），再删掉分块目录。
- **存储**：`mergeThresholdBytes` 对它不起作用，IndexedDB 里只有一条任务记录，不存分片数据。
- **刷新会丢的量**：`loaded − savedSize` 是已接收但还没提交的字节，最多一个窗口加一批；已提交的窗口不用重下。
- **目标文件**：下载期间目标文件一直是 0 字节（目录模式下是一个占位文件），拼接完成时才整体替换它。`overwrite: true` 的任务，原文件到拼接完成才被替换。拼接期间进度条停在「正在写入磁盘」，耗时与文件大小成正比。

### 单文件直写（`writeMode: 'direct'`，`directLayout: 'single-file'`）

拿不到目录句柄的任务用这一种：另存为、只给 `fileHandle`。想用单文件直写而手里只有目录句柄的，自己 `getFileHandle()` 取到文件句柄、只传 `fileHandle`。

- **按位置写进目标文件**：每个分片一下完就按它的位置写进目标文件，没写到的位置是 0——下载期间目标文件就长到最靠后已写的位置，中间是空洞。目录里不新增文件，IndexedDB 里只有一条任务记录。
- **提交**：批末未提交的字节达到 `commitIntervalBytes`（默认 1 GiB）就提交一次。只在批末检查，所以每次提交的字节在间隔与「间隔加一批」之间；暂停和出错时也提交，取消时不提交。每次提交之后、下一批开始之前先把流重新打开（带上文件里已有的内容）。`commitIntervalBytes` 只对单文件直写起作用，`mergeThresholdBytes` 不起作用。
- **刷新会丢的量**：`loaded − savedSize` 是已接收但还没提交的字节，最多一个提交间隔加一批（默认约 1.25 GiB）；提交间隔就是刷新后最多要重下的量。间隔越大刷新后重下的越多，间隔越小重开越频繁。
- **重开的停顿**：每次提交之后、下一批开始之前有一段重开的停顿，文件越大越久，不可中止（`pause()`、`cancel()` 要等它做完）。代价目前只有带限定的说法：在无头 Chrome 的 OPFS 目录下实测到重开需要复制文件里已有的内容，用户目录下没有实测，是整份复制还是写时复制、代价多大随平台实现不同。本机磁盘上的一次观测（同样在无头 Chrome 的 OPFS 目录下）：不受速下载 1200 MiB 时，从一次提交到下一批第一片到达约 0.55 秒与 1 秒（文件里已有 500 MiB 与 1000 MiB 的时候）——量的是从一次提交到下一批第一片到达，含那一片的下载时间，所以是重开耗时的上界。重开成功算一次进展，重开的这段时间不会被算成停滞。
- **刷新之后的交换文件**：下载途中刷新页面，目标文件旁边会留下一个 `.crswap` 交换文件，续传并完成之后它还在，本库不清理它，见「限制」。
- **目标文件**：`overwrite: true` 的任务，以及直接给了已有内容的 `fileHandle` 的任务，原内容到第一次提交时才被替换。暂停恰好落在最后一批时文件其实已经完整（`savedSize === fileSize`），`resume()` 不发请求、直接完成；期间刷新页面的话这条记录按已完成处理，不再列出来。

### 收尾时可能留下的记录

- 范围齐了但拼接没做成的分块直写任务会留在 `listTasks()` 里（`loaded === fileSize`，`assembled` 为假），点「继续」只是重新拼接，不需要网络。
- 文件已经完整而分块目录没删干净的分块直写任务（极少见）仍会列出来（`loaded === fileSize`，`assembled` 为真）。`listTasks()` 每次都重试删分块目录，但刷新之后目录权限已经失效，要等用户带着手势调一次 `resume()`（推荐的清理办法：只删分块目录，不重新拼接，以 `completed` 结束，文件保留）才删得掉。对这种任务调 `cancel()` 时删除规则不变——它的文件归本库所有，不传 `removeFile` 就连已经下完的文件一起删，只想清掉分块目录要传 `removeFile: false`。界面要把它与「范围齐了但还没写完文件」的任务区别开：后者 `assembled` 为假，点「继续」要把整个文件再写一遍，取消时缺省不删目标文件。

## API

### `createDownloadManager(options)`

返回一个下载管理器。选项在这里一次校验完：缺 `createWorker`，或者其余选项的类型不对，直接抛 `TypeError`。

| 选项               | 说明                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createWorker`     | 必填，返回一个运行库 Worker 入口的 Worker，见「提供 Worker」                                                                                                              |
| `writeMode`        | 新建任务的默认写入方式：`'direct'`（默认，直接写盘）或 `'buffered'`（缓冲写盘，0.1.0 的做法）。任务可以用自己的 `writeMode` 覆盖。它不是运行参数，不进 `manager.defaults` |
| `pickerMode`       | 新建任务的默认保存方式：`'directory'`（默认，弹目录选择器）或 `'save-file'`（弹另存为对话框）。任务可以用自己的 `pickerMode` 覆盖                                         |
| `pickDirectory`    | 替换默认的目录选择器，须返回目录句柄。默认是 `showDirectoryPicker({ mode: 'readwrite' })`                                                                                 |
| `defaults`         | 运行参数的默认值，见下表。任务里给了的以任务为准；续传时除了 `chunkSize`（必须与记录一致）也都按那一次调用重新取值。同一个对象可以从 `manager.defaults` 读到              |
| `requestTimeoutMs` | 每个跨线程请求的超时，默认 `30000`；`0` 表示不超时                                                                                                                        |
| `debug`            | 为 `true` 时在控制台打印与 Worker 收发的消息，默认 `false`。下载地址的查询串和请求头的值打成 `<redacted>`，凭证不进日志                                                   |

### 方法

| 方法                         | 说明                                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(task)`                | 新建或继续一个任务。任务被接受后 resolve 一个 `TaskInfo`（此时 `started` 事件已经发出），否则 reject 一个 `DownloadError`。同一个 `id` 已有记录时按记录续传     |
| `resume(id, opts)`           | 按记录续传，`opts` 是 `{ url, headers?, credentials?, fileSize? }`，`url` 必填。它就是 `start({ id, ...opts })`，区别只在没有记录时 reject `ERR_TASK_NOT_FOUND` |
| `pause(id)`                  | 运行中的任务等它真正停下才 resolve：以 `completed` 结束给最终快照，以 `cancelled` 结束给 `null`，其余给当前快照。未运行的任务直接给当前快照，没有记录给 `null`  |
| `cancel(id, { removeFile })` | 清理完成后 resolve `{ fileRemoved, partsRemoved?, outcome? }`，见下                                                                                             |
| `listTasks()`                | resolve 未完成任务的 `TaskInfo[]`，按创建时间升序                                                                                                               |
| `getTask(id)`                | resolve 一条 `TaskInfo`，没有记录时 `null`                                                                                                                      |
| `on(event, listener)`        | 订阅事件，返回取消监听的函数。监听器抛出的异常不会打断其它监听器，会写到 `console.error`                                                                        |
| `destroy()`                  | 对运行中的任务发 `paused`（`reason: 'user'`），终止 Worker，清空监听。记录保留，可以新建管理器后续传；之后再调用返回 Promise 的方法都 reject `ERR_DESTROYED`    |

关于 `cancel()`：

- `removeFile` 没有显式传入时，只有文件内容归本库所有才删：文件是本库新建的，或者本库已经往里写过内容。要保留半截文件就传 `{ removeFile: false }`。`removeFile` 只管目标文件，含义与 0.1.0 相同。
- 删文件需要读写权限。没有用户手势或用户拒绝授权时，只删记录、不删文件，`fileRemoved` 是 `false`，不会 reject。
- 分块直写的任务取消时分块目录总是删（它是本库的内部产物，记录一删就没人认得它），与 `removeFile` 是真是假无关：先对目录句柄确认权限，再对文件句柄确认；拿不到目录权限时不删分块目录，不 reject。返回值与 `cancelled` 事件多一个可选的 `partsRemoved`（分块目录是否删干净），只有分块直写的任务带；`fileRemoved` 仍是「目标文件是否真的删掉了」。
- 文件已完整而分块目录没删干净的分块直写任务（`assembled` 为真，仍列在 `listTasks()` 里）取消时规则不变：不传 `removeFile` 会连同已经下完的目标文件一起删；只想清理分块目录要传 `removeFile: false`，或者改用 `resume()`（只删分块目录，不重新拼接，文件保留）。
- 取消到达时文件恰好已经写完，运行照常以 `completed` 结束，什么都不删，返回值里多一个 `outcome: 'completed'`，这时不会有 `cancelled` 事件。
- 启动中的任务（`start()` 还没有返回）以及另一个标签页里正在运行的任务，reject `ERR_ALREADY_RUNNING`。
- 没有记录的 `id` 直接 resolve `{ fileRemoved: false }`，不发事件。

### 任务参数

传给 `start()` 的对象。`resume()` 只接受其中标了 ★ 的四项。

| 字段               | 说明                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | 必填，非空字符串，续传时凭它找到记录                                                                                                                                               |
| `url`              | 必填，下载地址。不进记录，所以续传时必须重新给 ★                                                                                                                                   |
| `fileName`         | 新建任务必填，直接给 `fileHandle` 时也要给：非空字符串，不含 `/` 或 `\`，不是 `.` 或 `..`。已有记录时不用，也不校验                                                                |
| `fileSize`         | 文件字节数，不传时从首个成功响应推断。续传时传了且与记录不同，进度作废、从头下载，`started` 事件的 `reset` 为 `true` ★                                                             |
| `headers`          | 附加请求头，自带的 `Range` 会被库的覆盖。不进记录，续传时重新给。必须可以结构化克隆 ★                                                                                              |
| `credentials`      | 与 `fetch` 的同名参数含义相同，不传时就是 `fetch` 的默认值。不进记录 ★                                                                                                             |
| `fileHandle`       | 直接指定目标文件，例如已经用 `showSaveFilePicker()` 拿到了句柄。只给 `fileHandle` 而不给 `directoryHandle` 的任务是单文件直写                                                      |
| `directoryHandle`  | 自己持有的目录句柄。给了它就不再弹目录选择器，`pickerMode` 也不看；任务是分块直写，分块目录建在这个目录里。与 `fileHandle` 同时给了时，文件按 `fileHandle`，分块目录建在这个目录里 |
| `overwrite`        | 目录里已有同名文件时是否覆盖，默认 `false`                                                                                                                                         |
| `pickerMode`       | 这个任务的保存方式，覆盖管理器的同名选项                                                                                                                                           |
| `writeMode`        | 这个任务的写入方式（`'direct'` 或 `'buffered'`），覆盖管理器的同名选项。只在新建时起作用：续传时给了就必须与记录一致，否则 `ERR_INVALID_TASK`                                      |
| `chunkSize` 等八个 | 运行参数，见下表                                                                                                                                                                   |

### 运行参数与默认值

任务里给了的以任务为准，其次取管理器的 `defaults`，最后是内置默认值。除了 `maxRetries` 和 `retryDelayMs` 可以是 `0`，其余都必须是正整数，否则 `start()` reject `ERR_INVALID_TASK`。

| 参数                  | 默认值                | 说明                                                                                                          |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `chunkSize`           | `52428800`（50 MiB）  | 分片大小，字节。它进记录，续传时不能改；分块直写用它做分块窗口的大小                                          |
| `parallel`            | `5`                   | 每批并发的请求数。服务器截短 `Range` 时每个请求按截短的长度计；前段区间持续失败时一批只发一个请求（缓冲写盘） |
| `maxRetries`          | `3`                   | 一个区间首次失败之外再试几次，之后放回队尾                                                                    |
| `retryDelayMs`        | `1000`                | 第一次重试前等待的毫秒数，之后指数增长，单次不超过 30 秒                                                      |
| `idleTimeoutMs`       | `30000`               | 一个请求多久没有任何字节到达就放弃这次尝试                                                                    |
| `mergeThresholdBytes` | `1073741824`（1 GiB） | 缓冲写盘：已缓冲多少字节就在批末合并写盘。直接写盘下不起作用                                                  |
| `commitIntervalBytes` | `1073741824`（1 GiB） | 单文件直写：未提交的字节达到多少就在批末提交。其它写入方式下不起作用                                          |
| `maxStallMs`          | `300000`（5 分钟）    | 一个任务多久没有任何进展就暂停。进展指有字节到达、写入端提交了字节、单文件直写重开成功或进度归零              |
| `requestTimeoutMs`    | `30000`               | 只在管理器选项里：每个跨线程请求的超时                                                                        |

### `TaskInfo`

任务的快照。`progress`、`completed` 等事件和 `getTask()`、`listTasks()` 给的都是它。

| 字段                          | 说明                                                                                                                                                                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`、`fileName`、`createdAt` | 任务 id、目标文件名、创建时间（毫秒时间戳）                                                                                                                                                                                                                          |
| `fileSize`                    | 文件字节数；第一个成功响应之前是 `null`，进度百分比要自己判断                                                                                                                                                                                                        |
| `chunkSize`                   | 这个任务的分片大小                                                                                                                                                                                                                                                   |
| `writeMode`                   | 这个任务实际使用的写入方式：`'buffered'` 或 `'direct'`。建任务时定下，续传时不能改                                                                                                                                                                                   |
| `directLayout`                | 直接写盘的落盘机制：`'chunked'`（分块直写）或 `'single-file'`（单文件直写）；缓冲写盘为 `null`                                                                                                                                                                       |
| `savedSize`                   | 刷新或崩溃之后不会丢失、不需要重下的字节数。缓冲写盘等于 `loaded`；分块直写是已提交的窗口覆盖的字节总数；单文件直写是已提交的字节总数。恒有 `savedSize <= loaded`                                                                                                    |
| `loaded`                      | 已接收的字节总数。缓冲写盘等于 `mergedSize + bufferedSize`；直接写盘是已接收的范围覆盖的字节总数，`loaded − savedSize` 就是刷新会丢的量                                                                                                                              |
| `mergedSize`                  | 已确认写进文件的字节数，对应文件开头 `[0, mergedSize)` 这一段。缓冲写盘与单文件直写是已合并、已提交的连续前缀；分块直写是已提交窗口里从 0 起的连续前缀——拼接完成之前它不代表目标文件里有多少字节（目标文件一直是 0 字节）                                            |
| `bufferedSize`                | 缓冲写盘是已落库、还没写盘的分片字节总和；直接写盘是 `loaded − mergedSize`（已接收但还不在连续前缀里的字节，含还没提交的），判断「还有多少没保存」要用 `loaded − savedSize`                                                                                          |
| `assembled`                   | 分块直写的任务：目标文件是否已经拼接完成；其余任务恒为 `false`                                                                                                                                                                                                       |
| `updatedAt`                   | 任务记录最近一次变动的时间。缓冲写盘：进度归零、合并写盘、确定文件大小等，缓冲里有分片时不早于其中位置最靠后那一片的落库时间；直接写盘：最近一次改动并落库的时间（提交、进度归零、确定文件大小），接收分片不刷新它——判断「最近有没有新分片到达」要看 `progress` 事件 |

## 事件

每次运行有且只有一个终态事件：`completed`、`paused`、`cancelled` 或 `error`。终态事件发出时任务已经不在运行中，监听器里可以直接对同一个 `id` 调 `start()`。

| 事件          | 载荷                                 | 说明                                                                                                                                                                                                                             |
| ------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `started`     | `{ id, task, resumed, reset }`       | 任务被接受并开始运行。`resumed` 为 `true` 表示接着已有记录续传，`reset` 为 `true` 表示续传时发现文件大小变了、进度已重置                                                                                                         |
| `progress`    | `{ id, task }`                       | 开始时、每片落库后（缓冲写盘）、每次合并或提交之后各发一次，进度归零的那次合并也算                                                                                                                                               |
| `completed`   | `{ id, task }`                       | 终态。文件写完，任务记录随之删除                                                                                                                                                                                                 |
| `paused`      | `{ id, task, reason, error? }`       | 终态。`reason` 是 `'user'`（`pause()` 或 `destroy()`）或 `'error'`（带 `error`；运行中的任务被取消而清理落库失败时也是它，见「限制」的「取消与存储故障」）                                                                       |
| `cancelled`   | `{ id, fileRemoved, partsRemoved? }` | 终态。记录已删除；`fileRemoved` 说明目标文件是否真的删掉了，`partsRemoved`（只有分块直写的任务带）说明分块目录是否删干净                                                                                                         |
| `error`       | `{ id, task?, error }`               | 终态。不改服务器或参数、`resume()` 也不会成功的错误；记录保留                                                                                                                                                                    |
| `workererror` | `{ error }`                          | 不是任务的终态事件：Worker 脚本加载失败、发生未捕获的异常，或者收到了它理解不了、无法反序列化的消息。此时在途的请求以 `ERR_WORKER` reject，运行中的任务收到 `paused`（`reason: 'error'`，`ERR_WORKER`），Worker 在下次调用时重建 |

## 错误码

所有错误都是 `DownloadError`，用 `error.code` 与导出的 `ERROR_CODES` 比较。除 `message` 外可能带 `httpStatus`、`expectedSize`、`actualSize`。

| 错误码                    | 何时出现                                                                                                                                                                                                                                                                                                                                                               | 出现位置                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ERR_NOT_SUPPORTED`       | 浏览器缺少库需要的 API，见「浏览器支持」                                                                                                                                                                                                                                                                                                                               | `start()` reject                                   |
| `ERR_INVALID_TASK`        | 任务或参数不合法：缺 `id`、`url`、`fileName`；`fileName` 含路径分隔符或是 `.`、`..`，或浏览器拒绝这个名字；`fileSize`、运行参数不是合法的整数；`writeMode` 不是 `'direct'`、`'buffered'` 之一；续传时 `chunkSize` 或 `writeMode` 与记录不一致；浏览器拒绝分块目录的名字；`cancel()` 的选项不是对象或 `removeFile` 不是布尔值；发给 Worker 的命令里有无法结构化克隆的值 | `start()`、`resume()`、`cancel()` reject           |
| `ERR_PICKER_ABORTED`      | 用户关闭了目录选择器或另存为对话框                                                                                                                                                                                                                                                                                                                                     | `start()` reject                                   |
| `ERR_PERMISSION_DENIED`   | 用户拒绝目录或文件的读写权限，或在权限框里选了只读；在目标目录里建不了分块目录（权限被拒）；Worker 写文件、读写分块目录时遇到 `NotAllowedError` 或 `SecurityError`                                                                                                                                                                                                     | `start()` reject；`paused` 事件                    |
| `ERR_FILE_EXISTS`         | 新建任务时目录里已有同名文件，且没有传 `overwrite: true`                                                                                                                                                                                                                                                                                                               | `start()` reject                                   |
| `ERR_FILE_IN_USE`         | 目标文件正被同一个管理器里另一个运行中或启动中的任务写入                                                                                                                                                                                                                                                                                                               | `start()` reject                                   |
| `ERR_ALREADY_RUNNING`     | 同一个任务已经在本页运行或正在启动（`start()`）；`pause()` 遇到本页正在启动的任务，或另一个标签页里正在运行的任务；`cancel()` 遇到本页正在启动的任务，或另一个标签页里正在运行的任务。「另一个标签页里正在运行」的判断依赖 Web Locks，见「限制」                                                                                                                       | `start()`、`pause()`、`cancel()` reject            |
| `ERR_TASK_NOT_FOUND`      | `resume()` 时没有这个任务的记录                                                                                                                                                                                                                                                                                                                                        | `resume()` reject                                  |
| `ERR_DESTROYED`           | `destroy()` 之后调用返回 Promise 的方法                                                                                                                                                                                                                                                                                                                                | 方法 reject                                        |
| `ERR_WORKER`              | Worker 脚本加载失败或发生未捕获的异常，随之在途的请求被 reject、运行中的任务被暂停；任务的状态机失控、申请任务锁的操作本身出错时也是它                                                                                                                                                                                                                                 | `workererror` 事件；方法 reject；`paused` 事件     |
| `ERR_TIMEOUT`             | 跨线程请求在 `requestTimeoutMs` 内没有应答。操作本身未必失败，以事件为准                                                                                                                                                                                                                                                                                               | 方法 reject                                        |
| `ERR_STORAGE`             | IndexedDB 读写失败：分片落库失败且批末重试后仍失败（缓冲写盘），合并、提交或取消时落库失败，载入的任务记录或分片记录不满足不变量                                                                                                                                                                                                                                       | `start()` reject；`paused` 事件；`cancel()` reject |
| `ERR_RANGE_NOT_SUPPORTED` | 服务器忽略了 `Range` 请求，回了 `200`                                                                                                                                                                                                                                                                                                                                  | `error` 事件                                       |
| `ERR_SIZE_MISMATCH`       | 服务器报告的总大小与已知大小不一致。记录已重置为新的大小，下次续传从头下载                                                                                                                                                                                                                                                                                             | `paused` 事件，带 `expectedSize`、`actualSize`     |
| `ERR_SIZE_UNKNOWN`        | 没传 `fileSize`，响应里也推断不出总大小：没有 `Content-Range`，或它的总大小是 `*`                                                                                                                                                                                                                                                                                      | `error` 事件                                       |
| `ERR_BAD_RESPONSE`        | `Range` 响应不合规：`Content-Range` 解析不了、没有范围、与请求的范围不符、长度超出，非空文件回了 `416`，分片与已有分片重叠等                                                                                                                                                                                                                                           | `error` 事件                                       |
| `ERR_HTTP`                | 不可重试的 HTTP 状态（401、403、404 等）。不重试，同批其余请求结束后任务立即暂停                                                                                                                                                                                                                                                                                       | `paused` 事件，带 `httpStatus`                     |
| `ERR_CHUNK_FAILED`        | 可重试的失败（网络错误、空闲超时、响应体比声明的短、408/425/429/5xx）在一个区间内用尽了重试；任务因此在 `maxStallMs` 内没有进展而暂停时，`paused` 带的就是它。最后一次失败是 HTTP 状态时带 `httpStatus`                                                                                                                                                                | `paused` 事件                                      |
| `ERR_WRITE_FAILED`        | 写文件失败：`createWritable()`、`write()` 或 `close()` 失败，读写分块文件、分块目录失败；直接写盘收尾时目标文件的大小不对（分块直写在拼接之后，单文件直写在最后一次提交之后）                                                                                                                                                                                          | `paused` 事件                                      |
| `ERR_FILE_CHANGED`        | 一次运行内目标文件（缓冲写盘、单文件直写）或分块文件（分块直写）被外部截短或删除超过 2 次                                                                                                                                                                                                                                                                              | `paused` 事件                                      |
| `ERR_INCOMPLETE`          | 下载结束时写进文件的字节数与文件大小不一致。直接写盘的任务不会出现它：范围不够时交还重新下载                                                                                                                                                                                                                                                                           | `error` 事件                                       |
| `ERR_PROTOCOL`            | Worker 收到了它理解不了或无法反序列化的消息；Worker 发回的应答形状不对                                                                                                                                                                                                                                                                                                 | `workererror` 事件                                 |

## 限制与后续

### 限制

**服务器**

- 服务器必须按 RFC 9110 回应 `Range` 请求：`206` 加 `Content-Range`。忽略 `Range` 回 `200` 时任务以 `ERR_RANGE_NOT_SUPPORTED` 结束，不会写出一个坏文件。
- 跨域部署时服务器必须暴露这个头：`Access-Control-Expose-Headers: Content-Range`。没有它时文件大小推断不可用：没传 `fileSize` 的任务以 `ERR_SIZE_UNKNOWN` 结束；传了 `fileSize` 时照常下载，总大小校验降级为长度校验。
- 服务器限制单次 `Range` 的长度时，并发数不变，但请求数按该长度相应增多。这个长度不设下限，也不持久化，续传后重新探测一次。截得极短时代价很大：待下载的区间和已缓冲的分片记录都按「字节数除以该长度」增多，几百字节的上限配上一两个 GiB 的文件就可能耗尽 Worker 的内存，任务崩溃，同一个 Worker 里的其它任务一起暂停。常见的上限（1–10 MiB）不会触发。
- 文件大小必须可知：传了 `fileSize`，或者能从 `Content-Range` 读出来。读不出来时任务以 `ERR_SIZE_UNKNOWN` 结束。

**浏览器与页面**

- 只支持 Chromium 116 及以上的安全上下文，其它浏览器没有回退方案。
- 页面刷新或关闭时，运行中的任务不会有终态事件。记录还在，重新打开后用 `listTasks()` 读出来续传。续传要重新申请读写权限，所以库不做自动续传，`resume()` 必须在点击处理器里调用。分块直写的任务刷新后要先重新确认目录权限、再确认文件权限，比 0.1.0 多一个权限框是常态，文件权限是否再弹一次取决于浏览器实现；缓冲写盘与单文件直写不变。
- `url`、`headers`、`credentials` 都不进记录，续传时请求相关的东西要重新给。
- 传给 `start()`、`resume()` 的 `headers`、`fileHandle` 等必须可以结构化克隆，不能带函数、DOM 节点之类。带了无法克隆的值时，这次调用 reject `ERR_INVALID_TASK`。极少数情况下消息发得出去、Worker 却无法反序列化，这时按 Worker 故障处理：`workererror` 带 `ERR_PROTOCOL`，在途的请求 reject `ERR_WORKER`，运行中的任务暂停。
- 每个跨线程请求都有超时。`pause()` 要等任务真正停下，碰上一段耗时的合并（缓冲写盘）、拼接（分块直写）或重开（单文件直写）时可能超过 `requestTimeoutMs`：`ERR_TIMEOUT` 之后任务未必没停，以事件为准。
- 落盘机制按任务拿不拿得到目录句柄自动选择，没有让使用方直接指定的开关；想用单文件直写而手里只有目录句柄的，只传 `fileHandle`。

**目标文件**

三种写入方式共有的：

- 新建任务遇到目录里已有的同名文件，默认 reject `ERR_FILE_EXISTS`；传 `overwrite: true` 才覆盖。原文件什么时候被替换，按写入方式见下面三条。
- 目标文件不与同一个管理器里其它运行中或启动中的任务重复（`ERR_FILE_IN_USE`）。跨标签页无法比较句柄，没有这种检测。
- 一次运行内目标文件被外部截短或删除超过 2 次，任务暂停（`ERR_FILE_CHANGED`）。
- 写文件用的是 `createWritable()`，流打开期间目标目录里会有一个 `.crswap` 交换文件。`destroy()`，或页面正在写入时被刷新、关闭，目标目录里可能残留 `.crswap`，可以手动删除。

缓冲写盘：

- 覆盖发生在第一次合并写盘时，在那之前原文件不动。一个已知的边角：`overwrite: true` 的任务在第一次合并写盘失败之后被取消，会把原文件删掉。「归本库所有」的标记在动文件之前就已记下；据 Chromium 的交换文件语义推断，这时磁盘上的原文件应该还完好（没有在真实浏览器里验证过）。需要保住原文件时传 `cancel(id, { removeFile: false })`。

分块直写：

- 下载期间目录里有 `<文件名前缀>.<8 位十六进制>.parts` 目录，结束后删除；异常退出或删除失败时可能残留（可以手动删除）。
- 拼接期间目标目录里有目标文件的 `.crswap`，磁盘占用是文件大小的 2 倍，`overwrite: true` 时再加上原文件的大小。
- `overwrite: true` 的原文件到拼接完成才被替换。「首次合并失败后取消会删掉完好的原文件」这个边角不存在。

单文件直写：

- 下载期间目标文件就长到最靠后已写的位置，中间是 0。
- 每次提交之后、下一批开始之前有一段重开的停顿，文件越大越久。代价没有定论：在无头 Chrome 的 OPFS 目录下实测到重开需要复制文件里已有的内容，用户目录下没有实测，是整份复制还是写时复制、代价多大随平台实现不同。这段重开不可中止，`pause()`、`cancel()` 要等它做完，`pause()` 可能因此超过 `requestTimeoutMs`。
- 下载途中刷新页面会留下交换文件：在无头 Chrome 的 OPFS 目录下观察到，目标文件旁边会留下一个 `.crswap`，大小与已提交的部分相当（一次实测正好等于已提交的 50 MiB），续传并完成之后它还在，本库不清理它，需要手动删除；用户目录下没有验证过，不一定是同样的表现。
- `overwrite: true` 的任务，以及直接给的 `fileHandle` 里若有旧内容，原内容到第一次提交时才被替换，在那之前原文件不动。「首次合并失败后取消会删掉完好的原文件」这个边角照样存在。

两种直接写盘共有的残留：

- 记录丢失（清除站点数据）时分块目录不会被清理。
- 分块目录删不掉时可能残留，名字以 `.parts` 结尾，取消时 `partsRemoved` 为假。
- 完成时分块目录没删干净的任务仍留在 `listTasks()` 里，点「继续」只是删掉分块目录；对它「取消」的规则不变，缺省会连同已经下完的文件一起删，想保留文件要传 `removeFile: false`。

**IndexedDB**

- 缓冲写盘的分片放在 IndexedDB 里，占用浏览器的存储配额，上限见「工作方式」。配额不足时任务以 `ERR_STORAGE` 暂停。
- 直接写盘只在 IndexedDB 里存一条任务记录（含已写入的位置），不存分片数据，存储配额基本不再被占用。
- 暂停和出错的任务记录一直保留，直到完成或取消。清除站点数据会丢掉这些记录，目标目录里已经写入的部分（缓冲写盘的半截文件、分块直写的分块目录、单文件直写的有空洞的目标文件）不会被清理。
- 别的标签页删除或升级这个库时，本页到数据库的连接会自动断开，之后的存储操作都以 `ERR_STORAGE` 失败，直到刷新页面。库里没有代码会删除或升级它，正常使用碰不到这一条。

**多个标签页**

- 有 Web Locks 时，同一个任务不能在两个标签页里同时运行：后到的 `start()`、`resume()` 得到 `ERR_ALREADY_RUNNING`。
- 没有 Web Locks 的环境里，跨标签页的互斥和 `cancel` 的保护都不可用：对另一个标签页里正在运行的任务，`pause()` 是空操作，只返回当前快照；`cancel()` 没有跨标签页保护。
- 对另一个标签页里正在运行的任务调 `cancel()`，会先按流程确认权限，然后才 reject `ERR_ALREADY_RUNNING`：缓冲写盘与单文件直写的任务是文件权限一次（权限尚未授予且处在点击处理器里时，会先弹一次权限框）；分块直写的任务是目录、文件各一次，两个授权都已失效时是两个权限框。

**取消与存储故障**

- 取消时读记录或删记录的那一步遇到 IndexedDB 故障，`cancel()` reject `ERR_STORAGE`，任务以 `paused`（`ERR_STORAGE`）结束，记录还在，再调一次 `cancel()` 可以完成。任务在启动阶段（`start()` 还没有返回）被取消的不算一次运行，这种情况下清理失败没有终态事件，以 `cancel()` 的 reject 为准。

### 暂不提供

以下不在本版的范围内，其中一部分可能在后续版本考虑：

字节级的进度回调；库内的自动续传；校验和、哈希校验；随文件增长的合并阈值；把服务器截短的长度持久化到记录；非 Chromium 浏览器的回退方案；预先打好的经典（非模块）Worker 产物；发布到 npm；多文件批量下载的调度；跨标签页的「同一文件」检测；记住上次选过的目录。

0.1.0 列在这里的「OPFS 中转或单连接流式顺序直写」，本期评估后的结论是不做：OPFS 中转（数据先写进 OPFS、再一次拷贝到用户目录）占的正是浏览器存储配额，与直接写盘的目标相反；单连接流式顺序直写没有并行，而且流不关闭就没有任何提交。取而代之的是本期做成的两种直接写盘（分块直写与单文件直写），另有三件事评估之后明确不做：

- 有目录句柄的任务改用单文件直写（或反过来）的显式开关：落盘机制按任务拿不拿得到目录句柄自动选，想用单文件直写而手里只有目录句柄的，只传 `fileHandle`。
- 单文件直写按时间提交，或者在接收分片的中途提交：提交间隔只按字节算，只在批末检查。
- 把分块直写的分块目录放到目标目录之外（例如 OPFS）：那又回到占浏览器存储配额。

此外不做：把缓冲写盘的在途任务迁移成直接写盘；小于一个窗口的文件免拼接以及其它减少拼接的优化；拼接后的校验和核对（与「不做哈希校验」一致）。

## 开发

```sh
npm install
npm run check            # lint、格式检查、类型检查、测试
npm run check:bundler    # 用 Vite 构建两种接入方式，并加载打出来的 worker chunk 验证
npm run check:browser    # 在无头 Chrome 里把示例页的 20 个场景跑一遍（本机约 6 分钟）
```

`npm run check` 与 `npm run check:bundler` 需要 Node 20.3 及以上，CI 用的是 Node 22。`npm run check:browser` 需要 Node 22 及以上（用到全局的 `WebSocket`）和 Chrome 或 Chromium（macOS、Linux 上按常见位置探测，装在别处时设 `CHROME_BIN`）；找不到浏览器或 Node 版本不够时以退出码 2 结束，不跳过。

`npm run check:browser` 是真实浏览器里的检查，代替手测：它用无头 Chrome 驱动示例页，场景表共 20 个——完成、暂停后继续、刷新后继续、取消、另存为、跨标签页互斥、两个任务并发、0 字节文件，以及分块直写与单文件直写各自的续传、取消、拼接与残留清理——每个场景都断言目标文件的内容、IndexedDB 里的记录和服务器收到的范围。完整的 20 个场景在本机约 6 分钟；`npm run check:browser -- --quick` 跳过最慢的一个（下载 1200 MiB 的那个），只供开发中途的迭代；`npm run check:browser -- --screenshot <路径>` 另存一张示例页的整页图（上面那张效果图就是这么来的）。提交之前与 CI 跑的都是完整的一遍。

它跑在 OPFS 目录下（拿 OPFS 根目录充当用户选的目录），下面这些覆盖不到，脚本每次运行都会在输出末尾列出来：真实的目录选择框、权限框与另存为对话框（由替换过的函数代替）；用户目录下的文件系统——在无头 Chrome 的 OPFS 目录下实测到重开需要复制已有内容、合并时交换文件与已合并前缀一样大，用户目录下没有实测，是整份复制还是写时复制、代价多大随平台实现不同；慢速磁盘上的表现；Windows 与 macOS、Linux 之外的其它平台；磁盘写满与文件被别的程序占用；持续数小时的下载与大于 1200 MiB 的文件；同一浏览器配置之外的跨标签页情形。

CI 在推送到 `main`、`release` 与 `feat/**` 分支时以及所有 pull request 上触发，跑 `npm ci`、`npm run check`、`npm run check:bundler`、`npm run check:browser`。
