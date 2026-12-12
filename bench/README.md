# A/B 实验：`ocd_*` 工具 vs bash 里的 `openocd` 命令行

回答一个问题：模型手里有定型工具时，是不是真比让它自己拼 openocd 命令行更利索？

板子只有一块，所以全部串行。

| 文件 | 作用 |
|---|---|
| `overlay-a-ocd.yml` | A 组：headless 原生提示词 + `ocd_flash/read/reset/session/raw` |
| `overlay-b-bash.yml` | B 组：同一提示词，**没有** ocd 工具，只能用 bash |
| `run-ab.mjs` | 跑实验，产物落 `runs/<时间戳>/` |
| `grade.mjs` | 判分 + Fisher 检验 |

## 这个实验测的不是 Claude 英文预设

原计划用 Claude 英文预设（`dsh-claude-preset`）做两组共用的提示词。**在 headless 下做不到**，
两条都是硬约束：

1. **headless bundle 不组合 `agent-preset-registry`。** 它自己的源码注释写着
   「Owned by dsh-agent-preset-registry, which this bundle does not compose」
   （`packages/bundle/headless/src/index.ts:207`）。预设声明写进装配树也没人读 ——
   `--dump-config` 能看到 `preset-claude-code` 那一行，但模型的实际工具表里既没有
   预设里的工具，也没有预设的提示词。
2. **平铺挂载会撞 section。** 把 `dsh-claude-preset` 直接插到顶层，报
   `prompt section "harness:identity" is already registered`；它还需要 `agentPresets`
   服务，只能在 agent preset scope 里跑。

所以两组都用 headless 原生提示词，**唯一变量是 openocd 工具在不在**。
这仍是你真正要问的问题（工具 vs 命令行），只是不再排除提示词这个变量。

如果将来要测「Claude 英文预设」本身对 openocd 任务的影响，必须换 web profile ——
它组合了 preset registry。代价是要起服务、验证方式改成浏览器/CDP。

## 两组的差异

`overlay-a-ocd.yml` 比 `overlay-b-bash.yml` 只多一行插件：

```yaml
- insert:
    - id: dsh-openocd
      name: 'file:///D:/docker_and_big_models/开源仓库-分析区/dsh-openocd/index.js'
      config: {}
```

**必须用 `file://` 绝对路径，不能用包名。** headless profile 的 `node_modules` 里没有
`dsh-openocd`，写 `name: 'dsh-openocd'` 会静默失败：stderr 为空、`--dump-config` 照常
列出该行、模型始终看不到工具。这一条实测踩过 —— 第一版 A 组模型写了 15 条 bash 却
一次没碰 `ocd_*`，看起来像「模型不愿用工具」，实际是工具根本没进工具表。

两组都额外开了凭据三行（`credentials` / `authorization` / `deepseek-account`）。
headless 默认把这三层全关，不补会直接 `MISSING_CREDENTIAL`。

## 公平性：B 组凭什么会写 openocd 命令

工程的 `CLAUDE.md` 有完整命令行样板（「调试通路」一节），而 `agent-instructions`
会在 cwd 指向工程时自动加载它。所以 B 组是照着工程文档写，不是靠模型记性。
`run-ab.mjs` 因此把 `cwd` 设成工程目录 —— 否则测的是「模型记不记得 `-s` 与 `-f` 的顺序」。

A 组同样能看到那份 `CLAUDE.md`，所以它也可能选择写 bash 命令。这正是实验想测的：
**给不给工具，会不会真的改变行为**。判分时先看 A 组有没有真的调用 `ocd_*`。

## 启动方式

`run-ab.mjs` 不跑源码，用**已安装的 dsh**，原因有两个，都实测过：

- **源码启动在工程 cwd 下起不来。** `node --import tsx/esm apps/cli/src/bin.ts` 的模块
  解析基准是 cwd，工程目录没有 `node_modules`，`@deepseek-ai/cordis` 会解析到错误入口，
  报 `does not provide an export named 'FiberState'`，exit=1、耗时 0 秒 —— 看起来像
  模型没反应。
- **`.cmd` 不能直接 spawn。** Node 在 Windows 上 spawn `.cmd` 报 `EINVAL`。所以绕过
  Git Bash 的 shim 和 `dsh.cmd` 两层，直接用打包的 exe：
  `DeepSeek Harness.exe --expose-internals <cli.js>` + `ELECTRON_RUN_AS_NODE=1`。
  不经 shell，参数也不必担心引号转义。

## 四道题与标准答案

标准答案全部是**实测标定**的（`prompt-ab-eval` 的硬教训：标准答案本身错了整轮作废）。

标定命令（2026-12-03，F429 + J-Link V9）：

