import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

import { ignore as ignoreFromErrors } from '../src/errors.js'
import { ignore as ignoreFromChunk } from '../src/worker/chunk.js'

/**
 * 架构 2.1 的依赖方向（TC-210 ①）。
 *
 * 按语法树找 `import` 与标识符：注释、字符串、正则字面量里的字样不算。这一条此前靠命令行 grep
 * 逐个文件核对，T10 给 `manager.js` 加上对 `worker/chunk.js` 的 import 之后没有再整体核对，
 * 直到审查才发现。改成测试之后，违反方向的那次提交本身就会让 `npm run check` 失败。
 *
 * 用 `typescript`（类型检查已经在用的开发依赖）解析源码，没有为此另引解析器。
 */
const SRC = fileURLToPath(new URL('../src/', import.meta.url))

/**
 * Worker 侧的三层，自上而下（架构 2.1 的依赖图）。两侧共用的模块在最下面，谁都可以依赖。
 * 同一层之间没有规定：`merge.js` 取 `ranges.js` 的 `contiguousPrefix`、两个直接写入端取 `direct.js` 的账本
 * 都是架构 2.1、2.2 写明的。
 */
const WORKER_LAYERS = [
  ['worker/index.js'],
  ['worker/core.js', 'worker/storage.js'],
  [
    'worker/chunk.js',
    'worker/merge.js',
    'worker/ranges.js',
    'worker/direct.js',
    'worker/direct-chunked.js',
    'worker/direct-single.js',
  ],
]

/** 库里只允许这一个模块引用 `self` 与 `window`（架构 2.1、2.4） */
const WORKER_ENTRY = 'worker/index.js'

/** 不碰 IndexedDB 与锁的模块（架构 2.1）：记录经注入的 `store` 写 */
const PURE_WORKER_MODULES = [
  'worker/chunk.js',
  'worker/merge.js',
  'worker/ranges.js',
  'worker/direct.js',
  'worker/direct-chunked.js',
  'worker/direct-single.js',
]

/**
 * 出现即算「碰了 IndexedDB 或锁」的标识符。
 *
 * @param {string} name
 * @returns {boolean}
 */
const isStorageOrLock = (name) =>
  name === 'indexedDB' ||
  name.startsWith('IDB') ||
  name === 'navigator' ||
  name === 'locks' ||
  name === 'LockManager'

/**
 * 一个源文件的语法树里跟依赖方向有关的东西。
 *
 * @typedef {object} Module
 * @property {string} file 绝对路径
 * @property {string} rel 相对 `src/` 的路径，目录分隔符是 `/`
 * @property {string[]} specifiers 全部 `import`、`export … from` 与字面量参数的 `import()` 的模块说明符
 * @property {Set<string>} identifiers 代码里出现过的标识符
 * @property {Set<string>} functions `function` 声明的名字
 */

/**
 * @param {string} dir
 * @returns {string[]} `dir` 下全部 `.js` 文件，按路径升序
 */
function jsFiles(dir) {
  /** @type {string[]} */
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...jsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full)
  }
  return files.sort()
}

/**
 * @param {string} file
 * @returns {string} 相对 `src/` 的路径，目录分隔符是 `/`
 */
const relOf = (file) => path.relative(SRC, file).split(path.sep).join('/')

/**
 * 解析一个源文件。
 *
 * @param {string} file
 * @returns {Module}
 */
