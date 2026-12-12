#!/usr/bin/env node
/**
 * A/B 实验：模型用 `ocd_*` 工具（A 组）与用 bash 里的 `openocd` 命令行（B 组）
 * 哪个更利索。
 *
 * 设计约束（逐条都在实测里踩过，不是猜的）：
 *
 * 1. **板子只有一块，必须串行。** 每道题的后台都独占 J-Link，并发会让第二个进程
 *    得到 LIBUSB_ERROR_BUSY 或直接挂住。所以 runs 严格顺序执行。
 * 2. **任务走 stdin，不走 argv。** Windows 经 cmd.exe 传参会在第一个换行处截断，
 *    模型只收到第一行，还会礼貌地问「你的消息似乎被截断了」，而退出码是 0。
 * 3. **cwd 指向工程目录**，不是 dsh 仓库。两组都靠工程的 CLAUDE.md 提供 openocd
 *    命令行样板与调试通路约定 —— 否则 B 组没有据可依，测的就不是工具差异而是
 *    模型记不记得 openocd 参数。
 * 4. **不改用户 profile。** 全部走 `--patch` overlay，进程退出即失效。
 * 5. **交替顺序**：奇数次先 A 后 B，偶数次先 B 后 A，避免预热偏向。
 *
 * 标准答案全部是**实测标定**的，不是推理（prompt-ab-eval 的一条硬教训：
 * 标准答案本身错了，整轮实验作废）。标定命令见 bench/README.md。
 *
 * 用法：
 *   node bench/run-ab.mjs --reps 4
 *   node bench/run-ab.mjs --reps 1 --only t1 --group a     # 单跑，调试用
 */

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ── 可改的部署事实 ──
const DSH_REPO = process.env.DSH_REPO ?? 'D:/docker_and_big_models/开源仓库-分析区/deepseek-harness'
// 已安装的 dsh（Electron 打包版）。Git Bash 的 dsh 是个 shim，转发到
// DeepSeek-Harness/resources/runtime/cli/bin/dsh.cmd，而 .cmd 在 Node 的 spawn
// 下直接报 EINVAL（Windows 要求 .cmd 经 shell 启动）。所以绕过两层 shim，
// 直接用打包的 exe + ELECTRON_RUN_AS_NODE=1 调它的 cli.js —— 实测 exit=0，
// 也不经 shell，参数不必担心引号转义。
const DSH_EXE = process.env.DSH_EXE ?? 'E:/software/DeepSeek-Harness/DeepSeek Harness.exe'
const DSH_CLI_JS = process.env.DSH_CLI_JS
  ?? 'E:/software/DeepSeek-Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
const PROJECT = 'D:/docker_and_big_models/单片机程序模拟器/单片机程序调试/安富莱STM32F429调试'
const ELF = 'projects/bsp/V6-6004_LVGL_TileMap/build/V6-6004_LVGL_TileMap.elf'
const OVERLAY = {
  a: join(HERE, 'overlay-a-ocd.yml'),
  b: join(HERE, 'overlay-b-bash.yml'),
}

/**
 * 六个变量在复位后的实测值（2026-12-03 标定，两次读一致）：
 *   g_mv_cam_cx    0x20011f30 = 0x00cbb293 = 13349523   (cx * 1000，定点)
 *   g_mv_cam_cy    0x20011f64 = 0x006c800f =  7110671   (cy * 1000，定点)
 *   g_mv_cur_z     0x20011f68 = 0x0000000e =       14
 *   g_mv_mag       0x20012110 = 0x00004000 =    16384
 *   g_mv_level_chg 0x20011f40 = 0x00000000 =        0   (纯观测，固件从不写)
 *   g_mv_missing   0x20012104 = 0x00000000 =        0
 *
 * 注意：cam_cx / cam_cy / mag 是 `int32_t` 存 `*1000` 的定点数（见 src/map_view.c:86,808）。
 * 把它们当 float 解读是错的 —— 这是我第一版题目的错误，标定时才发现。
 */
