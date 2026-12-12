import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

import type { AgenticSpawn } from './agentic.ts'
import { CLAUDE_SPEC, chatRequest, OPENCODE_SPEC, PASSING_PROBE } from './doorFixtures.ts'
import { createDoor } from './main.ts'
import {
  BUNX,
  clearVerifiedVersion,
  config,
  engine,
  makeTestRoot,
  route,
  writeEngineSpec,
} from './test-support.ts'

// agentic CLI hops need bwrap or an AppContainer, which Windows leaves off by default (503).
const posixTest = process.platform === 'win32' ? test.skip : test

const TEST_ROOT = makeTestRoot('engined-agentic-hop-test-')

const DELTA_LINE = `${JSON.stringify({
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    delta: { type: 'text_delta', text: 'hi' },
  },
})}\n`

posixTest(
  'a streamed launch whose child then rejects does not surface unhandledRejection',
  async () => {
    const id = 'claude-abort-handoff'
    clearVerifiedVersion(id)
    const root = mkdtempSync(join(TEST_ROOT, 'engined-door-'))
    writeEngineSpec(root, id, CLAUDE_SPEC)
    const workdir = mkdtempSync(join(TEST_ROOT, 'engined-workdir-'))
    const cfg = config({
      routes: [route({ engine: id, model: 'assistant', upstream: null })],
      engines: [engine({ id, agent_version: '1.2.3' })],
    })
    const spawn: AgenticSpawn = (_argv, opts) => {
      opts.onStdout?.(DELTA_LINE)
      return Promise.reject(new Error('client abort'))
    }
    const seen: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      seen.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const door = createDoor(
        cfg,
        { enginesRoot: root, bunx: BUNX, agenticProbeRunner: PASSING_PROBE },
        { agenticSpawn: spawn, write: () => undefined },
      )
      const res = await door.fetch(
        chatRequest({
          model: `@/${id}/assistant`,
          messages: [{ role: 'user', content: 'hi' }],
          workdir,
          stream: true,
        }),
      )
      expect(res.status).toBe(200)
      await res.text().catch(() => undefined)
      await Bun.sleep(20)
      expect(seen).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      clearVerifiedVersion(id)
    }
  },
)

// A stalled reader is cancelled with the request signal still live, so only the stream's cancel can end the paid run.
posixTest('cancelling a streamed agentic answer kills the child', async () => {
  const id = 'claude-cancel-handoff'
  clearVerifiedVersion(id)
  const root = mkdtempSync(join(TEST_ROOT, 'engined-door-'))
  writeEngineSpec(root, id, CLAUDE_SPEC)
  const workdir = mkdtempSync(join(TEST_ROOT, 'engined-workdir-'))
  const cfg = config({
    routes: [route({ engine: id, model: 'assistant', upstream: null })],
    engines: [engine({ id, agent_version: '1.2.3' })],
  })
  let killed = false
  let emit: (() => void) | undefined
  const spawn: AgenticSpawn = (_argv, opts) => {
    opts.onStdout?.(DELTA_LINE)
    emit = () => opts.onStdout?.(DELTA_LINE)
    return new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => {
        killed = true
        reject(new Error('killed'))
      })
    })
  }
  try {
    const door = createDoor(
      cfg,
      { enginesRoot: root, bunx: BUNX, agenticProbeRunner: PASSING_PROBE },
      { agenticSpawn: spawn, write: () => undefined },
    )
    const res = await door.fetch(
      chatRequest({
        model: `@/${id}/assistant`,
        messages: [{ role: 'user', content: 'hi' }],
        workdir,
        stream: true,
      }),
    )
    expect(res.status).toBe(200)
    const reader = res.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    expect(() => emit?.()).not.toThrow()
    await Bun.sleep(20)
    expect(killed).toBe(true)
  } finally {
    clearVerifiedVersion(id)
  }
})

posixTest(
  'reasoning_effort reaches claude as --effort only when the route lists the level; otherwise 400',
  async () => {
    const id = 'claude-effort'
    clearVerifiedVersion(id)
    const root = mkdtempSync(join(TEST_ROOT, 'engined-door-'))
    writeEngineSpec(root, id, CLAUDE_SPEC)
    const workdir = mkdtempSync(join(TEST_ROOT, 'engined-workdir-'))
    const cfg = config({
      routes: [
        route({ engine: id, model: 'assistant', upstream: null, reasoning: ['low', 'high'] }),
      ],
      engines: [engine({ id, agent_version: '1.2.3' })],
    })
    const argvs: string[][] = []
    const spawn: AgenticSpawn = (argv) => {
      argvs.push([...argv])
      return Promise.resolve({ stdout: '', stderr: '', exitCode: 1 })
    }
    try {
      const door = createDoor(
        cfg,
        { enginesRoot: root, bunx: BUNX, agenticProbeRunner: PASSING_PROBE },
        { agenticSpawn: spawn, write: () => undefined },
      )
      const ask = (reasoningEffort: string) =>
        door.fetch(
          chatRequest({
            model: `@/${id}/assistant`,
            messages: [{ role: 'user', content: 'hi' }],
            workdir,
            reasoning_effort: reasoningEffort,
          }),
        )
      const refused = await ask('xhigh')
      expect(refused.status).toBe(400)
      expect(argvs).toHaveLength(0)
      await ask('high')
      const argv = argvs[0] ?? []
      expect(argv[argv.indexOf('--effort') + 1]).toBe('high')
    } finally {
      clearVerifiedVersion(id)
    }
  },
)

