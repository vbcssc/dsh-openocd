/**
 * dsh-openocd —— 把 OpenOCD 从「每次手写一条命令行」变成五个定型工具。
 *
 * 为什么不是 CLI 皮肤：仓库里的经验教训.md 已经把几条坑写成了判据，但它们写成散文
 * 只能靠模型记得住。做成工具之后，那些判据变成唯一可能的形状：
 *  - reset run 永远是一条 -c（拆开会得到 invalid command name "run"）
 *  - 烧录永远不把输出灌进 grep（会话里 24 次烧录结果只剩一行 Verified OK）
 *  - 读内存永远按区间成组返回（逐个读标量会在中间一条失败后整体错位）
 *  - 多采样永远在同一会话里 resume 再 halt（跨会话重复 halt 会冻住 tick）
 *
 * 前四个工具都是一次调用一个进程。第五个 `ocd_session` 是一个**显式开关**的常驻
 * 会话：它存在的唯一理由，是 halt → 读 → resume 这条链路跨进程不成立（实测新进程
 * 发 resume 必然 not halted）。会话不设空闲超时 —— 模型可能开着会话等用户回复，
 * 用户去忙别的；清理交给 agent 销毁与幂等 close，不靠计时器。
 *
 * @module dsh-openocd
 */

import { validateConfig } from './src/config.js'
import { createSerialQueue } from './src/queue.js'
import { flashSpec, rawSpec, readSpec, resetSpec, sessionSpec } from './src/spec.js'
import { renderFlash, renderRaw, renderRead, renderReset, renderSession } from './src/render.js'
import { runFlash, runRaw, runRead, runReset, runSessionAction } from './src/run.js'
import { createSessionPool } from './src/session-pool.js'

/** Cordis 插件名。 */
export const name = 'dsh-openocd'

/** 需要的服务：工具注册表、会话工作目录、system prompt 组装。 */
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

/**
 * 本插件提示段在 system prompt 中的位置。
 *
 * 1100-2200 是文件与检索工具的区间；1600 接在它们之后，不与既有工具相撞。
 */
const TOOL_SECTION_ORDER = 1600

/**
 * 提示段正文。
 *
 * 工具定义随每次请求发送，改动会让前缀缓存失效；约定与坑写在这里更便宜，而且模型
 * 在动手之前就能读到。
 */
const SECTION_TEXT = [
  'On this machine the debug probe is driven through `ocd_flash`, `ocd_read`, `ocd_reset`, `ocd_raw` and `ocd_session`, not by hand-written `openocd` command lines.',
  'The probe is exclusive: a session and a one-shot call cannot both hold it, and two hand-started `openocd` processes make the second one fail or hang. One-shot calls are serialized inside the plugin; a session refuses one-shot tools while it is open.',
  '`ocd_reset` has three idempotent modes: `reset-run`, `reset-halt`, `halt`. All three work whether the core is running or stopped, so you never need to know the current state first. There is deliberately no `resume`: resuming only works in the process that halted the core.',
  'When you need halt, read, then resume, and then halt again to compare, open `ocd_session` and run the commands with `exec`. In a fresh process, `resume` always fails with `not halted`. Close the session when the debugging is done; `close` is idempotent, and every reply reports whether a session is still open.',
  'While a session holds the core halted, USART1 DMA and the RTOS scheduler stop with it. If you need both a memory read and live UART output, finish the read and resume rather than leaving the board halted.',
  '`reset-*` discards a halted scene: peripheral registers go back to their reset values. The tool says so when it happens. To keep the scene, use `halt` instead, or read inside a session.',
  'Prefer `ocd_flash` over a bare `program` line: it reports the exit code and the unfiltered output, so never pipe its result through `grep`.',
].join('\n')

