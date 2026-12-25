import { DownloadError } from './errors.js'

/** @typedef {import('./types.js').RunOptions} RunOptions */
/** @typedef {import('./types.js').RunOptionDefaults} RunOptionDefaults */

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const SECOND = 1000
const MINUTE = 60 * SECOND

/**
 * 默认参数。前 8 个是运行参数（`RunOptions`），`requestTimeoutMs` 是 manager 选项。
 */
export const DEFAULTS = Object.freeze({
  chunkSize: 50 * MiB,
  parallel: 5,
  maxRetries: 3,
  retryDelayMs: 1 * SECOND,
  idleTimeoutMs: 30 * SECOND,
  mergeThresholdBytes: 1 * GiB,
  commitIntervalBytes: 1 * GiB,
  maxStallMs: 5 * MINUTE,
  requestTimeoutMs: 30 * SECOND,
})

/**
 * 不随使用方配置变化的固定常量。
 */
export const CONSTANTS = Object.freeze({
  /** 看门狗的检查间隔 */
  WATCHDOG_INTERVAL_MS: 1000,
  /** 区间内重试与批间退避的单次等待上限 */
  RETRY_BACKOFF_CAP_MS: 30 * SECOND,
  /** 一次运行内进度最多归零几次，超过结束为 `ERR_FILE_CHANGED` */
  MAX_RESETS: 2,
  /** IndexedDB 的库名，也是产物断言脚本查找的标识 */
  DB_NAME: 'any-dl',
  DB_VERSION: 1,
  /** Web Locks 的名字前缀，后面接任务 id */
  LOCK_PREFIX: 'any-dl:',
  /** 拼接时每次从分块文件读出多少字节写进目标文件：内存里一次只有这一个片段 */
  ASSEMBLY_READ_BYTES: 8 * MiB,
  /** 分块目录名里文件名那一段的字节上限（整个名字不超过 63 字节，给后缀与随机段留位置） */
  PARTS_PREFIX_MAX_BYTES: 48,
  /** 分块目录名的后缀；分块目录残留时使用方凭它辨认 */
  PARTS_DIR_SUFFIX: '.parts',
  /** 分块文件名的前缀，后面接窗口序号 */
  PART_FILE_PREFIX: 'part-',
})

/** 8 个运行参数的键，顺序即解析结果的键顺序 */
const RUN_OPTION_KEYS = /** @type {(keyof RunOptions)[]} */ ([
  'chunkSize',
  'parallel',
  'maxRetries',
  'retryDelayMs',
  'idleTimeoutMs',
  'mergeThresholdBytes',
  'commitIntervalBytes',
  'maxStallMs',
])

/**
 * 各运行参数的取值规则：`positive` 是正整数，`non-negative` 是非负整数。
 * `maxRetries` 与 `retryDelayMs` 允许为 0：前者表示区间内不重试，后者表示重试前不等待。
 * `commitIntervalBytes` 只有单文件直写用到（未提交的字节达到多少就在批末提交）；其余写入方式下给了也只是校验。
 */
const RULES =
  /** @type {Record<keyof RunOptions, 'positive' | 'non-negative'>} */ ({
    chunkSize: 'positive',
    parallel: 'positive',
    maxRetries: 'non-negative',
    retryDelayMs: 'non-negative',
    idleTimeoutMs: 'positive',
    mergeThresholdBytes: 'positive',
    commitIntervalBytes: 'positive',
    maxStallMs: 'positive',
  })

/**
 * 把非法值写成适合放进错误文案的样子：字符串带引号，`NaN`、`Infinity` 如实显示。
 *
 * @param {unknown} value
 * @returns {string}
 */
function show(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

/**
 * 合并一次运行的 8 个运行参数并校验，合并顺序是「任务传入 > `defaults` > `DEFAULTS`」。
 * `null` 与 `undefined` 都算没传。两个入参带其他字段也无妨，只读取这 8 个键。
 *
 * 结果里分不出「使用方给的」和「默认的」。所以续传一致性比较不能用它填过默认值的 `chunkSize`，
 * 只能用使用方传入的原始值（见架构 2.3「`chunkSize` 的解析位置」）。
 *
 * @param {RunOptionDefaults} [input] 任务里传入的值
 * @param {RunOptionDefaults} [defaults] manager 的默认值
 * @returns {RunOptions}
 * @throws {DownloadError} 有非法值时抛 `ERR_INVALID_TASK`
 */
export function resolveRunOptions(input, defaults) {
  /** @type {Partial<RunOptions>} */
  const merged = {}
  for (const key of RUN_OPTION_KEYS) {
    const fromTask = input?.[key]
    const fromDefaults = defaults?.[key]
    const value =
      fromTask != null
        ? fromTask
        : fromDefaults != null
          ? fromDefaults
          : DEFAULTS[key]
    const rule = RULES[key]
    if (
      !Number.isSafeInteger(value) ||
      (rule === 'positive' ? value <= 0 : value < 0)
    ) {
      throw new DownloadError(
        'ERR_INVALID_TASK',
        `${key} must be ${rule === 'positive' ? 'a positive' : 'a non-negative'} integer, got ${show(value)}`,
      )
    }
    merged[key] = value
  }
  return /** @type {RunOptions} */ (merged)
}
