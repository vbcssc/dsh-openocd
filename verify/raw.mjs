/** 原始命令验收：覆盖 ocd_raw 的逃生口路径。 */

import { validateConfig } from '../src/config.js'
import { createSerialQueue } from '../src/queue.js'
import { runRaw, runReset } from '../src/run.js'

const cfg = validateConfig(undefined).value
const deps = { workdir: process.cwd(), queue: createSerialQueue(), signal: undefined }

// 1) raw 读一段内存，含一条 echo 分隔
const raw = await runRaw(cfg, { cmds: ['halt', 'echo {--- probe ---}', 'mdw 0x20000000 2'] }, deps)
console.log('RAW ok=' + raw.ok + ' exit=' + raw.exitCode + ' board=' + raw.boardState)
console.log('RAW output:', JSON.stringify(raw.output.split('\n').filter(l => l.includes('0x2000') || l.includes('probe')).slice(0, 4)))
if (raw.errors.length > 0) console.log('RAW errors:', JSON.stringify(raw.errors))

// 2) 故意给一条不存在的命令：必须报错，且带 hint
const bad = await runRaw(cfg, { cmds: ['no_such_command_xyz'] }, deps)
console.log('BAD ok=' + bad.ok + ' exit=' + bad.exitCode + ' errors=' + JSON.stringify(bad.errors))

// 3) reset run：必须是一条完整命令，不应出现 invalid command name
const run = await runReset(cfg, { mode: 'reset-run' }, deps)
console.log('RESET-RUN ok=' + run.ok + ' board=' + run.boardState + ' errors=' + JSON.stringify(run.errors))
