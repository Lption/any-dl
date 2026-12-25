# Graph Report - large-file-download-in-web  (2026-12-25)

## Corpus Check
- 51 files · ~126,805 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 4)

## Summary
- 740 nodes · 1779 edges · 33 communities (31 shown, 2 thin omitted)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 54 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `6ff74fb5`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- DownloadError
- example-server.test.js
- storage.test.js
- manager.test.js
- core.js
- createCore
- contentOf
- core.test.js
- ci.yml
- ref_node_assert
- check-browser.mjs
- compilerOptions
- devDependencies
- check-browser.test.js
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
- merge.test.js
- createHarness
- guard
- createHarness
- expect.js
- launchBrowser
- fake-fs.js
- expect

## God Nodes (most connected - your core abstractions)
1. `DownloadError` - 63 edges
2. `createDownloadManager()` - 48 edges
3. `pageBridge()` - 28 edges
4. `toDownloadError()` - 24 edges
5. `createFakeClock()` - 24 edges
6. `createCore()` - 23 edges
7. `createChunkedSink()` - 23 edges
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

## Communities (33 total, 2 thin omitted)

### Community 0 - "DownloadError"
Cohesion: 0.08
Nodes (71): CONSTANTS, resolveRunOptions(), show(), createEmitter(), DownloadError, ignore(), createDownloadManager(), assertAlive() (+63 more)

### Community 1 - "example-server.test.js"
Cohesion: 0.05
Nodes (74): assertRange(), BLOCK_SIZE, blockRandom(), contentPieces(), contentSlice(), DEMO_FILES, demoFileNamed(), fillBlock() (+66 more)

### Community 2 - "storage.test.js"
Cohesion: 0.07
Nodes (29): bootstrap(), install(), createStore(), describe(), openDatabase(), SCOPE, storageError(), transact() (+21 more)

### Community 3 - "manager.test.js"
Cohesion: 0.08
Nodes (11): assertNothingLeft(), callsOf(), createIntegration(), EVENTS, FAKE_CRYPTO, fullEnv(), newFile(), newTask() (+3 more)

### Community 4 - "core.js"
Cohesion: 0.06
Nodes (68): toDownloadError(), acceptChunk(), acquireTaskLock(), announce(), BATCH_ABORTING, bufferedSize(), classify(), commitQueue (+60 more)

### Community 5 - "createCore"
Cohesion: 0.14
Nodes (12): serializeError(), createCore(), claimInterrupt(), cleanup(), idOf(), postInterrupted(), snapshotLeftBehind(), snapshotOf() (+4 more)

### Community 6 - "contentOf"
Cohesion: 0.22
Nodes (9): chunk(), createChunkedRig(), piece(), runWriteFailure(), stampRun(), bytes(), chunk(), contentOf() (+1 more)

### Community 7 - "core.test.js"
Cohesion: 0.08
Nodes (7): BUDGET, newRecord(), REPO, seed(), seedAssembled(), seedChunked(), TERMINAL

### Community 8 - "ci.yml"
Cohesion: 0.10
Nodes (19): runs-on, steps, timeout-minutes, CHROME_NO_SANDBOX, jobs, check, name, on (+11 more)

### Community 9 - "ref_node_assert"
Cohesion: 0.06
Nodes (33): CheckError, checkWorkerBundle(), fakeIndexedDbUrl(), listFiles(), main(), probeWorkerChunk(), toDistPath(), WORKER_MARKERS (+25 more)

### Community 10 - "check-browser.mjs"
Cohesion: 0.11
Nodes (18): AUTH_HEADERS, BIG, collectState(), describeError(), ENDING_TYPES, expectNoRerequest(), LINUX_NAMES, MAC_CANDIDATES (+10 more)

### Community 11 - "compilerOptions"
Cohesion: 0.13
Nodes (14): compilerOptions, allowJs, checkJs, lib, maxNodeModuleJsDepth, module, moduleResolution, noEmit (+6 more)

### Community 12 - "devDependencies"
Cohesion: 0.15
Nodes (13): devDependencies, eslint@^9.39.4, fake-indexeddb@^6.2.9, prettier@^3.10.3, @types/node@^22.20.8, typescript@^5.9.3, vite@^7.3.8, eslint (+5 more)

