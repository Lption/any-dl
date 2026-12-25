# Graph Report - large-file-download-in-web  (2026-12-25)

## Corpus Check
- 51 files · ~121,005 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 4)

## Summary
- 718 nodes · 1732 edges · 30 communities (29 shown, 1 thin omitted)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 48 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `2a2669eb`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- DownloadError
- example-server.test.js
- storage.test.js
- manager.test.js
- core.js
- core.js
- contentOf
- core.test.js
- ci.yml
- ref_node_assert
- chunk.js
- compilerOptions
- devDependencies
- check-browser.mjs
- package.json
- fake-fetch.js
- scripts
- eslint.config.js
- vite/package.json
- vite/main.js
- pageBridge
- exports
- prettier
- repository
- createFakeClock
- createFakeFile
- direct-chunked.test.js
- worker-entry.test.js
- createHarness
- expect.js

## God Nodes (most connected - your core abstractions)
1. `DownloadError` - 63 edges
2. `createDownloadManager()` - 48 edges
3. `toDownloadError()` - 24 edges
4. `createFakeClock()` - 24 edges
5. `createCore()` - 23 edges
6. `createChunkedSink()` - 23 edges
7. `pageBridge()` - 20 edges
8. `start()` - 20 edges
9. `boot()` - 19 edges
10. `contentOf()` - 16 edges

## Surprising Connections (you probably didn't know these)
- `pickDirectory()` --calls--> `DownloadError`  [EXTRACTED]
  examples/vanilla/main.js → src/errors.js
- `known()` --calls--> `demoFileNamed()`  [EXTRACTED]
  tests/example-server.test.js → examples/vanilla/demo-content.mjs
- `boot()` --calls--> `createDownloadManager()`  [EXTRACTED]
  examples/vanilla/main.js → src/manager.js
- `boot()` --calls--> `isSupported()`  [EXTRACTED]
  examples/vanilla/main.js → src/manager.js
- `main()` --calls--> `createDemoServer()`  [EXTRACTED]
  scripts/check-browser.mjs → examples/vanilla/server.mjs

## Import Cycles
- None detected.

## Communities (30 total, 1 thin omitted)

### Community 0 - "DownloadError"
Cohesion: 0.08
Nodes (70): CONSTANTS, DEFAULTS, resolveRunOptions(), show(), createEmitter(), DownloadError, ERROR_CODES, isDownloadError() (+62 more)

### Community 1 - "example-server.test.js"
Cohesion: 0.05
Nodes (74): assertRange(), BLOCK_SIZE, blockRandom(), contentPieces(), contentSlice(), DEMO_FILES, demoFileNamed(), fillBlock() (+66 more)

### Community 2 - "storage.test.js"
Cohesion: 0.12
Nodes (17): bootstrap(), createStore(), describe(), openDatabase(), SCOPE, storageError(), transact(), bytesOf() (+9 more)

### Community 3 - "manager.test.js"
Cohesion: 0.08
Nodes (10): partsDirectoryName(), assertNothingLeft(), callsOf(), EVENTS, FAKE_CRYPTO, newFile(), newTask(), running() (+2 more)

### Community 4 - "core.js"
Cohesion: 0.10
Nodes (43): toDownloadError(), createChunkedSink(), acceptNow(), assemble(), checkpoint(), commitWindow(), open(), openPartStream() (+35 more)

### Community 5 - "core.js"
Cohesion: 0.07
Nodes (37): isCommand(), serializeError(), acceptChunk(), acquireTaskLock(), announce(), BATCH_ABORTING, bufferedSize(), classify() (+29 more)

### Community 6 - "contentOf"
Cohesion: 0.29
Nodes (7): partial(), chunk(), piece(), bytes(), chunk(), contentOf(), content30()

### Community 7 - "core.test.js"
Cohesion: 0.08
Nodes (10): BUDGET, createChunkedRig(), newRecord(), REPO, runWriteFailure(), seed(), seedAssembled(), seedChunked() (+2 more)

### Community 8 - "ci.yml"
Cohesion: 0.10
Nodes (19): runs-on, steps, timeout-minutes, CHROME_NO_SANDBOX, jobs, check, name, on (+11 more)

### Community 9 - "ref_node_assert"
Cohesion: 0.09
Nodes (20): CheckError, checkWorkerBundle(), fakeIndexedDbUrl(), listFiles(), main(), probeWorkerChunk(), toDistPath(), WORKER_MARKERS (+12 more)

### Community 10 - "chunk.js"
Cohesion: 0.23
Nodes (15): ignore(), discard(), dispatch(), downloadChunk(), isRetryable(), isRetryableStatus(), parseContentRange(), readBodyLimited() (+7 more)

### Community 11 - "compilerOptions"
Cohesion: 0.13
Nodes (14): compilerOptions, allowJs, checkJs, lib, maxNodeModuleJsDepth, module, moduleResolution, noEmit (+6 more)

