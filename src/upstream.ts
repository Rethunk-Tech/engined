/**
 * The half every upstream-addressed engine shares: an address and a keyring secret projected into
 * exactly one header. Nothing is launched or resident, so it sits beside the lifecycle. Shared
 * with `main.ts`'s `resolveRedirect` so the never-cached secret rule cannot drift between copies.
 * The resolved value reaches only a request header engined sends (including the agentic
 * forwarder's, `src/launchUpstream.ts`), never a child process, log line or error body.
 */

import type { Exec as SecretExec } from './exec.ts'
import { STATUS_BAD_GATEWAY, STATUS_UNAVAILABLE } from './http.ts'
import { forgetSecret, resolveSecretCached } from './secrets.ts'
import type { Upstream } from './types.ts'

/** Where an upstream actually is, and what proves we may talk to it. */
export interface UpstreamEndpoint {
  /** The configured `base_url`, verbatim — engined writes no port for anything but this. */
  base_url: string
  /** `{ [secret.header]: <resolved value>, or "<scheme> <resolved value>" when the secret names one }`. One header, named by config. */
  headers: Record<string, string>
}

type UpstreamResolution =
  { ok: true; endpoint: UpstreamEndpoint } | { ok: false; status: number; error: string }

/** `header` and `scheme` ride along so a caller never has to reach back into `upstream.secret` the resolver already validated. */
type SecretResolution =
  | { ok: true; value: string; header: string; scheme?: string }
  | { ok: false; status: number; error: string }

const TRAILING_SLASHES = /\/+$/
const LEADING_SLASHES = /^\/+/
/** Anchored on the segment boundary so `/v1beta/...` is left alone. */
const DOOR_VERSION_PREFIX = /^\/(?:openai\/v1|anthropic)(?=\/)/

/** Drops the cached secret after the upstream refused it, so the next call reads the keyring again. */
export function forgetUpstreamSecret(upstream: Upstream, status: number): void {
  if (upstream.secret !== undefined && (status === 401 || status === 403)) {
    forgetSecret(upstream.secret)
  }
}

/** The raw secret, which only `resolveUpstream` turns into its header. A found secret is cached briefly (`resolveSecretCached`); a locked or missing one never is, since a `--user` unit boots before the keyring unlocks and must recover at the next sign-in without a reload. */
async function resolveUpstreamSecret(
  upstream: Upstream,
  secretExec?: SecretExec,
): Promise<SecretResolution> {
  if (!upstream.secret) {
    return {
      ok: false,
      // 502, not 503: a missing configured secret is misconfiguration that waiting never fixes, unlike a locked keyring entry below.
      status: STATUS_BAD_GATEWAY,
      error: `upstream "${upstream.id}" has no configured secret`,
    }
  }
  const outcome = await resolveSecretCached(upstream.secret, secretExec)
  return outcome.ok
    ? {
        ok: true,
        value: outcome.value,
        header: upstream.secret.header,
        scheme: upstream.secret.scheme,
      }
    : { ok: false, status: STATUS_UNAVAILABLE, error: outcome.fix }
}

/** One wording for the missing-address refusal. */
function noBaseUrlFix(upstreamId: string): string {
  return `upstream "${upstreamId}" has no configured base_url`
}

/** The address and the one header, for every caller that speaks HTTP straight to an upstream. */
export async function resolveUpstream(
  upstream: Upstream,
  secretExec?: SecretExec,
): Promise<UpstreamResolution> {
  if (upstream.base_url === undefined) {
    // 502, not 503: misconfiguration, which no amount of waiting fixes.
    return { ok: false, status: STATUS_BAD_GATEWAY, error: noBaseUrlFix(upstream.id) }
  }
  const resolved = await resolveUpstreamSecret(upstream, secretExec)
  if (!resolved.ok) {
    return resolved
  }
  return {
    ok: true,
    endpoint: {
      base_url: upstream.base_url,
      headers: {
        ...upstream.headers,
        [resolved.header]:
          resolved.scheme === undefined ? resolved.value : `${resolved.scheme} ${resolved.value}`,
      },
    },
  }
}

/** Joins a door path onto a base URL without either half knowing the other's punctuation. `new URL("/v1/x", base)` would discard the base's path, which must survive (`https://api.elevenlabs.io/v1`, `https://api.kimi.com/coding/`). */
export function upstreamUrl(base: string, path: string): string {
  return `${base.replace(TRAILING_SLASHES, '')}/${path.replace(LEADING_SLASHES, '')}`
}

/**
 * The door's `/v1` is engined's, not the upstream's. Providers document a `base_url` already
 * carrying its version segment, so joining the door's path verbatim gives `/v1/v1/chat/completions`
 * and a 404 that reads like a wrong address. Stripped here so operators can copy a provider's
 * documented URL.
 */
export function upstreamPath(doorPath: string): string {
  return doorPath.replace(DOOR_VERSION_PREFIX, '')
}