const PNG_URL = `data:image/png;base64,${Buffer.from('not-really-a-png').toString('base64')}`

function claudeDoor(id: string, spawn: AgenticSpawn, spec = CLAUDE_SPEC) {
  clearVerifiedVersion(id)
  const root = mkdtempSync(join(TEST_ROOT, 'engined-door-'))
  writeEngineSpec(root, id, spec)
  const workdir = mkdtempSync(join(TEST_ROOT, 'engined-workdir-'))
  const cfg = config({
    routes: [route({ engine: id, model: 'assistant', upstream: null })],
    engines: [engine({ id, agent_version: '1.2.3' })],
  })
  const door = createDoor(
    cfg,
    { enginesRoot: root, bunx: BUNX, agenticProbeRunner: PASSING_PROBE },
    { agenticSpawn: spawn, write: () => undefined },
  )
  const ask = (extra: Record<string, unknown>, messages: unknown[] = []) =>
    door.fetch(
      chatRequest({
        model: `@/${id}/assistant`,
        messages: messages.length > 0 ? messages : [{ role: 'user', content: 'hi' }],
        workdir,
        ...extra,
      }),
    )
  return { ask, workdir }
}

const SCHEMA_FORMAT = {
  type: 'json_schema',
  json_schema: { name: 'x', schema: { type: 'object', properties: { a: { type: 'string' } } } },
}

posixTest(
  'response_format json_schema reaches claude as --json-schema and its structured_output is the content; json_object stays refused',
  async () => {
    const id = 'claude-schema'
    const argvs: string[][] = []
    const spawn: AgenticSpawn = (argv) => {
      argvs.push([...argv])
      return Promise.resolve({
        stdout: JSON.stringify({ type: 'result', result: '', structured_output: { a: 'b' } }),
        stderr: '',
        exitCode: 0,
      })
    }
    try {
      const { ask } = claudeDoor(id, spawn)
      const res = await ask({ response_format: SCHEMA_FORMAT })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { choices: { message: { content: string } }[] }
      expect(body.choices[0]?.message.content).toBe('{"a":"b"}')
      const argv = argvs[0] ?? []
      expect(JSON.parse(argv[argv.indexOf('--json-schema') + 1] ?? '')).toEqual(
        SCHEMA_FORMAT.json_schema.schema,
      )
      expect((await ask({ response_format: { type: 'json_object' } })).status).toBe(400)
    } finally {
      clearVerifiedVersion(id)
    }
  },
)

posixTest(
  'an image part reaches claude as a base64 block in one stream-json user message and writes nothing into the workdir; research and non-claude agents refuse it',
  async () => {
    const id = 'claude-image'
    let turn = ''
    let argvSeen: string[] = []
    const spawn: AgenticSpawn = (argv, opts) => {
      turn = opts.input
      argvSeen = [...argv]
      return Promise.resolve({
        stdout: `{"type":"system"}\n${JSON.stringify({ type: 'result', result: 'ok' })}\n`,
        stderr: '',
        exitCode: 0,
      })
    }
    const message = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image_url', image_url: { url: PNG_URL } },
        ],
      },
    ]
    try {
      const { ask, workdir } = claudeDoor(id, spawn)
      const res = await ask({}, message)
      expect(res.status).toBe(200)
      const content = JSON.parse(turn).message.content
      expect(content[0]).toEqual({ type: 'text', text: 'describe' })
      expect(content[1]).toEqual({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: PNG_URL.split(',')[1] },
      })
      expect(argvSeen[argvSeen.indexOf('--input-format') + 1]).toBe('stream-json')
      expect(readdirSync(workdir)).toEqual([])
      expect((await ask({ research: true }, message)).status).toBe(400)
    } finally {
      clearVerifiedVersion(id)
    }
    const other = claudeDoor('opencode-image', spawn, OPENCODE_SPEC)
    try {
      expect((await other.ask({}, message)).status).toBe(400)
    } finally {
      clearVerifiedVersion('opencode-image')
    }
  },
)
