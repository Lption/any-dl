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
  it('runs on push to main, release and feat/** branches, and on pull requests', () => {
    // 开发分支叫 feat/<名字>：分支上的每次推送都要跑 CI，合入之前就看到结论。
    // 合入之后推送的是 release（默认分支）与 main（上一个正式版本的备份），都要在列表里：
    // 少一个，那个分支上的推送就没有 CI 结论
    assert.match(
      workflow,
      /^on:\n {2}push:\n {4}branches: \[main, release, 'feat\/\*\*'\]\n {2}pull_request:\n/m,
    )
  })

  it('checks out, sets up Node 22 with the npm cache, then runs four commands in order', () => {
    assert.deepEqual(actions, ['actions/checkout', 'actions/setup-node'])
    assert.match(workflow, /^ {10}node-version: 22\n {10}cache: npm$/m)
    assert.deepEqual(runSteps, [
      'npm ci',
      'npm run check',
      'npm run check:bundler',
      'npm run check:browser',
    ])
  })

  it('runs the browser check with the sandbox switched off', () => {
    // 脚本见到 CHROME_NO_SANDBOX=1 才给 Chrome 加 --no-sandbox（按字符串 '1' 比较）。
    // 这一行丢了，本地的检查照样过，只有 CI 上那一遍会失败
    assert.match(
      workflow,
      /^ {6}- run: npm run check:browser\n {8}env:\n {10}CHROME_NO_SANDBOX: '1'$/m,
    )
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
    // 头注释第一行列出的命令就是这里跑的命令：多一步、少一步、顺序不同都不对
    const listed = /（([^（）]*)）/.exec(workflow.split('\n')[0])?.[1]
    assert.deepEqual(
      listed?.split('、'),
      runSteps,
      'the header comment lists other commands than the steps run',
    )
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
