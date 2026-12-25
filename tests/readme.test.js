import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { DEFAULTS } from '../src/defaults.js'
import { ERROR_CODES } from '../src/errors.js'
import { TERMINAL_EVENTS, WORKER_EVENTS } from '../src/protocol.js'

/**
 * README 是对外的主要文档。这里守住它与实现之间最容易走样的几处：错误码表、事件名、默认值，
 * 以及写入方式、升级须知里使用方必须知道的那几句（0.2.0 起）。
 * 断言都按表格的行首、标题行来找（文件受 `npm run format:check` 约束，形状是定的）。
 */
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
const changelog = readFileSync(
  new URL('../CHANGELOG.md', import.meta.url),
  'utf8',
)

/**
 * 包的旧名字。这里拼出来而不写全：仓库里写全旧名字的地方只应有两处——README 升级须知的改名那一条、
 * CHANGELOG 的 0.1.0 条目；测试文件自己不该是命中之一。
 */
const OLD_NAME = ['large', 'file', 'download', 'in', 'web'].join('-')

/** 升级须知第 ⑤ 条的起头：它要单独成行，旧包名只允许出现在这一行里 */
const RENAME_ITEM = '包名改成 `any-dl`'

/**
 * README 里一节的内容：从 `heading` 这一行标题到下一个二级标题
 *
 * @param {string} heading
 * @returns {string}
 */
const section = (heading) => {
  const start = readme.indexOf(`${heading}\n`)
  assert.ok(start >= 0, `README has no section ${heading}`)
  const end = readme.indexOf('\n## ', start + heading.length)
  return readme.slice(start, end < 0 ? undefined : end)
}

/**
 * `text` 里从 `start` 到 `end` 之前的内容
 *
 * @param {string} text
 * @param {string} start
 * @param {string} end
 * @returns {string}
 */
const between = (text, start, end) => {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from + 1)
  assert.ok(from >= 0 && to > from, `no ${start} … ${end}`)
  return text.slice(from, to)
}

/**
 * 表格里以 `| `name`` 起头的那一整行
 *
 * @param {string} table
 * @param {string} name
 * @returns {string}
 */
const row = (table, name) => {
  const found = new RegExp(`^\\| \`${name}\`[^\\n]*$`, 'm').exec(table)
  assert.ok(found, `no row for ${name}`)
  return found[0]
}

/**
 * 按句号与换行切开。带限定的说法要求每一句自带限定语，不许靠上一句补。
 *
 * @param {string} text
 * @returns {string[]}
 */
const sentences = (text) => text.split(/[。\n]/)

/**
 * `needle` 在 `text` 里出现几次（不重叠）
 *
 * @param {string} text
 * @param {string} needle
 * @returns {number}
 */
const occurrences = (text, needle) => text.split(needle).length - 1

