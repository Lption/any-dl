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
    assert.ok(
      readme.includes("from 'large-file-download-in-web/worker?worker'"),
    )
    assert.ok(readme.includes("import 'large-file-download-in-web/worker'\n"))
  })
})
