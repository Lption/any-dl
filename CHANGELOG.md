# 更新日志

本文件记录本包每一个版本对外可见的改动，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.0] - 未发布

### Added

- `createDownloadManager()`：主线程侧的下载管理器，提供 `start`、`resume`、`pause`、`cancel`、`listTasks`、`getTask`、`on`、`destroy`。
- 模块 Worker 入口 `large-file-download-in-web/worker`：`Range` 分片并行下载，区间内退避重试与空闲超时，任务级停滞预算与看门狗，IndexedDB 断点记录（`tasks`、`chunks` 两个 store），按连续前缀合并后直写用户目录。
- 服务器截短单次 `Range` 长度时自动按实际长度重新规划；不可重试的 HTTP 状态（401、403、404 等）在同批其余分片下完后立即暂停。
- `fileSize` 可选：未传时从首个响应推断；文件大小与记录不一致时重置进度，并以 `paused(ERR_SIZE_MISMATCH)` 通知。
- 七个事件：`started`、`progress`、`completed`、`paused`、`cancelled`、`error`、`workererror`；22 个错误码（`ERROR_CODES`）。
- `isSupported()` 能力检查。
- 无打包器示例页和支持 Range 的演示服务器（`npm run example`）。
- Vite 接入示例与打包冒烟检查（`npm run check:bundler`）。
