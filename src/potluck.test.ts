/**
 * A donated credential is an upstream this door can call, a ceiling it will
 * stop at, and a liveness report potluck cannot make on its own.
 */

import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveRouteRedirect } from './agenticHop.ts'
import { audioStart } from './audioDoor.ts'
import { loadConfig } from './config.ts'
import { chatRequest, fakeExec } from './doorFixtures.ts'
import { ParseError } from './errors/parse.ts'
import { forwardLaunchUpstream } from './launchUpstream.ts'
import { createDoor } from './main.ts'
import { DonorLedger, MONTHLY_CAP_REACHED } from './potluck.ts'
import {
  BUNX,
  config,
  engine,
  makeTestRoot,
  route,
  startFakeUpstream,
  upstream,
} from './test-support.ts'
import type { Upstream } from './types.ts'

const TEST_ROOT = makeTestRoot('engined-potluck-')
const FINGERPRINT = 'a'.repeat(64)
const SECRET = 'sk-donated'

function donated(base: string, cap?: number): Upstream {
  return upstream({
    id: 'openai-aaaaaaaa',
    egress: 'remote',
    base_url: `${base}/v1`,
    wire: 'openai',
    fingerprint: FINGERPRINT,
    monthly_cap_usd: cap,
    headers: { 'anthropic-version': '2023-06-01' },
    secret: {
      service: 'openai-api',
      username: 'openai-aaaaaaaa',
      header: 'authorization',
      scheme: 'Bearer',
    },
  })
}

test('a potluck upstream block parses fingerprint, headers, and the monthly ceiling', () => {
  const dir = join(TEST_ROOT, 'parse')
  mkdirSync(dir)
  const file = join(dir, 'config.toml')
  writeFileSync(
    file,
    `
[potluck]
callback_url = "https://potluck.example/api/callback/status"
callback_secret = { service = "potluck", username = "callback" }

[[upstream]]
id = "openai-aaaaaaaa"
base_url = "https://api.openai.com/v1"
secret = { service = "openai-api", username = "openai-aaaaaaaa", header = "authorization", scheme = "Bearer" }
egress = "remote"
wire = "openai"
fingerprint = "${FINGERPRINT}"
monthly_cap_usd = 25.00
headers = { "anthropic-version" = "2023-06-01" }
`,
  )
  const cfg = loadConfig(file, dir)
  const [row] = cfg.upstreams
  expect(row?.fingerprint).toBe(FINGERPRINT)
  expect(row?.monthly_cap_usd).toBe(25)
  expect(row?.headers).toEqual({ 'anthropic-version': '2023-06-01' })
  expect(cfg.potluck).toEqual({
    url: 'https://potluck.example/api/callback/status',
    secret: { service: 'potluck', username: 'callback' },
  })

  writeFileSync(file, `[[upstream]]\nid = "x"\negress = "remote"\nfingerprint = "abcd"\n`)
  expect(() => loadConfig(file, dir)).toThrow(ParseError)
})

test('a spend save interrupted before its rename leaves the previous totals on disk', () => {
  // The temp path is where an interrupted write leaves the torn bytes; making
  // it undwritable is the same half-finished state, and the live file must
  // still hold the totals that were actually persisted.
  const dir = join(TEST_ROOT, 'torn-spend')
  mkdirSync(join(dir, 'donor-spend.json.tmp'), { recursive: true })
  const file = join(dir, 'donor-spend.json')
  const prior = `${JSON.stringify({ months: { '2026-10': { u: 1 } } })}\n`
  writeFileSync(file, prior)
  const ledger = new DonorLedger({ stateRoot: dir, now: () => Date.UTC(2026, 9, 1) })

  ledger.note('u', 2, Date.UTC(2026, 9, 1))
  ledger.flush()
  expect(readFileSync(file, 'utf8')).toBe(prior)
})

test('a costed call counts toward the cap at once and reaches disk on flush', () => {
  const dir = join(TEST_ROOT, 'lazy-spend')
  const now = Date.UTC(2026, 9, 1)
  const ledger = new DonorLedger({ stateRoot: dir, now: () => now })
  ledger.note('u', 2, now)
  expect(ledger.spent('u', now)).toBe(2)
  expect(existsSync(join(dir, 'donor-spend.json'))).toBe(false)
  ledger.shutdown()
  expect(new DonorLedger({ stateRoot: dir, now: () => now }).spent('u', now)).toBe(2)
})

