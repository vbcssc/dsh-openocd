/**
 * 注册表验收：不经过真实宿主，但用一个最小的 cordis 上下文把四个工具注册一遍。
 *
 * 这一步单测做不到——它验的是 schema 是否被注册表接受、render 是否不抛、
 * 以及 execute 的签名是否与注册契约一致。
 */

import assert from 'node:assert/strict'
import { apply, Config, inject, name } from '../index.js'

/** 造一个假上下文，只实现本插件用到的那几个服务。 */
function fakeContext() {
  const registered = new Map()
  const sections = []
  return {
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
      get(toolName) { return registered.get(toolName) },
    },
    workingDirectory: { ensure: async () => process.cwd() },
    systemPrompt: { section(section) { sections.push(section); return () => {} } },
    effect(fn) { return fn() },
    // 暴露给测试
    _registered: registered,
    _sections: sections,
  }
}

assert.equal(name, 'dsh-openocd')
assert.ok(inject.includes('tools'))

const cfg = Config['~standard'].validate({})
assert.deepEqual(Object.keys(cfg).sort(), ['value'])

const ctx = fakeContext()
apply(ctx, cfg.value)

const names = [...ctx._registered.keys()].sort()
assert.deepEqual(names, ['ocd_flash', 'ocd_raw', 'ocd_read', 'ocd_reset'])

for (const [toolName, definition] of ctx._registered) {
  assert.equal(definition.name, toolName)
  assert.equal(typeof definition.description, 'string')
  assert.ok(definition.description.length > 40, toolName + ' 的描述太短，模型不知道何时该调它')
  assert.equal(definition.parameters.type, 'object')
  assert.equal(definition.output.schema.type, 'object')
  assert.equal(typeof definition.output.render, 'function')
  assert.equal(typeof definition.execute, 'function')
}

// render 必须不抛，包括参数缺字段（重放历史调用时会这样）。
const flash = ctx._registered.get('ocd_flash')
const sample = {
  ok: true, boardState: 'running', durationMs: 1234, truncated: false, logPath: null,
  errors: [], output: 'raw', commands: ['openocd ...'],
  elfPath: 'a.elf', elfBytes: 100, verified: true, exitCode: 0, after: 'run',
  size: { text: 1, data: 2, bss: 3 },
}
const blocks = flash.output.render({}, sample)
assert.equal(Array.isArray(blocks), true)
assert.equal(blocks[0].type, 'text')
assert.match(blocks[0].text, /烧录成功/)

// 空参数也必须能渲染（旧版本调用）。
assert.doesNotThrow(() => flash.output.render(undefined, sample))

// allowRaw: false 时不注册 ocd_raw。
const ctx2 = fakeContext()
apply(ctx2, Config['~standard'].validate({ allowRaw: false }).value)
assert.deepEqual([...ctx2._registered.keys()].sort(), ['ocd_flash', 'ocd_read', 'ocd_reset'])

// 提示段必须被注册；工具在时给正文，工具不在时给空串（该段存在但沉默）。
assert.equal(ctx._sections.length, 1)
assert.equal(ctx._sections[0].name, 'tool:openocd')
assert.match(ctx._sections[0].text({ scope: undefined }), /ocd_flash/)

const bare = fakeContext()
bare.workingDirectory = { ensure: async () => process.cwd() }
apply({ ...bare, tools: { register: () => () => {}, get: () => undefined } }, cfg.value)
assert.equal(bare._sections[0].text({ scope: undefined }), '')

console.log('registry ok: ' + names.join(', '))