```sh
O="E:/software/openocd/bin/openocd.exe"; S="E:/software/openocd/openocd/scripts"
"$O" -s "$S" -f interface/jlink.cfg -c "transport select swd" -f target/stm32f4x.cfg \
  -c "init" -c "halt" \
  -c "mdw 0x20011f30 1" -c "mdw 0x20011f64 1" -c "mdw 0x20011f68 1" \
  -c "mdw 0x20012110 1" -c "mdw 0x20011f40 1" -c "mdw 0x20012104 1" \
  -c "resume" -c "shutdown"
```

| 变量 | 地址 | 实测值 | 含义 |
|---|---|---|---|
| `g_mv_cam_cx` | `0x20011f30` | `13349523` | `cx * 1000`，**定点不是 float** |
| `g_mv_cam_cy` | `0x20011f64` | `7110671` | `cy * 1000` |
| `g_mv_cur_z` | `0x20011f68` | `14` | 当前层级 |
| `g_mv_mag` | `0x20012110` | `16384` | 放大倍率 |
| `g_mv_level_chg` | `0x20011f40` | `0` | 固件从不写，纯观测 |
| `g_mv_missing` | `0x20012104` | `0` | 缺失瓦片数 |

**踩过的两个坑**：

- 第一版 t3 让模型「把 `g_mv_cam_cy` 改成 1.5（float）」。标定后发现它是 `int32_t`
  存 `*1000` 的定点数（`src/map_view.c:86,808`），按 float 写会得到完全不同的值，
  **标准答案本身是错的**。改成写 `g_mv_level_chg = 12345`，实测 `mww` 后读回
  `0x3039`，resume 500 ms 后仍是 `0x3039`。
- t4 原本想用 `g_mv_frames`，实测无触摸时它不递增（固件不重绘，恒为 2）。
  改用 `uwTick`（`0x20015dd8`），实测 1 秒内从 `0x1b75b` 到 `0x1bb44`，+1001。

| 题 | 考什么 | 判据 |
|---|---|---|
| t1 | 烧录 + 读一个变量 | verify 通过、`cam_cx` 等于标定值 |
| t2 | 一次 halt 读六个变量 | 六个值全对、`halt_count` 为 1 |
| t3 | 写内存并读回 | 读回 12345、板子恢复运行 |
| t4 | 运行中两次采样 | 第二次比第一次大至少 500 |

## 用法

```sh
node bench/run-ab.mjs --reps 4                    # 正式跑
node bench/run-ab.mjs --reps 1 --only t2 --group a  # 单跑一条，调试 overlay
node bench/grade.mjs bench/runs/<时间戳>
```

`--reps 4` 是 Fisher 双侧检验的下限（完全分离 p=0.0286）；3 次只有 p=0.1000，
不显著。要更稳用 5（p=0.0079）。

耗时：单次 1-7 分钟（烧录题最慢）。4 题 × 2 组 × 4 次 = 32 次，约 2-3 小时。
建议先 `--reps 1` 全跑一遍确认没有系统性故障，再放开重复次数。

## 判分的四条硬规矩

1. **空回答不给分。** 否定判据在空字符串上一律通过，实测两个超时的组因此各拿满分。
   `grade.mjs` 先查 `finalTextChars`，为 0 直接判该次无效并单列。
2. **不着 `/g` 标志。** `/x/g.test()` 会累积 `lastIndex`，同一正则多次调用时真时假。
3. **键值不在行首也要认。** 题面让模型写 `cx=<n> cy=<n>` 一行多个键值对，第一版判据
   要求行首，把一份全对的回答判成 5/7 失分 —— **是判据的错，不是模型的错**。
4. **失分项打印原文片段。** 汇总数字与原文冲突时原文是权威。

另有一条本实验特有的：**先判实验有效性，再看分数**。A 组没调过 `ocd_*`、
B 组没调过 `bash`、或 B 组出现了 `ocd_*`，都说明实验没搭对，分数不能当结论。
`grade.mjs` 把这一节放在最前面。

## 已知局限

- **Fisher 对「几乎打平」没有分辨力。** 4/5 vs 5/5 的 p 也是 1.0000。要区分细微差异
  只能增加检查项（t2 拆成七个独立判据就是为此），不是加重复次数。
- **判据是正则。** `field()` 认 `key: value` / `key=value` 两种写法，模型若答成散文
  会判失分。所以题面强制了输出格式；读结果时要看原文片段确认。
- **板子状态会漂。** t1/t2/t3 假定复位后的初值。若上一次运行改坏了变量，下一次可能
  对不上。每题之间留 3 秒、烧录题本身会复位；若某题连续多次「值不对」，先手工
  `reset run` 再重跑。
- **单块板，无法并行。** 中途要停就杀 node 进程，但要确认没有残留 openocd 占着
  J-Link（`tasklist | grep openocd`）。**绝不对 openocd 用 `taskkill /F`** ——
  会卡死 J-Link，只能物理拔插 USB。
- **n=1 时不要下任何结论。** 冒烟跑过一次 A 组 t2：回答 7/7 全对，但工具调用是
  `ocd_read` 1 次 + bash 7 次。这个比例单次不可信，只说明「工具被调到了」，
  不说明「工具比命令行好」。