describe('README.md', () => {
  it('documents exactly the error codes the library defines, each once', () => {
    const documented = [
      ...section('## 错误码').matchAll(/^\| `(ERR_[A-Z_]+)`\s*\|/gm),
    ].map((match) => match[1])
    assert.deepEqual(documented.sort(), Object.keys(ERROR_CODES).sort())
  })

  it('lists all seven events, and only those', () => {
    const listed = [
      ...section('## 事件').matchAll(/^\| `([a-z]+)`\s*\|/gm),
    ].map((match) => match[1])
    assert.deepEqual(
      listed.sort(),
      ['started', 'workererror', ...WORKER_EVENTS].sort(),
    )
    for (const event of TERMINAL_EVENTS) {
      assert.ok(listed.includes(event), `${event} is a terminal event`)
    }
  })

  it('states the default of every run option exactly as the code has it', () => {
    const table = section('### 运行参数与默认值')
    for (const [name, value] of Object.entries(DEFAULTS)) {
      const found = new RegExp(
        `^\\| \`${name}\`\\s*\\| \`(-?\\d+)\``,
        'm',
      ).exec(table)
      assert.ok(found, `no row for ${name}`)
      assert.equal(found[1], String(value), name)
    }
  })

  it('shows both ways of providing the worker through a bundler', () => {
    assert.ok(readme.includes("from 'any-dl/worker?worker'"))
    assert.ok(readme.includes("import 'any-dl/worker'\n"))
  })

  it('is named any-dl throughout: the title, the install address, the import styles', () => {
    // 改名提交：标题、安装命令、`git clone` 与 `cd`、正文与示例里的包名与子路径都换成了新名字。
    // 旧包名只允许出现在升级须知的改名那一条里，由下一条用例守（文档那一步起）
    assert.equal(/^# (.*)$/m.exec(readme)?.[1], 'any-dl')
    assert.ok(
      readme.includes('npm install git+https://github.com/Lption/any-dl.git'),
    )
    assert.ok(
      readme.includes('npm install git+ssh://git@github.com:Lption/any-dl.git'),
    )
    assert.ok(readme.includes('git clone https://github.com/Lption/any-dl.git'))
    assert.ok(readme.includes('\ncd any-dl\n'))
    assert.ok(readme.includes("from 'any-dl'\n"))
    // 「工作方式」里的库名跟着包名改
    assert.ok(readme.includes('库名 `any-dl`'))
  })

  it('mentions the old package name only in the rename item of the upgrade notes', () => {
    // 使用方要靠那一条才知道该手动清理的旧库叫什么（旧包名一次、旧库名一次）；别处不许再出现旧名字
    const lines = readme
      .split('\n')
      .filter((line) => line.includes(RENAME_ITEM))
    assert.equal(
      lines.length,
      1,
      'the rename item must sit on a line of its own',
    )
    // 单独成行：序号之后就是「包名改成 `any-dl`」
    assert.match(lines[0], /^\d+\. 包名改成 `any-dl`/)
    const item = lines[0].slice(lines[0].indexOf(RENAME_ITEM))
    assert.equal(occurrences(item, OLD_NAME), 2)
    assert.equal(occurrences(readme, OLD_NAME) - occurrences(item, OLD_NAME), 0)
  })

  it('has five upgrade notes; the last one is the rename and the old database', () => {
    const notes = section('## 升级须知')
    const items = [...notes.matchAll(/^\d+\. (.+)$/gm)].map((match) => match[1])
    assert.equal(items.length, 5)
    assert.ok(items.every((item) => item.length > 0))
    // 选回原来的做法
    assert.ok(notes.includes("`writeMode: 'buffered'`"))
    // ① 目录模式下 start() 多一类失败
    assert.ok(
      items[0].includes('分块目录') &&
        items[0].includes('`ERR_INVALID_TASK`') &&
        items[0].includes('`ERR_PERMISSION_DENIED`'),
    )
    // ② 取消时的权限顺序与 partsRemoved
    assert.ok(
      items[1].includes('先对目录句柄确认权限') &&
        items[1].includes('`partsRemoved`') &&
        items[1].includes('`fileRemoved`'),
    )
    // ③ 「正在写入磁盘」变长
    assert.ok(items[2].includes('正在写入磁盘'))
    // ④ 刷新后重新确认目录权限（不说「可能」）
    assert.ok(items[3].includes('重新确认目录权限'))
    assert.equal(
      items.slice(0, 4).some((item) => item.includes('可能')),
      false,
    )
    // ⑤ 改名与旧库清理
    assert.ok(items[4].startsWith(RENAME_ITEM))
    assert.ok(items[4].includes('旧库名下的任务记录不再被读取'))
    assert.ok(items[4].includes('`ERR_TASK_NOT_FOUND`'))
    assert.ok(items[4].includes('需要手动删除'))
  })

  it('describes the three ways of writing and what a reload costs in each', () => {
    const how = section('## 工作方式')
    // 三小节的标题依次是「缓冲写盘（…）」「分块直写（…）」「单文件直写（…）」，之后是收尾时留下的记录
    const titles = [...how.matchAll(/^### (.+)$/gm)].map((match) => match[1])
    assert.deepEqual(
      titles.map((title) =>
        title.includes('（') ? title.slice(0, title.indexOf('（')) : title,
      ),
      ['缓冲写盘', '分块直写', '单文件直写', '收尾时可能留下的记录'],
    )
    // 两种直接写盘都以 loaded − savedSize 为刷新会丢的量
    assert.equal(occurrences(how, '`loaded − savedSize`'), 2)
    assert.ok(readme.includes('`mergeThresholdBytes` 只对缓冲写盘起作用'))
    assert.ok(readme.includes('`commitIntervalBytes` 只对单文件直写起作用'))
    // 重开的耗时：量的是什么、是上界
    assert.ok(how.includes('含那一片的下载时间，所以是重开耗时的上界'))
    // 落盘机制由库自动选
    assert.ok(
      how.includes('拿得到目录句柄') && how.includes('`task.directLayout`'),
    )
  })

  it('explains the records a finished chunked download can leave behind', () => {
    const leftover = section('### 收尾时可能留下的记录')
    // 范围齐了但拼接没做成：留在 listTasks() 里，继续只是重新拼接
    assert.ok(
      leftover.includes('`assembled` 为假') && leftover.includes('重新拼接'),
    )
    // 文件已完整而分块目录没删干净：取消的规则不变，清理推荐 resume()
    assert.ok(leftover.includes('`assembled` 为真'))
    assert.ok(leftover.includes('不传 `removeFile` 就连已经下完的文件一起删'))
    assert.ok(leftover.includes('`removeFile: false`'))
    assert.ok(leftover.includes('`resume()`'))
  })

  it('documents writeMode, directLayout, savedSize and assembled in the API tables', () => {
    const options = between(
      readme,
      '### `createDownloadManager(options)`',
      '### 方法',
    )
    assert.ok(row(options, 'writeMode').includes("`'direct'`"))
    const task = between(readme, '### 任务参数', '### 运行参数与默认值')
    assert.ok(row(task, 'writeMode').includes("`'buffered'`"))
    // 运行参数是八个
    assert.ok(row(task, 'chunkSize').includes('等八个'))
    const info = between(readme, '### `TaskInfo`', '## 事件')
    for (const name of [
      'writeMode',
      'directLayout',
      'savedSize',
      'assembled',
    ]) {
      row(info, name)
    }
    assert.ok(row(info, 'directLayout').includes('`null`'))
    // 三个既有字段按写入方式分别说明
    for (const name of ['mergedSize', 'bufferedSize', 'updatedAt']) {
      const text = row(info, name)
      assert.ok(text.includes('缓冲写盘'), name)
      assert.ok(
        text.includes('分块直写') || text.includes('直接写盘'),
        `${name}: nothing about direct writing`,
      )
    }
    assert.ok(row(info, 'loaded').includes('`loaded − savedSize`'))
    // 事件与错误码跟着写入方式变化的几处
    const events = section('## 事件')
    assert.ok(
      row(events, 'cancelled').includes('{ id, fileRemoved, partsRemoved? }'),
    )
    assert.ok(row(events, 'progress').includes('提交'))
    const errors = section('## 错误码')
    assert.ok(
      row(errors, 'ERR_INCOMPLETE').includes('直接写盘的任务不会出现它'),
    )
    assert.ok(row(errors, 'ERR_FILE_CHANGED').includes('分块文件'))
    assert.ok(row(errors, 'ERR_WRITE_FAILED').includes('大小不对'))
    assert.ok(row(errors, 'ERR_INVALID_TASK').includes('分块目录'))
    assert.ok(row(errors, 'ERR_PERMISSION_DENIED').includes('分块目录'))
    assert.ok(row(errors, 'ERR_STORAGE').includes('提交'))
  })

  it('explains cancel() on chunked direct tasks and on records whose file is complete', () => {
    const cancel = between(readme, '关于 `cancel()`', '### 任务参数')
    // 分块目录总是删；先目录、后文件；partsRemoved 只有分块直写带
    for (const text of [
      '`partsRemoved`',
      '先对目录句柄确认权限',
      '拿不到目录权限时不删分块目录',
    ]) {
      assert.ok(cancel.includes(text), text)
    }
    // 文件已完整的残留任务：缺省连文件一起删，想保留传 removeFile: false
    assert.ok(cancel.includes('`assembled` 为真'))
    assert.ok(cancel.includes('连同已经下完的目标文件一起删'))
    assert.ok(cancel.includes('`removeFile: false`'))
    // 0.1.0 的几句原样保留
    assert.ok(cancel.includes('`fileRemoved` 是 `false`，不会 reject'))
    assert.ok(cancel.includes('resolve `{ fileRemoved: false }`'))
  })

  it('qualifies every sentence that says reopening or merging copies existing content', () => {
    // 「重开要复制已有内容」只在无头 Chrome 的 OPFS 目录下观测到过：每一句都要说清在哪量的、用户目录下没有实测
    /** @type {[string, string][]} */
    const documents = [
      ['README.md', readme],
      ['CHANGELOG.md', changelog],
    ]
    let checked = 0
    for (const [name, text] of documents) {
      for (const sentence of sentences(text)) {
        if (!sentence.includes('复制')) continue
        checked += 1
        assert.ok(
          sentence.includes('OPFS 目录下'),
          `${name}: a sentence about copying does not say where it was measured: ${sentence}`,
        )
        assert.ok(
          sentence.includes('没有实测'),
          `${name}: a sentence about copying lacks the caveat: ${sentence}`,
        )
      }
    }
    assert.ok(
      checked >= 4,
      `only ${checked} sentences about copying were checked`,
    )
  })

  it('states that resuming a chunked direct task needs the directory permission again, without hedging', () => {
    // 刷新之后目录授权一定失效，这是常态，README 不写「可能」
    const resuming = sentences(section('## 限制与后续')).filter((sentence) =>
      sentence.includes('重新确认目录权限'),
    )
    assert.ok(resuming.length >= 1)
    for (const sentence of resuming) {
      assert.equal(sentence.includes('可能'), false, sentence)
    }
    assert.ok(
      readme.includes('对另一个标签页里正在运行的任务调 `cancel()`') &&
        readme.includes('两个授权都已失效时是两个权限框'),
    )
  })

  it('says what a reload leaves next to a single-file target, as observed only under OPFS', () => {
    // 0.2.0 的实测：交换文件留下来、续传完成之后还在、本库不清理；用户目录下没有验证，不写成定论
    const sentence = sentences(section('## 限制与后续')).find((item) =>
      item.includes('续传并完成之后它还在'),
    )
    assert.ok(sentence, 'the limitation about the leftover swap file is gone')
    assert.ok(sentence.includes('.crswap'))
    assert.ok(sentence.includes('本库不清理它'))
    assert.ok(sentence.includes('需要手动删除'))
    assert.ok(sentence.includes('OPFS 目录下'))
    assert.ok(sentence.includes('没有验证过'))
  })

  it('re-evaluates OPFS staging and single-connection streaming instead of listing them as not provided', () => {
    const notProvided = section('### 暂不提供')
    // 0.1.0 那一句整句列在不做之列；现在写的是评估后的结论
    assert.equal(
      notProvided.includes('；OPFS 中转或单连接流式顺序直写；'),
      false,
    )
    assert.ok(notProvided.includes('OPFS 中转'))
    assert.ok(notProvided.includes('单连接流式顺序直写'))
    // 本期明确不做的三件事
    assert.ok(notProvided.includes('只传 `fileHandle`'))
    assert.ok(notProvided.includes('只在批末检查'))
    assert.ok(notProvided.includes('分块目录放到目标目录之外'))
  })

  it('documents the browser check: how to run it, what it needs, what it cannot cover, when CI runs it', () => {
    const dev = section('## 开发')
    assert.ok(dev.includes('npm run check:browser'))
    // 前置条件
    assert.ok(dev.includes('Node 22') && dev.includes('Chrome'))
    assert.ok(dev.includes('`CHROME_BIN`'))
    assert.ok(dev.includes('退出码 2'))
    // 覆盖与覆盖不到
    assert.ok(dev.includes('20 个场景'))
    assert.ok(dev.includes('覆盖不到'))
    assert.ok(dev.includes('权限框'))
    assert.ok(dev.includes('用户目录下的文件系统'))
    // 两种参数
    assert.ok(dev.includes('`npm run check:browser -- --quick`'))
    assert.ok(dev.includes('`npm run check:browser -- --screenshot <路径>`'))
    // CI 的触发条件：合入之后默认分支是 release，它上面的推送也要跑
    assert.ok(dev.includes('推送到 `main`、`release` 与 `feat/**` 分支'))
    assert.ok(dev.includes('pull request'))
    assert.ok(dev.includes('`npm run check:browser`'))
    // 效果图由同一条命令产出，路径不变
    assert.ok(readme.includes('](examples/vanilla/screenshot.png)'))
    assert.ok(
      readme.includes(
        'npm run check:browser -- --screenshot examples/vanilla/screenshot.png',
      ),
    )
  })
})

describe('CHANGELOG.md', () => {
  it('has one 0.2.0 entry, unreleased, right under [Unreleased]', () => {
    const headings = [...changelog.matchAll(/^## (\[[^\]]+\])/gm)].map(
      (match) => match[1],
    )
    assert.deepEqual(headings, ['[Unreleased]', '[0.2.0]', '[0.1.0]'])
    assert.equal(occurrences(changelog, '## [0.2.0] - 未发布'), 1)
    assert.equal(
      between(changelog, '## [Unreleased]', '## [0.2.0]')
        .replace('## [Unreleased]', '')
        .trim(),
      '',
    )
    const entry = between(changelog, '## [0.2.0]', '## [0.1.0]')
    assert.ok(entry.includes('\n### Added\n'))
    assert.ok(entry.includes('\n### Changed\n'))
  })

  it('lists what 0.2.0 added and what it changed', () => {
    const added = between(changelog, '### Added', '### Changed')
    for (const text of [
      '`writeMode`',
      '`commitIntervalBytes`',
      '`directLayout`',
      '`savedSize`',
      '`assembled`',
      '`partsRemoved`',
      '`npm run check:browser`',
    ]) {
      assert.ok(added.includes(text), `Added: ${text}`)
    }
    const changed = between(changelog, '### Changed', '## [0.1.0]')
    // 默认写入方式与选回的办法
    assert.ok(changed.includes("writeMode: 'buffered'"))
    // cancel() 顺带删分块目录；残留记录上取消的后果
    assert.ok(
      changed.includes('`partsRemoved`') && changed.includes('`fileRemoved`'),
    )
    assert.ok(
      changed.includes('`assembled` 为真') &&
        changed.includes('`removeFile: false`') &&
        changed.includes('`resume()`'),
    )
    // overwrite 的替换时机、错误码的扩大、改名、CI 触发（release 与 feat/** 的推送上都跑）
    assert.ok(changed.includes('`overwrite: true` 的替换时机'))
    assert.ok(changed.includes('`ERR_INCOMPLETE`'))
    assert.ok(
      changed.includes('`any-dl:`') && changed.includes('README 的升级须知'),
    )
    assert.ok(changed.includes('`release` 与 `feat/**`'))
    // 刷新之后留下的交换文件
    assert.ok(changed.includes('`.crswap`') && changed.includes('本库不清理它'))
  })

  it('keeps the old package name only in the 0.1.0 entry', () => {
    // 0.1.0 条目是当时的记录，不回改；0.2.0 条目里只说「旧包名」，字面在 README 的升级须知里
    assert.equal(occurrences(changelog, OLD_NAME), 2)
    assert.equal(
      occurrences(
        between(changelog, '## [Unreleased]', '## [0.1.0]'),
        OLD_NAME,
      ),
      0,
    )
  })
})
