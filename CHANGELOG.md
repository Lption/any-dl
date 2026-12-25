# 更新日志

本文件记录本包每一个版本对外可见的改动，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.0] - 未发布

### Added

- 写入方式 `writeMode`：管理器选项与任务字段，取 `'direct'`（直接写盘）或 `'buffered'`（0.1.0 的做法）。直接写盘按任务拿不拿得到目录句柄分两种落盘机制——目录模式与自己给了 `directoryHandle` 的任务是分块直写（写进目标目录里的分块文件，全部到齐后拼接一次），另存为与只给 `fileHandle` 的任务是单文件直写（按位置直接写进目标文件）；两种都只把任务记录和已写入的位置存进 IndexedDB，不存分片数据。
- 运行参数 `commitIntervalBytes`：单文件直写的提交间隔，默认 1 GiB。运行参数从 7 个变成 8 个。
- `TaskInfo` 多四个字段：`writeMode`、`directLayout`、`savedSize`（刷新之后不会丢的字节数）与 `assembled`（分块直写的任务，文件是否已经拼接完成）。
- `cancel()` 的返回值与 `cancelled` 事件多一个可选的 `partsRemoved`（分块目录是否删干净，只有分块直写的任务带）；`fileRemoved` 的含义不变。
- `npm run check:browser`：在无头 Chrome 里驱动示例页的真实浏览器检查，20 个场景，输出末尾列出覆盖不到的部分；CI 多跑这一步。
- 示例页：「用缓冲写盘」复选框，任务行按写入方式显示三种字节文案，地址栏参数 `commitIntervalBytes`，「文件已完整、分块目录没删干净」的任务行附注，以及取消确认框里对它说明后果的那半句文案。

### Changed

- **新任务的默认写入方式是直接写盘**（`writeMode` 缺省为 `'direct'`），不再把分片数据存进 IndexedDB，浏览器存储的配额基本不再被占用。要沿用 0.1.0 的做法，在管理器上传 `writeMode: 'buffered'`（`createDownloadManager({ writeMode: 'buffered' })`），或只在某个任务上传。升级后能看到的变化：
  - 分块直写：下载期间目标目录里多一个 `.parts` 分块目录，目标文件在拼接完成之前一直是 0 字节；刷新页面最多重下一个分块窗口加一批；`overwrite: true` 的原文件到拼接完成才被替换，拼接期间磁盘占用是文件大小的 2 倍再加上原文件的大小；「正在写入磁盘」那一段从「合并阈值加一批」变成整个文件的大小。
  - 单文件直写：目录里不新增文件，目标文件在下载期间就长到最靠后已写的位置、中间是 0；刷新页面最多重下一个提交间隔加一批（默认约 1.25 GiB）；每次提交之后、下一批开始之前有一段重开的停顿，文件越大越久——在无头 Chrome 的 OPFS 目录下实测到重开需要复制文件里已有的内容（不受速下载 1200 MiB 时，从一次提交到下一批第一片到达约 0.55 秒与 1 秒，这个量含下一批第一片的下载时间，是重开耗时的上界），用户目录下没有实测，是整份复制还是写时复制、代价多大随平台实现不同。
  - 单文件直写的任务在下载途中刷新页面：在无头 Chrome 的 OPFS 目录下观察到，目标文件旁边会留下一个 `.crswap` 交换文件（大小与已提交的部分相当），续传并完成之后它还在，本库不清理它；用户目录下没有验证过。
  - 目录模式下 `start()` 多一类失败：在目标目录里建不了分块目录时以 `ERR_INVALID_TASK` 或 `ERR_PERMISSION_DENIED` 结束，占位文件一并清掉。
