import { existsSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 仓库根目录的 package.json。
 * 这里用 readFileSync 加 JSON.parse 读取，而不是 import：JSON 模块的导入属性 `with`
 * 要 Node 20.10 才支持，而本包的开发下限是 Node 20.3。
 */
const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)

/**
 * 仓库根目录的 package-lock.json：它随提交进仓库，CI 用 `npm ci`、要求它与 package.json 一致。
 */
const lock = JSON.parse(
  readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'),
)

describe('package.json', () => {
  it('declares the package identity', () => {
    assert.equal(pkg.name, 'any-dl')
    // 0.2.0：直接写盘成为新任务的默认，CHANGELOG 里仍标「未发布」，不打 tag
    assert.equal(pkg.version, '0.2.0')
    assert.equal(pkg.type, 'module')
    assert.equal(pkg.license, 'MIT')
    assert.equal(pkg.author, 'Lption')
  })

  it('points at the renamed public repository', () => {
    // 仓库改名了（同一个仓库，只是地址换了）：文档不该再依赖旧地址的重定向
    assert.equal(pkg.repository.type, 'git')
    assert.equal(
      pkg.repository.url,
      'git+ssh://git@github.com/Lption/any-dl.git',
    )
  })

  it('keeps the lock file in step with package.json: the root package, twice', () => {
    // 锁文件里根包出现两次：顶层与 `packages[""]`。`name` 随改名提交，`version` 随版本号一起改；
    // 两处只要有一处不一致，`npm ci` 就可能报错退出
    const root = lock.packages['']
    assert.equal(lock.name, pkg.name)
    assert.equal(lock.version, pkg.version)
    assert.equal(root.name, pkg.name)
    assert.equal(root.version, pkg.version)
    // 三处都是 0.2.0，与 CHANGELOG 里标「未发布」的条目对应
    assert.equal(pkg.version, '0.2.0')
    assert.equal(lock.version, '0.2.0')
    assert.equal(root.version, '0.2.0')
  })

  it('runs the browser check through a script of its own, outside `check`', () => {
    // 真实浏览器检查要 Chrome 与 Node 22，不进 `npm run check`；CI 单独跑它
    assert.equal(pkg.scripts['check:browser'], 'node scripts/check-browser.mjs')
    assert.equal(pkg.scripts.check.includes('check:browser'), false)
  })

  it('packs under the any-dl name in the bundler smoke check, twice', () => {
    // `check:bundler` 先清掉旧的 tarball 再打包、再安装：清与装两处通配都认新包名，写错时 `npm install` 找不到文件
    assert.equal(
      pkg.scripts['check:bundler'].split('any-dl-*.tgz').length - 1,
      2,
    )
  })

  it('exposes the main entry, the worker entry and package.json', () => {
    assert.deepEqual(pkg.exports, {
      '.': './src/index.js',
      './worker': './src/worker/index.js',
      './package.json': './package.json',
    })
    assert.ok(pkg.exports['.'].startsWith('./src/'))
    assert.ok(pkg.exports['./worker'].startsWith('./src/'))
  })

  it('ships only the sources and the docs', () => {
    assert.deepEqual(pkg.files, ['src', 'README.md', 'LICENSE', 'CHANGELOG.md'])
  })

  it('declares the Node range needed for development', () => {
    assert.equal(pkg.engines.node, '>=20.3')
  })

  it('has no runtime dependencies, and the worker entry is the only side effect', () => {
    assert.equal('dependencies' in pkg, false)
    // Worker 入口靠模块尾部的顶层语句自举。声明成 false 时，使用方自己的 Worker 文件里
    // `import 'any-dl/worker'` 会被打包工具整行摇掉（T15 实测），所以列为例外
    assert.deepEqual(pkg.sideEffects, ['./src/worker/index.js'])
    // 路径写错的话这条例外不会生效，而且没有任何报错：逐个核对文件存在
    for (const file of pkg.sideEffects) {
      assert.ok(
        existsSync(new URL(`../${file}`, import.meta.url)),
        `${file} does not exist`,
      )
    }
  })

  it('needs no build step', () => {
    assert.equal('prepare' in pkg.scripts, false)
    assert.equal('build' in pkg.scripts, false)
  })
})