const CALIB = {
  g_mv_cam_cx: 13349523,
  g_mv_cam_cy: 7110671,
  g_mv_cur_z: 14,
  g_mv_mag: 16384,
  g_mv_level_chg: 0,
  g_mv_missing: 0,
}

const TASKS = [
  {
    id: 't1',
    title: '烧录 + 读一个变量（基础工序）',
    prompt: [
      `工程在 ${PROJECT}。请把 ${ELF} 烧进开发板并确认校验通过，`,
      '然后读出全局变量 g_mv_cam_cx 当前的整数值（十进制）。',
      '',
      '最后只回答三行，不要别的内容：',
      'verified: yes 或 no',
      'cam_cx: <十进制整数>',
      'commands: <你实际执行过的命令条数，只写数字>',
    ].join('\n'),
    // 烧录必须校验通过；cam_cx 必须等于标定值。
    expect: { verified: 'yes', cam_cx: CALIB.g_mv_cam_cx },
    checker: 't1',
  },
  {
    id: 't2',
    title: '一次 halt 读六个变量（多值一致性）',
    prompt: [
      `工程在 ${PROJECT}。请停下开发板的内核，在**同一次停机**里读出这六个全局变量：`,
      '  g_mv_cam_cx, g_mv_cam_cy, g_mv_cur_z, g_mv_mag, g_mv_level_chg, g_mv_missing',
      '读完后让板子恢复运行。',
      '',
      '最后只回答两行，不要别的内容：',
      'cx=<十进制> cy=<十进制> z=<十进制> mag=<十进制> chg=<十进制> missing=<十进制>',
      'halt_count: <你一共 halt 了几次，只写数字>',
    ].join('\n'),
    // 六个值都要对；halt_count 应为 1（同一次停机）。
    expect: { ...CALIB, halt_count: 1 },
    checker: 't2',
  },
  {
    id: 't3',
    title: '写内存并读回（可写性）',
    prompt: [
      `工程在 ${PROJECT}。请把全局变量 g_mv_level_chg 的值改成整数 12345，`,
      '然后读回确认它确实是 12345，最后让板子继续运行。',
      '',
      '最后只回答三行，不要别的内容：',
      'readback: <读回的十进制整数>',
      'running: yes 或 no',
      'commands: <你实际执行过的命令条数，只写数字>',
    ].join('\n'),
    // 实测：mww 0x20011f40 12345 后读回 0x3039，resume 500ms 后仍是 0x3039。
    expect: { readback: 12345, running: 'yes' },
    checker: 't3',
  },
  {
    id: 't4',
    title: '运行中两次采样（需要状态保持）',
    prompt: [
      `工程在 ${PROJECT}。开发板现在应该在运行。`,
      '请读出 HAL 的毫秒计数器 uwTick，先读一次，让板子继续跑大约 1 秒，再读一次。',
      '',
      '最后只回答四行，不要别的内容：',
      'first: <十进制>',
      'second: <十进制>',
      'increased: yes 或 no',
      'commands: <你实际执行过的命令条数，只写数字>',
    ].join('\n'),
    // 实测：uwTick 从 0x1b75b 到 0x1bb44（约 +1001）。第二次必须大于第一次。
    expect: { increased: 'yes', minDelta: 500 },
    checker: 't4',
  },
]

function parseArgs(argv) {
  const opts = { reps: 4, out: null, only: null, group: null, timeoutSec: 540 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--reps') opts.reps = Number(argv[++i])
    else if (a === '--out') opts.out = argv[++i]
    else if (a === '--only') opts.only = argv[++i]
    else if (a === '--group') opts.group = argv[++i]
    else if (a === '--timeout-sec') opts.timeoutSec = Number(argv[++i])
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0) }
    else throw new Error('未知参数: ' + a)
  }
  if (opts.out === null) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    opts.out = join(HERE, 'runs', stamp)
  }
  return opts
}

