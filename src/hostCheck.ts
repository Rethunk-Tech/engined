/** The `Host` allowlist: a page on a hostile name rebound to this machine must not read the door. */
import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { isRecord } from './records.ts'

const TAILSCALE_TIMEOUT_MS = 2000
/** How long a tailnet probe's answer stands, so a hostile `Host` cannot spawn one per request. */
const TAILSCALE_RETRY_MS = 60_000
const PORT_SUFFIX_RE = /:\d*$/
const TRAILING_DOT_RE = /\.$/
/** Stable for the process's life: `hostname()` does not change under a running unit. */
let hostnameNames: Set<string> | undefined
/** The tailnet name, and when the probe ran; `name` undefined is a probe that found none. */
let tailnet: { name: string | undefined; at: number } | undefined

function bareHost(authority: string): string {
  if (!authority.startsWith('[')) {
    return authority.replace(PORT_SUFFIX_RE, '').toLowerCase().replace(TRAILING_DOT_RE, '')
  }
  const close = authority.indexOf(']')
  // `Host: [::1` has no close bracket. `slice(1, -1)` would then hand back
  // `::`, which `isIP` accepts as a valid literal -- a malformed authority
  // must not become one.
  if (close === -1) {
    return ''
  }
  return authority.slice(1, close).toLowerCase()
}

function ownNames(): Set<string> {
  if (hostnameNames === undefined) {
    const full = hostname().toLowerCase()
    hostnameNames = new Set([full, full.split('.')[0] ?? full])
  }
  return hostnameNames
}

/** Asks `tailscale` for its MagicDNS name without blocking the event loop. */
export type TailnetProbe = () => Promise<string | undefined>

const tailscaleProbe: TailnetProbe = async () => {
  try {
    const proc = Bun.spawn(['tailscale', 'status', '--json'], {
      timeout: TAILSCALE_TIMEOUT_MS,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const parsed: unknown = JSON.parse(await new Response(proc.stdout).text())
    const self = isRecord(parsed) ? parsed.Self : undefined
    const dns = isRecord(self) ? self.DNSName : undefined
    return typeof dns === 'string' && dns !== '' ? bareHost(dns) : undefined
  } catch {
    // No tailscale yet, or it is not up: retried after the cooldown.
    return
  }
}

let inflight: Promise<string | undefined> | undefined

function refreshTailnet(probe: TailnetProbe): Promise<string | undefined> {
  inflight ??= probe()
    .then((name) => {
      tailnet = { name, at: Date.now() }
      return name
    })
    .finally(() => {
      inflight = undefined
    })
  return inflight
}

/**
 * The tailnet MagicDNS name, when `tailscale` answers with one.
 *
 * The unit can boot before `tailscale` is up, so a probe that found nothing is
 * not the machine's final set of names. The cache is time-bounded rather than
 * final: past the cooldown the cached answer is still returned at once while
 * one background probe refreshes it, so a hostile `Host` costs one probe per
 * cooldown and no request waits on `tailscale` after the first.
 */
function tailnetName(probe: TailnetProbe): string | undefined | Promise<string | undefined> {
  if (tailnet === undefined) {
    return refreshTailnet(probe)
  }
  if (Date.now() - tailnet.at >= TAILSCALE_RETRY_MS) {
    refreshTailnet(probe).catch(() => undefined)
  }
  return tailnet.name
}

/** A missing `Host` (HTTP/1.0) is allowed; so are IP literals, `localhost`, `*.localhost`, this machine's names, and `allowed`. */
export function isAllowedHost(
  authority: string | null | undefined,
  allowed: readonly string[],
  probe: TailnetProbe = tailscaleProbe,
): boolean | Promise<boolean> {
  if (authority === null || authority === undefined || authority === '') {
    return true
  }
  const host = bareHost(authority)
  if (host === '') {
    return false
  }
  if (
    isIP(host) !== 0 ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    allowed.includes(host) ||
    ownNames().has(host)
  ) {
    return true
  }
  const name = tailnetName(probe)
  return name instanceof Promise ? name.then((n) => n === host) : name === host
}

export const HOST_REFUSAL = (authority: string): string =>
  `Host "${authority}" is not allowed; add its name to allowed_hosts in the config`