### Community 13 - "check-browser.test.js"
Cohesion: 0.11
Nodes (16): createRequestLog(), findChrome(), findOnPath(), formatReport(), isExecutable(), main(), nodeMajor(), PAGE_BRIDGE (+8 more)

### Community 14 - "package.json"
Cohesion: 0.17
Nodes (11): author, description, engines, node, files, license, main, name (+3 more)

### Community 15 - "fake-fetch.js"
Cohesion: 0.26
Nodes (11): partial(), concat(), createFakeServer(), createScriptedFetch(), cut(), encoder, hang(), RFC-9110 (+3 more)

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
Cohesion: 0.12
Nodes (27): pageBridge(), collect(), createHash(), compress(), digest(), push(), damageParts(), fileHandle() (+19 more)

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
Cohesion: 0.23
Nodes (10): optionsFor(), serve(), setup(), createFakeClock(), advance(), nextDue(), schedule(), setTimer() (+2 more)

### Community 25 - "merge.test.js"
Cohesion: 0.16
Nodes (7): createFakeFile(), CHUNK_FIELDS, createMemoryStore(), existingFile(), piece(), setup(), WRITE_SEQUENCE

### Community 27 - "guard"
Cohesion: 0.26
Nodes (15): cancelFromRow(), eventsOf(), failOnWorkerError(), guard(), overwriteFromRow(), pauseFromRow(), resumeFromRow(), startDownload() (+7 more)

### Community 28 - "createHarness"
Cohesion: 0.25
Nodes (8): track(), createFakePickers(), chunked(), createHarness(), directoryTask(), newDirectory(), saveFileTask(), timeOut()

### Community 29 - "expect.js"
Cohesion: 0.32
Nodes (7): catchDownloadError(), drive(), driveToError(), driveToValue(), expectDownloadError(), probeResponse(), cancelWhileCleanupFails()

### Community 30 - "launchBrowser"
Cohesion: 0.16
Nodes (10): CdpError, chromeArgs(), connectCdp(), createTab(), describeException(), fetchJson(), groupAlive(), launchBrowser() (+2 more)

### Community 31 - "fake-fs.js"
Cohesion: 0.18
Nodes (7): closed(), setup(), addAccess(), createControl(), createFakeDirectory(), add(), toBytes()

### Community 32 - "expect"
Cohesion: 0.21
Nodes (11): assertFileOnDisk(), assertNoRecord(), CheckFailure, demoFile(), expect(), expectEqual(), expectNoPartsDirectory(), expectWriting() (+3 more)

## Knowledge Gaps
- **3 isolated node(s):** `RFC-9110`, `RFC-9110`, `RFC-9110`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 232 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `DownloadError` connect `DownloadError` to `example-server.test.js`, `storage.test.js`, `manager.test.js`, `core.js`, `createCore`, `core.test.js`, `ref_node_assert`, `check-browser.test.js`, `merge.test.js`, `expect.js`?**
  _High betweenness centrality (0.130) - this node is a cross-community bridge._
- **Are the 8 inferred relationships involving `createDownloadManager()` (e.g. with `cancel()` and `destroy()`) actually correct?**
  _`createDownloadManager()` has 8 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-9110`, `RFC-9110`, `RFC-9110` to the rest of the system?**
  _3 weakly-connected nodes found - possible missing edges._
- **Should `DownloadError` be split into smaller, more focused modules?**
  _Cohesion score 0.07592592592592592 - nodes in this community are weakly interconnected._
- **Why does `fake-indexeddb` connect `devDependencies` to `storage.test.js`, `package.json`?**
  _High betweenness centrality (0.093) - this node is a cross-community bridge._
- **Are the 18 inferred relationships involving `pageBridge()` (e.g. with `armPauseWhenFull()` and `damageParts()`) actually correct?**
  _`pageBridge()` has 18 INFERRED edges - model-reasoned connections that need verification._
- **Should `example-server.test.js` be split into smaller, more focused modules?**
  _Cohesion score 0.05329153605015674 - nodes in this community are weakly interconnected._