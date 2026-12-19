/**
 * Vite `?worker` 接入的最小示例，两种接法各构造一个 Worker。它不是给人用的页面，只供仓库根目录的
 * `npm run check:bundler` 冒烟：那个脚本把 `npm pack` 出来的包装进本目录的 `node_modules`，用 Vite 构建一次，
 * 再由 `scripts/check-worker-bundle.mjs` 断言产物。README 的「快速上手」用的是第一种接法的代码。
 *
 * 走的是使用方真实安装到的内容：`large-file-download-in-web` 经 `exports` 解析，`?worker` 由 Vite 处理——它把入口
 * 和依赖的模块打成一个 worker chunk，再把默认导出换成一个 Worker 构造函数。
 */

import { createDownloadManager, isSupported } from 'large-file-download-in-web'
import DownloadWorker from 'large-file-download-in-web/worker?worker'
import OwnDownloadWorker from './download.worker.js?worker'

const support = document.querySelector('#support')
support.textContent = isSupported()
  ? 'This browser is supported.'
  : 'This browser is not supported.'

/**
 * 让 manager 向 Worker 发一条 `list`，把结果写进页面的那一行。Worker 在第一次需要它的调用时才创建，
 * 所以页面在浏览器里打开时，每一行都说明对应的 worker chunk 确实能自举并应答。
 */
const report = (manager, element) =>
  manager.listTasks().then(
    (list) => {
      element.textContent = `The bundled worker answered: ${list.length} unfinished task(s).`
    },
    (error) => {
      element.textContent = `The bundled worker did not answer: ${error.code}: ${error.message}`
    },
  )

// 第一种：`?worker` 直接指向包的 Worker 入口（README「快速上手」的写法）
report(
  createDownloadManager({
    // 必填：返回一个 Worker，这里用 Vite 的 ?worker 写法
    createWorker: () => new DownloadWorker(),
  }),
  document.querySelector('#tasks'),
)

// 第二种：使用方自己的 Worker 文件，里面只为副作用导入包的 Worker 入口（见 `download.worker.js`）
report(
  createDownloadManager({ createWorker: () => new OwnDownloadWorker() }),
  document.querySelector('#own'),
)
