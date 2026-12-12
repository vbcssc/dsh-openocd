/**
 * 一次 OpenOCD 调用 = 一个进程。
 *
 * 为什么不常驻：经验教训.md 记过「一旦要抓 USB 包或跑串行交互，整个进程里不要再调
 * OpenOCD」——常驻会话会静默冻住 USART1 的 DMA。所以每个工具调用只起一个进程，
 * 由它自己把现场做完再退出。
 *
 * 两个语境分开拼：
 *  - argv：openocdPath、-s 的值、-f 的值。反斜杠是普通字符。
 *  - Tcl：-c 的字符串。反斜杠是转义符，路径必须换正斜杠。
 *
 * @module dsh-openocd/src/session
 */

import { toTclPath } from './tcl.js'
import { runProcess } from './symbols.js'

/**
 * 拼一个会话的 argv。
 *
 * init 与 shutdown 由这里统一补，调用方只给「中间那几条」——这样 ocd_raw 也不可能
 * 漏掉 shutdown 把进程挂住。
 * @param {object} cfg - 插件配置。
 * @param {{cmds: string[], extraArgs?: string[]}} plan - 中间的 -c 命令。
 * @returns {string[]} 完整的 argv。
 */
export function buildArgv(cfg, plan) {
  const argv = [cfg.openocdPath, '-s', toTclPath(cfg.scriptsPath)]
  if (cfg.interfaceConfig !== '') argv.push('-f', cfg.interfaceConfig)
  if (cfg.transport !== '') argv.push('-c', 'transport select ' + cfg.transport)
  if (cfg.adapterSpeedKHz !== null) argv.push('-c', 'adapter speed ' + String(cfg.adapterSpeedKHz))
  if (cfg.targetConfig !== '') argv.push('-f', cfg.targetConfig)
  argv.push('-c', 'init')
  for (const cmd of cfg.extraInitCmds) argv.push('-c', cmd)
  for (const cmd of plan.cmds) argv.push('-c', cmd)
  argv.push('-c', 'shutdown')
  return argv
}

/**
 * 跑一次 OpenOCD，返回原始文本与退出码。
 *
 * 输出走管道（不是临时文件）：OpenOCD 的错误与 stdout 交错，分开读会把顺序丢掉；
 * 这里把两股合并成一串，解析时按行处理。
 * @param {object} cfg - 插件配置。
 * @param {{cmds: string[], timeoutMs?: number, signal?: AbortSignal, cwd?: string}} plan - 要执行的命令。
 * @returns {Promise<{exitCode: number|null, output: string, timedOut: boolean, argv: string[], durationMs: number}>} 会话结果。
 */
export async function runSession(cfg, plan) {
  const argv = buildArgv(cfg, plan)
  const timeoutMs = plan.timeoutMs ?? cfg.defaultCommandTimeoutMs
  const started = Date.now()
  const result = await runProcess(cfg.openocdPath, argv.slice(1), {
    cwd: plan.cwd,
    timeoutMs,
    signal: plan.signal,
  })
  const output = result.stdout + (result.stderr === '' ? '' : '\n' + result.stderr)
  return {
    exitCode: result.code,
    output,
    timedOut: result.timedOut,
    argv,
    durationMs: Date.now() - started,
  }
}

/**
 * 把 argv 还原成一条可复制的命令行，供报告与复现用。
 * @param {string[]} argv - 完整 argv。
 * @returns {string} 可读命令。
 */
export function formatCommand(argv) {
  return argv.map((part) => {
    if (part === '') return '""'
    return /[\s"^&|<>()]/.test(part) ? '"' + part.split('"').join('\\"') + '"' : part
  }).join(' ')
}
