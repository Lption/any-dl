# 更新日志

本文件记录本包每一个版本对外可见的改动，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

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
