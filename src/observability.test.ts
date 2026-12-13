import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import type { ReleaseFetch } from './comfyQueue.ts'
import { startRequest } from './doorFixtures.ts'
import type { Exec, ExecResult } from './exec.ts'
import { errorMessageOf } from './http.ts'
import { createDoor } from './main.ts'
import {
  BUNX,
  config,
  engine,
  inspectSinglePort,
  makeTestRoot,
  portResult,
  route,
  writeEngineSpec,
} from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-observability-')

const COMFY_SPEC = `
kind = "comfy"
upstream = "self"
image = "ghcr.io/example/comfy@sha256:bbbb"
obtain = "pull"
serves = []
command = []

[ready]
path = "/"
status = 200
`

const CONTAINER_SPEC = `
kind = "openai-http"
upstream = "self"
image = "ghcr.io/example/llama@sha256:aaaa"
obtain = "pull"
serves = ["/openai/v1/chat/completions"]
command = []

[ready]
path = "/health"
status = 200
`

/** Records what docker was asked to do, so a route's arguments can be asserted. */
function recordingExec(handler: (args: readonly string[]) => Partial<ExecResult>): {
  exec: Exec
  calls: string[][]
} {
  const calls: string[][] = []
  const exec: Exec = (args) => {
    calls.push([...args])
    // `inspect` and `docker image inspect` need a parsed payload: empty stdout throws in parseExposedPort before any route under test.
    const base: ExecResult = args.includes('inspect')
      ? inspectSinglePort(8080)
      : { stdout: '', stderr: '', exitCode: 0 }
    return Promise.resolve({ ...base, ...handler(args) })
  }
  return { exec, calls }
}

function doorWith(exec: Exec, releaseFetch?: ReleaseFetch) {
  const root = mkdtempSync(join(TEST_ROOT, 'door-'))
  writeEngineSpec(root, 'local-llama', CONTAINER_SPEC)
  return createDoor(
    config({
      engines: [engine({ id: 'local-llama' }), engine({ id: 'hosted', kind: 'openai-http' })],
      routes: [route({ engine: 'local-llama', model: 'chat-model', upstream: 'local' })],
    }),
    {
      enginesRoot: root,
      bunx: BUNX,
      exec,
      // Without this the readiness poll connects to a port nothing serves and start blocks for the whole ready timeout.
      probe: () => Promise.resolve({ status: 200 }),
      ...(releaseFetch ? { releaseFetch } : {}),
    },
  )
}

test('logs pass the asked-for tail through to docker', async () => {
  const { exec, calls } = recordingExec((args) =>
    args[0] === 'logs' ? { stdout: 'line one\nline two\n' } : {},
  )
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/logs?tail=42'),
  )

  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ lines: ['line one', 'line two'] })
  expect(calls.find((c) => c[0] === 'logs')).toEqual([
    'logs',
    '--tail',
    '42',
    'engined-local-llama',
  ])
})

// `?tail=` is present-but-empty, not "one line": Number("") is 0, which the clamp would raise to 1 instead of the default.
test('an empty tail query uses the default rather than a single line', async () => {
  const { exec, calls } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/logs?tail='),
  )
  expect(res.status).toBe(200)
  expect(calls.find((c) => c[0] === 'logs')?.[2]).toBe('200')
})

// A caller asking for more than the door serves wants all it can get; rejecting would hand back nothing.
test('an absurd tail is clamped, not refused', async () => {
  const { exec, calls } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/logs?tail=999999'),
  )

  expect(res.status).toBe(200)
  expect(calls.find((c) => c[0] === 'logs')?.[2]).toBe('5000')
})

// Merged deliberately: docker returns the container's stderr on stderr and most engines log there, so stdout alone reads empty.
test('a container logging only to stderr is not reported as silent', async () => {
  const { exec } = recordingExec((args) =>
    args[0] === 'logs' ? { stderr: 'ggml: using Vulkan\n' } : {},
  )
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/logs'),
  )

  expect(await res.json()).toEqual({ lines: ['ggml: using Vulkan'] })
})

