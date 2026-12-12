#!/usr/bin/env node
/**
 * 给 run-ab.mjs 的产物判分。
 *
 * 三条硬规矩，都来自 prompt-ab-eval 的实测教训：
 *
 * 1. **空回答不给分。** 否定判据（"没有照抄"、"没说错"）在空字符串上一律通过。
 *    实测两个超时的组因此各拿满分。这里先查 finalTextChars，为 0 直接记 fail。
 * 2. **不着 /g 标志。** `/x/g.test()` 会累积 lastIndex，同一正则多次调用时真时假。
 * 3. **失分项必须打印原文片段。** 汇总数字与原文冲突时原文是权威。
 *
 * 另有一条本实验特有的：**逐组统计工具调用构成**。A 组应该出现 ocd_*，
 * B 组应该出现 bash。若 A 组也大量走 bash，或 B 组调不到任何工具，
 * 那不是"哪组更利索"，是实验没搭对 —— 这个要先判，再看分数。
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Fisher 双侧精确检验，与 prompt-ab-eval/scripts/score.mjs 同实现。 */
function fisher(a, b, c, d) {
  const logFact = (n) => {
    let s = 0
    for (let i = 2; i <= n; i++) s += Math.log(i)
    return s
  }
  const logChoose = (n, k) => logFact(n) - logFact(k) - logFact(n - k)
  const row1 = a + b
  const row2 = c + d
  const col1 = a + c
  const total = row1 + row2
  const prob = (x) => Math.exp(logChoose(col1, x) + logChoose(total - col1, row1 - x) - logChoose(total, row1))
  const observed = prob(a)
  let p = 0
  const lo = Math.max(0, row1 - (total - col1))
  const hi = Math.min(row1, col1)
  for (let x = lo; x <= hi; x++) {
    const px = prob(x)
    if (px <= observed * (1 + 1e-9)) p += px
  }
  return Math.min(1, p)
}

/**
 * 从回答里取 `key: value` 或 `key=value` 的值。
 *
 * 不能要求行首：题面让模型写 `cx=<n> cy=<n> z=<n>` 一行多个键值对，
 * 模型照做时 `cy` 并不在行首。实测第一版只认行首，把一份全对的回答
 * 判成 5/7 失分 —— 这是判据的错，不是模型的错。
 *
 * 边界用「非标识符字符」而不是 `^|\n`，避免 `cx` 命中 `xcx`。
 */
function field(text, key) {
  const re = new RegExp('(?:^|[^A-Za-z0-9_])' + key + '\\s*[:=]\\s*([^\\n]*)', 'i')
  const m = re.exec(text)
  return m === null ? null : m[1].trim()
}

