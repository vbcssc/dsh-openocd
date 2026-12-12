# dsh-openocd

OpenOCD 片上调试工具。把「每次手写一条 `openocd -s ... -f interface/jlink.cfg -c 'transport select swd' ...` 命令行」
变成五个定型工具。前四个一次调用一个独立进程；第五个 `ocd_session` 是一个显式开关的常驻会话，
用在 halt → 读 → resume 这种跨调用要保持内核状态的地方。

## 为什么不是 CLI 皮肤

省下的样板参数只有约 13 KB。真正值得做的是把已经踩过的坑做成工具里唯一可能的形状——
这些判据在工程的 `经验教训.md` 里已经写着，但散在散文里只能靠人记得住：

| 坑 | 散文里的判据 | 工具里变成 |
|---|---|---|
| `reset run` 拆成两条 `-c`，得到 invalid command name run | 别拆 | `ocd_reset` 的 mode 是枚举，只发一条完整命令 |
| 烧录输出灌进 `grep`，只剩一行 Verified OK，退出码没了 | 别过滤 | 工具从不经过 shell，返回 `exitCode` 与未过滤输出 |
| 逐个 `mdw` 读标量，中间一条失败就整体错位一格 | 改读连续数组 | `ocd_read` 按区间成组返回，没有按下标配对这条路 |
| 多次 halt 采样，自己把 tick 冻住 | 同会话 resume 看增量 | `ocd_read` 的 samples>1 自动 resume + sleep + halt |
| `halt` 让 USART1 静默，看起来像固件死了 | 读完要 reset | `after: resume` 是默认值，并回报 `boardState` |
| 跨会话 `resume`，得到 not halted，板子一直停着 | 同会话内做 | 一次性的 `ocd_reset` 不再提供 resume；需要 resume 用 `ocd_session` |
| Windows 反斜杠被 Tcl 当转义 | 换正斜杠 | `src/tcl.js` 把两种语境界开，配置层直接拒绝反斜杠路径 |

## 五个工具

| 工具 | 用途 | 关键返回 |
|---|---|---|
| `ocd_flash` | 烧录 ELF 并把板子留在已知状态 | verified（是否真校验通过）、exitCode、boardState、size |
| `ocd_read` | 按符号或地址读内存，可多采样看增量 | resolved、unresolved、samples、deltas |
| `ocd_reset` | `reset-run` / `reset-halt` / `halt`，三个都幂等 | mode、boardState |
| `ocd_raw` | 上述三个覆盖不到的现场（load_image、dump_image、断点、日志块回读） | exitCode、完整输出 |
| `ocd_session` | 常驻会话：`open` / `exec` / `close` / `status`，让内核状态跨调用保持 | results、session |

每个工具都返回 `boardState`（`running` / `halted` / `unknown`），
以及 `errors[]` —— 每条错误带一句 `hint`，覆盖已知的失败模式：
J-Link 驱动被换回 Segger、命令被拆开、跨会话 resume、脚本目录配错、端口被占、中文路径、探针被会话占用。

## `ocd_reset` 为什么没有 resume

实测（2026-12-03）：新进程里发 `resume` 必然 `Error: not halted` / `context restore failed`，
因为那个进程从来没有 halt 过这个核。`reset-run`、`reset-halt`、`halt` 三个动作从运行态或
停机态出发都报 0 错误（同一张状态矩阵实测），所以调用方不必先知道板子现在什么状态。

要 halt、读、resume、再 halt 比较，用 `ocd_session`：同一个进程里 pc 会真的变
（实测 `0x0803602c` → `0x08006586`）。

## `ocd_session` 的三条约束

1. **不设空闲超时。** 模型可能开着会话等用户回复，用户去忙别的。清理交给 agent 销毁
   （`agent/disposed`）与幂等 `close`，不靠计时器。
2. **探针独占。** 会话开着时一次性工具会明确拒绝，而不是让两个进程抢 J-Link 得到
   `LIBUSB_ERROR_BUSY` 或直接挂住。
3. **绝不 kill。** `close` 只向 telnet 端口发 `shutdown`；发不动就如实报告并给出
   「不要 taskkill」的提示——`taskkill /F` 会卡死 J-Link，只能物理拔插 USB 才恢复。

