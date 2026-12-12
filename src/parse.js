/**
 * 把 OpenOCD 的文本输出解析成结构化事实。
 *
 * 设计前提：不要按下标配对。经验教训.md 记过一次事故——逐个 mdw 读 13 个标量，
 * 中间一条失败就整体错位一格，每个数都存在、都很像合理值，只有逻辑上互相矛盾。
 * 这里改为：按 echo 分隔行切段，每段自己解析自己的地址行；没有分段的裸输出退回
 * 「地址 -> 值数组」字典，绝不产生一个按顺序排列的平表。
 *
 * @module dsh-openocd/src/parse
 */

/** 地址行，形如 "0x2002e830: 0000000b 000000a6"。 */
const ADDRESS_LINE = /^(0x[0-9a-fA-F]+):((?:\s+[0-9a-fA-F]+)*)\s*$/

/** 分段标记行，形如 "@@label"。 */
const MARKER_LINE = /^@@(.+)$/

/**
 * 把一段输出按 echo 分隔行切段。
 * @param {string} text - openocd 的合并输出。
 * @returns {{label: string|null, lines: string[]}[]} 分段列表。
 */
export function splitSections(text) {
  const sections = [{ label: null, lines: [] }]
  for (const raw of String(text).split(/\r?\n/)) {
    const marker = MARKER_LINE.exec(raw.trim())
    if (marker !== null) {
      sections.push({ label: marker[1], lines: [] })
      continue
    }
    sections[sections.length - 1].lines.push(raw)
  }
  return sections.filter(section => section.label !== null || section.lines.some(line => line.trim() !== ''))
}

/**
 * 从一组输出行里提取所有地址行。
 * @param {string[]} lines - 输出行。
 * @returns {{addr: string, values: number[]}[]} 每个地址一组的读数。
 */
export function parseAddressLines(lines) {
  const out = []
  for (const line of lines) {
    const match = ADDRESS_LINE.exec(line.trim())
    if (match === null) continue
    const trimmed = match[2].trim()
    const values = trimmed === '' ? [] : trimmed.split(/\s+/).map(token => Number.parseInt(token, 16))
    out.push({ addr: match[1].toLowerCase(), values })
  }
  return out
}

/**
 * 按段解析读数。有 label 的段各成一组，没 label 的裸行按地址归组。
 * @param {string} text - openocd 的合并输出。
 * @returns {{label: string, addr: string, values: number[]}[]} 每条读数都自带 label 与 addr。
 */
export function parseReadings(text) {
  const readings = []
  for (const section of splitSections(text)) {
    for (const group of parseAddressLines(section.lines)) {
      readings.push({
        label: section.label === null ? group.addr : section.label,
        addr: group.addr,
        values: group.values,
      })
    }
  }
  return readings
}

/**
 * 找出所有错误行。OpenOCD 的错误不保证走 stderr，前缀也不统一。
 * @param {string} text - openocd 的合并输出。
 * @returns {string[]} 去掉前缀的错误正文。
 */
export function parseErrors(text) {
  const errors = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    const match = /(?:^|\s)Error:\s*(.+)$/.exec(line)
    if (match !== null) {
      errors.push(match[1].trim())
      continue
    }
    // 裸 invalid command name "x" 不带 Error: 前缀，但它是失败。
    // 这里也要处理「命令拼错」这一大类：它既没 Error: 前缀，也不是某条已知模式。
    const bare = /^invalid command name\s+(.+)$/.exec(line)
    if (bare !== null) errors.push('invalid command name ' + bare[1])
  }
  return errors
}

/**
 * 是否出现了烧录成功的标记。
 * @param {string} text - openocd 的合并输出。
 * @returns {boolean} 出现 Verified OK 时为 true。
 */
export function parseVerified(text) {
  return String(text).includes('** Verified OK **')
}

/**
 * 从输出推断板子停在哪。
 *
 * 看不清就给 unknown，不猜——猜错的代价是下一步拿 not halted 去解释一个不存在的 bug。
 * @param {string} text - openocd 的合并输出。
 * @param {string} intent - after-halt / after-run / after-reset-halt / after-reset-run / after-shutdown。
 * @returns {string} running / halted / unknown。
 */
