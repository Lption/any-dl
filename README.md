# large-file-download-in-web

Resumable large file download for the web: parallel `Range` requests in a module Worker, IndexedDB checkpoints and direct-to-disk writing through the File System Access API. Zero runtime dependencies, native ES Modules, no build step.

一个零运行时依赖的原生 ES Module 库，用 `Range` 分片并行下载大文件：Worker 负责分片、重试和断点记录（IndexedDB），并通过 File System Access API 直接写入用户选定的目录。不依赖任何前端框架，克隆下来即可使用，没有构建步骤。

## 安装

本包不发布到 npm，通过 git 地址安装：

```sh
npm install git+https://github.com/Lption/large-file-download-in-web.git
```

仓库是公开的，HTTPS 与 SSH 地址都可以，SSH 写法是 `npm install git+ssh://git@github.com:Lption/large-file-download-in-web.git`。

## 快速上手

```js
import { createDownloadManager } from 'large-file-download-in-web'
import DownloadWorker from 'large-file-download-in-web/worker?worker'

const manager = createDownloadManager({
  // 必填：返回一个模块 Worker，这里用 Vite 的 ?worker 写法
  createWorker: () => new DownloadWorker(),
})

manager.on('progress', ({ id, task }) => {
  console.log(id, `${task.loaded} / ${task.fileSize}`)
})
manager.on('completed', ({ id }) => console.log('done', id))

await manager.start({
  id: 'report-2026',
  url: 'https://example.com/files/report.bin',
  fileName: 'report.bin',
})
```

`start()` 要在点击处理器里调用：浏览器的目录选择器和权限请求都要求用户手势。
