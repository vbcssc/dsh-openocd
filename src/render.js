/**
 * 把规范值排成模型读的文本。
 *
 * 呈现必须不抛：它在重放历史调用时也会跑，那里的参数可能来自旧版 schema。
 *
 * @module dsh-openocd/src/render
 */

/**
 * 拼一条命令的缩进块。
 * @param {string[]} commands - 可粘贴的命令行。
 * @returns {string} 缩进文本。
 */
function commandBlock(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return ''
  return commands.map(line => '  ' + line).join('\n')
}

/**
 * 拼错误段。判断比原文重要，所以判断在前。
 * @param {object[]} errors - 带判断的错误。
 * @returns {string} 错误段。
 */
function errorBlock(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return ''
  const lines = errors.map((entry) => {
    const hint = entry.hint === null || entry.hint === undefined ? '' : '\n    → ' + entry.hint
    return '- ' + entry.message + hint
  })
  return '\n错误：\n' + lines.join('\n')
}

/**
 * 拼公共尾部：截断提示、日志路径、命令。
 * @param {object} value - 工具规范值。
 * @returns {string} 尾部文本。
 */
function tailBlock(value) {
  const parts = []
  if (value.truncated === true && typeof value.logPath === 'string') {
    parts.push('\n（输出已截断，完整内容：' + value.logPath + '）')
  } else if (value.truncated === true) {
    parts.push('\n（输出已截断；完整内容未能落盘）')
  }
  const block = commandBlock(value.commands)
  if (block !== '') parts.push('\n实际命令：\n' + block)
  return parts.join('')
}

/**
 * 拼板子状态那一行。unknown 要显式说出来，不能让人以为一切正常。
 * @param {string} state - running / halted / unknown。
 * @returns {string} 一行说明。
 */
function boardStateLine(state) {
  if (state === 'running') return '板子在跑。'
  if (state === 'halted') return '板子停在 halt。'
  return '板子状态未知 —— 下一步若要 resume，先在同一会话里 halt。'
}

/**
 * 烧录结果的呈现。
 * @param {object} args - 模型给的参数（可能来自旧版本）。
 * @param {object} value - 规范值。
 * @returns {object[]} 文本块。
 */
export function renderFlash(args, value) {
  const lines = []
  const verdict = value.verified === true
    ? '烧录成功并校验通过。'
    : value.ok === true
      ? '烧录命令完成，但没有看到校验通过标记。'
      : '烧录失败。'
  lines.push(verdict)
  lines.push('ELF：' + value.elfPath + '（' + String(value.elfBytes) + ' 字节文件大小）')
  if (value.size !== null && value.size !== undefined) {
    lines.push('体积：text ' + String(value.size.text) + ' / data ' + String(value.size.data) + ' / bss ' + String(value.size.bss) + ' 字节')
  }
  lines.push('收尾：' + String(value.after) + '。' + boardStateLine(value.boardState))
  lines.push('退出码：' + String(value.exitCode) + '，耗时 ' + String(value.durationMs) + ' ms。')
  return [{
    type: 'text',
    text: lines.join('\n') + errorBlock(value.errors) + tailBlock(value) + '\n\n原始输出：\n' + String(value.output),
  }]
}

/**
 * 读内存结果的呈现。
 * @param {object} args - 模型给的参数。
 * @param {object} value - 规范值。
 * @returns {object[]} 文本块。
 */