每次 `exec` 的返回都带 `session` 状态，所以模型不必记得自己开过没有。


## 安装

桌面版（Electron）的 profile 由应用独占，装不进 bundle，改用 profile 顶层 `cordis.patch.yml` 的一条 insert：

```yaml
- insert:
    - id: dsh-openocd
      name: 'D:/docker_and_big_models/开源仓库-分析区/dsh-openocd/index.js'
      config:
        # 全部可选；下面是本机实测值，也是默认值
        # openocdPath: 'E:/software/openocd/bin/openocd.exe'
        # scriptsPath: 'E:/software/openocd/openocd/scripts'
        # interfaceConfig: 'interface/jlink.cfg'
        # targetConfig: 'target/stm32f4x.cfg'
        # transport: swd
        # toolchainBin: 'E:/software/arm-gnu-toolchain/.../bin'
        # defaultElf: null
```

走 link 依赖时（`package.json` 里加 `dsh-openocd: link:D:/.../dsh-openocd`），
装配器读本包自带的 `cordis.patch.yml`，把 `dsh-openocd` 列进 `dsh.profile.bundles` 即可。

## 配置

全部路径都是部署事实，走 `cordis.yml`，不写在代码里。改这些键不需要动源码：

| 键 | 默认 | 说明 |
|---|---|---|
| `openocdPath` | `E:/software/openocd/bin/openocd.exe` | 可执行文件 |
| `scriptsPath` | `E:/software/openocd/openocd/scripts` | 本机这个目录不是 `share/openocd/scripts` |
| `interfaceConfig` | `interface/jlink.cfg` | 相对 scriptsPath |
| `targetConfig` | `target/stm32f4x.cfg` | 相对 scriptsPath |
| `transport` | `swd` | transport select |
| `adapterSpeedKHz` | `null` | null 沿用 cfg 里的速度 |
| `toolchainBin` | arm-gnu-toolchain 15.2.rel1 的 bin | nm 与 size 的位置 |
| `defaultElf` | `null` | 省略 elf 参数时的落点 |
| `extraInitCmds` | `[]` | 每次 init 之后追加 |
| `allowRaw` | `true` | 关掉只剩三个定型工具 |
| `defaultFlashTimeoutMs` | `180000` | 实测最长一次烧录 186 s |
| `defaultCommandTimeoutMs` | `30000` | 短命令超时；也是 `ocd_session` 单条命令的等待上限 |
| `maxOutputBytes` | `8192` | 超过就截断并把完整输出落盘 |
| `maxReadWords` | `8192` | 单次读取总量上限 |

## 设计边界

不做：GDB 会话、RTT（工程的 `projects/tools/rtt_read.py` 与 `rtt_watch.py` 已覆盖，
它们要长驻读缓冲，与工具的职责分开）、代模型决定烧哪个 ELF。

`ocd_session` 会起一个常驻 openocd，但它**不跑串行交互、不抓 USB 包**。工程的
`经验教训.md` 记过「一旦要抓 USB 包或跑串行交互，整个进程里不要再调 OpenOCD」——
那条约束在会话开着时依然成立：会话只用来连续发 Tcl 命令，要抓包就先 close。

## 测试

```sh
node --test test/*.test.mjs    # 单测：解析、Tcl 拼接、截断、配置、队列
node verify/board.mjs flash    # 真板：烧录
node verify/board.mjs read     # 真板：按符号读
node verify/tick.mjs           # 真板：多采样看 tick 递增
```

## 模块

| 文件 | 职责 |
|---|---|
| `index.js` | 注册五个工具 + system prompt 段 + agent 生命周期清理 |
| `src/config.js` | 配置校验与部署默认值 |
| `src/tcl.js` | Tcl 语境与 argv 语境分开 |
| `src/session.js` | 一次调用一个进程；init 与 shutdown 统一补 |
| `src/session-pool.js` | 常驻会话：telnet 控制、独占、幂等 close、进程退出检测 |
| `src/parse.js` | 输出解析、boardState 推断、错误判断表 |
| `src/symbols.js` | nm / size 解析 |
| `src/run.js` | 五个工具的执行逻辑 |
| `src/render.js` | 规范值到文本 |
| `src/limits.js` | 截断与落盘 |
| `src/queue.js` | 调试器独占的串行队列 |
