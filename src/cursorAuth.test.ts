import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.ts'
import { type CursorAuthDeps, cursorAuthEnv } from './cursorAuth.ts'
import { ENGINES_ROOT, makeTestRoot } from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-cursorauth-')
const REF = { service: 'cursor', username: 'api-key' }
const NOW_S = 1_800_000_000
const HOUR_S = 3600

/** The shape `api2.cursor.sh/auth/exchange_user_api_key` answered, with a JWT whose `exp` is all engined reads. */
function exchangeReply(expS: number): Response {
  const claims = Buffer.from(JSON.stringify({ exp: expS })).toString('base64url')
  return Response.json({ accessToken: `h.${claims}.s`, refreshToken: 'r' })
}

function deps(
  key: string,
  replies: Response[],
  nowS = NOW_S,
): CursorAuthDeps & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    resolve: () => Promise.resolve({ ok: true, value: key }),
    fetch: (_url, init) => {
      asked.push(String(new Headers(init?.headers).get('authorization')))
      return Promise.resolve(replies.shift() ?? new Response('', { status: 500 }))
    },
    now: () => nowS * 1000,
  }
}

test('a key is exchanged once for a token the child gets as CURSOR_AUTH_TOKEN, reused until near expiry', async () => {
  const d = deps('crsr_one', [exchangeReply(NOW_S + HOUR_S), exchangeReply(NOW_S + 2 * HOUR_S)])
  const first = await cursorAuthEnv(REF, d)
  expect(first.ok && first.env.CURSOR_AUTH_TOKEN).toStartWith('h.')
  expect(await cursorAuthEnv(REF, d)).toEqual(first)
  expect(d.asked).toEqual(['Bearer crsr_one'])
  const late = { ...d, now: () => (NOW_S + HOUR_S - 60) * 1000 }
  expect(await cursorAuthEnv(REF, late)).not.toEqual(first)
  expect(d.asked).toHaveLength(2)
})

test('a missing key or a refused exchange fails naming cursor_secret, and no token is handed out', async () => {
  const missing: CursorAuthDeps = {
    ...deps('x', []),
    resolve: () => Promise.resolve({ ok: false, fix: 'store it with secret-tool' }),
  }
  expect(await cursorAuthEnv(REF, missing)).toEqual({
    ok: false,
    failure: 'cursor_secret: store it with secret-tool',
  })
  const refused = await cursorAuthEnv(REF, deps('crsr_two', [new Response('', { status: 401 })]))
  expect(refused.ok).toBe(false)
  expect(!refused.ok && refused.failure).toContain('HTTP 401')
})

test('cursor_secret parses as a keyring name and refuses an unknown key', () => {
  const dir = join(TEST_ROOT, 'cfg')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'config.toml')
  writeFileSync(file, 'cursor_secret = { service = "cursor", username = "api-key" }\n')
  expect(loadConfig(file, ENGINES_ROOT).cursor_secret).toEqual(REF)
  writeFileSync(file, 'cursor_secret = { service = "cursor", username = "k", header = "x" }\n')
  expect(() => loadConfig(file, ENGINES_ROOT)).toThrow('cursor_secret')
})
