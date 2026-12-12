/**
 * Tcl 与 argv 两种语境的测试。
 *
 * 反斜杠在 argv 里是普通字符、在 -c 里是转义符。混用会让含中文或盘符的路径
 * 静默变成别的东西，所以这个边界必须有测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { echoMarker, memoryReadCommand, tclLiteral, toTclPath } from '../src/tcl.js'

const BACKSLASH = String.fromCharCode(92)

test('路径换成正斜杠，反斜杠不再进 Tcl', () => {
  const raw = ['C:', 'Users', 'x', 'a.elf'].join(BACKSLASH)
  assert.equal(toTclPath(raw), 'C:/Users/x/a.elf')
})

test('普通字符串用花括号包，不再加引号', () => {
  assert.equal(tclLiteral('hello world'), '{hello world}')
})

test('含反斜杠时退回双引号并转义', () => {
  const raw = 'a' + BACKSLASH + 'tb'
  assert.equal(tclLiteral(raw), '"a' + BACKSLASH + BACKSLASH + 'tb"')
})

test('花括号不配对时退回双引号', () => {
  assert.equal(tclLiteral('a{b'), '"a{b"')
})

test('echo 标记带固定前缀，便于分段', () => {
  assert.equal(echoMarker('g_rx'), 'echo {@@g_rx}')
})

test('读命令按宽度选动词，地址写成十六进制', () => {
  assert.equal(memoryReadCommand('32', 0x2000e830, 4), 'mdw 0x2000e830 4')
  assert.equal(memoryReadCommand('16', 0x2000, 2), 'mdh 0x2000 2')
  assert.equal(memoryReadCommand('8', 0x10, 1), 'mdb 0x10 1')
})
