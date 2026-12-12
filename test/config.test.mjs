/** 配置校验：错误的部署值必须在加载时就失败，而不是运行时静默跑偏。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BUILTIN_DEFAULTS, validateConfig } from '../src/config.js'

test('空配置得到全部默认值', () => {
  const result = validateConfig(undefined)
  assert.equal(result.ok, true)
  assert.equal(result.value.openocdPath, BUILTIN_DEFAULTS.openocdPath)
})

test('未知键被拒绝并列出允许的键', () => {
  const result = validateConfig({ nope: 1 })
  assert.equal(result.ok, false)
  assert.match(result.issues[0].message, /未知的配置键/)
})

test('反斜杠路径在加载时就被拒', () => {
  const bs = String.fromCharCode(92)
  const result = validateConfig({ scriptsPath: ['E:', 'software', 'x'].join(bs) })
  assert.equal(result.ok, false)
  assert.match(JSON.stringify(result.issues), /正斜杠/)
})

test('输出上限太小会截掉错误行，所以被拒', () => {
  const result = validateConfig({ maxOutputBytes: 16 })
  assert.equal(result.ok, false)
  assert.match(JSON.stringify(result.issues), /maxOutputBytes/)
})

test('合法覆盖被保留', () => {
  const result = validateConfig({ transport: 'jtag', allowRaw: false })
  assert.equal(result.ok, true)
  assert.equal(result.value.transport, 'jtag')
  assert.equal(result.value.allowRaw, false)
})
