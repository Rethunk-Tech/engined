/**
 * `cursor_secret`: a Cursor API key kept in the keyring, swapped per launch for
 * the short-lived access token the Cursor CLI (and Grok, its rename) takes as
 * `CURSOR_AUTH_TOKEN`. The child gets a login it could equally read from a
 * copied auth.json, never the key, which stays in this process.
 */
import type { HttpClient } from './http.ts'
import { errMessage, isRecord } from './records.ts'
import { resolveSecretCached } from './secrets.ts'
import type { KeyringItemRef } from './types.ts'

/** The keyring item the config UI stores a pasted key in, before the config names one. */
export const CURSOR_KEY_REF: KeyringItemRef = { service: 'cursor', username: 'api-key' }

const EXCHANGE_URL = 'https://api2.cursor.sh/auth/exchange_user_api_key'
const EXCHANGE_TIMEOUT_MS = 15_000
const MS_PER_S = 1000
/** Re-minted this close to expiry, so a turn never starts on a token that lapses partway through. */
const RENEW_BEFORE_S = 600

export type CursorAuth = { ok: true; env: Record<string, string> } | { ok: false; failure: string }

export interface CursorAuthDeps {
  resolve: (
    ref: KeyringItemRef,
  ) => Promise<{ ok: true; value: string } | { ok: false; fix: string }>
  fetch: HttpClient
  now: () => number
}

const DEFAULT_DEPS: CursorAuthDeps = { resolve: resolveSecretCached, fetch, now: Date.now }

let minted: { key: string; token: string } | undefined

function jwtExp(token: string): number | undefined {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
    )
    return isRecord(claims) && typeof claims.exp === 'number' ? claims.exp : undefined
  } catch {
    return undefined
  }
}

const fail = (why: string): CursorAuth => ({ ok: false, failure: `cursor_secret: ${why}` })
const tokenEnv = (token: string): CursorAuth => ({ ok: true, env: { CURSOR_AUTH_TOKEN: token } })

export async function cursorAuthEnv(
  ref: KeyringItemRef,
  deps: CursorAuthDeps = DEFAULT_DEPS,
): Promise<CursorAuth> {
  const secret = await deps.resolve(ref)
  if (!secret.ok) {
    return fail(secret.fix)
  }
  const fresh = (jwt: string): boolean => {
    const exp = jwtExp(jwt)
    return exp !== undefined && exp - deps.now() / MS_PER_S > RENEW_BEFORE_S
  }
  if (minted?.key === secret.value && fresh(minted.token)) {
    return tokenEnv(minted.token)
  }
  let res: Response
  try {
    res = await deps.fetch(EXCHANGE_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret.value}`, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    })
  } catch (err) {
    return fail(`exchanging the Cursor API key failed: ${errMessage(err)}`)
  }
  if (!res.ok) {
    return fail(`Cursor refused the API key (HTTP ${res.status}); store a current key`)
  }
  const body: unknown = await res.json().catch(() => undefined)
  const token = isRecord(body) ? body.accessToken : undefined
  if (typeof token !== 'string' || !fresh(token)) {
    return fail('Cursor answered the key exchange without a usable access token')
  }
  minted = { key: secret.value, token }
  return tokenEnv(token)
}
