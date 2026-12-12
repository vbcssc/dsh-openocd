/** 截断必须保留尾部：OpenOCD 的错误总在最后几行。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { clipOutput } from '../src/limits.js'

test('不超限时原样返回', () => {
  const result = clipOutput('hello', 100)
  assert.equal(result.truncated, false)
  assert.equal(result.text, 'hello')
})

test('超限时保留尾部并标注省略', () => {
  const body = 'x'.repeat(500) + '\nError: the important line'
  const result = clipOutput(body, 100)
  assert.equal(result.truncated, true)
  assert.match(result.text, /Error: the important line$/)
})

test('多字节字符不会被从中间切断', () => {
  const body = '中文日志行\n'.repeat(200)
  const result = clipOutput(body, 61)
  assert.equal(result.truncated, true)
  assert.ok(!result.text.includes('\ufffd'))
})
