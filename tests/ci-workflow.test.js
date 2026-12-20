import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

/**
 * 工作流原文。它受 `npm run format:check` 约束，形状是定的，下面按行断言。
 * 没有引入 YAML 解析库（架构的依赖清单里没有）：工作流只有十几行，按行认就够。
 */
const workflow = readFileSync(
  new URL('../.github/workflows/ci.yml', import.meta.url),
  'utf8',
)
const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)
/** `run:` 步骤的命令，按出现顺序 */
const runSteps = [...workflow.matchAll(/^\s*-\s*run:\s*(\S.*?)\s*$/gm)].map(
  (match) => match[1] ?? '',
)
/** `uses:` 步骤用到的 action，不带版本号 */
const actions = [...workflow.matchAll(/^\s*-\s*uses:\s*(\S+)/gm)].map((match) =>
  (match[1] ?? '').replace(/@.*$/, ''),
)

describe('.github/workflows/ci.yml', () => {
  it('runs on push to main and on pull requests', () => {
    assert.match(
      workflow,
      /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n/m,
    )
  })

  it('checks out, sets up Node 22 with the npm cache, then runs three commands in order', () => {
    assert.deepEqual(actions, ['actions/checkout', 'actions/setup-node'])
    assert.match(workflow, /^ {10}node-version: 22\n {10}cache: npm$/m)
    assert.deepEqual(runSteps, [
      'npm ci',
      'npm run check',
      'npm run check:bundler',
    ])
  })

  it('calls nothing but npm ci and scripts that package.json defines', () => {
    // CI 不另写一套命令：脚本怎么写只在 package.json 里出现一次
    for (const step of runSteps) {
      const script = /^npm run (\S+)$/.exec(step)?.[1]
      if (script === undefined) {
        assert.equal(step, 'npm ci')
      } else {
        assert.ok(
          script in pkg.scripts,
          `npm run ${script}: package.json has no such script`,
        )
      }
    }
  })

  it('asks for read access only and bounds the running time', () => {
    assert.match(workflow, /^permissions:\n {2}contents: read$/m)
    const minutes = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(workflow)?.[1])
    assert.ok(
      Number.isInteger(minutes) && minutes > 0 && minutes <= 60,
      `timeout-minutes: ${minutes}`,
    )
  })
})