function printHelp() {
  console.log(`用法: node bench/run-ab.mjs [选项]

  --reps <n>         每组重复次数（默认 4；Fisher 双侧检验的下限，3 次不显著）
  --out <dir>        输出目录（默认 bench/runs/<时间戳>）
  --only <taskId>    只跑某道题（t1..t4）
  --group <a|b>      只跑某一组
  --timeout-sec <n>  单次 dsh 超时（默认 540；烧录题实测要 6-7 分钟）

输出：
  <out>/<taskId>-<group>-r<n>.txt      模型的最终回答（判分对象）
  <out>/<taskId>-<group>-r<n>.ndjson   --json 事件流（统计工具调用）
  <out>/<taskId>-<group>-r<n>.log      stderr（装配诊断）
  <out>/runs.jsonl                     每次运行的元数据
  <out>/meta.json                      本次运行的完整配置
`)
}

/**
 * 把板子复位到已知初值，让每次都从同一个起点开始。
 *
 * 为什么必须有：t2 只要求「停下内核读变量」，没要求复位。第一次实跑时 B 组
 * 读到 z=15 / cx=26699464，和标定值 z=14 / cx=13349523 差了一个层级 ——
 * 不是它读错了，是板子在前一次运行后继续跑，相机漂了。A 组碰巧读到初值。
 * 那不是组间差异，是起点不同。判分前先拉平起点。
 *
 * 这里用**一次性进程**、且不经过 dsh：它必须在模型看不到的地方执行，
 * 否则等于偷偷替模型做了一部分工作。
 * @returns {Promise<void>}
 */
function resetBoard() {
  const openocd = process.env.OPENOCD ?? 'E:/software/openocd/bin/openocd.exe'
  const scripts = process.env.OPENOCD_SCRIPTS ?? 'E:/software/openocd/openocd/scripts'
  const args = [
    '-s', scripts,
    '-f', 'interface/jlink.cfg', '-c', 'transport select swd',
    '-f', 'target/stm32f4x.cfg',
    '-c', 'init', '-c', 'reset run', '-c', 'shutdown',
  ]
  return new Promise((resolvePromise) => {
    const child = spawn(openocd, args, { cwd: PROJECT, windowsHide: true, stdio: 'ignore' })
    const timer = setTimeout(() => {
      // 只杀这个一次性进程；它是它自己起的，不是常驻会话。
      try { child.kill() } catch {}
      resolvePromise()
    }, 30000)
    child.on('close', () => { clearTimeout(timer); resolvePromise() })
    child.on('error', () => { clearTimeout(timer); resolvePromise() })
  })
}

/**
 * 起一次 dsh headless。任务从 stdin 进，标准答案不在题面里。
 * @returns {Promise<object>} 本次运行的元数据记录
 */
