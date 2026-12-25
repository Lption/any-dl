# Graph Report - large-file-download-in-web  (2026-12-26)

## Corpus Check
- 53 files · ~144,312 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 4)

## Summary
- 785 nodes · 1910 edges · 32 communities (31 shown, 1 thin omitted)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 55 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `3bdcc249`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- DownloadError
- example-server.test.js
- storage.test.js
- manager.test.js
- direct-chunked.test.js
- core.js
- merge.test.js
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
- direct-single.test.js
- chunk.test.js
- main
- guard
- createFakeClock
- direct-chunked.test.js
- launchBrowser
- fake-fs.js

## God Nodes (most connected - your core abstractions)
1. `DownloadError` - 63 edges
2. `createDownloadManager()` - 48 edges
3. `pageBridge()` - 28 edges
4. `toDownloadError()` - 27 edges
5. `createFakeClock()` - 26 edges
6. `createCore()` - 23 edges
7. `createChunkedSink()` - 23 edges
8. `fileError()` - 20 edges
9. `boot()` - 19 edges
10. `start()` - 19 edges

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

## Communities (32 total, 1 thin omitted)

### Community 0 - "DownloadError"
Cohesion: 0.07
Nodes (72): DEFAULTS, resolveRunOptions(), show(), createEmitter(), DownloadError, ERROR_CODES, isDownloadError(), MESSAGES (+64 more)

### Community 1 - "example-server.test.js"
Cohesion: 0.05
Nodes (74): assertRange(), BLOCK_SIZE, blockRandom(), contentPieces(), contentSlice(), DEMO_FILES, demoFileNamed(), fillBlock() (+66 more)

### Community 2 - "storage.test.js"
Cohesion: 0.07
Nodes (29): bootstrap(), install(), createStore(), describe(), openDatabase(), SCOPE, storageError(), transact() (+21 more)

### Community 3 - "manager.test.js"
Cohesion: 0.07
Nodes (20): track(), createFakePickers(), createFakeWorkerPool(), assertNothingLeft(), callsOf(), chunked(), createHarness(), createIntegration() (+12 more)

### Community 4 - "direct-chunked.test.js"
Cohesion: 0.11
Nodes (49): toDownloadError(), sizeMatches(), createChunkedSink(), acceptNow(), assemble(), checkpoint(), commitWindow(), open() (+41 more)

### Community 5 - "core.js"
Cohesion: 0.07
Nodes (37): serializeError(), acceptChunk(), acquireTaskLock(), announce(), BATCH_ABORTING, bufferedSize(), classify(), commitQueue (+29 more)

### Community 6 - "merge.test.js"
Cohesion: 0.15
Nodes (10): catchDownloadError(), drive(), driveToError(), driveToValue(), expectDownloadError(), probeResponse(), cancelWhileCleanupFails(), piece() (+2 more)

### Community 7 - "core.test.js"
Cohesion: 0.07
Nodes (13): BUDGET, createChunkedRig(), newRecord(), pick(), progressSizes(), REPO, runWriteFailure(), seed() (+5 more)

### Community 8 - "ci.yml"
Cohesion: 0.10
Nodes (19): runs-on, steps, timeout-minutes, CHROME_NO_SANDBOX, jobs, check, name, on (+11 more)

### Community 9 - "ref_node_assert"
Cohesion: 0.09
Nodes (20): CheckError, checkWorkerBundle(), fakeIndexedDbUrl(), listFiles(), main(), probeWorkerChunk(), toDistPath(), WORKER_MARKERS (+12 more)

### Community 10 - "check-browser.mjs"
Cohesion: 0.08
Nodes (30): annotate(), assertFileOnDisk(), assertNoRecord(), AUTH_HEADERS, BIG, ciAnnotations(), clip(), clipEscaped() (+22 more)

### Community 11 - "compilerOptions"
Cohesion: 0.13
Nodes (14): compilerOptions, allowJs, checkJs, lib, maxNodeModuleJsDepth, module, moduleResolution, noEmit (+6 more)

