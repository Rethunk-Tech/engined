import { describe, expect, test } from 'bun:test'
import { ANTHROPIC_SSE_EVENTS } from './anthropicSseFixture.ts'
import {
  chatRequest,
  createLlamaDoor,
  fakeExec,
  llamaDoorConfig,
  makeLlamaHttpClient,
} from './doorFixtures.ts'
import type { HttpClient } from './http.ts'
import { createDoor } from './main.ts'
import {
  BUNX,
  collectLines,
  config,
  engine,
  makeTestRoot,
  route,
  soleProvenanceRecord,
  startFakeUpstream,
  upstream,
  withLlamaControl,
} from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-hop-')

test('a local openai-http hop is proxied with no door fields', async () => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const recorded: { body: string }[] = []
  const door = createLlamaDoor(cfg, root, {
    llamaHttpClient: makeLlamaHttpClient(recorded),
    write: () => undefined,
  })
  const res = await door.fetch(
    chatRequest({
      model: '@/local-llama/ornith',
      workdir: '/tmp/should-not-travel',
      max_egress: 'remote',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  )

  expect(res.status).toBe(200)
  expect(recorded).toHaveLength(1)
  const body = JSON.parse(recorded[0]?.body ?? '{}') as Record<string, unknown>
  expect(body.model).toBe('ornith')
  expect(body).not.toHaveProperty('workdir')
  expect(body).not.toHaveProperty('max_egress')
})

test.each([
  ['/anthropic/v1/messages', '/v1/messages'],
  ['/anthropic/v1/messages/count_tokens', '/v1/messages/count_tokens'],
  ['/openai/v1/responses', '/v1/responses'],
])('%s reaches llama-server as %s with the model rewritten', async (doorPath, enginePath) => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const seen: { path: string; model: unknown }[] = []
  const door = createLlamaDoor(cfg, root, {
    llamaHttpClient: withLlamaControl((url, init) => {
      seen.push({
        path: new URL(String(url)).pathname,
        model: (JSON.parse(String(init?.body)) as { model?: unknown }).model,
      })
      return Promise.resolve(Response.json({ id: 'x', usage: { input_tokens: 3 } }))
    }),
    write: () => undefined,
  })
  const res = await door.fetch(
    new Request(`http://engined${doorPath}`, {
      method: 'POST',
      body: JSON.stringify({ model: '@/local-llama/ornith', input: 'hi' }),
    }),
  )
  expect(res.status).toBe(200)
  expect(seen).toEqual([{ path: enginePath, model: 'ornith' }])
})

test('usage of a buffered JSON reply past the SSE carry cap is still recorded', async () => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const { lines, write } = collectLines()
  const door = createLlamaDoor(cfg, root, {
    llamaHttpClient: withLlamaControl(() =>
      Promise.resolve(
        Response.json({
          model: 'ornith',
          choices: [{ message: { content: 'x'.repeat(70_000) } }],
          usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 },
        }),
      ),
    ),
    write,
  })
  const res = await door.fetch(
    chatRequest({ model: '@/local-llama/ornith', messages: [{ role: 'user', content: 'hi' }] }),
  )
  await res.text()
  expect(soleProvenanceRecord(lines).attempts[0]?.usage?.total_tokens).toBe(16)
})

// The exact value is the router's to prove (llama.test.ts, on an injected
// clock); this only proves the chat path carries the header.
test('a local llama chat hop carries x-engined-queue-ms', async () => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const door = createLlamaDoor(cfg, root, {
    llamaHttpClient: makeLlamaHttpClient([]),
    write: () => undefined,
  })
  const res = await door.fetch(
    chatRequest({
      model: '@/local-llama/ornith',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  )
  expect(res.status).toBe(200)
  expect(res.headers.get('x-engined-queue-ms')).toMatch(/^\d+$/)
})

test('a model-less SSE hop delivers the first chunk before the upstream stream ends', async () => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const encoder = new TextEncoder()
  let sourceEnded = false
  const httpClient: HttpClient = withLlamaControl(() => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode('data: {"id":"chunk-1","choices":[{"delta":{"content":"hi"}}]}\n\n'),
        )
        await Bun.sleep(30)
        sourceEnded = true
        controller.enqueue(
          encoder.encode('data: {"id":"chunk-2","choices":[{"delta":{"content":"!"}}]}\n\n'),
        )
        controller.close()
      },
    })
    return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
  })
  const door = createLlamaDoor(cfg, root, { llamaHttpClient: httpClient, write: () => undefined })
  const res = await door.fetch(
    chatRequest({
      model: '@/local-llama/ornith',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  )
  const reader = res.body?.getReader()
  expect(reader).toBeDefined()
  const decoder = new TextDecoder()
  let seen = ''
  while (!seen.includes('chunk-1')) {
    const { done, value } = (await reader?.read()) ?? { done: true, value: undefined }
    expect(done).toBe(false)
    seen += decoder.decode(value)
  }
  expect(sourceEnded).toBe(false)
})

