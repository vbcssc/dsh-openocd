/**
 * 用 arm-none-eabi-nm / size 解析符号与体积。
 *
 * 先 cd 到 ELF 所在目录、只传裸文件名——经验教训.md 记过：路径含中文时
 * nm/openocd 拿到绝对路径会失败（projects/tools/rtt_read.py:32）。这条不是理论，
 * 本机工程路径就带「单片机程序模拟器/安富莱STM32F429调试」。
 *
 * @module dsh-openocd/src/symbols
 */

import { spawn } from 'node:child_process'
import { basename, dirname } from 'node:path'

/**
 * 跑一个外部命令，返回 stdout/stderr/退出码。
 * @param {string} command - 可执行文件。
 * @param {string[]} args - 参数。
 * @param {{cwd?: string, timeoutMs?: number, signal?: AbortSignal}} options - 运行选项。
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean}>} 运行结果。
 */
export function runProcess(command, args, options = {}) {
  const { cwd, timeoutMs = 30000, signal } = options
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    const child = spawn(command, args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      stderr += String(error && error.message ? error.message : error)
      finish(null)
    })
    child.on('close', (code) => finish(code))
    if (signal !== undefined) {
      const onAbort = () => {
        child.kill()
        finish(null)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * 解析 nm 输出，建一张「符号 -> 地址」表。
 * @param {string} text - nm 的 stdout。
 * @returns {Map<string, number>} 符号到地址。
 */
export function parseNmTable(text) {
  const table = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    // 形如 "2001f648 T g_hcd_nak_giveup"；无地址的行（undefined 符号）跳过。
    const match = /^([0-9a-fA-F]{8,16})\s+([A-Za-z?])\s+(\S+)$/.exec(line)
    if (match === null) continue
    table.set(match[3], Number.parseInt(match[1], 16))
  }
  return table
}

/**
 * 解析 size 输出。
 * @param {string} text - arm-none-eabi-size 的 stdout。
 * @returns {{text: number, data: number, bss: number}|null} 三段体积；解析不出时为 null。
 */
export function parseSize(text) {
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+\d+\s+[0-9a-fA-F]+\s+\S+$/.exec(line)
    if (match === null) continue
    return { text: Number(match[1]), data: Number(match[2]), bss: Number(match[3]) }
  }
  return null
}

/**
 * 拼某个工具链程序的绝对路径。
 * @param {string} toolchainBin - 工具链 bin 目录。
 * @param {string} program - 程序名（不含扩展名）。
 * @returns {string} 绝对路径。
 */
export function toolchainProgram(toolchainBin, program) {
  return toolchainBin.replace(/[/]+$/, '') + '/' + program + '.exe'
}

/**
 * 读出全部符号表。
 * @param {object} cfg - 插件配置。
 * @param {string} elfPath - ELF 的绝对路径。
 * @param {AbortSignal|undefined} signal - 取消信号。
 * @returns {Promise<Map<string, number>>} 符号到地址；命令失败时抛错。
 */
export async function readSymbolTable(cfg, elfPath, signal) {
  const nm = toolchainProgram(cfg.toolchainBin, 'arm-none-eabi-nm')
  const result = await runProcess(nm, ['--defined-only', basename(elfPath)], {
    cwd: dirname(elfPath),
    timeoutMs: 60000,
    signal,
  })
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 400)
    throw new Error('arm-none-eabi-nm 失败（退出码 ' + String(result.code) + '）：' + detail)
  }
  return parseNmTable(result.stdout)
}

/**
 * 读出 ELF 的 text/data/bss。
 * @param {object} cfg - 插件配置。
 * @param {string} elfPath - ELF 的绝对路径。
 * @param {AbortSignal|undefined} signal - 取消信号。
 * @returns {Promise<{text: number, data: number, bss: number}|null>} 三段体积；失败时为 null。
 */
export async function readSize(cfg, elfPath, signal) {
  const size = toolchainProgram(cfg.toolchainBin, 'arm-none-eabi-size')
  const result = await runProcess(size, [basename(elfPath)], {
    cwd: dirname(elfPath),
    timeoutMs: 60000,
    signal,
  })
  if (result.code !== 0) return null
  return parseSize(result.stdout)
}