export function renderRead(args, value) {
  const lines = []
  const header = value.ok === true ? '读取完成。' : '读取未完成。'
  lines.push(header + boardStateLine(value.boardState))
  if (Array.isArray(value.resolved) && value.resolved.length > 0) {
    lines.push('符号：' + value.resolved.map(entry => entry.symbol + ' -> ' + entry.addr).join('，'))
  }
  if (Array.isArray(value.unresolved) && value.unresolved.length > 0) {
    // 解不出的符号必须说出来：静默当成 0 会造出一个"读到 0 所以计数器没动"的假结论。
    lines.push('未解析到的符号（没有读、也没有当成 0）：' + value.unresolved.join('，'))
  }
  const multi = Array.isArray(value.samples) && value.samples.length > 1
  if (multi) {
    for (const sample of value.samples) {
      const body = sample.values.map(entry => entry.label + ' = [' + entry.values.map(v => '0x' + (v >>> 0).toString(16)).join(', ') + ']').join('  ')
      lines.push('采样 ' + String(sample.index) + '：' + body)
    }
    if (Array.isArray(value.deltas) && value.deltas.length > 0) {
      const dtext = value.deltas.map(entry => entry.label + ' ' + entry.values.map(v => String(v)).join('/')).join('，')
      lines.push('增量（本次减首次）：' + dtext)
    }
  } else if (Array.isArray(value.regions) && value.regions.length > 0) {
    for (const region of value.regions) {
      const values = Array.isArray(region.values) ? region.values : []
      const shown = values.map(v => '0x' + (v >>> 0).toString(16).padStart(region.width === '8' ? 2 : region.width === '16' ? 4 : 8, '0')).join(' ')
      lines.push(region.label + ' [' + region.addr + ', ' + String(region.count) + 'x' + region.width + '] = ' + shown)
    }
  }
  lines.push('收尾：' + String(value.after) + '，耗时 ' + String(value.durationMs) + ' ms。')
  return [{
    type: 'text',
    text: lines.join('\n') + errorBlock(value.errors) + tailBlock(value) + '\n\n原始输出：\n' + String(value.output),
  }]
}

/**
 * 复位结果的呈现。
 * @param {object} args - 模型给的参数。
 * @param {object} value - 规范值。
 * @returns {object[]} 文本块。
 */
export function renderReset(args, value) {
  const ok = value.ok === true
  const lines = [
    (ok ? '动作完成：' : '动作未完成：') + String(value.mode) + '。',
    boardStateLine(value.boardState),
    '耗时 ' + String(value.durationMs) + ' ms，退出码见下。',
  ]
  return [{
    type: 'text',
    text: lines.join('\n') + errorBlock(value.errors) + tailBlock(value) + '\n\n原始输出：\n' + String(value.output),
  }]
}

/**
 * 原始命令结果的呈现。
 * @param {object} args - 模型给的参数。
 * @param {object} value - 规范值。
 * @returns {object[]} 文本块。
 */
export function renderRaw(args, value) {
  const lines = [
    (value.ok === true ? '命令全部完成。' : '有命令失败。') + boardStateLine(value.boardState),
    '退出码 ' + String(value.exitCode) + '，耗时 ' + String(value.durationMs) + ' ms。',
  ]
  return [{
    type: 'text',
    text: lines.join('\n') + errorBlock(value.errors) + tailBlock(value) + '\n\n原始输出：\n' + String(value.output),
  }]
}

/**
 * 会话状态的呈现。
 *
 * 「还开着」这件事必须每次都出现在模型读的地方 —— 它忘不掉的前提是它看得见。
 * @param {object} session - 会话池的 status 结果。
 * @returns {string} 一行说明。
 */
function sessionStateLine(session) {
  if (session === undefined || session === null || session.open !== true) return '会话：未打开。'
  const parts = ['会话：打开中（' + String(session.sessionId) + '）']
  if (session.pid !== null && session.pid !== undefined) parts.push('pid ' + String(session.pid))
  if (typeof session.uptimeMs === 'number') parts.push('已运行 ' + String(Math.round(session.uptimeMs / 1000)) + ' s')
  if (session.exited === true) parts.push('注意：进程已退出')
  if (session.mine === false) parts.push('注意：属于另一个 agent')
  return parts.join('，') + '。'
}

/**
 * 会话动作结果的呈现。
 * @param {object} args - 模型给的参数。
 * @param {object} value - 规范值。
 * @returns {object[]} 文本块。
 */
export function renderSession(args, value) {
  const action = String(value.action)
  const lines = []
  // 结论行与 value.output 二选一：两者在 close/status 上讲的是同一句话，都写会重复。
  if (action === 'exec') {
    lines.push((value.ok === true ? '命令完成。' : '有命令未正常完成。') + boardStateLine(value.boardState))
    lines.push(String(value.output))
  } else {
    lines.push(String(value.output))
  }
  if (Array.isArray(value.results) && value.results.length > 0) {
    for (const result of value.results) {
      const marker = result.sentinel === 'closed' ? '（连接已断）' : result.sentinel === 'timeout' ? '（等回话超时）' : ''
      const body = result.output === '' ? '（无输出）' : result.output
      lines.push('[' + String(result.command) + '] ' + marker + '\n' + body)
    }
  }
  lines.push(sessionStateLine(value.session))
  return [{
    type: 'text',
    text: lines.join('\n') + errorBlock(value.errors) + tailBlock(value),
  }]
}
