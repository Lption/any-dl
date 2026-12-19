/**
 * 演示文件的确定性内容（方案 3.11）：`server.mjs` 按 Range 取内容、示例页显示的 sha-256 都出自这里。
 *
 * 文件内容不占磁盘，按需从「文件名 + 块号」派生。每个文件被分成 64 KiB 的块，第 i 块的种子是
 * sha-256(`${name}\n${i}`)，用 sfc32 伪随机数发生器展开成 64 KiB；字节一律按小端逐个写入，不依赖平台的
 * 字节序。所以任意偏移上的内容都能单独生成，Range 请求不必从头算起；同一个文件名在任何机器、任何时候
 * 算出的内容都一样，五个文件的 sha-256 可以作为常量写死在下面。
 *
 * 常量不靠启动时现算（架构第 3 节第 12 条：4 GiB 多的内容要让首次打开页面等十几秒）。本文件作为命令行
 * 运行时才现算：
 *
 * - `node examples/vanilla/demo-content.mjs --print-hashes`：打印五个文件的现算 sha-256；
 * - `node examples/vanilla/demo-content.mjs --check`：拿现算结果与常量比对，不一致时退出码为 1。
 *
 * 两个命令后面都可以列出文件名，只处理这几个文件（测试用它只算 10 MiB 的那个）。
 *
 * 改动派生规则（块大小、种子、伪随机数发生器）之后必须重新生成常量，否则 `/api/files` 报告的 sha-256
 * 是错的。
 */

import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const MiB = 1024 * 1024

/** 一块的大小：种子的粒度 */
export const BLOCK_SIZE = 64 * 1024
/** 流式输出与计算 sha-256 时的粒度：16 块 */
export const PIECE_SIZE = 16 * BLOCK_SIZE

/**
 * 五个演示文件，按示例页显示的顺序。`size` 的单位是字节，`sha256` 是小写的十六进制摘要。
 */
export const DEMO_FILES = Object.freeze(
  [
    {
      name: 'demo-10MiB.bin',
      size: 10 * MiB,
      sha256:
        '2e007fcd2b7aa20cea7e5275c3e2acc3d177ad847a7d6bcdf4313892a16c33fd',
    },
    {
      name: 'demo-200MiB.bin',
      size: 200 * MiB,
      sha256:
        '82b19ea1dde06a2ec82dc22c2dee608d29ed468aa7a4f50b3a9e3de7dc63af43',
    },
    {
      name: 'demo-1200MiB.bin',
      size: 1200 * MiB,
      sha256:
        '805cc38673e5b7f3454b724cca41cd0fd0c14f2b1e6b9a56a548feca388e9c88',
    },
    {
      name: 'demo-3072MiB.bin',
      size: 3072 * MiB,
      sha256:
        '9ad8fbcc4ca3c098c422dccd0e651b0e33f43d5faa811a2b1aed1f2e2cc0504b',
    },
    {
      name: 'demo-0MiB.bin',
      size: 0,
      sha256:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
  ].map((file) => Object.freeze(file)),
)

/**
 * @typedef {typeof DEMO_FILES[number]} DemoFile
 */

/**
 * 按名字找演示文件。
 *
 * @param {unknown} name
 * @returns {DemoFile | undefined}
 */
export function demoFileNamed(name) {
  return DEMO_FILES.find((file) => file.name === name)
}

/**
 * sfc32（Small Fast Counter，Chris Doty-Humphrey，公共领域）：四个 32 位状态字，每次输出一个 32 位数。
 *
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 * @returns {() => number}
 */
function sfc32(a, b, c, d) {
  return () => {
    a >>>= 0
    b >>>= 0
    c >>>= 0
    d >>>= 0
    let t = (a + b) | 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) | 0
    c = (c << 21) | (c >>> 11)
    d = (d + 1) | 0
    t = (t + d) | 0
    c = (c + t) | 0
    return (t + c) >>> 0
  }
}

/**
 * 第 `index` 块的伪随机数发生器：种子是 sha-256(`${name}\n${index}`) 的前 16 字节，按小端读成四个 32 位字。
 *
 * @param {string} name
 * @param {number} index
 * @returns {() => number}
 */
function blockRandom(name, index) {
  const seed = createHash('sha256')
    .update(name)
    .update('\n')
    .update(String(index))
    .digest()
  const next = sfc32(
    seed.readUInt32LE(0),
    seed.readUInt32LE(4),
    seed.readUInt32LE(8),
    seed.readUInt32LE(12),
  )
  for (let i = 0; i < 12; i++) next()
  return next
}

/**
 * 把第 `index` 块的开头 `length` 个字节写进 `target` 的 `offset` 处。
 *
 * @param {string} name
 * @param {number} index
 * @param {Buffer} target
 * @param {number} offset
 * @param {number} length
 */
function fillBlock(name, index, target, offset, length) {
  const next = blockRandom(name, index)
  let at = offset
  let remaining = length
  for (; remaining >= 4; remaining -= 4, at += 4) {
    const word = next()
    target[at] = word & 0xff
    target[at + 1] = (word >>> 8) & 0xff
    target[at + 2] = (word >>> 16) & 0xff
    target[at + 3] = word >>> 24
  }
  const tail = next()
  for (let i = 0; i < remaining; i++) {
    target[at + i] = (tail >>> (8 * i)) & 0xff
  }
}

