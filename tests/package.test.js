import { readFileSync } from 'node:fs'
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

describe('package.json', () => {
  it('declares the package identity', () => {
    assert.equal(pkg.name, 'large-file-download-in-web')
    assert.equal(pkg.version, '0.1.0')
    assert.equal(pkg.type, 'module')
    assert.equal(pkg.license, 'MIT')
    assert.equal(pkg.author, 'Lption')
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

  it('has no runtime dependencies and is free of side effects', () => {
    assert.equal(pkg.sideEffects, false)
    assert.equal('dependencies' in pkg, false)
  })

  it('needs no build step', () => {
    assert.equal('prepare' in pkg.scripts, false)
    assert.equal('build' in pkg.scripts, false)
  })
})
