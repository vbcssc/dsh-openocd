/**
 * 四个工具对模型呈现的一切：名字、描述、参数 schema、输出 schema。
 *
 * 外部插件导入不到 @deepseek-ai/dsh-tools 的 defineTool，因此这里直接写注册表接受的
 * 已编译 JSON Schema：required 是对象节点上的字符串数组；联合类型用 oneOf；
 * 可空字段用 oneOf [T, null]（packages/core/tools/src/json-schema.ts）。
 *
 * 描述按「模型视角」写：说清什么时候该调它，不提实现细节，除非排查需要。
 *
 * @module dsh-openocd/src/spec
 */

/** 板子状态枚举。 */
const BOARD_STATE = { type: 'string', enum: ['running', 'halted', 'unknown'] }

/** 一条带判断的错误。 */
const ERROR_ITEM = {
  type: 'object',
  additionalProperties: false,
  required: ['message'],
  properties: {
    message: { type: 'string' },
    hint: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
}

/** 每条工具都返回的公共字段。 */
const COMMON_OUTPUT = {
  ok: { type: 'boolean' },
  boardState: BOARD_STATE,
  durationMs: { type: 'integer' },
  truncated: { type: 'boolean' },
  logPath: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  errors: { type: 'array', items: ERROR_ITEM },
  output: { type: 'string' },
  commands: { type: 'array', items: { type: 'string' } },
}

/**
 * 拼一条工具的输出 schema。
 * @param {object} extraProperties - 该工具特有的字段。
 * @param {string[]} extraRequired - 特有字段里的必填项。
 * @returns {object} 输出 schema。
 */
function outputSchema(extraProperties, extraRequired) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'boardState', 'durationMs', 'truncated', 'errors', 'output', 'commands'].concat(extraRequired),
    properties: Object.assign({}, COMMON_OUTPUT, extraProperties),
  }
}

/** ocd_flash 的定义。 */
export function flashSpec() {
  return {
    name: 'ocd_flash',
    description: 'Flash an ELF into the target over the debug probe and leave the board in a known state, '
      + 'in one OpenOCD session: init, reset, halt, program with verify, then run (default). '
      + 'Returns whether verification actually passed, the process exit code, the board state it left behind, '
      + 'and a size breakdown. Use this instead of writing an openocd command line by hand: '
      + 'it always reports the un-filtered output and never drops the exit code behind a pipe.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        elf: {
          type: 'string',
          description: 'ELF file to flash. A relative path resolves against the session workspace. Defaults to the configured defaultElf.',
        },
        verify: { type: 'boolean', description: 'Read back and verify after programming. Defaults to true.' },
        after: {
          type: 'string',
          enum: ['run', 'halt', 'none'],
          description: 'What to leave the board doing: run sends reset run (default), halt leaves the core stopped, none does nothing after programming.',
        },
        sizeReport: { type: 'boolean', description: 'Also run arm-none-eabi-size and report text/data/bss. Defaults to true.' },
        timeoutMs: { type: 'integer', description: 'Hard timeout for the whole session. Defaults to the configured flash timeout.' },
      },
    },
    output: {
      schema: outputSchema({
        elfPath: { type: 'string' },
        elfBytes: { type: 'integer' },
        verified: { type: 'boolean' },
        exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
        after: { type: 'string' },
        size: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['text', 'data', 'bss'],
              properties: {
                text: { type: 'integer' },
                data: { type: 'integer' },
                bss: { type: 'integer' },
              },
            },
            { type: 'null' },
          ],
        },
      }, ['elfPath', 'verified', 'exitCode', 'after']),
    },
    isConcurrencySafe: () => false,
  }
}

/** ocd_read 的定义。 */
export function readSpec() {
  return {
    name: 'ocd_read',
    description: 'Read target memory by symbol name or by address, in one OpenOCD session. '
      + 'Symbols are resolved with arm-none-eabi-nm from the ELF, so you never look up addresses by hand. '
      + 'Each region is read as one contiguous block and returned as an array per label, never as a flat list paired by position. '
      + 'With samples greater than 1 the board is resumed between reads, which is the only way to see a counter increment: '
      + 'repeated halt-only reads freeze the tick.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbols: {
          type: 'array',
          items: { type: 'string' },
          description: 'Symbol names to resolve and read as one 32-bit word each. Unresolvable names are reported, never silently read as zero.',
        },
        regions: {
          type: 'array',
          description: 'Explicit address ranges to read.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['addr'],
            properties: {
              addr: { type: 'string', description: 'Address, hex with 0x prefix or plain hex.' },
              count: { type: 'integer', description: 'How many units to read. Defaults to 1.' },
              width: { type: 'string', enum: ['8', '16', '32'], description: 'Access width; 8, 16 and 32 map to mdb, mdh and mdw. Defaults to 32.' },
              label: { type: 'string', description: 'Label for this region in the result. Defaults to the address.' },
            },
          },
        },
        elf: { type: 'string', description: 'ELF used for symbol lookup. Defaults to the configured defaultElf.' },
        samples: { type: 'integer', description: 'How many times to read, resuming the board between samples. Defaults to 1.' },
        intervalMs: { type: 'integer', description: 'Milliseconds to run between samples. Defaults to 1000.' },
        after: {
          type: 'string',
          enum: ['resume', 'halt'],
          description: 'Board state to leave behind. resume (default) keeps USART1 alive; halt preserves the exact scene but silences the UART.',
        },
        timeoutMs: { type: 'integer', description: 'Hard timeout for the whole session.' },
      },
    },
    output: {
      schema: outputSchema({
        resolved: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['symbol', 'addr'],
            properties: {
              symbol: { type: 'string' },
              addr: { type: 'string' },
            },
          },
        },
        unresolved: { type: 'array', items: { type: 'string' } },
        regions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'addr', 'width', 'count'],
            properties: {
              label: { type: 'string' },
              addr: { type: 'string' },
              width: { type: 'string' },
              count: { type: 'integer' },
              values: { type: 'array', items: { type: 'integer' } },
            },
          },
        },
        samples: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['index', 'values'],
            properties: {
              index: { type: 'integer' },
              values: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['label', 'values'],
                  properties: {
                    label: { type: 'string' },
                    values: { type: 'array', items: { type: 'integer' } },
                  },
                },
              },
            },
          },
        },
        deltas: {
          oneOf: [
            {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['label', 'values'],
                properties: {
                  label: { type: 'string' },
                  values: { type: 'array', items: { type: 'integer' } },
                },
              },
            },
            { type: 'null' },
          ],
        },
        after: { type: 'string' },
      }, ['resolved', 'unresolved', 'regions', 'samples', 'after']),
    },
    isConcurrencySafe: () => false,
  }
}