test('a spend file that does not parse neither lifts the ceiling nor gets overwritten', () => {
  // A torn file is the one input that would turn the ceiling into zero spend:
  // nothing proves this month's total, so a capped upstream is refused and the
  // file is left alone for the operator to repair.
  const dir = join(TEST_ROOT, 'corrupt-spend')
  mkdirSync(dir)
  const file = join(dir, 'donor-spend.json')
  writeFileSync(file, '{not json')
  const ledger = new DonorLedger({ stateRoot: dir, now: () => Date.UTC(2026, 9, 1) })
  const row = donated('http://127.0.0.1:9', 1)

  expect(ledger.refusal(row, Date.UTC(2026, 9, 1))).toBeDefined()
  ledger.note(row.id, 5, Date.UTC(2026, 9, 1))
  ledger.flush()
  expect(readFileSync(file, 'utf8')).toBe('{not json')
})

test('a donated credential serves, reports live, then stops at the ceiling', async () => {
  const reports: {
    fingerprint?: string
    status?: string
    lastUsedAt?: string
    authorization?: string | null
  }[] = []
  const callback = startFakeUpstream(async (req) => {
    const body = (await req.json()) as {
      fingerprint?: string
      status?: string
      lastUsedAt?: string
    }
    reports.push({ ...body, authorization: req.headers.get('authorization') })
    return Response.json({ recorded: true })
  })
  const chats: { version: string | null; authorization: string | null }[] = []
  const provider = startFakeUpstream((req) => {
    const path = new URL(req.url).pathname
    if (path.endsWith('/chat/completions')) {
      chats.push({
        version: req.headers.get('anthropic-version'),
        authorization: req.headers.get('authorization'),
      })
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, cost: 25 },
      })
    }
    return Response.json({ data: [{ id: 'gpt' }] })
  })
  const state = join(TEST_ROOT, 'state')
  mkdirSync(state)
  const door = createDoor(
    config({
      potluck: {
        url: `${callback.base}/api/callback/status`,
        secret: { service: 'potluck', username: 'callback' },
      },
      engines: [engine({ id: 'hosted', kind: 'openai-http' })],
      upstreams: [donated(provider.base, 25)],
      routes: [route({ engine: 'hosted', model: 'gpt', upstream: 'openai-aaaaaaaa' })],
    }),
    { enginesRoot: '/nonexistent/engines', bunx: BUNX },
    { secretExec: fakeExec(SECRET), usageStateRoot: state, write: () => undefined },
  )
  try {
    const first = await door.fetch(
      chatRequest({ model: '@/hosted/gpt', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(first.status).toBe(200)
    await first.text()
    expect(chats).toEqual([{ version: '2023-06-01', authorization: `Bearer ${SECRET}` }])
    for (let i = 0; i < 50 && reports.length === 0; i += 1) {
      await Bun.sleep(20)
    }
    expect(reports).toHaveLength(1)
    expect(reports[0]?.fingerprint).toBe(FINGERPRINT)
    expect(reports[0]?.status).toBe('live')
    expect(reports[0]?.authorization).toBe(`Bearer ${SECRET}`)
    expect(Date.parse(reports[0]?.lastUsedAt ?? '')).not.toBeNaN()

    const second = await door.fetch(
      chatRequest({ model: '@/hosted/gpt', messages: [{ role: 'user', content: 'again' }] }),
    )
    expect(second.status).toBe(402)
    const blocked = (await second.json()) as { error?: { message?: string } }
    expect(blocked.error?.message).toContain(MONTHLY_CAP_REACHED)
    expect(chats).toHaveLength(1)
  } finally {
    provider.stop()
    callback.stop()
    await door.registry.shutdown()
    door.ctx.usage.shutdown()
  }
})

test('a provider 401 is reported dead and a ceiling refusal is not', async () => {
  const reports: string[] = []
  const callback = startFakeUpstream(async (req) => {
    const body = (await req.json()) as { status?: string }
    reports.push(body.status ?? '')
    return Response.json({ recorded: true })
  })
  const provider = startFakeUpstream(
    () => new Response('revoked', { status: 401, headers: { 'content-type': 'text/plain' } }),
  )
  const ledger = new DonorLedger({
    stateRoot: join(TEST_ROOT, 'dead'),
    now: () => Date.UTC(2026, 9, 1),
  })
  const row = donated('http://127.0.0.1:9', 1)
  ledger.note(row.id, 1, Date.UTC(2026, 9, 1))
  expect(ledger.refusal(row, Date.UTC(2026, 9, 1))).toContain(MONTHLY_CAP_REACHED)
  expect(ledger.refusal(row, Date.UTC(2026, 10, 1))).toBeUndefined()

  const door = createDoor(
    config({
      potluck: {
        url: `${callback.base}/api/callback/status`,
        secret: { service: 'potluck', username: 'callback' },
      },
      engines: [engine({ id: 'hosted', kind: 'openai-http' })],
      upstreams: [donated(provider.base)],
      routes: [route({ engine: 'hosted', model: 'gpt', upstream: 'openai-aaaaaaaa' })],
    }),
    { enginesRoot: '/nonexistent/engines', bunx: BUNX },
    {
      secretExec: fakeExec(SECRET),
      usageStateRoot: join(TEST_ROOT, 'dead-state'),
      write: () => undefined,
    },
  )
  try {
    const res = await door.fetch(
      chatRequest({ model: '@/hosted/gpt', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(res.status).toBe(401)
    await res.text()
    for (let i = 0; i < 50 && reports.length === 0; i += 1) {
      await Bun.sleep(20)
    }
    expect(reports).toEqual(['dead'])
  } finally {
    provider.stop()
    callback.stop()
    await door.registry.shutdown()
    door.ctx.usage.shutdown()
  }
})

test('a status report repeats at most hourly while the status holds, and a 410 withdraws the upstream', async () => {
  const posts: string[] = []
  let answer = 200
  const callback = startFakeUpstream(async (req) => {
    posts.push(((await req.json()) as { status: string }).status)
    return new Response('{}', { status: answer })
  })
  let provider = 200
  const upstreamServer = startFakeUpstream((req) =>
    new URL(req.url).pathname.endsWith('/chat/completions')
      ? new Response('{}', { status: provider })
      : Response.json({ data: [{ id: 'gpt' }] }),
  )
  const state = join(TEST_ROOT, 'throttle-state')
  mkdirSync(state)
  const door = createDoor(
    config({
      potluck: {
        url: `${callback.base}/api/callback/status`,
        secret: { service: 'potluck', username: 'callback' },
      },
      engines: [engine({ id: 'hosted', kind: 'openai-http' })],
      upstreams: [donated(upstreamServer.base)],
      routes: [route({ engine: 'hosted', model: 'gpt', upstream: 'openai-aaaaaaaa' })],
    }),
    { enginesRoot: '/nonexistent/engines', bunx: BUNX },
    { secretExec: fakeExec(SECRET), usageStateRoot: state, write: () => undefined },
  )
  const ledger = door.ctx.donorSpend as DonorLedger
  const call = async () => {
    await (
      await door.fetch(
        chatRequest({ model: '@/hosted/gpt', messages: [{ role: 'user', content: 'hi' }] }),
      )
    ).text()
  }
  const settle = async (count: number) => {
    for (let i = 0; i < 50 && posts.length < count; i += 1) {
      await Bun.sleep(20)
    }
    await Bun.sleep(40)
  }
  try {
    await call()
    await settle(1)
    await call()
    provider = 401
    await call()
    await settle(2)
    expect(posts).toEqual(['live', 'dead'])
    answer = 410
    provider = 200
    await call()
    await settle(3)
    expect(posts).toHaveLength(3)
    expect(ledger.refusal(donated(upstreamServer.base))).toContain('withdrawn')
    expect(
      (
        await door.fetch(
          chatRequest({ model: '@/hosted/gpt', messages: [{ role: 'user', content: 'x' }] }),
        )
      ).status,
    ).toBe(402)
  } finally {
    upstreamServer.stop()
    callback.stop()
    await door.registry.shutdown()
    door.ctx.usage.shutdown()
  }
})

const PAYMENT_REQUIRED = 402
const NONCE = 'b'.repeat(32)

/** The ledger's private withdrawn set, which only a potluck 410 reply fills in production. */
function withdrawnOf(ledger: DonorLedger): Set<string> {
  return (ledger as unknown as { withdrawn: Set<string> }).withdrawn
}

/** A door whose one upstream is over its monthly cap, or withdrawn by its donor. */
async function refusedDoor(why: 'cap' | 'withdrawn') {
  const hits: string[] = []
  const provider = startFakeUpstream((req) => {
    hits.push(req.url)
    return Response.json({})
  })
  const door = createDoor(
    config({
      engines: [
        engine({ id: 'hosted', kind: 'openai-http' }),
        engine({ id: 'scribe', kind: 'stt' }),
      ],
      upstreams: [
        donated(provider.base, 1),
        { ...donated(provider.base, 1), id: 'stt-aaaaaaaa', wire: undefined },
      ],
      routes: [
        route({ engine: 'scribe', model: undefined, upstream: 'stt-aaaaaaaa' }),
        route({ engine: 'hosted', model: 'gpt', upstream: 'openai-aaaaaaaa' }),
      ],
    }),
    { enginesRoot: '/nonexistent/engines', bunx: BUNX },
    {
      secretExec: fakeExec(SECRET),
      usageStateRoot: join(TEST_ROOT, `refused-${why}`),
      write: () => undefined,
    },
  )
  const ledger = door.ctx.donorSpend as DonorLedger
  if (why === 'cap') {
    ledger.note('openai-aaaaaaaa', 2)
    ledger.note('stt-aaaaaaaa', 2)
  } else {
    withdrawnOf(ledger).add('openai-aaaaaaaa')
    withdrawnOf(ledger).add('stt-aaaaaaaa')
  }
  const done = async () => {
    provider.stop()
    await door.registry.shutdown()
    door.ctx.usage.shutdown()
  }
  return { door, hits, done }
}

for (const why of ['cap', 'withdrawn'] as const) {
  test(`a remote audio engine is refused with 402 once its upstream is ${why === 'cap' ? 'over its cap' : 'withdrawn'}`, async () => {
    const { door, hits, done } = await refusedDoor(why)
    try {
      const started = await audioStart(door.ctx, { held: false })('scribe')
      expect(started.remote).toBeUndefined()
      expect(started.status).toBe(PAYMENT_REQUIRED)
    } finally {
      await done()
    }
    expect(hits).toHaveLength(0)
  })

  test(`an agentic redirect is refused with 402 and maps no nonce once its upstream is ${why === 'cap' ? 'over its cap' : 'withdrawn'}`, async () => {
    const { door, done } = await refusedDoor(why)
    try {
      const hosted = door.ctx.getConfig().routes[1]
      const out = await resolveRouteRedirect(door.ctx, {
        engineId: 'hosted',
        modelSeg: 'gpt',
        route: hosted,
        nonce: NONCE,
      })
      expect(out.ok).toBe(false)
      expect(!out.ok && out.result.status).toBe(PAYMENT_REQUIRED)
      expect(door.ctx.launchUpstreams.has(NONCE)).toBe(false)
    } finally {
      await done()
    }
  })

  test(`the keyless launch forwarder is refused with 402 once its upstream is ${why === 'cap' ? 'over its cap' : 'withdrawn'}`, async () => {
    const { door, hits, done } = await refusedDoor(why)
    try {
      door.ctx.launchUpstreams.set(NONCE, 'openai-aaaaaaaa')
      const res = await forwardLaunchUpstream(
        door.ctx,
        new Request(`http://127.0.0.1/engined/v1/upstream/${NONCE}/v1/models`),
        NONCE,
        '/v1/models',
      )
      expect(res.status).toBe(PAYMENT_REQUIRED)
    } finally {
      await done()
    }
    expect(hits).toHaveLength(0)
  })
}
