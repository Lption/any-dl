/**
 * 使用方自己的 Worker 文件：只为了副作用导入库的 Worker 入口。没有 `?worker` 语法的打包工具只能这样接；
 * 想在自己的 Worker 里再加消息处理时，也是这个形状。
 *
 * 入口靠模块尾部的顶层语句自举。打包工具按包的 `sideEffects` 决定留不留这种「只为副作用」的导入：`package.json`
 * 把 `src/worker/index.js` 列为例外，这一行导入才不会被整行摇掉、Worker 才会启动。仓库根目录的
 * `npm run check:bundler` 守着这一点（`scripts/check-worker-bundle.mjs` 会真的加载打出来的 chunk）。
 */
import 'large-file-download-in-web/worker'