- `TaskInfo` 各字段在直接写盘下的含义：`bufferedSize` 是 `loaded − mergedSize`，`loaded − savedSize` 是刷新会丢的量；`mergedSize` 在分块直写的拼接完成之前不代表目标文件里有多少字节；`updatedAt` 是记录最近一次改动并落库的时间，接收分片不再刷新它。缓冲写盘下这些字段的取值与 0.1.0 相同。
- `cancel()` 对分块直写的任务顺带删分块目录，`fileRemoved` 的含义不变：先对目录句柄确认权限、再对文件句柄确认，拿不到目录权限时不删（`partsRemoved` 为假）。
- 文件已完整而分块目录没删干净的分块直写任务会留在 `listTasks()` 里（`assembled` 为真）：对它取消时规则不变，缺省连文件一起删，想保留文件传 `removeFile: false`，清理残留用 `resume()`（只删分块目录，文件保留）。范围齐了但拼接没做成的任务也留在 `listTasks()` 里（`assembled` 为假），续传只是重新拼接。
- 续传与取消分块直写的任务时先重新确认目录权限、再确认文件权限，页面刷新之后一定重新确认目录权限；对另一个标签页里正在运行的分块直写任务调 `cancel()`，两个授权都已失效时是两个权限框。
- `overwrite: true` 的替换时机：分块直写改到拼接完成时（原来在第一次合并时）；单文件直写仍在第一次提交时。
- 错误码含义的几处扩大：`ERR_FILE_CHANGED` 还包括分块文件（分块直写）或目标文件（单文件直写）在一次运行内被截短或删除超过 2 次；`ERR_WRITE_FAILED` 还包括读写分块文件、分块目录失败与收尾时目标文件的大小不对；`ERR_INCOMPLETE` 不再出现在直接写盘的任务上；`start()` 的 `ERR_INVALID_TASK`、`ERR_PERMISSION_DENIED` 多一种来由——在目标目录里建不了分块目录。
- **不兼容**：包名改成 `any-dl`（旧包名与旧库名见 README 的升级须知），仓库地址改为 `git@github.com:Lption/any-dl.git`；IndexedDB 的库名改为 `any-dl`，Web Locks 名字的前缀改为 `any-dl:`。升级后要改安装地址与每一处 `import`（含 `any-dl/worker` 子路径）；旧库名下的任务记录不再被读取、续传不了，目录里的半截文件与旧库的数据需要手动清理。
- CI 在 `release` 与 `feat/**` 分支的推送上也触发。

## [0.1.0] - 未发布

### Added

- `createDownloadManager()`：主线程侧的下载管理器，提供 `start`、`resume`、`pause`、`cancel`、`listTasks`、`getTask`、`on`、`destroy`。选项有 `createWorker`（必填）、`pickerMode`、`pickDirectory`、`defaults`、`requestTimeoutMs`、`debug`；运行参数的默认值可以从 `manager.defaults` 读到。
- Worker 入口 `large-file-download-in-web/worker`：`Range` 分片并行下载，区间内退避重试与空闲超时，任务级停滞预算与看门狗，IndexedDB 断点记录（`tasks`、`chunks` 两个对象仓库），按连续前缀合并后直写用户目录。可以直接当模块 Worker 加载，也可以交给打包工具（Vite 的 `?worker`、使用方自己的 Worker 文件）打成经典或模块 Worker。
- `package.json` 的 `sideEffects` 只把 Worker 入口列为例外：使用方在自己的 Worker 文件里 `import 'large-file-download-in-web/worker'` 不会被构建摇掉，主线程一侧照常摇树。
- 服务器截短单次 `Range` 长度时自动按实际长度重新规划；不可重试的 HTTP 状态（401、403、404 等）在同批其余分片下完后立即暂停。
- `fileSize` 可选：未传时从首个响应推断。续传时给的 `fileSize`、或服务器报告的总大小与记录不一致时进度重置：前者在 `started` 事件里以 `reset` 标出，后者以 `paused(ERR_SIZE_MISMATCH)` 通知。
- 七个事件：`started`、`progress`、`completed`、`paused`、`cancelled`、`error`、`workererror`；每次运行有且只有一个终态事件。
- 运行中的任务被取消、而清理时 IndexedDB 读写失败：任务以 `paused`（`ERR_STORAGE`）结束，`cancel()` 照样 reject `ERR_STORAGE`。记录还在，再调一次 `cancel()` 可以完成。
- `DownloadError` 与 22 个错误码（`ERROR_CODES`）。
- `isSupported()` 能力检查，`start()` 的前置检查与它相同。
- 无打包器示例页和支持 Range 的演示服务器（`npm run example`）。
- Vite 接入示例（`?worker` 直接指向包的入口、使用方自己的 Worker 文件两种）与打包冒烟检查（`npm run check:bundler`）。
- CI 工作流：push 到 `main` 与 pull request 时在 Node 22 上跑 `npm ci`、`npm run check`、`npm run check:bundler`。
