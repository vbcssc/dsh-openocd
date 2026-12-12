/**
 * 配置校验与部署默认值。
 *
 * 契约照 cordis 对 Config 的最小要求：Config 的 "~standard".validate(raw) 同步返回
 * { value } 或 { issues }（vendor/cordis/src/fiber.ts），因此这里手写校验器，
 * 不依赖 @deepseek-ai/schemastery。
 *
 * 所有路径都是部署事实（本机的 openocd 不在 share/openocd 下、工具链在 E: 盘），
 * 因此一律走 cordis.yml，不写在代码里当常量。
 *
 * @module dsh-openocd/src/config
 */

/**
 * 部署默认值。取的都是本机实测值；别处部署改 cordis.yml 的同名键即可。
 */
export const BUILTIN_DEFAULTS = {
  /** openocd 可执行文件。 */
  openocdPath: 'E:/software/openocd/bin/openocd.exe',
  /** OpenOCD 脚本目录。本机是 E:/software/openocd/openocd/scripts，不是常见的 share/openocd/scripts。 */
  scriptsPath: 'E:/software/openocd/openocd/scripts',
  /** 调试器配置，相对 scriptsPath。 */
  interfaceConfig: 'interface/jlink.cfg',
  /** 目标配置，相对 scriptsPath。 */
  targetConfig: 'target/stm32f4x.cfg',
  /** 传输层选择。 */
  transport: 'swd',
  /** adapter speed（kHz）。null 表示沿用 interface 配置里的速度。 */
  adapterSpeedKHz: null,
  /** arm-none-eabi-nm / arm-none-eabi-size 所在目录。 */
  toolchainBin: 'E:/software/arm-gnu-toolchain/arm-gnu-toolchain-15.2.rel1-mingw-w64-x86_64-arm-none-eabi/bin',
  /** 省略 elf 参数时的落点。null 表示必须显式给。 */
  defaultElf: null,
  /** 每个会话 init 之后追加的 -c 命令。 */
  extraInitCmds: [],
  /** 允许 ocd_raw。关掉只留三个定型工具。 */
  allowRaw: true,
  /** 烧录的默认超时。实测最长一次 186 s，默认值必须高于它。 */
  defaultFlashTimeoutMs: 180000,
  /** 短命令（读、复位、原始命令）的默认超时。 */
  defaultCommandTimeoutMs: 30000,
  /** 返回给模型的输出上限（字节）。超出部分截断，完整文本落盘。 */
  maxOutputBytes: 8192,
  /** 单次读取的总字数上限，防止 count 写错把内存全拖出来。 */
  maxReadWords: 8192,
}

/**
 * 造一条配置问题。
 * @param {string[]} path - 字段路径。
 * @param {string} message - 可直接呈现的说明。
 * @returns {{path: string[], message: string}} 该问题。
 */
function issue(path, message) {
  return { path, message }
}

/**
 * 判断是否为普通对象。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断是否为非空字符串。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是非空字符串时为 true。
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 校验部署配置并填入默认值。
 * @param {unknown} raw - cordis.yml 里的 config 对象。
 * @returns {{ok: true, value: object} | {ok: false, issues: {path: string[], message: string}[]}} 校验结果。
 */
export function validateConfig(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: { ...BUILTIN_DEFAULTS } }
  if (!isPlainObject(raw)) return { ok: false, issues: [issue([], '插件 config 必须是一个映射')] }

  const issues = []
  for (const key of Object.keys(raw)) {
    if (!(key in BUILTIN_DEFAULTS)) {
      issues.push(issue([key], '未知的配置键 ' + key + '；允许的是 ' + Object.keys(BUILTIN_DEFAULTS).join(' / ')))
    }
  }

  const value = { ...BUILTIN_DEFAULTS, ...raw }

  for (const key of ['openocdPath', 'scriptsPath', 'interfaceConfig', 'targetConfig', 'transport', 'toolchainBin']) {
    if (!isNonEmptyString(value[key])) issues.push(issue([key], key + ' 必须是非空字符串'))
  }
  // 反斜杠进 -c 字符串会被 Tcl 当转义吃掉，这里直接拒掉，不让它到运行时才炸。
  for (const key of ['openocdPath', 'scriptsPath', 'defaultElf']) {
    if (isNonEmptyString(value[key]) && value[key].includes(String.fromCharCode(92))) {
      issues.push(issue([key], key + ' 请用正斜杠；反斜杠在 Tcl 与 argv 两种语境里都是转义符'))
    }
  }
  if (value.defaultElf !== null && !isNonEmptyString(value.defaultElf)) {
    issues.push(issue(['defaultElf'], 'defaultElf 必须是字符串或 null'))
  }
  if (value.adapterSpeedKHz !== null && (!Number.isSafeInteger(value.adapterSpeedKHz) || value.adapterSpeedKHz < 1)) {
    issues.push(issue(['adapterSpeedKHz'], 'adapterSpeedKHz 必须是正整数或 null'))
  }
  if (!Array.isArray(value.extraInitCmds) || value.extraInitCmds.some(entry => !isNonEmptyString(entry))) {
    issues.push(issue(['extraInitCmds'], 'extraInitCmds 必须是非空字符串数组'))
  }
  if (typeof value.allowRaw !== 'boolean') {
    issues.push(issue(['allowRaw'], 'allowRaw 必须是布尔值'))
  }
  for (const key of ['defaultFlashTimeoutMs', 'defaultCommandTimeoutMs', 'maxOutputBytes', 'maxReadWords']) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 1) {
      issues.push(issue([key], key + ' 必须是正整数，得到 ' + JSON.stringify(value[key])))
    }
  }
  // 输出上限太小会把唯一有用的那行错误截掉；这是「看起来跑成功但什么都没拿到」的经典形状。
  if (Number.isSafeInteger(value.maxOutputBytes) && value.maxOutputBytes < 512) {
    issues.push(issue(['maxOutputBytes'], 'maxOutputBytes 不能小于 512，否则错误行会被截掉'))
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, value }
}