### Community 12 - "devDependencies"
Cohesion: 0.15
Nodes (13): devDependencies, eslint@^9.39.4, fake-indexeddb@^6.2.9, prettier@^3.10.3, @types/node@^22.20.8, typescript@^5.9.3, vite@^7.3.8, eslint (+5 more)

### Community 13 - "check-browser.mjs"
Cohesion: 0.06
Nodes (61): assertFileOnDisk(), assertNoRecord(), AUTH_HEADERS, cancelFromRow(), CdpError, CheckFailure, chromeArgs(), collectState() (+53 more)

### Community 14 - "package.json"
Cohesion: 0.17
Nodes (11): author, description, engines, node, files, license, main, name (+3 more)

### Community 15 - "fake-fetch.js"
Cohesion: 0.33
Nodes (9): concat(), createFakeServer(), createScriptedFetch(), cut(), encoder, hang(), RFC-9110, record() (+1 more)

### Community 16 - "scripts"
Cohesion: 0.20
Nodes (10): scripts, check, check:browser, check:bundler, example, format, format:check, lint (+2 more)

### Community 17 - "eslint.config.js"
Cohesion: 0.25
Nodes (7): baseLanguage, eslint-config-prettier@^10.2.0, @eslint/js@^9.39.5, globals@^16.5.0, eslint-config-prettier, @eslint/js, globals

### Community 18 - "vite/package.json"
Cohesion: 0.33
Nodes (5): description, name, private, type, version

### Community 20 - "pageBridge"
Cohesion: 0.16
Nodes (21): pageBridge(), collect(), createHash(), compress(), digest(), push(), fileHandle(), fileSize() (+13 more)

### Community 21 - "exports"
Cohesion: 0.67
Nodes (3): exports, ./package.json, ./worker

### Community 22 - "prettier"
Cohesion: 0.67
Nodes (3): prettier, semi, singleQuote

### Community 23 - "repository"
Cohesion: 0.67
Nodes (3): repository, type, url

### Community 24 - "createFakeClock"
Cohesion: 0.31
Nodes (7): createFakeClock(), advance(), nextDue(), schedule(), setTimer(), sleep(), flush()

### Community 25 - "createFakeFile"
Cohesion: 0.13
Nodes (10): addAccess(), createControl(), createFakeDirectory(), add(), createFakeFile(), toBytes(), existingFile(), piece() (+2 more)

### Community 26 - "direct-chunked.test.js"
Cohesion: 0.17
Nodes (7): createHarness(), closed(), setup(), CHUNK_FIELDS, createMemoryStore(), createIntegration(), fullEnv()

### Community 27 - "worker-entry.test.js"
Cohesion: 0.12
Nodes (13): install(), createFakeLocks(), boot(), bootWithCore(), command(), createFakeTarget(), HANGING_FETCH(), LISTENED (+5 more)

### Community 28 - "createHarness"
Cohesion: 0.22
Nodes (9): track(), createFakePickers(), createFakeWorkerPool(), chunked(), createHarness(), directoryTask(), newDirectory(), saveFileTask() (+1 more)

### Community 29 - "expect.js"
Cohesion: 0.32
Nodes (7): catchDownloadError(), drive(), driveToError(), driveToValue(), expectDownloadError(), probeResponse(), cancelWhileCleanupFails()

## Knowledge Gaps
- **3 isolated node(s):** `RFC-9110`, `RFC-9110`, `RFC-9110`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 224 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **1 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `DownloadError` connect `DownloadError` to `example-server.test.js`, `storage.test.js`, `manager.test.js`, `core.js`, `core.js`, `core.test.js`, `chunk.js`, `check-browser.mjs`, `direct-chunked.test.js`, `worker-entry.test.js`, `expect.js`?**
  _High betweenness centrality (0.152) - this node is a cross-community bridge._
- **Are the 8 inferred relationships involving `createDownloadManager()` (e.g. with `cancel()` and `destroy()`) actually correct?**
  _`createDownloadManager()` has 8 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-9110`, `RFC-9110`, `RFC-9110` to the rest of the system?**
  _3 weakly-connected nodes found - possible missing edges._
- **Should `DownloadError` be split into smaller, more focused modules?**
  _Cohesion score 0.07618187292984041 - nodes in this community are weakly interconnected._
- **Why does `fake-indexeddb` connect `devDependencies` to `storage.test.js`, `package.json`, `worker-entry.test.js`?**
  _High betweenness centrality (0.093) - this node is a cross-community bridge._
- **Are the 6 inferred relationships involving `createFakeClock()` (e.g. with `advance()` and `clearTimer()`) actually correct?**
  _`createFakeClock()` has 6 INFERRED edges - model-reasoned connections that need verification._
- **Should `example-server.test.js` be split into smaller, more focused modules?**
  _Cohesion score 0.051685393258426963 - nodes in this community are weakly interconnected._