### Community 12 - "devDependencies"
Cohesion: 0.15
Nodes (13): devDependencies, eslint@^9.39.4, fake-indexeddb@^6.2.9, prettier@^3.10.3, @types/node@^22.20.8, typescript@^5.9.3, vite@^7.3.8, eslint (+5 more)

### Community 13 - "check-browser.test.js"
Cohesion: 0.10
Nodes (13): commitTimings(), DEFAULT_BUDGET_MS, formatReport(), groupAlive(), livingGroupMembers(), PAGE_BRIDGE, parseProcStat(), parseRequestLine() (+5 more)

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

### Community 24 - "direct-single.test.js"
Cohesion: 0.17
Nodes (10): chunk(), piece(), bytes(), callsOf(), chunk(), closed(), opens(), setup() (+2 more)

### Community 25 - "chunk.test.js"
Cohesion: 0.22
Nodes (16): CONSTANTS, ignore(), discard(), dispatch(), downloadChunk(), isRetryable(), isRetryableStatus(), parseContentRange() (+8 more)

### Community 26 - "main"
Cohesion: 0.17
Nodes (15): budgetFromEnv(), collectState(), createRequestLog(), describeError(), findChrome(), findOnPath(), isExecutable(), main() (+7 more)

### Community 27 - "guard"
Cohesion: 0.23
Nodes (16): cancelFromRow(), CheckFailure, eventsOf(), failOnWorkerError(), guard(), overwriteFromRow(), pauseFromRow(), resumeFromRow() (+8 more)

### Community 28 - "createFakeClock"
Cohesion: 0.22
Nodes (8): createHarness(), createFakeClock(), advance(), nextDue(), schedule(), setTimer(), sleep(), flush()

### Community 29 - "direct-chunked.test.js"
Cohesion: 0.18
Nodes (6): bytes(), chunk(), closed(), setup(), CHUNK_FIELDS, createMemoryStore()

### Community 30 - "launchBrowser"
Cohesion: 0.16
Nodes (10): CdpError, chromeArgs(), connectCdp(), createTab(), describeException(), fetchJson(), launchBrowser(), Session (+2 more)

### Community 31 - "fake-fs.js"
Cohesion: 0.21
Nodes (8): createSingleRig(), addAccess(), createControl(), createFakeDirectory(), add(), createFakeFile(), toBytes(), existingFile()

## Knowledge Gaps
- **3 isolated node(s):** `RFC-9110`, `RFC-9110`, `RFC-9110`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 244 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **1 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `DownloadError` connect `DownloadError` to `example-server.test.js`, `storage.test.js`, `manager.test.js`, `direct-chunked.test.js`, `core.js`, `merge.test.js`, `core.test.js`, `check-browser.test.js`, `chunk.test.js`, `direct-chunked.test.js`?**
  _High betweenness centrality (0.128) - this node is a cross-community bridge._
- **Are the 8 inferred relationships involving `createDownloadManager()` (e.g. with `cancel()` and `destroy()`) actually correct?**
  _`createDownloadManager()` has 8 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-9110`, `RFC-9110`, `RFC-9110` to the rest of the system?**
  _3 weakly-connected nodes found - possible missing edges._
- **Should `DownloadError` be split into smaller, more focused modules?**
  _Cohesion score 0.06739811912225706 - nodes in this community are weakly interconnected._
- **Why does `fake-indexeddb` connect `devDependencies` to `storage.test.js`, `package.json`?**
  _High betweenness centrality (0.088) - this node is a cross-community bridge._
- **Are the 18 inferred relationships involving `pageBridge()` (e.g. with `armPauseWhenFull()` and `damageParts()`) actually correct?**
  _`pageBridge()` has 18 INFERRED edges - model-reasoned connections that need verification._
- **Should `example-server.test.js` be split into smaller, more focused modules?**
  _Cohesion score 0.05329153605015674 - nodes in this community are weakly interconnected._