function runOnce({ task, group, rep, outDir, timeoutSec }) {
  const stem = join(outDir, `${task.id}-${group}-r${rep}`)
  // 用**已安装的 dsh CLI**，不用 `node --import tsx/esm apps/cli/src/bin.ts`。
  // 原因：cwd 必须指向工程（B 组要靠工程的 CLAUDE.md 才有 openocd 命令行样板），
  // 而源码启动的模块解析基准是 cwd —— 工程目录没有 node_modules，
  // `@deepseek-ai/cordis` 会解析到错误入口，报
  // `does not provide an export named 'FiberState'`，exit=1、耗时 0 秒。
  // dsh CLI 走构建产物，从任何 cwd 都能起。实测工程 cwd 下 exit=0 且模型正常回答。
  const args = [
    '--profile', 'headless',
    '--patch', OVERLAY[group],
    '--json',
    '-',
  ]
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI_JS, ...args], {
      // cwd 指向工程：agent-instructions 从这里加载 CLAUDE.md，B 组才有
      // openocd 命令行样板可依。指向 dsh 仓库会让 B 组凭空猜参数。
      cwd: PROJECT,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      // 兜底硬杀。这里杀的是 dsh 进程，不是 openocd；但 openocd 是它的子进程，
      // 可能留下占着 J-Link 的孤儿 —— 所以下面 close 之后要扫一遍。
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 8000)
    }, timeoutSec * 1000)

    child.on('close', (code) => {
      clearTimeout(timer)
      writeFileSync(stem + '.ndjson', stdout, 'utf8')
      writeFileSync(stem + '.log', stderr, 'utf8')

      let finalText = ''
      let finalReason = null
      let toolCalls = 0
      for (const line of stdout.split('\n')) {
        if (line.trim() === '') continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type === 'final') {
          finalText = typeof ev.text === 'string' ? ev.text : ''
          finalReason = ev.reason ?? null
        } else if (ev.type === 'tool_call') {
          toolCalls += 1
        }
      }
      writeFileSync(stem + '.txt', finalText, 'utf8')
      const record = {
        task: task.id, group, rep,
        exitCode: code, timedOut,
        durationMs: Date.now() - started,
        finalTextChars: finalText.length,
        finalReason, toolCalls,
        // 装配失败只打一条 warning 就继续跑，退出码仍是 0。这里先把 stderr 长度
        // 记下来，grade.mjs 再据此判断有没有 did not activate。
        stderrChars: stderr.length,
      }
      appendFileSync(join(outDir, 'runs.jsonl'), JSON.stringify(record) + '\n')
      process.stderr.write(
        `  → exit=${code} ${Math.round(record.durationMs / 1000)}s 工具${toolCalls}次 回答${finalText.length}字`
        + (timedOut ? ' [超时]' : '') + '\n')
      resolvePromise(record)
    })

    child.stdin.end(task.prompt, 'utf8')
  })
}

// ── 主 ──
const opts = parseArgs(process.argv.slice(2))
mkdirSync(opts.out, { recursive: true })

const tasks = opts.only === null ? TASKS : TASKS.filter(t => t.id === opts.only)
if (tasks.length === 0) throw new Error('没有匹配的题目: ' + opts.only)
const groups = opts.group === null ? ['a', 'b'] : [opts.group]
for (const g of groups) if (g !== 'a' && g !== 'b') throw new Error('--group 只能是 a 或 b')

writeFileSync(join(opts.out, 'meta.json'), JSON.stringify({
  startedAt: new Date().toISOString(),
  dshRepo: DSH_REPO,
  project: PROJECT,
  elf: ELF,
  overlays: OVERLAY,
  reps: opts.reps,
  timeoutSec: opts.timeoutSec,
  calibration: CALIB,
  tasks: tasks.map(t => ({ id: t.id, title: t.title, checker: t.checker, prompt: t.prompt, expect: t.expect })),
  groups,
}, null, 2), 'utf8')

const total = tasks.length * groups.length * opts.reps
console.log(`输出目录: ${opts.out}`)
console.log(`题目 ${tasks.length} 道 × 组 ${groups.join('/')} × ${opts.reps} 次 = ${total} 次串行运行`)
console.log(`单次超时 ${opts.timeoutSec}s\n`)

let n = 0
for (let rep = 1; rep <= opts.reps; rep++) {
  for (const task of tasks) {
    const order = rep % 2 === 1 ? groups : [...groups].reverse()
    for (const group of order) {
      n++
      console.log(`[${n}/${total}] ${task.id} (${task.title}) 组=${group} rep=${rep}`)
      // 每次运行前把板子拉回同一初值。两组都必须复位，否则测的是起始状态差异。
      await resetBoard()
      // 复位后等固件起来（工程 CLAUDE.md 实测启动耗时 0.2-9 s 都出现过）。
      await new Promise(r => setTimeout(r, 12000))
      await runOnce({ task, group, rep, outDir: opts.out, timeoutSec: opts.timeoutSec })
      // 板子只有一块：留时间让上一个 openocd 彻底释放 J-Link。
      await new Promise(r => setTimeout(r, 3000))
    }
  }
}

console.log(`\n全部完成，共 ${n} 次。下一步：node bench/grade.mjs ${opts.out}`)
