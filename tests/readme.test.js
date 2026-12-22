import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { DEFAULTS } from '../src/defaults.js'
import { ERROR_CODES } from '../src/errors.js'
import { TERMINAL_EVENTS, WORKER_EVENTS } from '../src/protocol.js'

/**
 * README 是对外的主要文档。这里守住它与实现之间最容易走样的三处：错误码表、事件名、默认值。
 * 断言都按表格的行首来找（文件受 `npm run format:check` 约束，形状是定的）。
 */
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

/**
 * 包的旧名字。这里拼出来而不写全：仓库里凡写全旧名字的地方都要在改名提交里改净，
 * 测试文件自己也不该是命中之一（`git grep` 核对时排除的只有 `CHANGELOG.md` 与 `graphify-out/`）。
 */
const OLD_NAME = ['large', 'file', 'download', 'in', 'web'].join('-')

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
      const row = new RegExp(`^\\| \`${name}\`\\s*\\| \`(-?\\d+)\``, 'm').exec(
        table,
      )
      assert.ok(row, `no row for ${name}`)
      assert.equal(row[1], String(value), name)
    }
  })

  it('shows both ways of providing the worker through a bundler', () => {
    assert.ok(readme.includes("from 'any-dl/worker?worker'"))
    assert.ok(readme.includes("import 'any-dl/worker'\n"))
  })

  it('is named any-dl throughout: the title, the install address, the import styles', () => {
    // 改名提交：标题、安装命令、`git clone` 与 `cd`、正文与示例里的包名与子路径都换成了新名字。
    // 升级须知到文档那一步才写；那时它要带着旧包名与旧库名的字面各出现一次，这一条届时再放宽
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
    // 全文没有旧包名（英文简介里的描述不是名字，本来也不含它）
    assert.equal(readme.includes(OLD_NAME), false)
  })
})
