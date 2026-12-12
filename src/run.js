/**
 * 四个工具的执行逻辑。
 *
 * 每个函数返回规范值（过 output.schema），不返回文本 —— 文本由 render.js 拼。
 * 失败分两种：
 *  - 基础设施失败（找不到 ELF、nm 跑不起来）→ 抛错，让注册表报 isError。
 *  - 板子/OpenOCD 层面的非理想结果（校验没过、退出码 1）→ 正常返回，ok=false，
 *    因为"烧录失败"是一个需要模型看见并判断的结论，不是一个异常。
 *
 * @module dsh-openocd/src/run
 */

import { stat, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import {

  describeErrors,
  inferBoardState,
  parseAddressLines,
  parseErrors,
  parseVerified,
  splitSections,
} from './parse.js'
import { clipOutput, spillOutput } from './limits.js'
import { echoMarker, memoryReadCommand } from './tcl.js'
import { formatCommand, runSession } from './session.js'
import { readSize, readSymbolTable } from './symbols.js'

/** 样本分隔标记的前缀；后接样本序号。取一个区域标签不可能撞上的写法。 */
const SAMPLE_MARKER = 'dsh-openocd sample '

/**
 * 按最后一条改变运行状态的命令，推出这次会话期望的收尾状态。
 *
 * 一条 raw 序列里可能先 halt 再 resume；只看「出现过 halt 吗」会答错，
 * 所以这里从后往前找第一条能决定状态的命令。
 *
 * @param {string[]} cmds - 已经发出去的 Tcl 命令。
 * @returns {string} inferBoardState 认识的 intent。
 */
export function lastStateIntent(cmds) {
  for (let index = cmds.length - 1; index >= 0; index -= 1) {
    const cmd = String(cmds[index]).trim()
    if (/^reset\s+run\b/.test(cmd)) return 'after-reset-run'
    if (/^reset\s+halt\b/.test(cmd)) return 'after-reset-halt'
    if (/^resume\b/.test(cmd)) return 'after-run'
    if (/^halt\b/.test(cmd)) return 'after-halt'
    if (/^reset\b/.test(cmd)) return 'after-reset-run'
  }
  return 'after-shutdown'
}

/**
 * 把模型给的路径解析成绝对路径。
 * @param {string} path - 模型给的路径。
 * @param {string} workdir - 会话工作目录。
 * @returns {string} 绝对路径（正斜杠）。
 */
export function resolvePath(path, workdir) {
  const base = isAbsolute(path) ? path : resolve(workdir, path)
  return base.replace(/[\\]/g, '/')
}

/**
 * 取 ELF 路径：参数优先，其次配置，都没有就报错。
 * @param {object} cfg - 插件配置。
 * @param {string|undefined} given - 模型给的路径。
 * @param {string} workdir - 会话工作目录。
 * @returns {string} 绝对路径。
 */
export function pickElf(cfg, given, workdir) {
  if (typeof given === 'string' && given.trim() !== '') return resolvePath(given, workdir)
  if (typeof cfg.defaultElf === 'string' && cfg.defaultElf.trim() !== '') return resolvePath(cfg.defaultElf, workdir)
  throw new Error('没有可烧录的 ELF：请给 elf 参数，或在插件配置里设 defaultElf。')
}

/**
 * 确认 ELF 存在并取文件大小。
 * @param {string} elfPath - 绝对路径。
 * @returns {Promise<number>} 文件字节数。
 */
export async function elfBytes(elfPath) {
  try {
    const info = await stat(elfPath)
    if (!info.isFile()) throw new Error('not a file')
    return info.size
  } catch {
    throw new Error('ELF 不存在或不可读：' + elfPath + '。先编译，或检查路径。')
  }
}

/**
 * 把会话结果包装成公共字段（不含 ok 与 boardState，那两个由各工具自己判）。
 *
 * 返回的对象里 errors 已经带上 hint；调用方把它原样展开，不要再自己造一份或
 * 在后面再写一次 errors —— 那样会把带 hint 的这份覆盖掉。
 *
 * @param {object} cfg - 插件配置。
 * @param {object} session - runSession 的结果。
 * @param {string} label - 落盘文件名前缀。
 * @returns {Promise<{durationMs: number, truncated: boolean, logPath: string|null, errors: object[], output: string, commands: string[]}>} 公共字段。
 */
export async function commonFields(cfg, session, label) {
  const clipped = clipOutput(session.output, cfg.maxOutputBytes)
  const logPath = clipped.truncated ? await spillOutput(label, session.output) : null
  return {
    durationMs: session.durationMs,
    truncated: clipped.truncated,
    logPath,
    errors: describeErrors(parseErrors(session.output)),
    output: clipped.text,
    commands: [formatCommand(session.argv)],
  }
}

/**
 * 烧录。
 * @param {object} cfg - 插件配置。
 * @param {object} args - 工具参数。
 * @param {object} deps - 依赖（workdir、队列、信号）。
 * @returns {Promise<object>} ocd_flash 的规范值。
 */
export async function runFlash(cfg, args, deps) {
  const elfPath = pickElf(cfg, args.elf, deps.workdir)
  const bytes = await elfBytes(elfPath)
  const verify = args.verify !== false
  const after = typeof args.after === 'string' ? args.after : 'run'
  const sizeReport = args.sizeReport !== false
  const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : cfg.defaultFlashTimeoutMs

  const cmds = ['reset', 'halt', 'program ' + '{' + elfPath + '}' + (verify ? ' verify' : '')]
  let intent = 'after-shutdown'
  if (after === 'run') {
    cmds.push('reset run')
    intent = 'after-reset-run'
  } else if (after === 'halt') {
    cmds.push('reset halt')
    intent = 'after-reset-halt'
  }

  const session = await deps.queue.run(() => runSession(cfg, { cmds, timeoutMs, signal: deps.signal, cwd: deps.workdir }))
  const common = await commonFields(cfg, session, 'flash')
  const errors = common.errors
  const verified = parseVerified(session.output)
  // 判定成功要三件事同时成立：退出码 0、没有错误行、校验通过（若要求校验）。
  // 只看出现在输出里的 Verified OK 会在"先烧成功、后面 reset 失败"时误判成功。
  const ok = session.exitCode === 0 && errors.length === 0 && (!verify || verified)

  const size = sizeReport ? await readSize(cfg, elfPath, deps.signal) : null
  return {
    ok,
    boardState: inferBoardState(session.output, ok ? intent : 'after-shutdown'),
    ...common,
    errors,
    elfPath,
    elfBytes: bytes,
    verified,
    exitCode: session.exitCode,
    after,
    size,
  }
}

/**
 * 读内存。
 * @param {object} cfg - 插件配置。
 * @param {object} args - 工具参数。
 * @param {object} deps - 依赖。
 * @returns {Promise<object>} ocd_read 的规范值。
 */
export async function runRead(cfg, args, deps) {
  const symbols = Array.isArray(args.symbols) ? args.symbols : []
  const rawRegions = Array.isArray(args.regions) ? args.regions : []
  const samples = typeof args.samples === 'number' && args.samples > 0 ? Math.floor(args.samples) : 1
  const intervalMs = typeof args.intervalMs === 'number' && args.intervalMs >= 0 ? Math.floor(args.intervalMs) : 1000
  const after = typeof args.after === 'string' ? args.after : 'resume'

  // 要读的东西：符号各一个 32 位字，加上显式区间。
  const regions = []
  const resolved = []
  const unresolved = []
  if (symbols.length > 0) {
    const elfPath = pickElf(cfg, args.elf, deps.workdir)
    await elfBytes(elfPath)
    const table = await readSymbolTable(cfg, elfPath, deps.signal)
    for (const name of symbols) {
      const addr = table.get(name)
      if (addr === undefined) {
        unresolved.push(name)
        continue
      }
      const hex = '0x' + addr.toString(16)
      resolved.push({ symbol: name, addr: hex })
      regions.push({ label: name, addr: hex, width: '32', count: 1 })
    }
  }
  for (const region of rawRegions) {
    const addr = String(region.addr).startsWith('0x') ? String(region.addr) : '0x' + String(region.addr)
    const width = region.width === '8' || region.width === '16' ? region.width : '32'
    const count = typeof region.count === 'number' && region.count > 0 ? Math.floor(region.count) : 1
    regions.push({
      label: typeof region.label === 'string' && region.label !== '' ? region.label : addr,
      addr,
      width,
      count,
    })
  }
  if (regions.length === 0) {
    // 没东西可读时说清楚，不要起一个空会话：空会话也会占用调试器。
    throw new Error('没有要读的目标：给 symbols 或 regions 至少一个。')
  }
  const total = regions.reduce((sum, region) => sum + region.count, 0)
  if (total > cfg.maxReadWords) {
    throw new Error('本次要读 ' + String(total) + ' 个字，超过上限 ' + String(cfg.maxReadWords) + '。缩小 count，或提高配置里的 maxReadWords。')
  }

  /**
   * 拼一轮读取的命令：先打一个样本标记，再每个区间一条标签 + 一条读命令。
   *
   * 样本标记是切分依据：多采样时同一批 label 会出现 N 次，靠"第几次出现"去切
   * 会在某轮少一行时整体错位——那正是经验教训.md 里"逐个读标量会错位"的同一种错。
   *
   * @param {number} index - 从 1 开始的样本序号。
   * @returns {string[]} Tcl 命令。
   */
  const sampleCommands = (index) => {
    const cmds = []
    for (const region of regions) {
      cmds.push(echoMarker(region.label))
      cmds.push(memoryReadCommand(region.width, Number(region.addr), region.count))
    }
    return [echoMarker(SAMPLE_MARKER + index), ...cmds]
  }

  const cmds = ['halt']
  for (let index = 1; index <= samples; index += 1) {
    cmds.push(...sampleCommands(index))
    if (index < samples) {
      // 采样之间必须真的放开 CPU，否则计数器不会动；sleep 在 OpenOCD 里是毫秒。
      cmds.push('resume')
      cmds.push('sleep ' + String(intervalMs))
      cmds.push('halt')
    }
  }
  if (after === 'resume') cmds.push('resume')

  const timeoutMs = typeof args.timeoutMs === 'number'
    ? args.timeoutMs
    : cfg.defaultCommandTimeoutMs + samples * intervalMs
  const session = await deps.queue.run(() => runSession(cfg, { cmds, timeoutMs, signal: deps.signal, cwd: deps.workdir }))
  const output = session.output

  // 按样本标记切分。没见到标记（旧输出或异常）就给一个空样本，让"没读到"这件事可见。
  const buckets = []
  let bucket = null
  for (const section of splitSections(output)) {
    if (section.label !== null && section.label.startsWith(SAMPLE_MARKER)) {
      bucket = { index: buckets.length + 1, values: [] }
      buckets.push(bucket)
      continue
    }
    if (bucket === null || section.label === null) continue
    const group = parseAddressLines(section.lines)[0]
    if (group === undefined) continue
    bucket.values.push({ label: section.label, values: group.values })
  }
  const finalSamples = buckets.length > 0
    ? buckets
    : [{ index: 1, values: [] }]

  // 增量只取首末两轮：中间轮次不该参与，也不该被平均掉。
  const deltas = samples > 1 && finalSamples.length > 1
    ? regions.map((region) => {
        const first = finalSamples[0].values.find(entry => entry.label === region.label)?.values ?? []
        const last = finalSamples[finalSamples.length - 1].values.find(entry => entry.label === region.label)?.values ?? []
        return {
          label: region.label,
          values: last.map((value, position) => value - (first[position] ?? 0)),
        }
      })
    : null

  const common = await commonFields(cfg, session, 'read')
  const errors = common.errors
  return {
    ok: session.exitCode === 0 && errors.length === 0,
    boardState: inferBoardState(output, after === 'resume' ? 'after-run' : 'after-halt'),
    ...common,
    errors,
    resolved,
    unresolved,
    regions: regions.map((region) => ({
      label: region.label,
      addr: region.addr,
      width: region.width,
      count: region.count,
      values: finalSamples.length > 0
        ? (finalSamples[0].values.find(entry => entry.label === region.label)?.values ?? [])
        : [],
    })),
    samples: finalSamples,
    deltas,
    after,
  }
}

/**
 * 复位 / halt。
 *
 * 只保留三种**幂等**动作：从运行态或停机态出发都不会报错，所以调用方不必先知道
 * 板子现在什么状态。`resume` 被排除在外 —— 实测（2026-12-03）新进程发 `resume`
 * 必然 `Error: not halted`，它只在同一个进程里跟在自己的 halt 之后才有意义，
 * 那条路属于 ocd_session。
 * @param {object} cfg - 插件配置。
 * @param {object} args - 工具参数。
 * @param {object} deps - 依赖。
 * @returns {Promise<object>} ocd_reset 的规范值。
 */
export async function runReset(cfg, args, deps) {
  const mode = typeof args.mode === 'string' ? args.mode : 'reset-run'
  const settleMs = typeof args.settleMs === 'number' && args.settleMs > 0 ? Math.floor(args.settleMs) : 0
  // 整条命令作为**一条** -c：把 reset run 拆成两条会得到 invalid command name "run"。
  const command = mode === 'reset-halt' ? 'reset halt' : mode === 'halt' ? 'halt' : 'reset run'
  const cmds = [command]
  if (settleMs > 0) cmds.push('sleep ' + String(settleMs))
  const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : cfg.defaultCommandTimeoutMs + settleMs
  const session = await deps.queue.run(() => runSession(cfg, { cmds, timeoutMs, signal: deps.signal, cwd: deps.workdir }))
  const common = await commonFields(cfg, session, 'reset')
  const errors = common.errors
  const intent = command === 'reset halt' ? 'after-reset-halt' : command === 'halt' ? 'after-halt' : 'after-reset-run'
  return {
    ok: session.exitCode === 0 && errors.length === 0,
    boardState: inferBoardState(session.output, intent),
    ...common,
    errors,
    mode: command.replace(' ', '-'),
    settleMs,
  }
}

/**
 * 会话动作：open / exec / close / status。
 * @param {object} cfg - 插件配置。
 * @param {object} args - 工具参数。
 * @param {object} deps - 依赖（workdir、会话池、agent）。
 * @returns {Promise<object>} ocd_session 的规范值。
 */
export async function runSessionAction(cfg, args, deps) {
  const action = typeof args.action === 'string' ? args.action : 'status'
  const pool = deps.pool

  if (action === 'open') {
    const session = await pool.open(deps.agent, { cwd: deps.workdir })
    return {
      ok: true,
      boardState: 'unknown',
      durationMs: 0,
      truncated: false,
      logPath: null,
      errors: [],
      output: '常驻 OpenOCD 已启动，pid ' + String(session.pid) + '。',
      commands: [],
      action,
      results: [],
      session: pool.status(deps.agent),
    }
  }

  if (action === 'exec') {
    const given = Array.isArray(args.cmds) ? args.cmds.filter(cmd => typeof cmd === 'string' && cmd.trim() !== '') : []
    if (given.length === 0) throw new Error('exec 需要 cmds：一条 OpenOCD Tcl 命令一个元素。')
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : cfg.defaultCommandTimeoutMs
    const started = Date.now()
    const { results } = await pool.exec(deps.agent, given, timeoutMs)
    const allOutput = results.map(entry => entry.output).join('\n')
    const errors = describeErrors(parseErrors(allOutput))
    // OpenOCD 的 telnet 服务端会静默丢掉非 ASCII 字节：实测发
    // `dump_image .../中文测试.raw` 后，回显变成 `.../.raw`，文件也写到那个名字上，
    // 而且没有任何错误。同一条命令走 argv（一次性进程）是对的。这里不做「悄悄换成
    // 别的路径」这种补救 —— 那会让模型以为写成功了；只如实报告并指路。
    const nonAscii = given.filter(cmd => /[^\x00-\x7F]/.test(cmd))
    if (nonAscii.length > 0) {
      errors.push({
        message: '这些命令含非 ASCII 字符，OpenOCD 的 telnet 通道会静默丢掉它们：'
          + nonAscii.map(cmd => JSON.stringify(cmd.slice(0, 60))).join('、'),
        hint: '改用 ocd_raw（一次性进程走 argv，中文路径实测可用），或把路径换成纯 ASCII 的临时目录。别在这个会话里继续用中文路径，它不会报错但会写错文件名。',
      })
    }
    const sentinels = results.filter(entry => entry.sentinel !== null)
    return {
      ok: errors.length === 0 && sentinels.length === 0,
      // 按最后一条改变运行状态的命令推断，理由同 runRaw：一次 exec 里 halt 完再
      // resume 时，「出现过 halt 吗」会给出错误答案。
      boardState: inferBoardState(allOutput, lastStateIntent(given)),
      durationMs: Date.now() - started,
      truncated: false,
      logPath: null,
      errors,
      output: allOutput,
      commands: given,
      action,
      results,
      session: pool.status(deps.agent),
    }
  }

  if (action === 'close') {
    const result = await pool.close(deps.agent)
    return {
      ok: result.clean,
      boardState: 'unknown',
      durationMs: 0,
      truncated: false,
      logPath: null,
      errors: result.note === null ? [] : [{ message: result.note, hint: null }],
      output: result.wasOpen ? '会话已关闭。' : '当前没有打开的会话（close 是幂等的）。',
      commands: [],
      action,
      results: [],
      session: pool.status(deps.agent),
      wasOpen: result.wasOpen,
      clean: result.clean,
      note: result.note,
    }
  }

  const status = pool.status(deps.agent)
  return {
    ok: true,
    boardState: 'unknown',
    durationMs: 0,
    truncated: false,
    logPath: null,
    errors: [],
    output: status.open === true
      ? '有一个打开的会话：' + String(status.sessionId) + (status.mine === true ? '（属于你）。' : '（属于另一个 agent）。')
      : '当前没有打开的会话。',
    commands: [],
    action: 'status',
    results: [],
    session: status,
  }
}

/**
 * 原始命令。
 * @param {object} cfg - 插件配置。
 * @param {object} args - 工具参数。
 * @param {object} deps - 依赖。
 * @returns {Promise<object>} ocd_raw 的规范值。
 */
export async function runRaw(cfg, args, deps) {
  if (cfg.allowRaw !== true) {
    throw new Error('ocd_raw 已被配置关掉（allowRaw: false）。')
  }
  const given = Array.isArray(args.cmds) ? args.cmds.filter(cmd => typeof cmd === 'string' && cmd.trim() !== '') : []
  if (given.length === 0) throw new Error('cmds 不能为空。')
  const cmds = args.haltFirst === true ? ['halt', ...given] : [...given]
  const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : cfg.defaultCommandTimeoutMs
  const session = await deps.queue.run(() => runSession(cfg, { cmds, timeoutMs, signal: deps.signal, cwd: deps.workdir }))
  const common = await commonFields(cfg, session, 'raw')
  const errors = common.errors
  return {
    ok: session.exitCode === 0 && errors.length === 0,
    // 按**最后一条改变运行状态的命令**推断，而不是「出现过 halt 吗」：
    // 一次 raw 里 halt 完再 resume 时，前者会给出错误答案。
    // 没有这类命令时按 shutdown 处理（内核通常已被 init 停住）。
    boardState: inferBoardState(session.output, lastStateIntent(cmds)),
    ...common,
    errors,
    exitCode: session.exitCode,
  }
}