test('a remote hop does not follow an upstream redirect', async () => {
  const dest = startFakeUpstream(() => Response.json({ ok: true }))
  const src = startFakeUpstream(
    () =>
      new Response(null, {
        status: 307,
        headers: { Location: `${dest.base}/v1/chat/completions` },
      }),
  )
  const cfg = config({
    engines: [engine({ id: 'hosted', kind: 'openai-http' })],
    upstreams: [
      upstream({
        id: 'remote',
        egress: 'remote',
        base_url: `${src.base}/v1`,
        secret: { service: 's', username: 'u', header: 'authorization', scheme: 'Bearer' },
      }),
    ],
    routes: [route({ engine: 'hosted', model: 'sonnet-5', upstream: 'remote' })],
  })
  const door = createDoor(
    cfg,
    { enginesRoot: '/nonexistent/engines', bunx: BUNX },
    { secretExec: fakeExec('sk-not-a-real-key') },
  )
  try {
    const res = await door.fetch(
      chatRequest({
        model: '@/hosted/sonnet-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    )
    expect(src.requestLog.length).toBeGreaterThan(0)
    expect(dest.requestLog).toHaveLength(0)
    expect(res.status).toBe(502)
  } finally {
    src.stop()
    dest.stop()
  }
})

test('split_messages splits a long user message on an opted-in route only', async () => {
  const long = `${'a line of prose here.\n'.repeat(12)}\n${'more prose continues.\n'.repeat(600)}`
  const sent = async (splitMessages: boolean): Promise<{ role: string; content: string }[]> => {
    const { root } = llamaDoorConfig(TEST_ROOT)
    const cfg = config({
      engines: [engine({ id: 'local-llama', models_dir: '/data/gguf', models_max: 1 })],
      routes: [
        route({
          engine: 'local-llama',
          model: 'ornith',
          filename: 'x.gguf',
          role: 'chat',
          split_messages: splitMessages || undefined,
        }),
      ],
    })
    const recorded: { body: string }[] = []
    const door = createLlamaDoor(cfg, root, {
      llamaHttpClient: makeLlamaHttpClient(recorded),
      write: () => undefined,
    })
    await door.fetch(
      chatRequest({
        model: '@/local-llama/ornith',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: long },
        ],
      }),
    )
    const body = JSON.parse(recorded[0]?.body ?? '{}') as {
      messages: { role: string; content: string }[]
    }
    return body.messages
  }
  const plain = await sent(false)
  expect(plain.map((m) => m.content)).toEqual(['sys', long])
  const split = await sent(true)
  expect(split.length).toBeGreaterThan(3)
  expect(split[0]?.content).toBe('sys')
  expect(split.slice(1).every((m) => m.role === 'user')).toBe(true)
  expect(
    split
      .slice(1)
      .map((m) => m.content)
      .join(''),
  ).toBe(long)
})

describe('a remote anthropic-wire upstream', () => {
  const remoteConfig = (
    base: string,
    wire: 'anthropic' | 'openai',
    headers?: Record<string, string>,
  ) =>
    config({
      engines: [engine({ id: 'hosted', kind: 'openai-http' })],
      upstreams: [
        upstream({
          id: 'remote',
          egress: 'remote',
          wire,
          base_url: base,
          headers,
          secret: { service: 's', username: 'u', header: 'x-api-key', scheme: '' },
        }),
      ],
      routes: [route({ engine: 'hosted', model: 'haiku', upstream: 'remote' })],
    })
  const doorFor = (cfg: ReturnType<typeof config>, write?: (line: string) => void) =>
    createDoor(
      cfg,
      { enginesRoot: '/nonexistent/engines', bunx: BUNX },
      { secretExec: fakeExec('sk-not-a-real-key'), write },
    )
  const post = (path: string) =>
    new Request(`http://engined${path}`, {
      method: 'POST',
      body: JSON.stringify({ model: '@/hosted/haiku', max_tokens: 4, stream: true, messages: [] }),
    })

  test('joins /v1/messages, defaults anthropic-version, lets operator headers win, and merges streamed usage', async () => {
    const seen: Headers[] = []
    const fake = startFakeUpstream((req) => {
      seen.push(req.headers)
      return new Response(ANTHROPIC_SSE_EVENTS.join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const { lines, write } = collectLines()
    try {
      const res = await doorFor(
        remoteConfig(fake.base, 'anthropic', { 'x-extra': 'op' }),
        write,
      ).fetch(post('/anthropic/v1/messages'))
      await res.text()
      expect(fake.requestLog).toEqual(['/v1/messages'])
      expect(seen[0]?.get('anthropic-version')).toBe('2023-06-01')
      expect(seen[0]?.get('x-extra')).toBe('op')
      const attempt = soleProvenanceRecord(lines).attempts[0]
      expect(attempt?.usage).toMatchObject({ prompt_tokens: 13, completion_tokens: 5 })
      expect(attempt?.model_reported).toBe('anthropic/claude-haiku-4.5')
    } finally {
      fake.stop()
    }

    const override = startFakeUpstream((req) => {
      seen.push(req.headers)
      return Response.json({ ok: true })
    })
    try {
      const cfg = remoteConfig(override.base, 'anthropic', { 'anthropic-version': '2099-01-01' })
      await (await doorFor(cfg).fetch(post('/anthropic/v1/messages'))).text()
      expect(seen.at(-1)?.get('anthropic-version')).toBe('2099-01-01')
    } finally {
      override.stop()
    }
  })

  test('a wire mismatch is refused with 400, never forwarded', async () => {
    const fake = startFakeUpstream(() => Response.json({ ok: true }))
    try {
      const res = await doorFor(remoteConfig(fake.base, 'openai')).fetch(
        post('/anthropic/v1/messages'),
      )
      expect(res.status).toBe(400)
      const res2 = await doorFor(remoteConfig(fake.base, 'anthropic')).fetch(
        post('/openai/v1/responses'),
      )
      expect(res2.status).toBe(400)
      expect(fake.requestLog).toHaveLength(0)
    } finally {
      fake.stop()
    }
  })
})
