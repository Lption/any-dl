import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  CheckError,
  checkWorkerBundle,
  main,
} from '../scripts/check-worker-bundle.mjs'

/**
 * 真实的 Worker 入口。一个假的 worker chunk 只要导入它，就带上了 `src/worker/index.js` 模块尾部的自举语句，
 * 加载进 worker 线程后与真正的构建产物行为一致。
 */
const WORKER_ENTRY = pathToFileURL(
  fileURLToPath(new URL('../src/worker/index.js', import.meta.url)),
).href

/** 两个标记。真实的入口 chunk 也带着它们，所以假的入口 chunk 也放上 */
const MARKERS =
  'const markers=["ERR_RANGE_NOT_SUPPORTED","large-file-download-in-web"];'
/** 没有自举语句的 worker chunk：有标记，但加载之后什么都不做 */
const DEAD_CHUNK = `${MARKERS}export{markers};`
/** 有自举语句的 worker chunk */
const LIVE_CHUNK = `import ${JSON.stringify(WORKER_ENTRY)};${MARKERS}export{markers};`

/**
 * 入口 chunk：构造 Worker，引用 worker chunk 的文件名。
 *
 * @param {string} workerName
 */
const entryChunk = (workerName) =>
  `const w=new Worker("/assets/${workerName}",{name:"demo"});export{w as worker};${MARKERS}`

/**
 * `index.html`，引用入口 chunk。
 *
 * @param {string} src
 */
const page = (src) =>
  `<!doctype html><html><head><script type="module" crossorigin src="${src}"></script></head><body></body></html>`

