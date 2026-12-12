/** 多采样验收：用 ThreadX 的 tick 计数器，它必然递增。 */

import { validateConfig } from '../src/config.js'
import { createSerialQueue } from '../src/queue.js'
import { runRead } from '../src/run.js'

const cfg = validateConfig(undefined).value
const deps = { workdir: process.cwd(), queue: createSerialQueue(), signal: undefined }
const elf = 'projects/threadx/V6-2418_USBX_EC200M_ECM/build/V6-2418_USBX_EC200M_ECM.elf'

const value = await runRead(cfg, { elf, symbols: ['_tx_timer_system_clock'], samples: 3, intervalMs: 700, after: 'resume' }, deps)
console.log(JSON.stringify({
  ok: value.ok,
  boardState: value.boardState,
  resolved: value.resolved,
  samples: value.samples.map(s => ({ index: s.index, clock: s.values[0]?.values[0] })),
  deltas: value.deltas,
  errors: value.errors,
}, null, 1))
