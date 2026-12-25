# 代码文件索引

由 Graphify 0.9.131 的代码图谱生成，不要手工修改；图谱更新后重新生成。
行号是符号定义所在的行。它是线索，事实以代码为准。

## 文件一览（56 个文件，706 个符号）

每个文件一行：路径和符号数、最前面的几个符号、它在仓库内的依赖（导入、被导入、使用方）。

- `.github/workflows/ci.yml`（19） ｜ name、on、push、branches、pull_request、permissions、contents、jobs、…
- `eslint.config.js`（1） ｜ baseLanguage ｜ 导入：`package.json`
- `examples/vanilla/demo-content.mjs`（14） ｜ BLOCK_SIZE、PIECE_SIZE、DEMO_FILES、demoFileNamed()、sfc32()、blockRandom()、fillBlock()、scratch、… ｜ 被导入：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`tests/example-server.test.js` ｜ 使用方：`examples/vanilla/server.mjs`、`tests/example-server.test.js`
- `examples/vanilla/main.js`（32） ｜ vanilla/main.js、AUTH_HEADERS、FAULT_KEYS、parseFileList()、downloadUrl()、pageDefaults()、buildTask()、newRow()、… ｜ 导入：`src/errors.js`、`src/index.js`、`src/manager.js`、`src/types.js` ｜ 被导入：`scripts/check-browser.mjs`、`tests/example-server.test.js` ｜ 使用方：`tests/example-server.test.js`
- `examples/vanilla/server.mjs`（19） ｜ EXAMPLE_DIR、SRC_DIR、HttpError、HttpError.constructor()、sendJson()、readGet()、integerParam()、flagParam()、… ｜ 导入：`examples/vanilla/demo-content.mjs`、`node:http`、`src/defaults.js` ｜ 被导入：`scripts/check-browser.mjs`、`tests/example-server.test.js` ｜ 使用方：`scripts/check-browser.mjs`、`tests/example-server.test.js`
- `examples/vite/download.worker.js`（0） ｜  ｜ 被导入：`examples/vite/main.js`
- `examples/vite/main.js`（3） ｜ vite/main.js、support、report() ｜ 导入：`examples/vite/download.worker.js`
- `examples/vite/package.json`（6） ｜ vite/package.json、name、version、private、type、description
- `jsconfig.json`（14） ｜ compilerOptions、target、module、moduleResolution、lib、allowJs、checkJs、maxNodeModuleJsDepth、…
- `node:child_process`（0） ｜  ｜ 被导入：`scripts/check-browser.mjs`
- `node:http`（0） ｜  ｜ 被导入：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`tests/example-server.test.js`
- `node:net`（0） ｜  ｜ 被导入：`tests/check-browser.test.js`、`tests/example-server.test.js`
- `node:worker_threads`（0） ｜  ｜ 被导入：`scripts/check-worker-bundle.mjs`
- `package.json`（40） ｜ name、version、description、license、author、type、main、exports、… ｜ 被导入：`eslint.config.js`、`tests/dependencies.test.js`、`tests/storage.test.js`、`tests/worker-entry.test.js`
- `scripts/check-browser.mjs`（123） ｜ MAC_CANDIDATES、LINUX_NAMES、WINDOWS_KEYS、WINDOWS_SUBDIRS、isExecutable()、findOnPath()、findChrome()、QUICK_SKIP、… ｜ 导入：`examples/vanilla/demo-content.mjs`、`examples/vanilla/main.js`、`examples/vanilla/server.mjs`、`node:child_process`、`node:http`、`src/defaults.js` ｜ 被导入：`tests/check-browser.test.js` ｜ 使用方：`tests/check-browser.test.js`
- `scripts/check-worker-bundle.mjs`（9） ｜ WORKER_MARKERS、CheckError、CheckError.constructor()、listFiles()、toDistPath()、fakeIndexedDbUrl()、probeWorkerChunk()、checkWorkerBundle()、… ｜ 导入：`node:worker_threads` ｜ 被导入：`tests/check-worker-bundle.test.js`
- `src/defaults.js`（4） ｜ DEFAULTS、CONSTANTS、show()、resolveRunOptions() ｜ 导入：`src/errors.js`、`src/types.js` ｜ 被导入：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`src/manager.js`、`src/worker/chunk.js`、`src/worker/core.js`、`src/worker/direct-chunked.js` 等 16 个 ｜ 使用方：`src/manager.js`、`src/worker/core.js`
- `src/emitter.js`（1） ｜ createEmitter() ｜ 导入：`src/types.js` ｜ 被导入：`src/manager.js`、`tests/protocol.test.js` ｜ 使用方：`src/manager.js`
- `src/errors.js`（7） ｜ MESSAGES、ERROR_CODES、DownloadError、DownloadError.constructor()、isDownloadError()、toDownloadError()、ignore() ｜ 被导入：`examples/vanilla/main.js`、`src/defaults.js`、`src/index.js`、`src/manager.js`、`src/protocol.js`、`src/types.js` 等 27 个 ｜ 使用方：`examples/vanilla/main.js`、`src/defaults.js`、`src/manager.js`、`src/protocol.js`、`src/worker/chunk.js`、`src/worker/core.js` 等 12 个
- `src/index.js`（1） ｜ src/index.js ｜ 导入：`src/errors.js`、`src/manager.js` ｜ 被导入：`examples/vanilla/main.js`
- `src/manager.js`（54） ｜ CREDENTIALS、isSupported()、isObject()、isNonEmptyString()、errorName()、invalidTask()、validateTaskInput()、validateFileName()、… ｜ 导入：`src/defaults.js`、`src/emitter.js`、`src/errors.js`、`src/protocol.js`、`src/types.js` ｜ 被导入：`examples/vanilla/main.js`、`src/index.js`、`tests/manager.test.js` ｜ 使用方：`examples/vanilla/main.js`、`tests/manager.test.js`
- `src/protocol.js`（8） ｜ COMMANDS、WORKER_EVENTS、TERMINAL_EVENTS、isCommand()、isSerializedError()、serializeError()、deserializeError()、createRequestTracker() ｜ 导入：`src/errors.js`、`src/types.js` ｜ 被导入：`src/manager.js`、`src/worker/core.js`、`src/worker/index.js`、`tests/helpers/fake-worker.js`、`tests/protocol.test.js`、`tests/readme.test.js` ｜ 使用方：`src/manager.js`、`src/worker/core.js`、`src/worker/index.js`、`tests/helpers/fake-worker.js`、`tests/protocol.test.js`
- `src/types.js`（0） ｜  ｜ 导入：`src/errors.js` ｜ 被导入：`examples/vanilla/main.js`、`src/defaults.js`、`src/emitter.js`、`src/manager.js`、`src/protocol.js`、`src/worker/chunk.js` 等 25 个
- `src/worker/chunk.js`（11） ｜ parseContentRange()、isRetryableStatus()、readBodyLimited()、isRetryable()、discard()、readPartial()、readWhole()、readUnsatisfiable()、… ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/types.js` ｜ 被导入：`src/worker/core.js`、`tests/chunk.test.js`、`tests/dependencies.test.js` ｜ 使用方：`src/worker/core.js`
- `src/worker/core.js`（36） ｜ BATCH_ABORTING、ERROR_TERMINAL、DIRECT_ABORTING、PostingError、PostingError.constructor()、realSleep()、bufferedSize()、withinBounds()、… ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/protocol.js`、`src/types.js`、`src/worker/chunk.js`、`src/worker/direct-chunked.js` 等 9 个 ｜ 被导入：`src/worker/index.js`、`tests/core.test.js`、`tests/helpers/fake-worker.js`、`tests/worker-entry.test.js` ｜ 使用方：`src/worker/index.js`、`tests/core.test.js`、`tests/helpers/fake-worker.js`、`tests/worker-entry.test.js`
- `src/worker/direct-chunked.js`（14） ｜ nameOf()、stopStream()、removePartsDirectory()、createChunkedSink()、persist()、partSize()、verifyParts()、streamFor()、… ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/types.js`、`src/worker/direct.js`、`src/worker/merge.js`、`src/worker/ranges.js` ｜ 被导入：`src/worker/core.js`、`tests/direct-chunked.test.js` ｜ 使用方：`src/worker/core.js`、`tests/direct-chunked.test.js`
- `src/worker/direct-single.js`（8） ｜ stopStream()、createSingleFileSink()、persist()、verify()、openStream()、commit()、acceptNow()、open() ｜ 导入：`src/errors.js`、`src/types.js`、`src/worker/direct.js`、`src/worker/merge.js`、`src/worker/ranges.js` ｜ 被导入：`src/worker/core.js`、`tests/direct-single.test.js` ｜ 使用方：`src/worker/core.js`、`tests/direct-single.test.js`
- `src/worker/direct.js`（7） ｜ createDirectAccount()、receive()、voidSlot()、abortOpen()、fail()、commitClosed()、truncateRanges() ｜ 导入：`src/errors.js`、`src/types.js`、`src/worker/ranges.js` ｜ 被导入：`src/worker/direct-chunked.js`、`src/worker/direct-single.js` ｜ 使用方：`src/worker/direct-chunked.js`、`src/worker/direct-single.js`
- `src/worker/index.js`（3） ｜ worker/index.js、bootstrap()、install() ｜ 导入：`src/errors.js`、`src/protocol.js`、`src/worker/core.js`、`src/worker/storage.js` ｜ 被导入：`tests/worker-entry.test.js` ｜ 使用方：`tests/worker-entry.test.js`
- `src/worker/merge.js`（6） ｜ nameOf()、fileError()、sizeOnDisk()、commit()、flush()、removeTargetFile() ｜ 导入：`src/errors.js`、`src/types.js`、`src/worker/ranges.js` ｜ 被导入：`src/worker/core.js`、`src/worker/direct-chunked.js`、`src/worker/direct-single.js`、`tests/direct-chunked.test.js`、`tests/merge.test.js` ｜ 使用方：`src/worker/core.js`、`src/worker/direct-chunked.js`、`src/worker/direct-single.js`、`tests/merge.test.js`
- `src/worker/ranges.js`（9） ｜ coalesce()、subtractFrom()、planRanges()、subtract()、pendingRanges()、contiguousPrefix()、prefixLength()、coveredSize()、… ｜ 导入：`src/types.js` ｜ 被导入：`src/worker/core.js`、`src/worker/direct-chunked.js`、`src/worker/direct-single.js`、`src/worker/direct.js`、`src/worker/merge.js`、`tests/core.test.js` 等 9 个 ｜ 使用方：`src/worker/core.js`、`src/worker/direct-chunked.js`、`src/worker/direct-single.js`、`src/worker/direct.js`、`src/worker/merge.js`
- `src/worker/storage.js`（7） ｜ SCOPE、describe()、storageError()、transact()、ascending()、openDatabase()、createStore() ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/types.js` ｜ 被导入：`src/worker/index.js`、`tests/storage.test.js`、`tests/worker-entry.test.js` ｜ 使用方：`src/worker/index.js`、`tests/storage.test.js`、`tests/worker-entry.test.js`
- `tests/check-browser.test.js`（6） ｜ REPO_ROOT、NODE_MAJOR、getFileHandle()、on()、entries()、close() ｜ 导入：`node:net`、`scripts/check-browser.mjs`、`src/defaults.js`、`src/errors.js`
- `tests/check-worker-bundle.test.js`（3） ｜ entryChunk()、page()、dist() ｜ 导入：`scripts/check-worker-bundle.mjs`
- `tests/chunk.test.js`（7） ｜ optionsFor()、setup()、serve()、partial()、requestTimes()、start()、cancel() ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/worker/chunk.js`、`tests/helpers/expect.js`、`tests/helpers/fake-clock.js`、`tests/helpers/fake-fetch.js`
- `tests/ci-workflow.test.js`（4） ｜ workflow、pkg、runSteps、actions
- `tests/core.test.js`（39） ｜ TERMINAL、BUDGET、REPO、microtasks()、lockName()、sameBytes()、sameContent()、lengths()、… ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/types.js`、`src/worker/core.js`、`src/worker/ranges.js`、`tests/helpers/expect.js` 等 11 个
- `tests/dependencies.test.js`（7） ｜ SRC、WORKER_LAYERS、PURE_WORKER_MODULES、isStorageOrLock()、jsFiles()、relOf()、parse() ｜ 导入：`package.json`、`src/errors.js`、`src/worker/chunk.js`
- `tests/direct-chunked.test.js`（8） ｜ closed()、microtasks()、chunk()、bytes()、sameBytes()、callsOf()、setup()、later() ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/types.js`、`src/worker/direct-chunked.js`、`src/worker/merge.js`、`src/worker/ranges.js` 等 11 个
- `tests/direct-single.test.js`（10） ｜ closed()、microtasks()、chunk()、bytes()、sameBytes()、callsOf()、opens()、notAborted()、… ｜ 导入：`src/types.js`、`src/worker/direct-single.js`、`src/worker/ranges.js`、`tests/helpers/expect.js`、`tests/helpers/fake-clock.js`、`tests/helpers/fake-fetch.js` 等 8 个
- `tests/example-server.test.js`（14） ｜ REPO_ROOT、EXAMPLE_DIR、AUTH、known()、liveAddress()、sha256()、pause()、within()、… ｜ 导入：`examples/vanilla/demo-content.mjs`、`examples/vanilla/main.js`、`examples/vanilla/server.mjs`、`node:http`、`node:net`、`src/defaults.js` 等 8 个
- `tests/helpers/expect.js`（7） ｜ expectDownloadError()、catchDownloadError()、probeResponse()、track()、drive()、driveToValue()、driveToError() ｜ 导入：`src/errors.js` ｜ 被导入：`tests/chunk.test.js`、`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js` 等 8 个 ｜ 使用方：`tests/manager.test.js`
- `tests/helpers/fake-clock.js`（9） ｜ flush()、createFakeClock()、schedule()、nextDue()、now()、setTimer()、clearTimer()、sleep()、… ｜ 被导入：`tests/chunk.test.js`、`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/protocol.test.js` 等 7 个 ｜ 使用方：`tests/chunk.test.js`、`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/protocol.test.js` 等 7 个
- `tests/helpers/fake-fetch.js`（9） ｜ encoder、contentOf()、concat()、cut()、respond()、hang()、record()、createFakeServer()、… ｜ 被导入：`tests/chunk.test.js`、`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js` 等 7 个 ｜ 使用方：`tests/chunk.test.js`、`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js` 等 7 个
- `tests/helpers/fake-fs.js`（12） ｜ toBytes()、createControl()、enter()、through()、hold()、addAccess()、isAllowedName()、createFakeFile()、… ｜ 被导入：`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js`、`tests/worker-entry.test.js` ｜ 使用方：`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js`
- `tests/helpers/fake-locks.js`（2） ｜ createFakeLocks()、hold() ｜ 被导入：`tests/core.test.js`、`tests/manager.test.js`、`tests/worker-entry.test.js` ｜ 使用方：`tests/core.test.js`、`tests/manager.test.js`、`tests/worker-entry.test.js`
- `tests/helpers/fake-worker.js`（12） ｜ FakeWorker、FakeWorker.constructor()、FakeWorker.postMessage()、FakeWorker.terminate()、FakeWorker.emit()、FakeWorker.reply()、FakeWorker.event()、FakeWorker.crash()、… ｜ 导入：`src/protocol.js`、`src/types.js`、`src/worker/core.js` ｜ 被导入：`tests/manager.test.js` ｜ 使用方：`tests/manager.test.js`
- `tests/helpers/memory-store.js`（4） ｜ CHUNK_FIELDS、pick()、bucketFor()、createMemoryStore() ｜ 导入：`src/errors.js`、`src/types.js` ｜ 被导入：`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js`、`tests/worker-entry.test.js` ｜ 使用方：`tests/core.test.js`、`tests/direct-chunked.test.js`、`tests/direct-single.test.js`、`tests/manager.test.js`、`tests/merge.test.js`、`tests/worker-entry.test.js`
- `tests/manager.test.js`（36） ｜ FAKE_CRYPTO、EVENTS、TASK、fullEnv()、createHarness()、assertRejected()、collect()、postMessage()、… ｜ 导入：`src/errors.js`、`src/manager.js`、`src/types.js`、`tests/helpers/expect.js`、`tests/helpers/fake-clock.js`、`tests/helpers/fake-fetch.js` 等 10 个
- `tests/merge.test.js`（8） ｜ concat()、bytesIn()、piece()、fields()、taskOf()、storedTask()、setup()、WRITE_SEQUENCE ｜ 导入：`src/types.js`、`src/worker/merge.js`、`tests/helpers/expect.js`、`tests/helpers/fake-fetch.js`、`tests/helpers/fake-fs.js`、`tests/helpers/memory-store.js`
- `tests/package.test.js`（2） ｜ pkg、lock
- `tests/protocol.test.js`（1） ｜ setup() ｜ 导入：`src/defaults.js`、`src/emitter.js`、`src/errors.js`、`src/protocol.js`、`src/types.js`、`tests/helpers/expect.js` 等 7 个
- `tests/ranges.test.js`（7） ｜ closed()、makeRecord()、bytesOf()、missingBytes()、referenceSubtract()、mulberry32()、randomRecord() ｜ 导入：`src/types.js`、`src/worker/ranges.js`
- `tests/readme.test.js`（8） ｜ readme、changelog、OLD_NAME、section()、between()、row()、sentences()、occurrences() ｜ 导入：`src/defaults.js`、`src/errors.js`、`src/protocol.js`
- `tests/storage.test.js`（16） ｜ deleteDatabase()、withStore()、openBareDatabase()、fakeDatabase()、bytesOf()、bytesIn()、handleOf()、task()、… ｜ 导入：`package.json`、`src/defaults.js`、`src/errors.js`、`src/types.js`、`src/worker/storage.js`、`tests/helpers/expect.js`
- `tests/worker-entry.test.js`（19） ｜ REPO、LISTENED、lockName()、RUN、HANGING_FETCH()、createFakeTarget()、until()、replies()、… ｜ 导入：`package.json`、`src/defaults.js`、`src/errors.js`、`src/types.js`、`src/worker/core.js`、`src/worker/index.js` 等 12 个

## 外部依赖（26 个）

没有解析到本仓库文件的导入名：多半是第三方库或标准库，也可能是解析遗漏的仓库内模块。

- @eslint/js：`package.json`
- @types/node：`package.json`
- eslint：`package.json`
- eslint-config-prettier：`package.json`
- fake-indexeddb：`package.json`
- globals：`package.json`
- prettier：`package.json`
- ref_any_dl：`examples/vite/download.worker.js`、`examples/vite/main.js`
- ref_node_assert：`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js`、`tests/chunk.test.js`、`tests/ci-workflow.test.js`、`tests/core.test.js`、`tests/dependencies.test.js` 等 18 个
- ref_node_child_process：`scripts/check-browser.mjs`、`tests/check-browser.test.js`、`tests/core.test.js`、`tests/example-server.test.js`、`tests/worker-entry.test.js`
- ref_node_crypto：`examples/vanilla/demo-content.mjs`、`tests/check-browser.test.js`、`tests/example-server.test.js`
- ref_node_events：`examples/vanilla/server.mjs`、`tests/check-browser.test.js`
- ref_node_fs：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`scripts/check-worker-bundle.mjs`、`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js`、`tests/ci-workflow.test.js` 等 10 个
- ref_node_http：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`tests/example-server.test.js`
- ref_node_module：`scripts/check-worker-bundle.mjs`
- ref_node_net：`tests/check-browser.test.js`
- ref_node_os：`scripts/check-browser.mjs`、`scripts/check-worker-bundle.mjs`、`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js`
- ref_node_path：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`scripts/check-worker-bundle.mjs`、`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js`、`tests/core.test.js` 等 9 个
- ref_node_perf_hooks：`examples/vanilla/server.mjs`
- ref_node_test：`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js`、`tests/chunk.test.js`、`tests/ci-workflow.test.js`、`tests/core.test.js`、`tests/dependencies.test.js` 等 17 个
- ref_node_timers：`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`
- ref_node_url：`examples/vanilla/demo-content.mjs`、`examples/vanilla/server.mjs`、`scripts/check-browser.mjs`、`scripts/check-worker-bundle.mjs`、`tests/check-browser.test.js`、`tests/check-worker-bundle.test.js` 等 10 个
- ref_node_worker_threads：`scripts/check-worker-bundle.mjs`
- types.js：`src/types.js`
- typescript：`package.json`
- vite：`package.json`

## 符号明细

格式是 `文件:行  类型 名字`。类型：`def` 函数或方法，`class` 类，`var` 变量或常量；方法写在所属类名后面。

.github/workflows/ci.yml:3  var name
.github/workflows/ci.yml:5  var on
.github/workflows/ci.yml:6  var push
.github/workflows/ci.yml:7  var branches
.github/workflows/ci.yml:8  var pull_request
.github/workflows/ci.yml:11  var permissions
.github/workflows/ci.yml:12  var contents
.github/workflows/ci.yml:14  var jobs
.github/workflows/ci.yml:15  var check
.github/workflows/ci.yml:16  var runs-on
.github/workflows/ci.yml:18  var timeout-minutes
.github/workflows/ci.yml:19  var steps
.github/workflows/ci.yml:21  var uses
.github/workflows/ci.yml:23  var with
.github/workflows/ci.yml:24  var node-version
.github/workflows/ci.yml:25  var cache
.github/workflows/ci.yml:26  var run
.github/workflows/ci.yml:31  var env
.github/workflows/ci.yml:32  var CHROME_NO_SANDBOX
eslint.config.js:6  var baseLanguage
examples/vanilla/demo-content.mjs:27  var BLOCK_SIZE
examples/vanilla/demo-content.mjs:29  var PIECE_SIZE
examples/vanilla/demo-content.mjs:34  var DEMO_FILES
examples/vanilla/demo-content.mjs:79  def demoFileNamed()
examples/vanilla/demo-content.mjs:92  def sfc32()
examples/vanilla/demo-content.mjs:116  def blockRandom()
examples/vanilla/demo-content.mjs:141  def fillBlock()
examples/vanilla/demo-content.mjs:159  var scratch
examples/vanilla/demo-content.mjs:171  def fillRange()
examples/vanilla/demo-content.mjs:199  def assertRange()
examples/vanilla/demo-content.mjs:222  def contentSlice()
examples/vanilla/demo-content.mjs:240  def contentPieces()
examples/vanilla/demo-content.mjs:258  def sha256Of()
examples/vanilla/demo-content.mjs:276  def main()
examples/vanilla/main.js:1  var vanilla/main.js
examples/vanilla/main.js:30  var AUTH_HEADERS
examples/vanilla/main.js:33  var FAULT_KEYS
examples/vanilla/main.js:81  def parseFileList()
examples/vanilla/main.js:124  def downloadUrl()
examples/vanilla/main.js:147  def pageDefaults()
examples/vanilla/main.js:197  def buildTask()
examples/vanilla/main.js:259  def newRow()
examples/vanilla/main.js:282  def applyEvent()
examples/vanilla/main.js:379  def describeError()
examples/vanilla/main.js:398  def formatBytes()
examples/vanilla/main.js:420  def statusText()
examples/vanilla/main.js:433  def progressText()
examples/vanilla/main.js:453  def bytesText()
examples/vanilla/main.js:472  def cancelConsequence()
examples/vanilla/main.js:485  def buttonsFor()
examples/vanilla/main.js:534  def el()
examples/vanilla/main.js:545  def byId()
examples/vanilla/main.js:551  def boot()
examples/vanilla/main.js:587  def notify()
examples/vanilla/main.js:595  def pickDirectory()
examples/vanilla/main.js:617  def launchContext()
examples/vanilla/main.js:627  def render()
examples/vanilla/main.js:667  def ensureRow()
examples/vanilla/main.js:716  def update()
examples/vanilla/main.js:728  def download()
examples/vanilla/main.js:755  def launch()
examples/vanilla/main.js:786  def pauseTask()
examples/vanilla/main.js:800  def cancelTask()
examples/vanilla/main.js:825  def askCancel()
examples/vanilla/main.js:834  def renderFile()
examples/vanilla/main.js:849  def loadFiles()
examples/vanilla/server.mjs:51  var EXAMPLE_DIR
examples/vanilla/server.mjs:52  var SRC_DIR
examples/vanilla/server.mjs:88  class HttpError
examples/vanilla/server.mjs:95  def HttpError.constructor()
examples/vanilla/server.mjs:111  def sendJson()
examples/vanilla/server.mjs:129  def readGet()
examples/vanilla/server.mjs:150  def integerParam()
examples/vanilla/server.mjs:172  def flagParam()
examples/vanilla/server.mjs:197  def readFaultOptions()
examples/vanilla/server.mjs:226  def parseRange()
examples/vanilla/server.mjs:255  def pump()
examples/vanilla/server.mjs:291  def serveDownload()
examples/vanilla/server.mjs:394  def isOutside()
examples/vanilla/server.mjs:408  def serveStatic()
examples/vanilla/server.mjs:471  def isHttpError()
examples/vanilla/server.mjs:483  def handle()
examples/vanilla/server.mjs:551  def createDemoServer()
examples/vanilla/server.mjs:602  def portFromEnv()
examples/vanilla/server.mjs:615  def main()
examples/vite/main.js:1  var vite/main.js
examples/vite/main.js:14  var support
examples/vite/main.js:23  def report()
examples/vite/package.json:1  var vite/package.json
examples/vite/package.json:2  var name
examples/vite/package.json:3  var version
examples/vite/package.json:4  var private
examples/vite/package.json:5  var type
examples/vite/package.json:6  var description
jsconfig.json:2  var compilerOptions
jsconfig.json:3  var target
jsconfig.json:4  var module
jsconfig.json:5  var moduleResolution
jsconfig.json:6  var lib
jsconfig.json:7  var allowJs
jsconfig.json:8  var checkJs
jsconfig.json:9  var maxNodeModuleJsDepth
jsconfig.json:10  var noEmit
jsconfig.json:11  var strict
jsconfig.json:12  var skipLibCheck
jsconfig.json:13  var types
jsconfig.json:15  var include
jsconfig.json:21  var exclude
package.json:2  var name
package.json:3  var version
package.json:4  var description
package.json:5  var license
package.json:6  var author
package.json:7  var type
package.json:8  var main
package.json:9  var exports
package.json:11  var ./worker
package.json:12  var ./package.json
package.json:14  var files
package.json:20  var engines
package.json:21  var node
package.json:23  var repository
package.json:24  var type
package.json:25  var url
package.json:27  var sideEffects
package.json:30  var scripts
package.json:31  var test
package.json:32  var lint
package.json:33  var format
package.json:34  var format:check
package.json:35  var typecheck
package.json:36  var check
package.json:37  var check:bundler
package.json:38  var check:browser
package.json:39  var example
package.json:41  var prettier
package.json:42  var singleQuote
package.json:43  var semi
package.json:45  var devDependencies
package.json:46  var @eslint/js@^9.39.5
package.json:47  var @types/node@^22.20.8
package.json:48  var eslint@^9.39.4
package.json:49  var eslint-config-prettier@^10.2.0
package.json:50  var fake-indexeddb@^6.2.9
package.json:51  var globals@^16.5.0
package.json:52  var prettier@^3.10.3
package.json:53  var typescript@^5.9.3
package.json:54  var vite@^7.3.8
scripts/check-browser.mjs:45  var MAC_CANDIDATES
scripts/check-browser.mjs:49  var LINUX_NAMES
scripts/check-browser.mjs:51  var WINDOWS_KEYS
scripts/check-browser.mjs:52  var WINDOWS_SUBDIRS
scripts/check-browser.mjs:77  def isExecutable()
scripts/check-browser.mjs:94  def findOnPath()
scripts/check-browser.mjs:111  def findChrome()
scripts/check-browser.mjs:153  var QUICK_SKIP
scripts/check-browser.mjs:173  var DEFAULT_BUDGET_MS
scripts/check-browser.mjs:182  def budgetFromEnv()
scripts/check-browser.mjs:200  def parseArgs()
scripts/check-browser.mjs:237  def selectScenarios()
scripts/check-browser.mjs:247  var UNCOVERED
scripts/check-browser.mjs:274  var VERDICTS
scripts/check-browser.mjs:287  def statusOf()
scripts/check-browser.mjs:297  def formatReport()
scripts/check-browser.mjs:355  def escapeAnnotation()
scripts/check-browser.mjs:369  def clip()
scripts/check-browser.mjs:381  def clipEscaped()
scripts/check-browser.mjs:399  def ciAnnotations()
scripts/check-browser.mjs:467  def annotate()
scripts/check-browser.mjs:500  def parseRequestLine()
scripts/check-browser.mjs:531  def createRequestLog()
scripts/check-browser.mjs:559  def trackInFlight()
scripts/check-browser.mjs:592  class CdpError
scripts/check-browser.mjs:597  def CdpError.constructor()
scripts/check-browser.mjs:617  def fetchJson()
scripts/check-browser.mjs:655  class Session
scripts/check-browser.mjs:660  def Session.constructor()
scripts/check-browser.mjs:670  def Session.send()
scripts/check-browser.mjs:681  def Session.on()
scripts/check-browser.mjs:706  def connectCdp()
scripts/check-browser.mjs:832  class CheckFailure
scripts/check-browser.mjs:836  def CheckFailure.constructor()
scripts/check-browser.mjs:851  def withTimeout()
scripts/check-browser.mjs:879  def waitUntil()
scripts/check-browser.mjs:900  def describeException()
scripts/check-browser.mjs:973  def createTab()
scripts/check-browser.mjs:986  def waitForEvent()
scripts/check-browser.mjs:1126  def chromeArgs()
scripts/check-browser.mjs:1157  def parseProcStat()
scripts/check-browser.mjs:1170  def listProc()
scripts/check-browser.mjs:1179  def readProcStat()
scripts/check-browser.mjs:1192  def livingGroupMembers()
scripts/check-browser.mjs:1226  def groupAlive()
scripts/check-browser.mjs:1255  def waitUntilGone()
scripts/check-browser.mjs:1272  def waitForDevToolsPort()
scripts/check-browser.mjs:1311  def launchBrowser()
scripts/check-browser.mjs:1495  def pageBridge()
scripts/check-browser.mjs:1545  def openDatabase()
scripts/check-browser.mjs:1574  def transact()
scripts/check-browser.mjs:1620  def collect()
scripts/check-browser.mjs:1627  def idbCounts()
scripts/check-browser.mjs:1638  def idbChunkRanges()
scripts/check-browser.mjs:1655  def idbClear()
scripts/check-browser.mjs:1669  def fileHandle()
scripts/check-browser.mjs:1686  def fileSize()
scripts/check-browser.mjs:1692  def entryInfo()
scripts/check-browser.mjs:1714  def removeEntry()
scripts/check-browser.mjs:1729  def findPartsDirectory()
scripts/check-browser.mjs  ……另有 63 个符号未列出，用 `graphify outline scripts/check-browser.mjs` 查看
scripts/check-worker-bundle.mjs:58  var WORKER_MARKERS
scripts/check-worker-bundle.mjs:75  class CheckError
scripts/check-worker-bundle.mjs:79  def CheckError.constructor()
scripts/check-worker-bundle.mjs:92  def listFiles()
scripts/check-worker-bundle.mjs:119  def toDistPath()
scripts/check-worker-bundle.mjs:153  def fakeIndexedDbUrl()
scripts/check-worker-bundle.mjs:186  def probeWorkerChunk()
scripts/check-worker-bundle.mjs:312  def checkWorkerBundle()
scripts/check-worker-bundle.mjs:410  def main()
src/defaults.js:14  var DEFAULTS
src/defaults.js:29  var CONSTANTS
src/defaults.js:86  def show()
src/defaults.js:102  def resolveRunOptions()
src/emitter.js:10  def createEmitter()
src/errors.js:17  var MESSAGES
src/errors.js:52  var ERROR_CODES
src/errors.js:80  class DownloadError
src/errors.js:86  def DownloadError.constructor()
src/errors.js:103  def isDownloadError()
src/errors.js:115  def toDownloadError()
src/errors.js:142  def ignore()
src/index.js:1  var src/index.js
src/manager.js:57  var CREDENTIALS
src/manager.js:66  def isSupported()
src/manager.js:80  def isObject()
src/manager.js:88  def isNonEmptyString()
src/manager.js:98  def errorName()
src/manager.js:107  def invalidTask()
src/manager.js:118  def validateTaskInput()
src/manager.js:178  def validateFileName()
src/manager.js:203  def partsDirectoryName()
src/manager.js:224  def denied()
src/manager.js:238  def directoryFailure()
src/manager.js:252  def sendFailure()
src/manager.js:272  def redactUrl()
src/manager.js:284  def redactHeaders()
src/manager.js:301  def forLog()
src/manager.js:317  def isTaskList()
src/manager.js:328  def isRecordReply()
src/manager.js:345  def isStartResult()
src/manager.js:355  def isPauseReply()
src/manager.js:368  def isCancelReply()
src/manager.js:387  def createDownloadManager()
src/manager.js:455  def emit()
src/manager.js:460  def assertAlive()
src/manager.js:471  def ensureWorker()
src/manager.js:499  def request()
src/manager.js:525  def remember()
src/manager.js:535  def forget()
src/manager.js:545  def handleMessage()
src/manager.js:577  def handleWorkerError()
src/manager.js:592  def forwardEvent()
src/manager.js:620  def joinRun()
src/manager.js:639  def releaseStartContext()
src/manager.js:654  def joinLiveStart()
src/manager.js:678  def failStart()
src/manager.js:700  def onLateReply()
src/manager.js:737  def handleCrash()
src/manager.js:764  def readRecord()
src/manager.js:787  def ensurePermission()
src/manager.js:816  def exists()
src/manager.js:834  def pickDirectoryHandle()
src/manager.js:867  def pickFileHandle()
src/manager.js:897  def openInDirectory()
src/manager.js:941  def resolveFileHandle()
src/manager.js:1002  def randomUuid()
src/manager.js:1021  def assertNotInUse()
src/manager.js:1050  def start()
src/manager.js:1161  def resume()
src/manager.js:1184  def pause()
src/manager.js:1229  def cancel()
src/manager.js:1305  def toPublicTask()
src/manager.js:1320  def listTasks()
src/manager.js:1336  def getTask()
src/manager.js:1350  def on()
src/manager.js:1360  def destroy()
src/protocol.js:10  var COMMANDS
src/protocol.js:15  var WORKER_EVENTS
src/protocol.js:20  var TERMINAL_EVENTS
src/protocol.js:28  def isCommand()
src/protocol.js:39  def isSerializedError()
src/protocol.js:58  def serializeError()
src/protocol.js:75  def deserializeError()
src/protocol.js:104  def createRequestTracker()
src/worker/chunk.js:57  def parseContentRange()
src/worker/chunk.js:79  def isRetryableStatus()
src/worker/chunk.js:98  def readBodyLimited()
src/worker/chunk.js:132  def isRetryable()
src/worker/chunk.js:145  def discard()
src/worker/chunk.js:161  def readPartial()
src/worker/chunk.js:239  def readWhole()
src/worker/chunk.js:282  def readUnsatisfiable()
src/worker/chunk.js:304  def dispatch()
src/worker/chunk.js:333  def requestOnce()
src/worker/chunk.js:399  def downloadChunk()
src/worker/core.js:115  var BATCH_ABORTING
src/worker/core.js:123  var ERROR_TERMINAL
src/worker/core.js:134  var DIRECT_ABORTING
src/worker/core.js:147  class PostingError
src/worker/core.js:149  def PostingError.constructor()
src/worker/core.js:162  def realSleep()
src/worker/core.js:180  def bufferedSize()
src/worker/core.js:193  def withinBounds()
src/worker/core.js:219  def toTaskInfo()
src/worker/core.js:269  def directRecordIntact()
src/worker/core.js:307  def sizeMatches()
src/worker/core.js:328  def prepare()
src/worker/core.js:518  def insertionIndex()
src/worker/core.js:531  var commitQueue
src/worker/core.js:549  def acceptChunk()
src/worker/core.js:575  def persistChunk()
src/worker/core.js:660  def stalledFor()
src/worker/core.js:674  def startWatchdog()
src/worker/core.js:710  def runBatch()
src/worker/core.js:807  def complete()
src/worker/core.js:833  def classify()
src/worker/core.js:886  def announce()
src/worker/core.js:917  def run()
src/worker/core.js:942  def drive()
src/worker/core.js:1172  def createSink()
src/worker/core.js:1186  def createBufferedSink()
src/worker/core.js:1251  def acquireTaskLock()
src/worker/core.js:1300  def createCore()
src/worker/core.js:1320  def register()
src/worker/core.js:1342  def finish()
src/worker/core.js:1353  def snapshotOf()
src/worker/core.js:1359  def idOf()
src/worker/core.js:1404  def cleanup()
src/worker/core.js:1469  def claimInterrupt()
src/worker/core.js:1482  def snapshotLeftBehind()
src/worker/core.js:1499  def postInterrupted()
src/worker/direct-chunked.js:36  def nameOf()
src/worker/direct-chunked.js:49  def stopStream()
src/worker/direct-chunked.js:65  def removePartsDirectory()
src/worker/direct-chunked.js:107  def createChunkedSink()
src/worker/direct-chunked.js:147  def persist()
src/worker/direct-chunked.js:163  def partSize()
src/worker/direct-chunked.js:197  def verifyParts()
src/worker/direct-chunked.js:233  def streamFor()
src/worker/direct-chunked.js:249  def openPartStream()
src/worker/direct-chunked.js:274  def commitWindow()
src/worker/direct-chunked.js:294  def checkpoint()
src/worker/direct-chunked.js:324  def acceptNow()
src/worker/direct-chunked.js:355  def open()
src/worker/direct-chunked.js:391  def assemble()
src/worker/direct-single.js:37  def stopStream()
src/worker/direct-single.js:50  def createSingleFileSink()
src/worker/direct-single.js:67  def persist()
src/worker/direct-single.js:83  def verify()
src/worker/direct-single.js:104  def openStream()
src/worker/direct-single.js:126  def commit()
src/worker/direct-single.js:157  def acceptNow()
src/worker/direct-single.js:179  def open()
src/worker/direct.js:58  def createDirectAccount()
src/worker/direct.js:76  def receive()
src/worker/direct.js:84  def voidSlot()
src/worker/direct.js:96  def abortOpen()
src/worker/direct.js:116  def fail()
src/worker/direct.js:122  def commitClosed()
src/worker/direct.js:182  def truncateRanges()
src/worker/index.js:1  var worker/index.js
src/worker/index.js:65  def bootstrap()
src/worker/index.js:100  def install()
src/worker/merge.js:33  def nameOf()
src/worker/merge.js:50  def fileError()
src/worker/merge.js:74  def sizeOnDisk()
src/worker/merge.js:93  def commit()
src/worker/merge.js:122  def flush()
src/worker/merge.js:190  def removeTargetFile()
src/worker/ranges.js:18  def coalesce()
src/worker/ranges.js:46  def subtractFrom()
src/worker/ranges.js:71  def planRanges()
src/worker/ranges.js:96  def subtract()
src/worker/ranges.js:120  def pendingRanges()
src/worker/ranges.js:152  def contiguousPrefix()
src/worker/ranges.js:170  def prefixLength()
src/worker/ranges.js:186  def coveredSize()
src/worker/ranges.js:199  def covers()
src/worker/storage.js:25  var SCOPE
src/worker/storage.js:33  def describe()
src/worker/storage.js:47  def storageError()
src/worker/storage.js:75  def transact()
src/worker/storage.js:142  def ascending()
src/worker/storage.js:153  def openDatabase()
src/worker/storage.js:197  def createStore()
tests/check-browser.test.js:42  var REPO_ROOT
tests/check-browser.test.js:44  var NODE_MAJOR
tests/check-browser.test.js:505  def getFileHandle()
tests/check-browser.test.js:530  def on()
tests/check-browser.test.js:667  def entries()
tests/check-browser.test.js:824  def close()
tests/check-worker-bundle.test.js:34  def entryChunk()
tests/check-worker-bundle.test.js:42  def page()
tests/check-worker-bundle.test.js:64  def dist()
tests/chunk.test.js:41  def optionsFor()
tests/chunk.test.js:74  def setup()
tests/chunk.test.js:86  def serve()
tests/chunk.test.js:98  def partial()
tests/chunk.test.js:106  def requestTimes()
tests/chunk.test.js:265  def start()
tests/chunk.test.js:269  def cancel()
tests/ci-workflow.test.js:9  var workflow
tests/ci-workflow.test.js:13  var pkg
tests/ci-workflow.test.js:17  var runSteps
tests/ci-workflow.test.js:21  var actions
tests/core.test.js:47  var TERMINAL
tests/core.test.js:61  var BUDGET
tests/core.test.js:62  var REPO
tests/core.test.js:65  def microtasks()
tests/core.test.js:70  def lockName()
tests/core.test.js:73  def sameBytes()
tests/core.test.js:85  def sameContent()
tests/core.test.js:103  def lengths()
tests/core.test.js:116  def batchesOf()
tests/core.test.js:139  def stampRun()
tests/core.test.js:163  def zeroedFrames()
tests/core.test.js:180  def starts()
tests/core.test.js:185  def terminalsOf()
tests/core.test.js:190  def progressOf()
tests/core.test.js:197  def pick()
tests/core.test.js:202  def progressSizes()
tests/core.test.js:213  def heldGate()
tests/core.test.js:223  def task()
tests/core.test.js:242  def newRecord()
tests/core.test.js:267  def chunk()
tests/core.test.js:284  def piece()
tests/core.test.js:300  def seed()
tests/core.test.js:345  def createHarness()
tests/core.test.js:373  def through()
tests/core.test.js:430  def until()
tests/core.test.js:509  def replyPosted()
tests/core.test.js:527  def postedOrder()
tests/core.test.js:548  def captureAtReply()
tests/core.test.js:565  def resultOf()
tests/core.test.js:581  def errorOf()
tests/core.test.js:596  def contextFor()
tests/core.test.js:620  def neverAborted()
tests/core.test.js:4499  def createChunkedRig()
tests/core.test.js:4542  def seedChunked()
tests/core.test.js:4580  def watchParts()
tests/core.test.js:5413  def seedAssembled()
tests/core.test.js:5810  def runWriteFailure()
tests/core.test.js:6627  def createSingleRig()
tests/core.test.js:6660  def seedSingle()
tests/dependencies.test.js:20  var SRC
tests/dependencies.test.js:27  var WORKER_LAYERS
tests/dependencies.test.js:44  var PURE_WORKER_MODULES
tests/dependencies.test.js:59  def isStorageOrLock()
tests/dependencies.test.js:81  def jsFiles()
tests/dependencies.test.js:96  def relOf()
tests/dependencies.test.js:104  def parse()
tests/direct-chunked.test.js:31  def closed()
tests/direct-chunked.test.js:37  def microtasks()
tests/direct-chunked.test.js:49  def chunk()
tests/direct-chunked.test.js:64  def bytes()
tests/direct-chunked.test.js:68  def sameBytes()
tests/direct-chunked.test.js:80  def callsOf()
tests/direct-chunked.test.js:125  def setup()
tests/direct-chunked.test.js:225  def later()
tests/direct-single.test.js:22  def closed()
tests/direct-single.test.js:28  def microtasks()
tests/direct-single.test.js:40  def chunk()
tests/direct-single.test.js:55  def bytes()
tests/direct-single.test.js:59  def sameBytes()
tests/direct-single.test.js:71  def callsOf()
tests/direct-single.test.js:76  def opens()
tests/direct-single.test.js:80  def notAborted()
tests/direct-single.test.js:111  def setup()
tests/direct-single.test.js:185  def later()
tests/example-server.test.js:43  var REPO_ROOT
tests/example-server.test.js:45  var EXAMPLE_DIR
tests/example-server.test.js:53  var AUTH
tests/example-server.test.js:61  def known()
tests/example-server.test.js:73  def liveAddress()
tests/example-server.test.js:85  def sha256()
tests/example-server.test.js:91  def pause()
tests/example-server.test.js:102  def within()
tests/example-server.test.js:125  def getBytes()
tests/example-server.test.js:145  def peek()
tests/example-server.test.js:159  def getJson()
tests/example-server.test.js:172  def getRawPath()
tests/example-server.test.js:200  def startOwn()
tests/example-server.test.js:220  def listJs()
tests/helpers/expect.js:13  def expectDownloadError()
tests/helpers/expect.js:33  def catchDownloadError()
tests/helpers/expect.js:57  def probeResponse()
tests/helpers/expect.js:99  def track()
tests/helpers/expect.js:127  def drive()
tests/helpers/expect.js:159  def driveToValue()
tests/helpers/expect.js:180  def driveToError()
tests/helpers/fake-clock.js:15  def flush()
tests/helpers/fake-clock.js:19  def createFakeClock()
tests/helpers/fake-clock.js:30  def schedule()
tests/helpers/fake-clock.js:42  def nextDue()
tests/helpers/fake-clock.js:53  def now()
tests/helpers/fake-clock.js:62  def setTimer()
tests/helpers/fake-clock.js:71  def clearTimer()
tests/helpers/fake-clock.js:82  def sleep()
tests/helpers/fake-clock.js:112  def advance()
tests/helpers/fake-fetch.js:70  var encoder
tests/helpers/fake-fetch.js:78  def contentOf()
tests/helpers/fake-fetch.js:88  def concat()
tests/helpers/fake-fetch.js:108  def cut()
tests/helpers/fake-fetch.js:124  def respond()
tests/helpers/fake-fetch.js:192  def hang()
tests/helpers/fake-fetch.js:209  def record()
tests/helpers/fake-fetch.js:243  def createFakeServer()
tests/helpers/fake-fetch.js:300  def createScriptedFetch()
tests/helpers/fake-fs.js:120  def toBytes()
tests/helpers/fake-fs.js:132  def createControl()
tests/helpers/fake-fs.js:160  def enter()
tests/helpers/fake-fs.js:175  def through()
tests/helpers/fake-fs.js:194  def hold()
tests/helpers/fake-fs.js:239  def addAccess()
tests/helpers/fake-fs.js:266  def isAllowedName()
tests/helpers/fake-fs.js:291  def createFakeFile()
tests/helpers/fake-fs.js:444  def createFakeDirectory()
tests/helpers/fake-fs.js:459  def add()
tests/helpers/fake-fs.js:471  def addDirectory()
tests/helpers/fake-fs.js:625  def createFakePickers()
tests/helpers/fake-locks.js:31  def createFakeLocks()
tests/helpers/fake-locks.js:70  def hold()
tests/helpers/fake-worker.js:25  class FakeWorker
tests/helpers/fake-worker.js:26  def FakeWorker.constructor()
tests/helpers/fake-worker.js:43  def FakeWorker.postMessage()
tests/helpers/fake-worker.js:62  def FakeWorker.terminate()
tests/helpers/fake-worker.js:71  def FakeWorker.emit()
tests/helpers/fake-worker.js:81  def FakeWorker.reply()
tests/helpers/fake-worker.js:100  def FakeWorker.event()
tests/helpers/fake-worker.js:110  def FakeWorker.crash()
tests/helpers/fake-worker.js:121  def FakeWorker.error()
tests/helpers/fake-worker.js:137  def FakeWorker.sentOf()
tests/helpers/fake-worker.js:145  def createFakeWorkerPool()
tests/helpers/fake-worker.js:184  def createInProcessWorker()
tests/helpers/memory-store.js:42  var CHUNK_FIELDS
tests/helpers/memory-store.js:51  def pick()
tests/helpers/memory-store.js:66  def bucketFor()
tests/helpers/memory-store.js:86  def createMemoryStore()
tests/manager.test.js:40  var FAKE_CRYPTO
tests/manager.test.js:46  var EVENTS
tests/manager.test.js:57  var TASK
tests/manager.test.js:74  def fullEnv()
tests/manager.test.js:95  def createHarness()
tests/manager.test.js:158  def assertRejected()
tests/manager.test.js:172  def collect()
tests/manager.test.js:836  def postMessage()
tests/manager.test.js:1043  def startedReply()
tests/manager.test.js:1055  def newFile()
tests/manager.test.js:1065  def existingFile()
tests/manager.test.js:1075  def newDirectory()
tests/manager.test.js:1091  def newTask()
tests/manager.test.js:1110  def directoryTask()
tests/manager.test.js:1120  def saveFileTask()
tests/manager.test.js:1125  def storeRecord()
tests/manager.test.js:1137  def startMessages()
tests/manager.test.js:1147  def callsOf()
tests/manager.test.js:1933  def timeOut()
tests/manager.test.js:2542  def running()
tests/manager.test.js:3071  def storeChunkedRecord()
tests/manager.test.js:3092  def echoCancel()
tests/manager.test.js:3114  def permissionLog()
tests/manager.test.js:3141  def cancelRequests()
tests/manager.test.js:3662  def chunked()
tests/manager.test.js:3669  def assertNothingLeft()
tests/manager.test.js:4294  var TERMINALS
tests/manager.test.js:4300  def content30()
tests/manager.test.js:4317  def createIntegration()
tests/manager.test.js:4385  def until()
tests/manager.test.js:4397  def terminalsOf()
tests/manager.test.js:4408  def rangesOf()
tests/manager.test.js:4421  def assertSameBytes()
tests/manager.test.js:4431  def startMessagesOf()
tests/manager.test.js:4445  def cancelWhileCleanupFails()
tests/manager.test.js:5082  def directoryJob()
tests/merge.test.js:38  def concat()
tests/merge.test.js:51  def bytesIn()
tests/merge.test.js:62  def piece()
tests/merge.test.js:72  def fields()
tests/merge.test.js:80  def taskOf()
tests/merge.test.js:87  def storedTask()
tests/merge.test.js:100  def setup()
tests/merge.test.js:156  var WRITE_SEQUENCE
tests/package.test.js:10  var pkg
tests/package.test.js:17  var lock
tests/protocol.test.js:231  def setup()
tests/ranges.test.js:20  def closed()
tests/ranges.test.js:31  def makeRecord()
tests/ranges.test.js:53  def bytesOf()
tests/ranges.test.js:68  def missingBytes()
tests/ranges.test.js:82  def referenceSubtract()
tests/ranges.test.js:96  def mulberry32()
tests/ranges.test.js:111  def randomRecord()
tests/readme.test.js:14  var readme
tests/readme.test.js:15  var changelog
tests/readme.test.js:24  var OLD_NAME
tests/readme.test.js:35  def section()
tests/readme.test.js:50  def between()
tests/readme.test.js:64  def row()
tests/readme.test.js:76  def sentences()
tests/readme.test.js:85  def occurrences()
tests/storage.test.js:19  def deleteDatabase()
tests/storage.test.js:40  def withStore()
tests/storage.test.js:56  def openBareDatabase()
tests/storage.test.js:75  def fakeDatabase()
tests/storage.test.js:141  def bytesOf()
tests/storage.test.js:148  def bytesIn()
tests/storage.test.js:153  def handleOf()
tests/storage.test.js:163  def task()
tests/storage.test.js:186  def chunk()
tests/storage.test.js:198  def uncloneable()
tests/storage.test.js:201  var RECORD_FIELDS
tests/storage.test.js:215  var CHUNK_FIELDS
tests/storage.test.js:218  def causeOf()
tests/storage.test.js:222  def callsOn()
tests/storage.test.js:349  def open()
tests/storage.test.js:606  def bound()
tests/worker-entry.test.js:38  var REPO
tests/worker-entry.test.js:41  var LISTENED
tests/worker-entry.test.js:43  def lockName()
tests/worker-entry.test.js:45  var RUN
tests/worker-entry.test.js:55  def HANGING_FETCH()
tests/worker-entry.test.js:63  def createFakeTarget()
tests/worker-entry.test.js:107  def until()
tests/worker-entry.test.js:116  def replies()
tests/worker-entry.test.js:118  def crashes()
tests/worker-entry.test.js:121  def events()
tests/worker-entry.test.js:125  def typesOf()
tests/worker-entry.test.js:137  def boot()
tests/worker-entry.test.js:175  def bootWithCore()
tests/worker-entry.test.js:207  def startMessage()
tests/worker-entry.test.js:231  def command()
tests/worker-entry.test.js:250  def seed()
tests/worker-entry.test.js:282  def loadAsWorker()
tests/worker-entry.test.js:304  def runOnRealTarget()
tests/worker-entry.test.js:953  def cancel()