describe('scripts/check-worker-bundle.mjs', () => {
  /** @type {string} 一个临时目录，每个测试在里面各建一个 dist */
  let root

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'check-worker-bundle-test-'))
  })

  after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  /**
   * 建一个 dist 目录并写进几个文件。
   *
   * @param {string} name 相对 `root` 的目录名
   * @param {Record<string, string>} files 相对路径 → 内容
   * @returns {Promise<string>} dist 目录的绝对路径
   */
  async function dist(name, files) {
    const dir = join(root, name)
    await mkdir(dir, { recursive: true })
    for (const [relative, content] of Object.entries(files)) {
      const file = join(dir, relative)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    return dir
  }

  /**
   * 一个各部分都齐全的 dist：入口 chunk 构造 worker chunk，worker chunk 会自举。`overrides` 里同名的文件会覆盖它。
   * dist 里故意放一个 `"type": "commonjs"` 的 `package.json`：使用方的项目未必是 ES 模块包，旁边的 `package.json`
   * 决定 `.js` 按什么类型加载。断言不该因此失败——所以每条会加载 chunk 的用例都在证明脚本没有就地加载。
   *
   * @param {string} name
   * @param {Record<string, string>} [overrides]
   * @returns {Promise<string>}
   */
  const complete = (name, overrides = {}) =>
    dist(name, {
      'package.json': '{ "name": "consumer", "type": "commonjs" }\n',
      'index.html': page('/assets/index-aaaa.js'),
      'assets/index-aaaa.js': entryChunk('index-bbbb.js'),
      'assets/index-bbbb.js': LIVE_CHUNK,
      ...overrides,
    })

  /**
   * 断言 `promise` 被拒绝成 `CheckError`，并且文案里带有 `pattern`。
   *
   * @param {Promise<unknown>} promise
   * @param {RegExp} pattern
   */
  const rejects = async (promise, pattern) => {
    await assert.rejects(promise, (error) => {
      assert.ok(
        error instanceof CheckError,
        `not a CheckError: ${String(error)}`,
      )
      assert.match(error.message, pattern)
      return true
    })
  }

  /**
   * 跑一次 `main()`，记下它写到 `method`（`log` 或 `error`）上的每一行。
   *
   * @template T
   * @param {'log' | 'error'} method
   * @param {() => Promise<T>} run
   * @returns {Promise<{ code: T, lines: string[] }>}
   */
  const runMain = async (method, run) => {
    /** @type {string[]} */
    const lines = []
    const original = console[method]
    console[method] = (/** @type {unknown[]} */ ...args) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      return { code: await run(), lines }
    } finally {
      console[method] = original
    }
  }

  test('passes when the entry chunk constructs the worker chunk and the chunk bootstraps', async () => {
    const result = await checkWorkerBundle(await complete('ok'), {
      probeTimeoutMs: 3000,
    })
    assert.deepEqual(result, {
      entry: ['assets/index-aaaa.js'],
      workerChunk: 'assets/index-bbbb.js',
      reply: { type: 'reply', requestId: 1, ok: true, result: [] },
    })
  })

  test('finds the entry chunk behind a base path, a query string or a relative address', async () => {
    for (const [index, src] of [
      '/my-app/assets/index-aaaa.js?v=3',
      './assets/index-aaaa.js',
      'assets/index-aaaa.js#hot',
    ].entries()) {
      const result = await checkWorkerBundle(
        await complete(`src-${index}`, { 'index.html': page(src) }),
        { probeTimeoutMs: 3000 },
      )
      assert.deepEqual(result.entry, ['assets/index-aaaa.js'], src)
    }
  })

  test('rejects a worker chunk that lost the bootstrap call', async () => {
    // 这正是 "sideEffects": false 可能让打包工具摇掉的那条语句：标记还在，加载之后却不应答
    await rejects(
      checkWorkerBundle(
        await complete('dead', { 'assets/index-bbbb.js': DEAD_CHUNK }),
        { probeTimeoutMs: 300 },
      ),
      /never answered.*bootstrap call.*is missing/,
    )
  })

  test('rejects a worker chunk that throws while loading', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('throws', {
          'assets/index-bbbb.js': `throw new Error("boom");${MARKERS}`,
        }),
        { probeTimeoutMs: 3000 },
      ),
      /threw while loading or running: boom/,
    )
  })

  test('rejects a worker chunk that exits before answering', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('exits', {
          'assets/index-bbbb.js': `process.exit(3);${MARKERS}`,
        }),
        { probeTimeoutMs: 3000 },
      ),
      /exited \(code 3\) without answering/,
    )
  })

  test('rejects a worker chunk that answers the command with something else', async () => {
    // chunk 自己回了话，但不是核心的应答：只能按 Worker 全局来写（`self` 与它的成员都是全局）
    const replies = `${MARKERS}
addEventListener("message", (event) => postMessage({ type: "reply", requestId: event.data.requestId, ok: false, error: { code: "ERR_PROTOCOL" } }));`
    await rejects(
      checkWorkerBundle(
        await complete('odd-reply', { 'assets/index-bbbb.js': replies }),
        { probeTimeoutMs: 3000 },
      ),
      /answered the list command with something unexpected/,
    )
  })

  test('rejects a worker chunk that bootstraps but crashes', async () => {
    // 自举语句在，但 IndexedDB 被拿走了：入口会发 crash 通知。这要与「没有自举」区分开
    const crashing = `globalThis.indexedDB = undefined; self.indexedDB = undefined; await import(${JSON.stringify(WORKER_ENTRY)});${MARKERS}`
    await rejects(
      checkWorkerBundle(
        await complete('crash', { 'assets/index-bbbb.js': crashing }),
        { probeTimeoutMs: 3000 },
      ),
      /bootstrapped but reported a crash: ERR_STORAGE/,
    )
  })

  test('rejects a worker chunk that ignores the command', async () => {
    // 回了话，但不是对这条命令的应答（requestId 对不上）：按超时处理
    const echoes = `${MARKERS}
addEventListener("message", () => postMessage({ type: "reply", requestId: 2, ok: true, result: [] }));`
    await rejects(
      checkWorkerBundle(
        await complete('ignores', { 'assets/index-bbbb.js': echoes }),
        { probeTimeoutMs: 300 },
      ),
      /never answered/,
    )
  })

  test('rejects an empty directory', async () => {
    await rejects(
      checkWorkerBundle(await dist('empty', {})),
      /has no index\.html/,
    )
  })

  test('rejects a path that is not a directory', async () => {
    await rejects(
      checkWorkerBundle(join(root, 'missing')),
      /is not a directory/,
    )
  })

  test('rejects a page that loads no script', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('no-script', {
          'index.html': '<!doctype html><html></html>',
        }),
      ),
      /does not load any script/,
    )
  })

  test('rejects a page whose script is outside dist or missing', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('outside', {
          'index.html': page('https://cdn.example.com/index.js'),
        }),
      ),
      /from outside dist/,
    )
    await rejects(
      checkWorkerBundle(
        await complete('no-entry', {
          'index.html': page('/assets/index-zzzzz.js'),
        }),
      ),
      /index-zzzzz\.js is not in dist/,
    )
  })

  test('rejects an entry chunk that constructs no Worker', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('no-worker', {
          'assets/index-aaaa.js': `const w="index-bbbb.js";${MARKERS}`,
        }),
      ),
      /does not construct a Worker/,
    )
  })

  test('rejects an entry chunk that does not reference the worker chunk', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('other-chunk', {
          'assets/index-aaaa.js': entryChunk('index-ccccc.js'),
        }),
      ),
      /does not reference the worker chunk index-bbbb\.js/,
    )
  })

  test('rejects a dist with no worker chunk of its own', async () => {
    // 只有入口 chunk 带标记：Worker 的代码没有被打进单独的 chunk
    await rejects(
      checkWorkerBundle(
        await complete('no-chunk', { 'assets/index-bbbb.js': 'export{};' }),
      ),
      /no JavaScript file other than the entry chunk contains both/,
    )
  })

  test('a chunk with only one of the two markers is not taken for the worker chunk', async () => {
    // 真实的产物里可能有只带一部分代码的公共 chunk（例如只有错误码表）：两个标记要同时有才算
    const result = await checkWorkerBundle(
      await complete('one-marker', {
        'assets/index-ccccc.js':
          'export const codes=["ERR_RANGE_NOT_SUPPORTED"];',
      }),
      { probeTimeoutMs: 3000 },
    )
    assert.equal(result.workerChunk, 'assets/index-bbbb.js')
  })

  test('rejects a dist with more than one candidate', async () => {
    await rejects(
      checkWorkerBundle(
        await complete('two-chunks', { 'assets/index-ccccc.js': LIVE_CHUNK }),
      ),
      /more than one JavaScript file looks like the worker chunk/,
    )
  })

  test('cleans up the directory it stages the chunks in', async () => {
    // 加载 chunk 之前脚本把 JS 文件写进系统临时目录里的一个新目录；成功、失败两种收场都要删掉它
    const staged = async () =>
      (await readdir(tmpdir())).filter((name) =>
        name.startsWith('large-file-download-in-web-bundle-'),
      ).length
    const before = await staged()
    await checkWorkerBundle(await complete('staged-ok'), {
      probeTimeoutMs: 3000,
    })
    await rejects(
      checkWorkerBundle(
        await complete('staged-dead', { 'assets/index-bbbb.js': DEAD_CHUNK }),
        { probeTimeoutMs: 300 },
      ),
      /never answered/,
    )
    assert.equal(await staged(), before)
  })

  test('main() prints the worker chunk relative to the working directory and exits 0', async () => {
    // 与 `npm run check:bundler` 里的调用一致：在 examples/vite 下执行，参数是 dist
    await complete(join('vite', 'dist'))
    const cwd = process.cwd()
    process.chdir(join(root, 'vite'))
    try {
      const { code, lines } = await runMain('log', () => main(['dist']))
      assert.equal(code, 0)
      assert.deepEqual(lines, [
        'worker chunk: dist/assets/index-bbbb.js',
        'entry chunk dist/assets/index-aaaa.js constructs it; loaded in a worker thread, the chunk bootstraps and answers a command',
      ])
    } finally {
      process.chdir(cwd)
    }
  })

  test('main() prints absolute paths when dist lies outside the working directory', async () => {
    await complete(join('vite', 'dist'))
    const { code, lines } = await runMain('log', () =>
      main([join(root, 'vite', 'dist')]),
    )
    assert.equal(code, 0)
    assert.deepEqual(lines, [
      `worker chunk: ${join(root, 'vite', 'dist', 'assets', 'index-bbbb.js')}`,
      `entry chunk ${join(root, 'vite', 'dist', 'assets', 'index-aaaa.js')} constructs it; loaded in a worker thread, the chunk bootstraps and answers a command`,
    ])
  })

  test('main() explains itself on wrong arguments and exits 2', async () => {
    const usage = 'usage: node scripts/check-worker-bundle.mjs <dist directory>'
    assert.deepEqual(await runMain('error', () => main([])), {
      code: 2,
      lines: [usage],
    })
    assert.deepEqual(await runMain('error', () => main(['a', 'b'])), {
      code: 2,
      lines: [usage],
    })
  })

  test('main() reports a failed check on stderr and exits 1', async () => {
    const { code, lines } = await runMain('error', () =>
      main([join(root, 'empty')]),
    )
    assert.equal(code, 1)
    assert.equal(lines.length, 1)
    assert.match(lines[0] ?? '', /^check-worker-bundle: .*has no index\.html/)
  })
})
