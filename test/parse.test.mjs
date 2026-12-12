/**
 * 解析层的测试。
 *
 * 这里测的都是「静默出错」的形状：错位一格、漏掉一行、把错误当成成功。这些错误
 * 不会抛异常，只会让结论看起来合理 —— 所以必须有回放测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  describeErrors,
  hintFor,
  inferBoardState,
  parseAddressLines,
  parseErrors,
  parseReadings,
  parseVerified,
  splitSections,
} from '../src/parse.js'

test('地址行按每行一组解析，不跨行拼接', () => {
  const lines = [
    '0x2002e830: 0000000b 000000a6 00000014 ',
    'Info : noise line',
    '0x2002e81c: 00000000 00000024 ',
  ]
  assert.deepEqual(parseAddressLines(lines), [
    { addr: '0x2002e830', values: [11, 166, 20] },
    { addr: '0x2002e81c', values: [0, 36] },
  ])
})

test('某一行为空值时给空数组，不当成 0', () => {
  assert.deepEqual(parseAddressLines(['0x20000000:']), [{ addr: '0x20000000', values: [] }])
})

test('echo 分段：每段自己带 label，读数按 label 归组', () => {
  const output = [
    '@@g_rx_chunks',
    '0x2002e830: 0000000b 000000a6 ',
    '@@g_tx_chunks',
    '0x2002e81c: 00000000 00000024 ',
  ].join('\n')
  assert.deepEqual(parseReadings(output), [
    { label: 'g_rx_chunks', addr: '0x2002e830', values: [11, 166] },
    { label: 'g_tx_chunks', addr: '0x2002e81c', values: [0, 36] },
  ])
})

test('没有分段标记的裸输出也不会产生一个按顺序排列的平表', () => {
  const output = '0x20000000: 00000001 \n0x20000004: 00000002 '
  const readings = parseReadings(output)
  assert.equal(readings.length, 2)
  assert.equal(readings[0].label, '0x20000000')
  assert.equal(readings[1].label, '0x20000004')
})

test('空段与噪音行都被丢弃', () => {
  const sections = splitSections('\n\nInfo : nothing\n@@a\n0x1: 01 \n')
  assert.deepEqual(sections.map(s => s.label), [null, 'a'])
})

test('Error: 前缀与裸 invalid command name 都算错误', () => {
  const output = [
    'Info : fine',
    'Error: [stm32f4x.cpu] not halted',
    'invalid command name "run"',
  ].join('\n')
  assert.deepEqual(parseErrors(output), ['[stm32f4x.cpu] not halted', 'invalid command name "run"'])
})

test('校验通过标记只认字面量', () => {
  assert.equal(parseVerified('** Verified OK **'), true)
  assert.equal(parseVerified('** Verify Started **'), false)
})

test('boardState：报错之后不敢断言 running', () => {
  assert.equal(inferBoardState('Info : ok', 'after-reset-run'), 'running')
  assert.equal(inferBoardState('Error: x', 'after-reset-run'), 'unknown')
  assert.equal(inferBoardState('[cpu] halted due to debug-request, current mode: Thread', 'after-halt'), 'halted')
  // 发了 halt 且没报错就一定停住了：init 之后内核本来就已停，显式 halt 未必再打一行现场。
  // 真板验证：ocd_raw 发 halt 后曾误报 unknown，改判据后稳定拿到 halted。
  assert.equal(inferBoardState('Info : ok', 'after-halt'), 'halted')
  // 报错之后就不再断言停住了。
  assert.equal(inferBoardState('Error: boom', 'after-halt'), 'unknown')
})

test('已知失败模式都给出可执行的判断', () => {
  assert.match(hintFor('LIBUSB_ERROR_NOT_SUPPORTED') ?? '', /Zadig|WinUSB/)
  assert.match(hintFor('invalid command name "run"') ?? '', /一条/)
  assert.match(hintFor('[stm32f4x.cpu] not halted') ?? '', /同一/)
  assert.equal(hintFor('something entirely new'), null)
})

test('错误列表带上判断后仍是同一顺序', () => {
  const described = describeErrors(['Error: not halted', 'Error: unknown thing'])
  assert.equal(described.length, 2)
  assert.notEqual(described[0].hint, null)
  assert.equal(described[1].hint, null)
})
