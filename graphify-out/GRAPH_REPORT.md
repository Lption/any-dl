# Graph Report - large-file-download-in-web  (2026-12-22)

## Corpus Check
- 48 files · ~96,723 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 4)

## Summary
- 655 nodes · 1522 edges · 28 communities (26 shown, 2 thin omitted)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 42 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `6e9a683b`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- DownloadError
- example-server.test.js
- worker-entry.test.js
- manager.test.js
- core.js
- merge.test.js
- vanilla/main.js
- core.test.js
- ci.yml
- ref_node_assert
- chunk.test.js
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
- memory-store.js
- createFakeFile
- FakeWorker
- expect.js

## God Nodes (most connected - your core abstractions)
1. `DownloadError` - 59 edges
2. `createDownloadManager()` - 47 edges
3. `createCore()` - 22 edges
4. `createFakeClock()` - 22 edges
5. `pageBridge()` - 20 edges
6. `boot()` - 19 edges
7. `toDownloadError()` - 17 edges
8. `start()` - 15 edges
9. `serializeError()` - 15 edges
10. `isObject()` - 14 edges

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

## Communities (28 total, 2 thin omitted)

### Community 0 - "DownloadError"
Cohesion: 0.07
Nodes (73): resolveRunOptions(), show(), createEmitter(), ERROR_CODES, isDownloadError(), toDownloadError(), createDownloadManager(), assertAlive() (+65 more)

### Community 1 - "example-server.test.js"
Cohesion: 0.11
Nodes (33): assertRange(), blockRandom(), contentPieces(), contentSlice(), DEMO_FILES, demoFileNamed(), fillBlock(), fillRange() (+25 more)

### Community 2 - "worker-entry.test.js"
Cohesion: 0.06
Nodes (36): bootstrap(), install(), createStore(), describe(), openDatabase(), SCOPE, storageError(), transact() (+28 more)

### Community 3 - "manager.test.js"
Cohesion: 0.10
Nodes (14): track(), createFakePickers(), createFakeWorkerPool(), createHarness(), directoryTask(), EVENTS, newDirectory(), newFile() (+6 more)

### Community 4 - "core.js"
Cohesion: 0.09
Nodes (38): acceptChunk(), acquireTaskLock(), announce(), BATCH_ABORTING, bufferedSize(), classify(), commitQueue, complete() (+30 more)

### Community 5 - "merge.test.js"
Cohesion: 0.16
Nodes (8): partial(), chunk(), piece(), contentOf(), content30(), piece(), setup(), WRITE_SEQUENCE

### Community 6 - "vanilla/main.js"
Cohesion: 0.09
Nodes (39): BLOCK_SIZE, applyEvent(), AUTH_HEADERS, boot(), askCancel(), cancelTask(), download(), ensureRow() (+31 more)

### Community 7 - "core.test.js"
Cohesion: 0.08
Nodes (5): BUDGET, newRecord(), REPO, seed(), TERMINAL

### Community 8 - "ci.yml"
Cohesion: 0.11
Nodes (17): runs-on, steps, timeout-minutes, jobs, check, name, on, pull_request (+9 more)

### Community 9 - "ref_node_assert"
Cohesion: 0.08
Nodes (21): CheckError, checkWorkerBundle(), fakeIndexedDbUrl(), listFiles(), main(), probeWorkerChunk(), toDistPath(), WORKER_MARKERS (+13 more)

### Community 10 - "chunk.test.js"
Cohesion: 0.20
Nodes (18): CONSTANTS, DownloadError, ignore(), MESSAGES, discard(), dispatch(), downloadChunk(), isRetryable() (+10 more)

### Community 11 - "compilerOptions"
Cohesion: 0.13
Nodes (14): compilerOptions, allowJs, checkJs, lib, maxNodeModuleJsDepth, module, moduleResolution, noEmit (+6 more)

### Community 12 - "devDependencies"
Cohesion: 0.15
Nodes (13): devDependencies, eslint@^9.39.4, fake-indexeddb@^6.2.9, prettier@^3.10.3, @types/node@^22.20.8, typescript@^5.9.3, vite@^7.3.8, eslint (+5 more)

### Community 13 - "check-browser.mjs"
Cohesion: 0.05
Nodes (61): assertFileOnDisk(), assertNoRecord(), AUTH_HEADERS, cancelFromRow(), CdpError, CheckFailure, chromeArgs(), collectState() (+53 more)

### Community 14 - "package.json"
Cohesion: 0.17
Nodes (11): author, description, engines, node, files, license, main, name (+3 more)

### Community 15 - "fake-fetch.js"
Cohesion: 0.29
Nodes (10): concat(), createFakeServer(), createScriptedFetch(), cut(), encoder, hang(), RFC-9110, record() (+2 more)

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

### Community 24 - "memory-store.js"
Cohesion: 0.20
Nodes (5): createHarness(), CHUNK_FIELDS, createMemoryStore(), createIntegration(), fullEnv()

### Community 25 - "createFakeFile"
Cohesion: 0.26
Nodes (7): addAccess(), createControl(), createFakeDirectory(), add(), createFakeFile(), toBytes(), existingFile()

### Community 27 - "expect.js"
Cohesion: 0.32
Nodes (7): catchDownloadError(), drive(), driveToError(), driveToValue(), expectDownloadError(), probeResponse(), cancelWhileCleanupFails()

## Knowledge Gaps
- **3 isolated node(s):** `RFC-9110`, `RFC-9110`, `RFC-9110`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 210 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `DownloadError` connect `chunk.test.js` to `DownloadError`, `worker-entry.test.js`, `manager.test.js`, `core.js`, `vanilla/main.js`, `core.test.js`, `check-browser.mjs`, `memory-store.js`, `expect.js`?**
  _High betweenness centrality (0.148) - this node is a cross-community bridge._
- **Are the 8 inferred relationships involving `createDownloadManager()` (e.g. with `cancel()` and `destroy()`) actually correct?**
  _`createDownloadManager()` has 8 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-9110`, `RFC-9110`, `RFC-9110` to the rest of the system?**
  _3 weakly-connected nodes found - possible missing edges._
- **Should `DownloadError` be split into smaller, more focused modules?**
  _Cohesion score 0.06670584778136938 - nodes in this community are weakly interconnected._
- **Why does `fake-indexeddb` connect `devDependencies` to `worker-entry.test.js`, `package.json`?**
  _High betweenness centrality (0.098) - this node is a cross-community bridge._
- **Are the 6 inferred relationships involving `createFakeClock()` (e.g. with `advance()` and `clearTimer()`) actually correct?**
  _`createFakeClock()` has 6 INFERRED edges - model-reasoned connections that need verification._
- **Should `example-server.test.js` be split into smaller, more focused modules?**
  _Cohesion score 0.11095305832147938 - nodes in this community are weakly interconnected._