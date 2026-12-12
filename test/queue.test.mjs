/** 队列：前一个任务失败不能堵住后一个。 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createSerialQueue } from '../src/queue.js'

test('任务严格串行', async () => {
  const queue = createSerialQueue()
  const order = []
  await Promise.all([
    queue.run(async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 20)); order.push('a-end') }),
    queue.run(async () => { order.push('b') }),
  ])
  assert.deepEqual(order, ['a-start', 'a-end', 'b'])
})

test('失败的任务不阻塞后续', async () => {
  const queue = createSerialQueue()
  const first = queue.run(async () => { throw new Error('boom') })
  const second = queue.run(async () => 'ok')
  await assert.rejects(first)
  assert.equal(await second, 'ok')
})

test('pending 计数回到 0', async () => {
  const queue = createSerialQueue()
  await queue.run(async () => 1)
  assert.equal(queue.pending(), 0)
})