/** ocd_reset 的定义。 */
export function resetSpec() {
  return {
    name: 'ocd_reset',
    description: 'Reset or halt the target in one OpenOCD process and report which state the board ended in. '
      + 'Each mode is sent as one complete command, so "reset run" can never be split into two parts '
      + '(that fails with: invalid command name run). '
      + 'Both actions are idempotent: they work from a running or a halted core, so you do not need to know '
      + 'the current state before calling. '
      + 'Use this, or ocd_flash\'s after parameter, rather than a hand-written command.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          enum: ['reset-run', 'reset-halt', 'halt'],
          description: 'reset-run resets the core and lets it run (default); reset-halt resets it and leaves it stopped; halt stops a running core without resetting, so the scene and the registers survive. There is no "resume" here: resuming only works inside one process that did the halt, so it belongs to ocd_session exec.',
        },
        settleMs: { type: 'integer', description: 'Milliseconds to wait after the action before shutting down, so boot output has time to appear.' },
        timeoutMs: { type: 'integer', description: 'Hard timeout for the whole process.' },
      },
    },
    output: {
      schema: outputSchema({
        mode: { type: 'string' },
        settleMs: { type: 'integer' },
      }, ['mode']),
    },
    isConcurrencySafe: () => false,
  }
}

/** ocd_session 的定义。 */
export function sessionSpec() {
  return {
    name: 'ocd_session',
    description: 'Keep one OpenOCD process alive across calls, so core state survives between them. '
      + 'A one-shot call cannot do this: resume in a fresh process always fails with "not halted" because '
      + 'the new process never halted that core. Use a session when you need halt, then read, then resume, then '
      + 'halt again to compare - that is, live debugging rather than one-shot inspections.\n'
      + 'Actions: open starts the process and takes the probe; exec runs Tcl commands in it; close shuts it down; '
      + 'status reports whether one is open. close is idempotent, so calling it when nothing is open is safe. '
      + 'Every reply carries the session state, so you never have to remember whether one is running.\n'
      + 'Two constraints: the probe is exclusive, so one-shot tools refuse to run while a session is open; and '
      + 'while a session holds the core halted, USART1 DMA and the RTOS scheduler stop with it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['open', 'exec', 'close', 'status'],
          description: 'open starts a process (refused if one is already open); exec sends cmds to the open one; close shuts it down and is safe to call when none is open; status only reports.',
        },
        cmds: {
          type: 'array',
          items: { type: 'string' },
          description: 'exec only. One OpenOCD Tcl command per element, in order, for example: halt, then reg pc, then resume. A failing command does not stop the rest here (each is sent separately), unlike a chain of -c flags in one process.',
        },
        timeoutMs: { type: 'integer', description: 'Per-command wait for exec. This is not an idle timeout: an idle session stays open until you close it or the agent ends.' },
      },
    },
    output: {
      schema: outputSchema({
        action: { type: 'string' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['command'],
            properties: {
              command: { type: 'string' },
              output: { type: 'string' },
              sentinel: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
        },
        session: {
          type: 'object',
          additionalProperties: false,
          required: ['open'],
          properties: {
            open: { type: 'boolean' },
            mine: { type: 'boolean' },
            sessionId: { type: 'string' },
            pid: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            telnetPort: { type: 'integer' },
            gdbPort: { type: 'integer' },
            uptimeMs: { type: 'integer' },
            exited: { type: 'boolean' },
          },
        },
        wasOpen: { type: 'boolean' },
        clean: { type: 'boolean' },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      }, ['action', 'session']),
    },
    isConcurrencySafe: () => false,
  }
}

/** ocd_raw 的定义。 */
export function rawSpec() {
  return {
    name: 'ocd_raw',
    description: 'Run arbitrary OpenOCD commands in one session, for anything the three fixed tools do not cover '
      + '(load_image, dump_image, breakpoints, custom log block reads). init and shutdown are added for you. '
      + 'Prefer ocd_flash, ocd_read or ocd_reset when they fit: they parse the output and report board state.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['cmds'],
      properties: {
        cmds: {
          type: 'array',
          items: { type: 'string' },
          description: 'One OpenOCD Tcl command per element, for example: mdw 0x20000000 4',
        },
        haltFirst: { type: 'boolean', description: 'Send halt before the commands. Set this for reset-then-halt sequences.' },
        timeoutMs: { type: 'integer', description: 'Hard timeout for the whole session.' },
      },
    },
    output: {
      schema: outputSchema({
        exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      }, ['exitCode']),
    },
    isConcurrencySafe: () => false,
  }
}