function parse(file) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  )
  /** @type {string[]} */
  const specifiers = []
  /** @type {Set<string>} */
  const identifiers = new Set()
  /** @type {Set<string>} */
  const functions = new Set()

  /**
   * @param {ts.Node} node
   * @returns {void}
   */
  const visit = (node) => {
    if (ts.isIdentifier(node)) identifiers.add(node.text)
    if (ts.isFunctionDeclaration(node) && node.name) {
      functions.add(node.name.text)
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text)
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const argument = node.arguments[0]
      if (argument !== undefined && ts.isStringLiteral(argument)) {
        specifiers.push(argument.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { file, rel: relOf(file), specifiers, identifiers, functions }
}

describe('dependency direction (architecture 2.1)', () => {
  const modules = jsFiles(SRC).map(parse)
  const byName = new Map(modules.map((module) => [module.rel, module]))

  /**
   * `from` 的一条 import 落在哪个文件上（相对 `src/`）；落在 `src/` 之外时是 `null`。
   *
   * @param {Module} from
   * @param {string} specifier
   * @returns {string | null}
   */
  const targetOf = (from, specifier) => {
    const target = relOf(path.resolve(path.dirname(from.file), specifier))
    return target.startsWith('../') ? null : target
  }

  it('imports only by relative path, and only files that exist', () => {
    for (const module of modules) {
      for (const specifier of module.specifiers) {
        const where = `${module.rel} imports "${specifier}"`
        assert.match(specifier, /^\.{1,2}\//, `${where}: not a relative path`)
        assert.ok(
          targetOf(module, specifier) !== null,
          `${where}: outside src/`,
        )
        assert.ok(
          existsSync(path.resolve(path.dirname(module.file), specifier)),
          `${where}: the file does not exist`,
        )
      }
    }
    // 库确实是由多个模块组成的，上面两条断言不是空转
    assert.ok(modules.length >= 10)
    assert.ok(modules.flatMap((module) => module.specifiers).length >= 15)
  })

  it('keeps the main thread out of src/worker', () => {
    const mainThread = modules.filter(
      (module) => !module.rel.startsWith('worker/'),
    )
    // 主线程一侧确实有模块依赖别的模块
    assert.ok(mainThread.some((module) => module.specifiers.length > 0))
    for (const module of mainThread) {
      for (const specifier of module.specifiers) {
        const target = targetOf(module, specifier)
        assert.ok(
          target === null || !target.startsWith('worker/'),
          `${module.rel} imports ${String(target)}: the main thread reaches into src/worker`,
        )
      }
    }
  })

  it('never imports upward on the worker side', () => {
    // 表里就是 `src/worker/` 的全部文件：新增文件时先决定它在哪一层
    const onWorker = modules
      .map((module) => module.rel)
      .filter((rel) => rel.startsWith('worker/'))
    assert.deepEqual(onWorker, WORKER_LAYERS.flat().sort())

    /** @param {string} rel */
    const levelOf = (rel) =>
      WORKER_LAYERS.findIndex((layer) => layer.includes(rel))
    for (const module of modules) {
      const level = levelOf(module.rel)
      if (level < 0) continue
      for (const specifier of module.specifiers) {
        const target = targetOf(module, specifier)
        if (target === null || !target.startsWith('worker/')) continue
        assert.ok(
          levelOf(target) >= level,
          `${module.rel} imports ${target}: a worker module imports upward`,
        )
      }
    }
  })

  it('lets only the worker entry touch self and window', () => {
    for (const module of modules) {
      for (const name of ['self', 'window']) {
        if (module.rel === WORKER_ENTRY) continue
        assert.ok(
          !module.identifiers.has(name),
          `${module.rel} references ${name}; that belongs to ${WORKER_ENTRY} alone`,
        )
      }
    }
    assert.ok(byName.get(WORKER_ENTRY)?.identifiers.has('self'))
  })

  // TC-039
  it('keeps IndexedDB and locks out of the pure worker modules', () => {
    // 表里就是全部纯模块：新增一个这样的文件时先把它加进来
    for (const rel of PURE_WORKER_MODULES) {
      const module = byName.get(rel)
      assert.ok(module, `${rel} is missing`)
      assert.ok(
        WORKER_LAYERS.at(-1)?.includes(rel),
        `${rel} sits in the bottom layer`,
      )
      for (const name of module.identifiers) {
        assert.ok(
          !isStorageOrLock(name),
          `${rel} references ${name}: it must not touch IndexedDB or locks`,
        )
      }
    }
  })

  it('defines ignore() once, in errors.js, and re-exports it from chunk.js', () => {
    const definers = modules.filter((module) => module.functions.has('ignore'))
    assert.deepEqual(
      definers.map((module) => module.rel),
      ['errors.js'],
    )
    // chunk.js 导出的是同一个函数：Worker 侧的调用点不必知道它定义在哪里
    assert.equal(ignoreFromChunk, ignoreFromErrors)
    assert.ok(
      byName.get('worker/chunk.js')?.specifiers.includes('../errors.js'),
    )
  })
})