/** 只在同步代码里用：整块先生成到这里，再拷贝需要的那一段 */
const scratch = Buffer.allocUnsafe(BLOCK_SIZE)

/**
 * 把文件 `name` 在 `[start, end)` 上的内容写进 `target` 的 `offset` 处。
 * 整块落在范围内时直接写进 `target`；只用到一块的一部分时（范围的开头与结尾）先生成整块再拷贝。
 *
 * @param {string} name
 * @param {number} start
 * @param {number} end
 * @param {Buffer} target
 * @param {number} offset
 */
function fillRange(name, start, end, target, offset) {
  for (let at = start; at < end;) {
    const blockStart = Math.floor(at / BLOCK_SIZE) * BLOCK_SIZE
    const blockEnd = blockStart + BLOCK_SIZE
    const stop = Math.min(end, blockEnd)
    const index = blockStart / BLOCK_SIZE
    if (at === blockStart && stop === blockEnd) {
      fillBlock(name, index, target, offset + at - start, BLOCK_SIZE)
    } else {
      fillBlock(name, index, scratch, 0, BLOCK_SIZE)
      scratch.copy(
        target,
        offset + at - start,
        at - blockStart,
        stop - blockStart,
      )
    }
    at = stop
  }
}

/**
 * 核对偏移：整数、落在文件范围内、`start` 不大于 `end`。不合法时抛 `RangeError`（调用方的编程错误）。
 *
 * @param {DemoFile} file
 * @param {number} start
 * @param {number} end
 */
function assertRange(file, start, end) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > file.size
  ) {
    throw new RangeError(
      `Invalid byte range ${start}-${end} for ${file.name} (${file.size} bytes)`,
    )
  }
}

/**
 * 文件 `name` 在 `[start, end)` 上的内容，一次生成。适合 Range 请求响应体与测试。
 * 偏移不合法时抛 `RangeError`；没有这个文件时抛 `TypeError`。
 *
 * @param {string} name
 * @param {number} start
 * @param {number} end
 * @returns {Buffer}
 */
export function contentSlice(name, start, end) {
  const file = demoFileNamed(name)
  if (!file) throw new TypeError(`Unknown demo file: ${name}`)
  assertRange(file, start, end)
  const slice = Buffer.allocUnsafe(end - start)
  fillRange(file.name, start, end, slice, 0)
  return slice
}

/**
 * 文件 `name` 在 `[start, end)` 上的内容，按至多 `PIECE_SIZE`（1 MiB）一片依次产出。
 * 服务器一边生成一边写出，3 GiB 的文件也不必整个放在内存里。
 *
 * @param {string} name
 * @param {number} start
 * @param {number} end
 * @returns {Generator<Buffer>}
 */
export function* contentPieces(name, start, end) {
  const file = demoFileNamed(name)
  if (!file) throw new TypeError(`Unknown demo file: ${name}`)
  assertRange(file, start, end)
  for (let at = start; at < end; at += PIECE_SIZE) {
    const stop = Math.min(end, at + PIECE_SIZE)
    const piece = Buffer.allocUnsafe(stop - at)
    fillRange(file.name, at, stop, piece, 0)
    yield piece
  }
}

/**
 * 现算文件 `name` 的 sha-256，小写十六进制。
 *
 * @param {string} name
 * @returns {string}
 */
export function sha256Of(name) {
  const file = demoFileNamed(name)
  if (!file) throw new TypeError(`Unknown demo file: ${name}`)
  const hash = createHash('sha256')
  for (const piece of contentPieces(file.name, 0, file.size)) {
    hash.update(piece)
  }
  return hash.digest('hex')
}

/**
 * 命令行入口：`--print-hashes` 打印现算的 sha-256（`名称`、`大小`、`sha-256` 三列，制表符分隔），
 * `--check` 拿现算结果与常量比对。两种模式后面都可以列出文件名，只处理这几个文件；缺省是全部五个，
 * 共 4.4 GiB，要算十几秒。
 *
 * @param {string[]} args
 * @returns {number} 退出码：参数不对时为 2，`--check` 发现不一致时为 1
 */
function main(args) {
  const [mode = '', ...names] = args
  if (mode !== '--print-hashes' && mode !== '--check') {
    console.error(
      'usage: node examples/vanilla/demo-content.mjs (--print-hashes | --check) [file ...]',
    )
    return 2
  }
  for (const name of names) {
    if (!demoFileNamed(name)) {
      console.error(`Unknown demo file: ${name}`)
      return 2
    }
  }
  const files = DEMO_FILES.filter(
    (file) => names.length === 0 || names.includes(file.name),
  )
  let mismatches = 0
  for (const file of files) {
    const actual = sha256Of(file.name)
    if (mode === '--print-hashes') {
      console.log(`${file.name}\t${file.size}\t${actual}`)
      continue
    }
    const ok = actual === file.sha256
    if (!ok) mismatches += 1
    console.log(
      `${ok ? 'ok      ' : 'MISMATCH'}\t${file.name}\t${actual}${ok ? '' : ` (constant: ${file.sha256})`}`,
    )
  }
  return mismatches === 0 ? 0 : 1
}

/** 只有作为主模块运行时才执行命令行逻辑；被 `server.mjs` 或测试导入时什么都不做 */
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  process.exitCode = main(process.argv.slice(2))
}
