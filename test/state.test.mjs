/**
 * 收尾状态的推断——含 ocd_raw 里「先 halt 再 resume」这种顺序敏感的情形。
 *
 * 这一条是修 bug 时补的：最初只看「出现过 halt 吗」，一次 raw 里 halt 完再 resume
 * 会报 halted，而板子实际在跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { lastStateIntent } from '../src/run.js'

test('只看最后一条改变状态的命令', () => {
  assert.equal(lastStateIntent(['halt', 'mdw 0x20000000 2']), 'after-halt')
  assert.equal(lastStateIntent(['halt', 'resume']), 'after-run')
  assert.equal(lastStateIntent(['reset halt', 'reg pc']), 'after-reset-halt')
  assert.equal(lastStateIntent(['reset run']), 'after-reset-run')
})

test('没有状态类命令时按 shutdown 处理', () => {
  assert.equal(lastStateIntent(['mdw 0x20000000 1']), 'after-shutdown')
  assert.equal(lastStateIntent([]), 'after-shutdown')
})

test('裸 reset 视为 reset run', () => {
  assert.equal(lastStateIntent(['reset']), 'after-reset-run')
})

test('读内存类命令不影响判定', () => {
  assert.equal(lastStateIntent(['halt', 'mdw 0x20000000 2', 'mdh 0x2000 4']), 'after-halt')
})
