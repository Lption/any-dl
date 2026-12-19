import js from '@eslint/js'
import globals from 'globals'
import prettier from 'eslint-config-prettier'

/** 所有文件共用的语言选项，各文件组只补自己的全局变量 */
const baseLanguage = { ecmaVersion: 2022, sourceType: 'module' }

export default [
  js.configs.recommended,
  prettier,
  {
    ignores: ['.tmp/', 'coverage/', 'examples/vite/dist/'],
  },
  {
    // 库的主线程侧：运行在 window 上
    files: ['src/**/*.js'],
    ignores: ['src/worker/**'],
    languageOptions: { ...baseLanguage, globals: { ...globals.browser } },
  },
  {
    // 库的 Worker 侧
    files: ['src/worker/**/*.js'],
    languageOptions: { ...baseLanguage, globals: { ...globals.worker } },
  },
  {
    // Node：测试、脚本、演示服务器和本配置
    files: [
      'tests/**/*.js',
      'scripts/**/*.mjs',
      'examples/vanilla/**/*.mjs',
      'eslint.config.js',
    ],
    languageOptions: { ...baseLanguage, globals: { ...globals.node } },
  },
  {
    // 浏览器：示例页
    files: ['examples/**/*.js'],
    languageOptions: { ...baseLanguage, globals: { ...globals.browser } },
  },
]
