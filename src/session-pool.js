/**
 * 常驻 OpenOCD 会话池 —— 让「halt → 读 → resume」跨调用保持在同一进程里。
 *
 * 为什么需要它：一次性进程模型下，每次调用都是 `init ... shutdown`，内核状态不跨
 * 调用存在。实测（2026-12-03）：新进程里发 `resume` 必然 `Error: not halted`，
 * `context restore failed`；而同一会话内 `halt → resume → halt` 读 pc 会变
 * （0803602c → 08007988），说明核真的跑过。连续调试只能靠常驻会话。
 *
 * 三条硬约束，都来自工程的 CLAUDE.md / 经验教训.md，不是设计偏好：
 *
 * 1. **绝不对 openocd 用 `taskkill /F`** —— 会把 J-Link 卡死，只能物理拔插 USB 才
 *    恢复。所以 stop() 只发 telnet `shutdown`，发不动就如实报告，绝不 kill。
 * 2. **探针是独占设备**。同一时刻只允许一个会话；别的 agent 或一次性工具要动探针，
 *    必须先关掉现存会话。
 * 3. **不设空闲超时**。模型可能开着会话等用户回复，用户去忙别的。清理交给
 *    agent 销毁与幂等 close，不靠计时器 —— 计时器会把用户正在用的现场掐掉。
 *
 * telnet 协议细节：OpenOCD 会发 IAC 协商字节（实测探针里是 0xFF 0xFD 0x03 之类），
 * 不剥掉会混进命令输出，所以收发都过一层过滤。
 *
 * @module dsh-openocd/src/session-pool
 */

import { spawn } from 'node:child_process'
import { createServer, createConnection } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { toTclPath } from './tcl.js'

/** telnet IAC（Interpret As Command）。 */
const IAC = 0xFF
/** IAC 之后带一个选项字节的命令：WILL / WONT / DO / DONT。 */
const IAC_WITH_OPTION_MIN = 251
const IAC_WITH_OPTION_MAX = 254
/** 提示符；OpenOCD 每条命令处理完就打它。 */
const PROMPT = '> '

/**
 * 找一个空闲 TCP 端口。
 *
 * 让操作系统分配，避免固定 3333/4444 与用户手起的 openocd 相撞。
 * @returns {Promise<number>} 端口号。
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('无法分配空闲端口'))))
    })
  })
}

/**
 * 造一个 telnet 过滤函数：剥掉 IAC 协商字节。
 *
 * 跨 chunk 的 UTF-8 用 StringDecoder 兜住，避免把多字节字符切坏。
 * @returns {(chunk: Buffer) => string} 把原始字节转成干净文本。
 */
function makeTelnetFilter() {
  const decoder = new StringDecoder('utf8')
  // 跨 chunk 的 IAC 序列：记录本 chunk 里还剩几个字节要丢。
  let skip = 0
  return (chunk) => {
    const kept = Buffer.allocUnsafe(chunk.length)
    let size = 0
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index]
      if (skip > 0) { skip -= 1; continue }
      if (byte !== IAC) { kept[size] = byte; size += 1; continue }
      const next = chunk[index + 1]
      if (next === undefined) { skip = 0; continue }
      if (next === IAC) { kept[size] = IAC; size += 1; index += 1; continue }
      if (next >= IAC_WITH_OPTION_MIN && next <= IAC_WITH_OPTION_MAX) { skip = 1; index += 1; continue }
      index += 1
    }
    return decoder.write(kept.subarray(0, size))
  }
}

/**
 * 一个 telnet 控制连接，逐条发命令并按提示符收块。
 *
 * 同步方式的取舍：OpenOCD 的 telnet 是逐行读、逐条执行、打 `> ` 提示符，但它不做
 * 行编辑回显（实测：发 `resume` 只回 `resume` 这一行回显 + 提示符）。因此判据是
 * 「这一批输出里出现了提示符」，而不是等某个字节精确位置。
 */
class TelnetClient {
  /**
   * @param {number} port - 本会话的 telnet 端口。
   */
  constructor(port) {
    this.port = port
    this.socket = null
    this.buffer = ''
    this.waiter = null
    this.closed = false
    this.filter = makeTelnetFilter()
  }

