/**
 * Vite `?worker` 接入的最小示例。它不是给人用的页面，只供仓库根目录的 `npm run check:bundler` 冒烟：那个脚本把
 * `npm pack` 出来的包装进本目录的 `node_modules`，用 Vite 构建一次，再由 `scripts/check-worker-bundle.mjs` 断言产物。
 * README 的「快速上手」用的是同一段接入代码。
 *
 * 走的是使用方真实安装到的内容：`large-file-download-in-web` 经 `exports` 解析，`?worker` 由 Vite 处理——它把入口
 * 和依赖的模块打成一个 worker chunk，再把默认导出换成一个 Worker 构造函数。
 */

import { createDownloadManager, isSupported } from 'large-file-download-in-web'
import DownloadWorker from 'large-file-download-in-web/worker?worker'

const manager = createDownloadManager({
  // 必填：返回一个模块 Worker，这里用 Vite 的 ?worker 写法
  createWorker: () => new DownloadWorker(),
})

const support = document.querySelector('#support')
support.textContent = isSupported()
  ? 'This browser is supported.'
  : 'This browser is not supported.'

// 顺手让打包出来的 Worker 跑一次：Worker 在第一次需要它的调用时才创建。页面在浏览器里打开时，
// 这一行说明构建产物里的 worker chunk 确实能自举并应答
const tasks = document.querySelector('#tasks')
manager.listTasks().then(
  (list) => {
    tasks.textContent = `The bundled worker answered: ${list.length} unfinished task(s).`
  },
  (error) => {
    tasks.textContent = `The bundled worker did not answer: ${error.code}: ${error.message}`
  },
)