export function inferBoardState(text, intent) {
  const body = String(text)
  const sawHalt = /halted due to debug-request/.test(body)
  const sawError = parseErrors(body).length > 0
  if (intent === 'after-run' || intent === 'after-reset-run') {
    return sawError ? 'unknown' : 'running'
  }
  if (intent === 'after-reset-halt') {
    return sawError && !sawHalt ? 'unknown' : 'halted'
  }
  if (intent === 'after-halt') {
    // 发了 halt 且没有报错，内核就一定停住了：shutdown 不会把它恢复运行。
    // 这里不再要求看到 halt 提示行——init 之后内核本来就已停，显式 halt 未必再打一行。
    return sawError ? 'unknown' : 'halted'
  }
  return sawHalt ? 'halted' : 'unknown'
}

/**
 * 抓停机现场的行，供报告用。
 * @param {string} text - openocd 的合并输出。
 * @returns {string[]} 形如 "xPSR: ... pc: ..." 的行。
 */
export function parseHaltContext(text) {
  return String(text).split(/\r?\n/)
    .filter(line => /xPSR:/.test(line))
    .map(line => line.trim())
}

/**
 * 每条已知失败模式对应一句可执行的判断。
 *
 * 这张表的每一条都在经验教训.md 里有出处；写进工具是为了在模型看到原始 stderr
 * 之前就把「这不是板子坏了」说清楚。
 */
const HINTS = [
  {
    test: /LIBUSB_ERROR_NOT_SUPPORTED/i,
    hint: 'J-Link 被绑回了 Segger 驱动，不是板子坏。OpenOCD 只通过 libusb 走 WinUSB；用 Zadig 把该接口重新绑回 WinUSB。',
  },
  {
    // 更具体的先说：reset run 被拆开是本工程反复踩的那一条。
    test: /invalid command name\s+"?run"?/i,
    hint: 'reset run 被拆成了两条 -c。定型工具不会这么发，只可能来自 ocd_raw —— 请把 reset run 写成一条。',
  },
  {
    test: /invalid command name/i,
    hint: '这条 OpenOCD 不认识这个命令：要么拼错，要么它不在这个版本里。可用命令见 OpenOCD 的 "help" 输出。',
  },
  {
    test: /not halted/i,
    hint: 'resume 落在了没有 halt 过这个核的进程里。单次调用每次都是新进程，resume 必然失败；要在同一个进程里先 halt 再 resume，用 ocd_session。',
  },
  {
    test: /探针已被另一个会话占用|探针正被一个常驻会话占用/,
    hint: '探针是独占设备，同一时刻只能有一个 OpenOCD 进程。先关掉会话再跑一次性工具。',
  },
  {
    test: /couldn'?t open .*\.cfg|Can'?t find target\//i,
    hint: '脚本目录或配置名配错。本机的脚本目录是 E:/software/openocd/openocd/scripts，不是 share/openocd/scripts。',
  },
  {
    test: /address already in use|3333|4444/i,
    hint: '上一个 OpenOCD 进程还活着，端口被占。本插件内部串行化，只有手起进程会撞。',
  },
  {
    test: /No such file or directory/i,
    hint: '路径不对。工程路径常含中文，nm/openocd 拿到绝对路径会失败，工具统一以 ELF 所在目录为 cwd。',
  },
  {
    test: /Debug Adapter has to be specified/i,
    hint: '没有加载 interface 配置就 init 了。检查 openocdPath 与 interfaceConfig 是否被配置覆盖。',
  },
  {
    test: /Unable to open.*\.elf|no such file.*\.elf/i,
    hint: 'ELF 不存在或还没编译。先 make，或检查 elf 参数。',
  },
]

/**
 * 按错误正文查判断表。
 * @param {string} message - 一条错误正文。
 * @returns {string|null} 命中的判断，未命中为 null。
 */
export function hintFor(message) {
  for (const entry of HINTS) {
    if (entry.test.test(message)) return entry.hint
  }
  return null
}

/**
 * 把错误列表加上判断。
 * @param {string[]} errors - 错误正文列表。
 * @returns {{message: string, hint: string|null}[]} 带判断的错误列表。
 */
export function describeErrors(errors) {
  return errors.map(message => ({ message, hint: hintFor(message) }))
}