  /**
   * 连上端口；OpenOCD 启动需要时间，这里轮询重试。
   * @param {number} timeoutMs - 最多等多久。
   * @returns {Promise<void>} 连上后结算。
   */
  connect(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    const attempt = () => new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: this.port })
      let settled = false
      socket.once('connect', () => {
        if (settled) return
        settled = true
        this.socket = socket
        socket.on('data', (chunk) => this.onData(chunk))
        socket.on('close', () => { this.closed = true; this.releaseWaiter('\u0000CLOSED') })
        socket.on('error', () => { this.closed = true })
        resolve()
      })
      socket.once('error', (error) => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(error)
      })
    })

    return (async () => {
      for (;;) {
        try {
          await attempt()
          // 丢掉开场横幅与它带的提示符，让第一条命令从干净状态开始。
          await new Promise(resolve => setTimeout(resolve, 400))
          this.buffer = ''
          return
        } catch (error) {
          if (Date.now() >= deadline) {
            throw new Error('连不上 OpenOCD 的 telnet 端口 ' + String(this.port) + '：' + String(error && error.message ? error.message : error))
          }
          await new Promise(resolve => setTimeout(resolve, 120))
        }
      }
    })()
  }

  /**
   * 收到一段数据。
   * @param {Buffer} chunk - 原始字节。
   * @returns {void}
   */
  onData(chunk) {
    this.buffer += this.filter(chunk)
    if (this.waiter !== null && this.buffer.includes(PROMPT)) {
      this.releaseWaiter(this.buffer)
    }
  }

  /**
   * 结算等待中的命令。
   *
   * 只取到**第一个**提示符为止：残留的第二段输出留给下一次读取，不会被误当成
   * 下一条命令的结果。
   * @param {string} text - 当前累积文本。
   * @returns {void}
   */
  releaseWaiter(text) {
    const waiter = this.waiter
    if (waiter === null) return
    this.waiter = null
    clearTimeout(waiter.timer)
    const at = text.indexOf(PROMPT)
    const response = at === -1 ? text : text.slice(0, at)
    // 提示符之后可能还跟着下一段数据；留着，别丢。
    this.buffer = at === -1 ? '' : text.slice(at + PROMPT.length)
    waiter.resolve(response)
  }

  /**
   * 发一条命令并等提示符。
   *
   * 这是**单条命令的响应上限**，不是空闲超时：会话空着多久都不关，只有「发了命令
   * 却等不到回话」才算异常。烧录这类长命令由调用方给更长的 timeoutMs。
   * @param {string} command - Tcl 命令，一行。
   * @param {number} timeoutMs - 等回话的上限。
   * @returns {Promise<string>} 去掉回显与提示符后的输出。
   */
  send(command, timeoutMs) {
    return new Promise((resolve) => {
      if (this.closed || this.socket === null) {
        resolve('\u0000CLOSED')
        return
      }
      // 上一条命令残留的输出先丢掉，只保留缓冲里已有的内容到第一个提示符之后。
      this.buffer = ''
      const timer = setTimeout(() => {
        const waiter = this.waiter
        this.waiter = null
        this.buffer = ''
        if (waiter !== null) waiter.resolve('\u0000TIMEOUT')
      }, timeoutMs)
      this.waiter = { resolve, timer }
      this.socket.write(command + '\n')
    })
  }

  /**
   * 断开控制连接（不代表进程已退出）。
   * @returns {void}
   */
  disconnect() {
    this.closed = true
    if (this.socket !== null) {
      this.socket.removeAllListeners('data')
      this.socket.destroy()
      this.socket = null
    }
  }
}

/**
 * 把一条命令的输出清理成可读文本：去掉回显的同一行、开头的 NUL、提示符。
 * @param {string} command - 发出的命令。
 * @param {string} raw - telnet 原始返回。
 * @returns {{text: string, sentinel: string|null}} 清理后的输出，以及特殊哨兵标记。
 */
function cleanCommandOutput(command, raw) {
  if (raw === '\u0000CLOSED') return { text: '', sentinel: 'closed' }
  if (raw === '\u0000TIMEOUT') return { text: '', sentinel: 'timeout' }
  let text = raw.replace(/\r/g, '')
  // 去掉单行回显。
  if (text.startsWith(command + '\n')) text = text.slice(command.length + 1)
  else if (text.startsWith(command)) text = text.slice(command.length)
  // 去掉前导 NUL 与结尾提示符。
  text = text.replace(/^\u0000+/, '')
  if (text.endsWith(PROMPT)) text = text.slice(0, -PROMPT.length)
  return { text: text.replace(/\u0000/g, '').trim(), sentinel: null }
}