// A remote engine has no container, and an empty log would read as a quiet one.
test('logs and resources refuse an engine that runs no container', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)

  for (const path of ['logs', 'resources']) {
    const res = await door.fetch(new Request(`http://engined/engined/v1/engines/hosted/${path}`))
    expect(res.status).toBe(404)
    expect(errorMessageOf(await res.json())).toContain('runs no container')
  }
})

// Distinct from "holds nothing": a stopped container has no cgroup to read and
// no processes to account for.
test('resources on a stopped container says it is not running', async () => {
  const { exec } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/resources'),
  )

  expect(res.status).toBe(404)
  expect(errorMessageOf(await res.json())).toContain('not running')
})

// Stopping something already stopped reports the state rather than erroring, so
// a consumer reclaiming the GPU never has to check first.
test('stop on an idle engine is a no-op that reports its state', async () => {
  const { exec, calls } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/stop', { method: 'POST' }),
  )

  expect(res.status).toBe(200)
  expect(((await res.json()) as { state: string }).state).not.toBe('running')
  expect(calls.some((c) => c[0] === 'stop')).toBe(false)
})

test('an unknown engine is a 404 on every new route', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)

  for (const req of [
    new Request('http://engined/engined/v1/engines/nope/logs'),
    new Request('http://engined/engined/v1/engines/nope/resources'),
    new Request('http://engined/engined/v1/engines/nope/stop', { method: 'POST' }),
  ]) {
    expect((await door.fetch(req)).status).toBe(404)
  }
})

// llama's residency is engined's own, so an outside release would fight the router's swap.
test('release refuses a kind that has no such endpoint', async () => {
  const { exec } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(
    new Request('http://engined/engined/v1/engines/local-llama/release', { method: 'POST' }),
  )

  expect(res.status).toBe(400)
  expect(errorMessageOf(await res.json())).toContain('no release endpoint')
})

// Nothing loaded means nothing held, so no request is made; the injected 500 would fire if one were.
test('release on a stopped engine succeeds without reaching the endpoint', async () => {
  const root = mkdtempSync(join(TEST_ROOT, 'door-'))
  writeEngineSpec(root, 'comfy', COMFY_SPEC)
  const door = createDoor(config({ engines: [engine({ id: 'comfy', models_dir: '/models' })] }), {
    enginesRoot: root,
    bunx: BUNX,
    exec: () => Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    releaseFetch: () => Promise.resolve({ ok: false, status: 500 }),
    comfyPollIntervalMs: 1_000_000,
  })
  const res = await door.fetch(
    new Request('http://engined/engined/v1/engines/comfy/release', { method: 'POST' }),
  )

  // Not running, so nothing is held; the 500 above is never reached.
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ released: true })
})

/** Reads SSE frames off the body until `want` of them have arrived, or the deadline passes. */
async function readFrames(res: Response, want: number, timeoutMs = 5000): Promise<string[]> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const frames: string[] = []
  const deadline = Date.now() + timeoutMs
  let buffer = ''
  while (frames.length < want && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) {
      break
    }
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    frames.push(...parts.filter((p) => p.startsWith('event:')))
  }
  await reader.cancel()
  return frames
}

// A client connecting between transitions would otherwise sit blind until the next one.
test('the stream opens with a snapshot before any live frame', async () => {
  const { exec } = recordingExec(() => ({}))
  const res = await doorWith(exec).fetch(new Request('http://engined/engined/v1/engines/events'))

  expect(res.headers.get('content-type')).toBe('text/event-stream')
  const [first] = await readFrames(res, 1)
  expect(first).toContain('event: snapshot')
  expect(first).toContain('local-llama')
})

test('the events snapshot is the same engine list GET /engined/v1/engines returns', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)
  const listed = await (await door.fetch(new Request('http://engined/engined/v1/engines'))).json()
  const res = await door.fetch(new Request('http://engined/engined/v1/engines/events'))
  const [first] = await readFrames(res, 1)
  expect(first).toContain('event: snapshot')
  const dataLine = first?.split('\n').find((line) => line.startsWith('data: '))
  expect(JSON.parse(dataLine?.slice('data: '.length) ?? 'null')).toEqual(listed)
})