/**
 * cordis 配置校验器。
 *
 * 契约只要 Config 的 ~standard.validate(raw) 同步返回 value 或 issues。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-openocd',
    /**
     * 校验并规范化部署配置。
     * @param {unknown} raw - cordis.yml 里的 config 对象。
     * @returns {{value?: object, issues?: object[]}} 规范配置，或逐字段的问题列表。
     */
    validate(raw) {
      const result = validateConfig(raw)
      return result.ok ? { value: result.value } : { issues: result.issues }
    },
  },
}

/**
 * 注册五个工具，并把会话的生命周期挂到 agent 与服务上。
 * @param {object} ctx - 插件上下文；注册随它一起释放。
 * @param {object} config - 已由 Config 校验并填好默认值的配置。
 * @returns {void}
 */
export function apply(ctx, config) {
  const cfg = config ?? validateConfig(undefined).value
  // 队列属于插件实例：设备只有一个，任何两个一次性调用都要排队。
  const queue = createSerialQueue()
  const pool = createSessionPool(cfg)

  /**
   * 取本次调用的工作目录。
   * @param {object} exec - 工具执行上下文。
   * @returns {Promise<string>} 绝对路径。
   */
  const workdirOf = async (exec) => {
    if (exec?.agent === undefined) return process.cwd()
    return ctx.workingDirectory.ensure(exec.agent, exec?.signal)
  }

  /**
   * 一次性工具的统一入口：先确认探针没被会话占着。
   *
   * 不做这一步的话，两个进程会同时抢 J-Link，第二个拿到 LIBUSB_ERROR_BUSY 或直接
   * 挂住 —— 看起来像「板子连不上」，其实只是忘了关会话。
   * @param {object} exec - 工具执行上下文。
   * @param {Function} run - 真正的执行函数。
   * @returns {Promise<object>} 规范值。
   */
  const once = async (exec, run) => {
    const conflict = pool.probeConflict()
    if (conflict !== null) throw conflict
    return run({ workdir: await workdirOf(exec), queue, signal: exec?.signal })
  }

  ctx.effect(() => ctx.tools.register({
    ...flashSpec(),
    output: { ...flashSpec().output, render: renderFlash },
    async execute(args, exec) {
      return once(exec, deps => runFlash(cfg, args ?? {}, deps))
    },
  }))

  ctx.effect(() => ctx.tools.register({
    ...readSpec(),
    output: { ...readSpec().output, render: renderRead },
    async execute(args, exec) {
      return once(exec, deps => runRead(cfg, args ?? {}, deps))
    },
  }))

  ctx.effect(() => ctx.tools.register({
    ...resetSpec(),
    output: { ...resetSpec().output, render: renderReset },
    async execute(args, exec) {
      return once(exec, deps => runReset(cfg, args ?? {}, deps))
    },
  }))

  if (cfg.allowRaw === true) {
    ctx.effect(() => ctx.tools.register({
      ...rawSpec(),
      output: { ...rawSpec().output, render: renderRaw },
      async execute(args, exec) {
        return once(exec, deps => runRaw(cfg, args ?? {}, deps))
      },
    }))
  }

  ctx.effect(() => ctx.tools.register({
    ...sessionSpec(),
    output: { ...sessionSpec().output, render: renderSession },
    async execute(args, exec) {
      const workdir = await workdirOf(exec)
      return runSessionAction(cfg, args ?? {}, { workdir, agent: exec?.agent, pool })
    },
  }))

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool:openocd',
    order: TOOL_SECTION_ORDER,
    text: ({ scope }) => ctx.tools.get('ocd_flash', scope) === undefined ? '' : SECTION_TEXT,
  }))

  // agent 销毁（会话关闭、预设切换、应用退出）时收掉它开的会话。
  // 这是「模型忘了自己开过」的主要兜底：不靠模型记得，靠生命周期。
  ctx.on('agent/disposed', ({ agent }) => { void pool.disposeAgent(agent) })

  // 插件自身卸载时收尾。绝不用 kill —— 见 session-pool.js 的注释。
  ctx.effect(() => () => { void pool.disposeAll() })
}
