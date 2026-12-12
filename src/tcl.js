/**
 * OpenOCD 的 -c 参数是 Tcl 代码，不是普通 argv。
 *
 * 两种语境必须分开处理：
 *  - argv 语境（openocdPath、-s 的值）：由操作系统传参，反斜杠是普通字符。
 *  - Tcl 语境（-c 的字符串）：反斜杠是转义符，所以路径一律换成正斜杠再包起来。
 *
 * 两者混用是经验教训.md 记过的坑：一个帮助函数同时被用在两种语境里。
 *
 * @module dsh-openocd/src/tcl
 */

/**
 * 把路径换成正斜杠。只用于进 Tcl 语境的字符串。
 * @param {string} value - 原始路径。
 * @returns {string} 正斜杠形式。
 */
export function toTclPath(value) {
  return String(value).replace(/[\\]/g, '/')
}

/**
 * 把一个值包成 Tcl 字面量。
 *
 * 花括号里除了反斜杠与不配对的右花括号都是字面量。这三种情况退回双引号加转义：
 *  - 含反斜杠（花括号不保护反斜杠）
 *  - 花括号不配对
 *  - 以左花括号结尾
 * @param {string} value - 已经是正斜杠形式的字符串。
 * @returns {string} 可直接拼进 -c 的字面量。
 */
export function tclLiteral(value) {
  const text = String(value)
  const opens = (text.match(/[{]/g) || []).length
  const closes = (text.match(/[}]/g) || []).length
  const hasBackslash = text.includes(String.fromCharCode(92))
  if (!hasBackslash && opens === closes && !text.endsWith('{')) return '{' + text + '}'
  const bs = String.fromCharCode(92)
  return '"' + text.split(bs).join(bs + bs).split('"').join(bs + '"') + '"'
}

/**
 * 拼一条 echo 分隔行。
 * @param {string} label - 段标签。
 * @returns {string} Tcl 命令。
 */
export function echoMarker(label) {
  return 'echo ' + tclLiteral('@@' + label)
}

/**
 * 拼一条读内存命令。
 * @param {string} width - 访问宽度，'8' / '16' / '32'，对应 mdb/mdh/mdw。
 * @param {number} addr - 起始地址。
 * @param {number} count - 读多少个。
 * @returns {string} Tcl 命令。
 */
export function memoryReadCommand(width, addr, count) {
  const verb = width === '8' ? 'mdb' : width === '16' ? 'mdh' : 'mdw'
  return verb + ' 0x' + Number(addr).toString(16) + ' ' + String(count)
}