// engined idle-stops engines itself, so a consumer never told finds out only when a call fails.
test('a state change reaches a subscriber as a live frame', async () => {
  const { exec } = recordingExec((args) => (args[0] === 'port' ? portResult(41_234) : {}))
  const door = doorWith(exec)
  const res = await door.fetch(new Request('http://engined/engined/v1/engines/events'))
  const frames = readFrames(res, 2)

  await door.fetch(startRequest('@/local-llama/chat-model'))

  const live = (await frames).filter((f) => f.startsWith('event: engine'))
  expect(live.length).toBeGreaterThan(0)
  expect(live.join('\n')).toContain('local-llama')
})

// A stream that opens and never sends its snapshot looks healthy and waits forever; the failure must reach the stream.
test('a snapshot that cannot be built is reported as an error frame, not swallowed', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)
  door.registry.list = () => Promise.reject(new Error('registry is torn down'))
  const res = await door.fetch(new Request('http://engined/engined/v1/engines/events'))

  const [first] = await readFrames(res, 1)
  expect(first).toContain('event: error')
  expect(first).toContain('registry is torn down')
})

// HEAD cancels the body and never aborts the request signal, so only the stream's own cancel can unsubscribe it.
test('a cancelled events stream stops watching the registry', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)
  const watch = door.registry.watch.bind(door.registry)
  let watching = 0
  door.registry.watch = (listener) => {
    watching += 1
    const unwatch = watch(listener)
    return () => {
      watching -= 1
      unwatch()
    }
  }
  const res = await door.fetch(
    new Request('http://engined/engined/v1/engines/events', { method: 'HEAD' }),
  )
  expect(res.status).toBe(200)
  expect(watching).toBe(0)
})

// An engine id names a thing, never a location: POST /engined/v1/start,
// keyed by address, replaces the per-engine route outright.
test('the old engine-keyed start route is a 404', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)
  const res = await door.fetch(
    new Request('http://engined/engined/v1/engines/local-llama/start', { method: 'POST' }),
  )
  expect(res.status).toBe(404)
})

// A hold answers a second process wanting the same weights: two copies of llama and comfy is an OOM that takes every other process, not a slow start.
test('a held engine refuses to start, and starts again once the hold is dropped', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)
  const held = new Request('http://engined/engined/v1/engines/local-llama/hold?seconds=60', {
    method: 'POST',
  })

  const holdRes = await door.fetch(held)
  expect(holdRes.status).toBe(200)
  const holdBody = (await holdRes.json()) as { held_until?: string }
  expect(holdBody.held_until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  const listed = (await (
    await door.fetch(new Request('http://engined/engined/v1/engines'))
  ).json()) as { engines: { id: string; held_until?: string }[] }
  const llama = listed.engines.find((row) => row.id === 'local-llama')
  expect(llama?.held_until).toBe(holdBody.held_until)
  expect(listed.engines.find((row) => row.id === 'hosted')?.held_until).toBeUndefined()

  const refused = await door.fetch(startRequest('@/local-llama/chat-model'))
  expect(refused.status).not.toBe(200)
  expect(JSON.stringify(await refused.json())).toContain('held')

  const dropped = await door.fetch(
    new Request('http://engined/engined/v1/engines/local-llama/unhold', { method: 'POST' }),
  )
  expect(dropped.status).toBe(200)
  expect(((await dropped.json()) as { held_until?: string }).held_until).toBeUndefined()
  const after = (await (
    await door.fetch(new Request('http://engined/engined/v1/engines'))
  ).json()) as { engines: { id: string; held_until?: string }[] }
  expect(after.engines.find((row) => row.id === 'local-llama')?.held_until).toBeUndefined()
})

test('hold and unhold 404 on an engine that does not exist', async () => {
  const { exec } = recordingExec(() => ({}))
  const door = doorWith(exec)

  for (const verb of ['hold', 'unhold']) {
    const res = await door.fetch(
      new Request(`http://engined/engined/v1/engines/nope/${verb}`, { method: 'POST' }),
    )
    expect(res.status).toBe(404)
  }
})
