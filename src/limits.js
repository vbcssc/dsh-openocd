/**
 * 输出截断与落盘。
 *
 * 为什么必须有：会话里 24 次烧录的结果只剩一行 Verified OK，因为命令尾部挂了
 * grep —— 退出码和上下文一起被管道吃掉。工具不能重犯同一个错，所以完整输出一定
 * 落到一个可回读的文件里，返回里给出路径。
 *
 * @module dsh-openocd/src/limits
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * 按字节上限截断文本，保留尾部。
 *
 * 保留尾部而不是头部：OpenOCD 的错误总在最后几行，截掉头只是丢枚举噪音。
 * @param {string} text - 原始输出。
 * @param {number} maxBytes - 上限（字节）。
 * @returns {{text: string, truncated: boolean}} 截断结果。
 */
export function clipOutput(text, maxBytes) {
  const body = String(text)
  // 按 UTF-8 字节量算，但不要从中间切断代理对。
  if (Buffer.byteLength(body, 'utf8') <= maxBytes) return { text: body, truncated: false }
  const buffer = Buffer.from(body, 'utf8')
  const tail = buffer.subarray(buffer.length - maxBytes).toString('utf8')
  const cleaned = tail.slice(tail.indexOf('\n') + 1)
  return { text: '…（前部已省略）\n' + cleaned, truncated: true }
}

/**
 * 把完整输出写到一个临时文件，返回路径。
 * @param {string} label - 文件名前缀。
 * @param {string} text - 完整输出。
 * @returns {Promise<string|null>} 落盘路径；写失败时为 null（不影响主结果）。
 */
export async function spillOutput(label, text) {
  try {
    const dir = join(tmpdir(), 'dsh-openocd')
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(dir, label + '-' + stamp + '.log')
    await writeFile(path, text, 'utf8')
    return path
  } catch {
    // 落盘失败不该让整次调用失败：返回值里照样有截断后的输出。
    return null
  }
}
