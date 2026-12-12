/**
 * 真板验收：直接调执行层，不经过 DSH 注册表。
 * 用的是同一份 src/run.js，所以验的是真实代码路径。
 */

import { validateConfig } from '../src/config.js'
import { createSerialQueue } from '../src/queue.js'
import { renderFlash, renderRead, renderReset } from '../src/render.js'
import { runFlash, runRead, runReset } from '../src/run.js'

const cfg = validateConfig(undefined).value
const queue = createSerialQueue()
const deps = { workdir: process.cwd(), queue, signal: undefined }

const elf = 'projects/threadx/V6-2418_USBX_EC200M_ECM/build/V6-2418_USBX_EC200M_ECM.elf'

const which = process.argv[2]

if (which === 'reset') {
  const value = await runReset(cfg, { mode: 'reset-halt', settleMs: 0 }, deps)
  console.log(JSON.stringify({ ok: value.ok, boardState: value.boardState, exitCode: null, errors: value.errors, durationMs: value.durationMs }, null, 1))
} else if (which === 'flash') {
  const value = await runFlash(cfg, { elf, after: 'halt' }, deps)
  console.log(JSON.stringify({ ok: value.ok, verified: value.verified, boardState: value.boardState, size: value.size, elfBytes: value.elfBytes, durationMs: value.durationMs, errors: value.errors }, null, 1))
} else if (which === 'read') {
  const value = await runRead(cfg, { elf, symbols: ['g_hcd_nak_giveup', 'g_hcd_nak_total', 'does_not_exist_symbol'], samples: 3, intervalMs: 500, after: 'resume' }, deps)
  console.log(JSON.stringify({ ok: value.ok, boardState: value.boardState, resolved: value.resolved, unresolved: value.unresolved, samples: value.samples, deltas: value.deltas, errors: value.errors }, null, 1))
} else {
  console.log('usage: node verify/board.mjs reset|flash|read')
}