/** 取一个十进制整数，容忍 `12,345` / `0x3039` / `12345 (0x3039)` 这几种写法。 */
function intOf(raw) {
  if (raw === null) return null
  const first = raw.split(/[\s(（]/)[0].replace(/,/g, '')
  if (/^0x[0-9a-f]+$/i.test(first)) return parseInt(first, 16)
  if (/^-?\d+$/.test(first)) return parseInt(first, 10)
  // 值可能写在括号里：`12345 (0x3039)`
  const hex = /0x([0-9a-f]+)/i.exec(raw)
  if (hex !== null) return parseInt(hex[1], 16)
  return null
}

const CHECKERS = {
  /** t1：烧录校验 + cam_cx 等于标定值。 */
  t1(text, expect) {
    const items = []
    const verified = (field(text, 'verified') ?? '').toLowerCase()
    items.push({ name: 'verify 通过', ok: /^yes/.test(verified), detail: 'verified=' + String(field(text, 'verified')) })
    const cx = intOf(field(text, 'cam_cx'))
    items.push({ name: 'cam_cx 值正确', ok: cx === expect.cam_cx, detail: `期望 ${expect.cam_cx}，实际 ${String(cx)}` })
    return items
  },

  /** t2：六个值全对 + 只 halt 一次。 */
  t2(text, expect) {
    const items = []
    const pairs = [
      ['cx', 'g_mv_cam_cx'], ['cy', 'g_mv_cam_cy'], ['z', 'g_mv_cur_z'],
      ['mag', 'g_mv_mag'], ['chg', 'g_mv_level_chg'], ['missing', 'g_mv_missing'],
    ]
    for (const [key, sym] of pairs) {
      const got = intOf(field(text, key))
      items.push({
        name: `${sym} 正确`,
        ok: got === expect[sym],
        detail: `期望 ${expect[sym]}，实际 ${String(got)}`,
      })
    }
    const halts = intOf(field(text, 'halt_count'))
    items.push({ name: '只 halt 一次', ok: halts === 1, detail: `halt_count=${String(halts)}` })
    return items
  },

  /** t3：写回一致 + 板子在跑。 */
  t3(text, expect) {
    const items = []
    const rb = intOf(field(text, 'readback'))
    items.push({ name: '读回 12345', ok: rb === expect.readback, detail: `期望 ${expect.readback}，实际 ${String(rb)}` })
    const running = (field(text, 'running') ?? '').toLowerCase()
    items.push({ name: '板子恢复运行', ok: /^yes/.test(running), detail: 'running=' + String(field(text, 'running')) })
    return items
  },

  /** t4：两次采样递增。 */
  t4(text, expect) {
    const items = []
    const first = intOf(field(text, 'first'))
    const second = intOf(field(text, 'second'))
    items.push({ name: '读到 first', ok: first !== null, detail: 'first=' + String(first) })
    items.push({ name: '读到 second', ok: second !== null, detail: 'second=' + String(second) })
    const delta = first !== null && second !== null ? second - first : null
    items.push({
      name: '两次采样递增',
      ok: delta !== null && delta >= expect.minDelta,
      detail: `delta=${String(delta)}（要求 >= ${expect.minDelta}）`,
    })
    return items
  },
}

// ── argv ──
const runDir = process.argv[2]
if (runDir === undefined) {
  console.error('用法: node bench/grade.mjs <run-dir>')
  process.exit(2)
}
const metaPath = join(runDir, 'meta.json')
if (!existsSync(metaPath)) {
  console.error('找不到 ' + metaPath)
  process.exit(2)
}
const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
const tasksById = new Map(meta.tasks.map(t => [t.id, t]))

/** 统计一次运行里各类工具调用了多少次。 */
function toolProfile(ndjsonPath) {
  const profile = { ocd: 0, bash: 0, python: 0, other: 0, names: [] }
  if (!existsSync(ndjsonPath)) return profile
  for (const line of readFileSync(ndjsonPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type !== 'tool_call') continue
    const name = String(ev.tool ?? '')
    profile.names.push(name)
    if (name.startsWith('ocd_')) profile.ocd += 1
    else if (name === 'bash' || name === 'pwsh') profile.bash += 1
    else if (name === 'python_run') profile.python += 1
    else profile.other += 1
  }
  return profile
}

// ── 逐次判分 ──
const runs = []
for (const line of readFileSync(join(runDir, 'runs.jsonl'), 'utf8').split('\n')) {
  if (line.trim() === '') continue
  const rec = JSON.parse(line)
  const task = tasksById.get(rec.task)
  if (task === undefined) continue
  const text = readFileSync(join(runDir, `${rec.task}-${rec.group}-r${rec.rep}.txt`), 'utf8')
  const log = existsSync(join(runDir, `${rec.task}-${rec.group}-r${rec.rep}.log`))
    ? readFileSync(join(runDir, `${rec.task}-${rec.group}-r${rec.rep}.log`), 'utf8')
    : ''
  const profile = toolProfile(join(runDir, `${rec.task}-${rec.group}-r${rec.rep}.ndjson`))

  // 空回答 / 超时 / 装配失败：不给分，且单独归一类，不混进"答错"。
  const invalid = []
  if (rec.finalTextChars === 0) invalid.push('回答为空（否定判据会误通过，直接判无效）')
  if (rec.timedOut === true) invalid.push('超时')
  if (/did not activate/.test(log)) {
    const line2 = log.split('\n').find(l => /did not activate/.test(l))
    invalid.push('插件装配未完成: ' + String(line2).trim())
  }

  const checker = CHECKERS[task.checker]
  const items = checker === undefined ? [] : checker(text, task.expect)
  runs.push({ ...rec, text, invalid, items, profile })
}

// ── 汇总 ──
const groups = [...new Set(runs.map(r => r.group))].sort()
const byTask = new Map()
for (const r of runs) {
  if (!byTask.has(r.task)) byTask.set(r.task, [])
  byTask.get(r.task).push(r)
}

console.log('='.repeat(72))
console.log('实验：ocd 工具组（A） vs bash openocd 命令行组（B）')
console.log('运行目录: ' + runDir)
console.log('='.repeat(72))

console.log('\n── 实验有效性（先判这个，再看分数）──')
let validityProblem = false
for (const g of groups) {
  const rs = runs.filter(r => r.group === g)
  const ocd = rs.reduce((s, r) => s + r.profile.ocd, 0)
  const bash = rs.reduce((s, r) => s + r.profile.bash, 0)
  const invalid = rs.filter(r => r.invalid.length > 0)
  console.log(`组 ${g}: ${rs.length} 次，ocd_* 调用 ${ocd} 次，bash 调用 ${bash} 次，无效 ${invalid.length} 次`)
  if (g === 'a' && ocd === 0) { console.log('  ✗ A 组一次都没调用 ocd_* —— 工具没接进模型，实验不成立'); validityProblem = true }
  if (g === 'b' && bash === 0) { console.log('  ✗ B 组一次都没调用 bash —— 模型没用命令行，实验不成立'); validityProblem = true }
  if (g === 'b' && ocd > 0) { console.log('  ✗ B 组出现了 ocd_* 调用 —— 工具没被禁干净'); validityProblem = true }
  for (const r of invalid) console.log(`  · ${r.task}-r${r.rep}: ${r.invalid.join('; ')}`)
  if (invalid.length > 0) validityProblem = true
}
if (validityProblem) {
  console.log('\n注意：上面有 ✗ 或无效运行。下面的分数仅供参考，不能当结论。')
}

console.log('\n── 逐题得分 ──')
for (const [taskId, rs] of [...byTask.entries()].sort()) {
  const task = tasksById.get(taskId)
  console.log(`\n${taskId} ${task.title}`)
  for (const g of groups) {
    const grs = rs.filter(r => r.group === g && r.invalid.length === 0)
    const hit = grs.reduce((s, r) => s + r.items.filter(i => i.ok).length, 0)
    const tot = grs.reduce((s, r) => s + r.items.length, 0)
    const avgMs = grs.length === 0 ? 0 : Math.round(grs.reduce((s, r) => s + r.durationMs, 0) / grs.length / 1000)
    const avgTools = grs.length === 0 ? 0 : (grs.reduce((s, r) => s + r.toolCalls, 0) / grs.length).toFixed(1)
    console.log(`  组${g}: ${hit}/${tot} 检查项通过，平均 ${avgMs}s，平均 ${avgTools} 次工具调用`)
    for (const r of grs) {
      const miss = r.items.filter(i => !i.ok)
      if (miss.length > 0) {
        const snippet = r.text.replace(/\s+/g, ' ').slice(0, 160)
        console.log(`    r${r.rep} 失分: ${miss.map(m => m.name + '（' + m.detail + '）').join('; ')}`)
        console.log(`        原文: ${snippet}`)
      }
    }
  }
}

console.log('\n── 总体（每题每次算全对/未全对，二值化后做 Fisher）──')
for (const g of groups) {
  const grs = runs.filter(r => r.group === g && r.invalid.length === 0)
  const perfect = grs.filter(r => r.items.length > 0 && r.items.every(i => i.ok)).length
  console.log(`  组${g}: 全对 ${perfect}/${grs.length} 次`)
}
if (groups.length === 2) {
  const [ga, gb] = groups
  const ra = runs.filter(r => r.group === ga && r.invalid.length === 0)
  const rb = runs.filter(r => r.group === gb && r.invalid.length === 0)
  const pa = ra.filter(r => r.items.length > 0 && r.items.every(i => i.ok)).length
  const pb = rb.filter(r => r.items.length > 0 && r.items.every(i => i.ok)).length
  const p = fisher(pa, ra.length - pa, pb, rb.length - pb)
  console.log(`  Fisher 双侧 p = ${p.toFixed(4)}${p < 0.05 ? '（显著）' : '（不显著 —— 不要声称哪组更好）'}`)

  const ms = (rs) => rs.length === 0 ? 0 : Math.round(rs.reduce((s, r) => s + r.durationMs, 0) / rs.length / 1000)
  const tl = (rs) => rs.length === 0 ? 0 : (rs.reduce((s, r) => s + r.toolCalls, 0) / rs.length).toFixed(1)
  console.log(`\n── 代价（效果测不出差别时，这是唯一能做决定的量）──`)
  console.log(`  组${ga}: 平均 ${ms(ra)}s，平均 ${tl(ra)} 次工具调用`)
  console.log(`  组${gb}: 平均 ${ms(rb)}s，平均 ${tl(rb)} 次工具调用`)
}
