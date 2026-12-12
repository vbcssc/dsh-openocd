/**
 * schema 验收 + 输出值验收。
 *
 * 两件事在一次里做完：
 *  1. 四个工具的 parameters / output schema 必须被宿主的强制 JSON Schema 子集接受
 *     （用错关键字会在装配期抛错，不是运行时给个温和提示）。
 *  2. 真实执行返回的规范值必须通过各自的 output schema —— 宿主的注册表会做这一步，
 *     漏一个必填字段或类型不符，调用会直接变成 isError。
 *
 * 校验器路径可用 DSH_TOOLS_PATH 覆盖；默认取本机 deepseek-harness checkout 的构建产物。
 */

import { createSerialQueue } from '../src/queue.js'
import { validateConfig } from '../src/config.js'
import { flashSpec, rawSpec, readSpec, resetSpec } from '../src/spec.js'
import { runFlash, runRaw, runRead, runReset } from '../src/run.js'

const DEFAULT_TOOLS = 'D:/docker_and_big_models/开源仓库-分析区/deepseek-harness/packages/core/tools/lib/index.js'
const modulePath = process.env.DSH_TOOLS_PATH ?? DEFAULT_TOOLS
const toolsModule = await import('file:///' + modulePath)
const { assertSupportedJsonSchema } = toolsModule

const specs = [flashSpec(), readSpec(), resetSpec(), rawSpec()]
for (const spec of specs) {
  assertSupportedJsonSchema(spec.parameters)
  assertSupportedJsonSchema(spec.output.schema)
  console.log('schema ok: ' + spec.name)
}

// 输出值验收：走真板。没有板子或 ELF 时跳过，并明说跳过了。
const cfg = validateConfig(undefined).value
const deps = { workdir: process.cwd(), queue: createSerialQueue(), signal: undefined }
const elf = 'projects/threadx/V6-2418_USBX_EC200M_ECM/build/V6-2418_USBX_EC200M_ECM.elf'

/**
 * 用一条工具的 output schema 校验一个真实返回值。
 * @param {string} label - 工具名。
 * @param {object} spec - 工具定义。
 * @param {object} value - 执行结果。
 */
function check(label, spec, value) {
  assertJsonValue(spec.output.schema, value, label)
  console.log('value ok: ' + label)
}

/** 极简的 schema 校验器：只覆盖本插件用到的关键字。 */
function assertJsonValue(schema, value, path) {
  if (schema.oneOf !== undefined) {
    const branch = schema.oneOf.find(candidate => {
      try { assertJsonValue(candidate, value, path); return true } catch { return false }
    })
    if (branch === undefined) throw new Error(path + ': 没有匹配的 oneOf 分支')
    return
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    throw new Error(path + ': ' + JSON.stringify(value) + ' 不在枚举里')
  }
  const type = schema.type
  if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(path + ': 不是对象')
    for (const key of schema.required ?? []) {
      if (!(key in value)) throw new Error(path + ': 缺字段 ' + key)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (schema.properties ?? {}))) throw new Error(path + ': 多余字段 ' + key)
      }
    }
    for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
      if (key in value && value[key] !== undefined) assertJsonValue(propSchema, value[key], path + '.' + key)
    }
    return
  }
  if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ': 不是数组')
    if (schema.items !== undefined) value.forEach((item, index) => assertJsonValue(schema.items, item, path + '[' + index + ']'))
    return
  }
  if (type === 'integer') {
    if (!Number.isInteger(value)) throw new Error(path + ': 不是整数（' + typeof value + '）')
    return
  }
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ': 不是字符串')
    return
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ': 不是布尔')
    return
  }
  if (type === 'number') {
    if (typeof value !== 'number') throw new Error(path + ': 不是数字')
    return
  }
  if (type === 'null') {
    if (value !== null) throw new Error(path + ': 不是 null')
  }
}

const resetValue = await runReset(cfg, { mode: 'reset-halt' }, deps)
check('ocd_reset', resetSpec(), resetValue)

const rawValue = await runRaw(cfg, { cmds: ['halt', 'mdw 0x20000000 2'] }, deps)
check('ocd_raw', rawSpec(), rawValue)

const flashValue = await runFlash(cfg, { elf, after: 'halt' }, deps)
check('ocd_flash', flashSpec(), flashValue)

const readValue = await runRead(cfg, { elf, symbols: ['_tx_timer_system_clock'], samples: 2, intervalMs: 300 }, deps)
check('ocd_read', readSpec(), readValue)

console.log('all ' + specs.length + ' tools accepted, and all 4 values validate against their own schema')