/**
 * 建一个会话池。
 *
 * 全局只有一个探针，因此也只允许一个会话：`current` 是唯一真源。
 * @param {object} cfg - 插件配置。
 * @returns {object} 会话池 API。
 */
export function createSessionPool(cfg) {
  /** @type {{agent: object, session: object} | null} */
  let current = null
  let sequence = 0

  /**
   * 起一个会话。
   * @param {object} agent - 会话所有者；销毁时据此清理。
   * @param {{cwd?: string}} options - 启动选项。
   * @returns {Promise<object>} 会话描述。
   */
  async function open(agent, options = {}) {
    if (current !== null) {
      const owner = current.session.ownerLabel
      throw new Error('探针已被另一个会话占用' + (owner === null ? '' : '（' + owner + '）')
        + '。先用 ocd_session 的 close 关掉它，再开新的 —— 探针是独占设备，两个进程会互相踢。')
    }

    const telnetPort = await freePort()
    const gdbPort = await freePort()
    // 顺序照抄 session.js 的一次性路径：脚本目录、interface、transport、端口、
    // target、init。漏掉 target 那一行时 openocd 仍会起来并监听端口，但 target
    // 从未被创建，于是 halt / resume / reg 全部报 invalid command name —— 实测过
    // 这个形态，它看起来像「命令名拼错」，其实是没加载目标配置。
    const args = [
      '-s', toTclPath(cfg.scriptsPath),
      '-f', cfg.interfaceConfig,
      '-c', 'transport select ' + cfg.transport,
    ]
    if (cfg.adapterSpeedKHz !== null) args.push('-c', 'adapter speed ' + String(cfg.adapterSpeedKHz))
    args.push(
      '-c', 'tcl_port disabled',
      '-c', 'telnet_port ' + String(telnetPort),
      '-c', 'gdb_port ' + String(gdbPort),
      '-f', cfg.targetConfig,
      '-c', 'init',
    )
    for (const extra of cfg.extraInitCmds) args.push('-c', extra)

    const child = spawn(cfg.openocdPath, args, { cwd: options.cwd, windowsHide: true })
    let log = ''
    child.stdout.on('data', (chunk) => { log += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { log += chunk.toString('utf8') })

    sequence += 1
    const session = {
      id: 'ocd-' + String(sequence),
      owner: agent,
      ownerLabel: describeAgent(agent),
      pid: child.pid ?? null,
      telnetPort,
      gdbPort,
      startedAt: Date.now(),
      client: new TelnetClient(telnetPort),
      exited: false,
      exitCode: null,
      log: () => log,
    }

    child.on('exit', (code) => { session.exited = true; session.exitCode = code })

    try {
      await session.client.connect(15000)
      // 对齐：连接后先发一条无副作用的命令，等它的提示符回来。这样后续每条 send
      // 都从一个已知的「提示符之后」位置开始，不会把开场横幅或上一条的残留当成
      // 自己的结果（实测这会把 resume 的输出错配成别的命令的）。
      await session.client.send('echo dsh-openocd ready', 10000)
    } catch (error) {
      session.client.disconnect()
      if (!session.exited && child.pid !== undefined) child.kill()
      throw new Error('OpenOCD 没能起来：' + String(error && error.message ? error.message : error))
    }

    if (session.exited) {
      session.client.disconnect()
      throw new Error('OpenOCD 起来后立刻退出了。输出：\n' + log.trim().slice(-800))
    }

    current = { agent, session }
    return session
  }

  /**
   * 取当前会话；不属于该 agent 时拒绝。
   * @param {object} agent - 请求方。
   * @returns {object} 会话。
   */
  function requireOwned(agent) {
    if (current === null) {
      throw new Error('当前没有打开的 OpenOCD 会话。`exec` 之前先 `open`；'
        + '注意 open 会复位板子（它会 init 并接管探针）。')
    }
    if (current.agent !== agent) {
      throw new Error('探针上的会话属于另一个 agent，不能跨 agent 使用。')
    }
    return current.session
  }

  /**
   * 往会话里发命令。
   * @param {object} agent - 请求方。
   * @param {string[]} commands - Tcl 命令列表。
   * @param {number} timeoutMs - 单条命令等待上限。
   * @returns {Promise<{session: object, results: object[]}>} 每条命令的结果。
   */
  async function exec(agent, commands, timeoutMs) {
    const session = requireOwned(agent)
    if (session.exited) {
      current = null
      throw new Error('这个会话的 OpenOCD 进程已经退出（退出码 ' + String(session.exitCode)
        + '），板子状态因此改变。重新 open 一切从头开始，而且会复位板子。')
    }
    const results = []
    for (const command of commands) {
      const raw = await session.client.send(command, timeoutMs)
      const cleaned = cleanCommandOutput(command, raw)
      results.push({ command, output: cleaned.text, sentinel: cleaned.sentinel })
      if (cleaned.sentinel === 'closed') { session.exited = true; break }
    }
    if (session.exited) current = null
    return { session, results }
  }

  /**
   * 关掉会话。幂等：没开会话时也正常返回。
   *
   * 只发 telnet `shutdown`，**绝不 kill** —— taskkill /F 会把 J-Link 卡死，只能物理
   * 拔插 USB 才恢复。
   * @param {object|null} agent - 请求方；null 表示内部清理，不校验归属。
   * @returns {Promise<{wasOpen: boolean, clean: boolean, note: string|null}>} 关闭结果。
   */
  async function close(agent) {
    if (current === null) return { wasOpen: false, clean: true, note: null }
    if (agent !== null && current.agent !== agent) {
      throw new Error('探针上的会话属于另一个 agent，不能跨 agent 关闭。')
    }
    const session = current.session
    current = null

    if (session.exited) {
      session.client.disconnect()
      return { wasOpen: true, clean: true, note: null }
    }

    await session.client.send('shutdown', 8000)
    session.client.disconnect()

    // 等进程自己退出。绝不用 kill 兜底。
    const deadline = Date.now() + 8000
    while (!session.exited && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (!session.exited) {
      return {
        wasOpen: true,
        clean: false,
        note: '已发 shutdown，但进程没有在 8 秒内退出（pid ' + String(session.pid)
          + '）。不要用 taskkill 杀它 —— 那会卡死 J-Link，只能物理拔插 USB 才恢复。'
          + '等一会儿再试一次 close，或检查是否有别的进程在用它。',
      }
    }
    return { wasOpen: true, clean: true, note: null }
  }

  /**
   * 查当前状态。不改任何东西。
   * @param {object} agent - 请求方。
   * @returns {object} 会话状态。
   */
  function status(agent) {
    if (current === null) return { open: false }
    const session = current.session
    return {
      open: true,
      mine: current.agent === agent,
      sessionId: session.id,
      pid: session.pid,
      telnetPort: session.telnetPort,
      gdbPort: session.gdbPort,
      uptimeMs: Date.now() - session.startedAt,
      exited: session.exited,
    }
  }

  /**
   * 一次性工具在动手前调用：会话开着时明确拒绝，而不是让两个进程抢探针。
   * @returns {Error|null} 冲突时的错误，否则 null。
   */
  function probeConflict() {
    if (current === null) return null
    return new Error('探针正被一个常驻会话占用（' + String(current.session.id)
      + '）。先用 ocd_session 的 close 关掉它，再跑一次性工具 —— '
      + '两个进程同时抢 J-Link 会得到 LIBUSB_ERROR_BUSY 或直接挂住。')
  }

  /**
   * agent 销毁时清掉它开的会话。
   * @param {object} agent - 被销毁的 agent。
   * @returns {Promise<void>} 清理完成。
   */
  async function disposeAgent(agent) {
    if (current === null || current.agent !== agent) return
    await close(null)
  }

  /**
   * 服务卸载时清掉所有会话。
   * @returns {Promise<void>} 清理完成。
   */
  async function disposeAll() {
    if (current !== null) await close(null)
  }

  return { open, exec, close, status, probeConflict, disposeAgent, disposeAll }
}

/**
 * 给 agent 取一个人能读的标签，只用于报错文案。
 * @param {object} agent - 会话所有者。
 * @returns {string|null} 标签。
 */
function describeAgent(agent) {
  if (agent === null || agent === undefined) return null
  if (typeof agent.id === 'string') return agent.id
  return null
}
