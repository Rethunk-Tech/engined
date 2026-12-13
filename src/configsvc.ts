/** The config UI's HTTP server: origin checks, login, sessions, and the JSON API behind them. */

import { randomBytes } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import page from './configsvc/ui/index.html'
import { type ConfigsvcDeps, configApi, readJson } from './configsvcApi.ts'
import { createAuth, SESSION_COOKIE, SESSION_IDLE_MS } from './configsvcAuth.ts'
import { CONFIGSVC_URL_PREFIX } from './configsvcCli.ts'
import {
  BRIDGE_HOP_HEADER,
  bridgeAuthority,
  CONFIGSVC_TLS_PORT,
  hopMatches,
} from './configsvcHost.ts'
import { liveApi } from './configsvcLive.ts'
import {
  jsonError,
  STATUS_FORBIDDEN,
  STATUS_INTERNAL_SERVER_ERROR,
  STATUS_NOT_FOUND,
  STATUS_TOO_MANY_REQUESTS,
  STATUS_UNAUTHORIZED,
} from './http.ts'
import { errMessage } from './records.ts'

const LOOPBACK = '127.0.0.1'
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

export interface ConfigsvcOptions {
  /** 0 picks a free port; the bound one is on the result. */
  port: number
  passwordHash?: string
  now?: () => number
  /** The name the TLS bridge serves this listener on; its requests arrive over HTTPS with that `Host`. */
  bridgeHost?: string
  /** Shared with Caddy's `header_up`; X-Forwarded-For is ignored unless this matches. */
  bridgeHop?: string
}

export interface StartedConfigsvc {
  port: number
  /** The line to log: `${CONFIGSVC_URL_PREFIX}<url>`, carrying the token when no password hash is set. */
  logLine: string
  url: string
  token: string | undefined
  stop: () => void
}

/**
 * A page on another origin, or a request addressed to a name that is not this
 * listener's, is refused. The listener is loopback, so the Host is a loopback
 * name at its port, or the bridge's own authority, which then must come with
 * an https Origin of that name. A matching Origin of this listener is allowed.
 */
function refuseForeign(
  req: Request,
  port: number,
  bridgeHost: string | undefined,
): Response | undefined {
  const site = req.headers.get('Sec-Fetch-Site')
  const host = req.headers.get('Host')
  const origin = req.headers.get('Origin')
  if (site !== null && site !== 'none' && site !== 'same-origin') {
    return jsonError(STATUS_FORBIDDEN, 'cross-origin requests are refused')
  }
  const bridged = bridgeHost !== undefined && host === bridgeAuthority(bridgeHost)
  if (origin !== null && origin !== `${bridged ? 'https' : 'http'}://${host}`) {
    return jsonError(STATUS_FORBIDDEN, 'cross-origin requests are refused')
  }
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
  if (!bridged && host !== null && !allowed.includes(host)) {
    return jsonError(STATUS_FORBIDDEN, `Host "${host}" is outside the loopback set`)
  }
  return undefined
}

function sessionCookie(id: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; ${secure ? 'Secure; ' : ''}Path=/; Max-Age=${SESSION_IDLE_MS / 1000}`
}

function withHeaders(res: Response): Response {
  const headers = new Headers(res.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value)
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * HTMLBundle only works as a route, which skips fetch (and Origin/XFO), so it is
 * served on a socket nothing else dials and GET / plus the hashed assets are
 * pulled through `get`. Windows has no reliable unix-socket server in Bun: an
 * ephemeral loopback port stands in there.
 */
function startUiServer(): { get: (pathname: string) => Promise<Response>; stop: () => void } {
  const sock =
    process.platform === 'win32'
      ? undefined
      : join(tmpdir(), `engined-configsvc-${randomBytes(12).toString('hex')}.sock`)
  const ui = Bun.serve({
    ...(sock === undefined ? { hostname: LOOPBACK, port: 0 } : { unix: sock }),
    development: false,
    routes: { '/': page },
  })
  return {
    get: (pathname) =>
      sock === undefined
        ? fetch(`http://${LOOPBACK}:${ui.port}${pathname}`)
        : fetch(`http://127.0.0.1${pathname}`, { unix: sock }),
    stop: () => {
      ui.stop(true)
      if (sock !== undefined) {
        try {
          unlinkSync(sock)
        } catch {
          // Already gone after a clean listen shutdown.
        }
      }
    },
  }
}

export function startConfigsvc(opts: ConfigsvcOptions, deps: ConfigsvcDeps): StartedConfigsvc {
  const auth = createAuth({ passwordHash: opts.passwordHash, now: opts.now })
  const viaBridge = (req: Request): boolean =>
    opts.bridgeHost !== undefined && req.headers.get('Host') === bridgeAuthority(opts.bridgeHost)

  const exchange = async (
    secret: string,
    client: string,
    secure: boolean,
  ): Promise<{ cookie?: string; refusal?: Response }> => {
    const session = await auth.login(secret, client)
    if (session === 'limited') {
      const refusal = jsonError(STATUS_TOO_MANY_REQUESTS, 'too many failed attempts; wait a minute')
      refusal.headers.set('Retry-After', '60')
      return { refusal }
    }
    return session === undefined
      ? { refusal: jsonError(STATUS_UNAUTHORIZED, 'wrong credentials') }
      : { cookie: sessionCookie(session, secure) }
  }

  /** The one unauthenticated API route: `POST /login`. The shell and its bundled assets are origin-gated GETs, and the page exchanges a `?token=` link through this route. */
  async function signIn(
    loginReq: Request,
    loginUrl: URL,
    peerAddr: string,
  ): Promise<Response | undefined> {
    if (loginReq.method !== 'POST' || loginUrl.pathname !== '/login') {
      return undefined
    }
    const parsed = await readJson(loginReq)
    if (parsed instanceof Response) {
      return parsed
    }
    const body = parsed ?? {}
    const secret = auth.token === undefined ? body.password : body.token
    const done = await exchange(
      typeof secret === 'string' ? secret : '',
      peerAddr,
      viaBridge(loginReq),
    )
    return (
      done.refusal ??
      new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json', 'set-cookie': done.cookie as string },
      })
    )
  }

  async function handle(req: Request, client: string): Promise<Response> {
    const url = new URL(req.url)
    const refusal = refuseForeign(req, server.port as number, opts.bridgeHost)
    if (refusal !== undefined) {
      return refusal
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const bundled = await ui.get(url.pathname)
      if (bundled.status !== 404) {
        return bundled
      }
    }
    const signedIn = await signIn(req, url, client)
    if (signedIn !== undefined) {
      return signedIn
    }
    const cookie = req.headers.get('Cookie')
    if (!auth.authorize(cookie)) {
      return jsonError(STATUS_UNAUTHORIZED, 'sign in first')
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      auth.logout(cookie)
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          'content-type': 'application/json',
          'set-cookie': `${SESSION_COOKIE}=; Max-Age=0; ${viaBridge(req) ? 'Secure; ' : ''}Path=/`,
        },
      })
    }
    const info = { client }
    const routed =
      (await configApi(req, url.pathname, deps, info)) ?? (await liveApi(req, url.pathname, deps))
    return routed ?? jsonError(STATUS_NOT_FOUND, 'not found')
  }

  const ui = startUiServer()
  const server = Bun.serve({
    hostname: LOOPBACK,
    port: opts.port,
    idleTimeout: 0,
    // Development mode bundles on every request and injects Bun's hot-reload client; a release serves a fixed bundle.
    development: false,
    // Bun 1.4 binds a second process to the same port when development is false unless this is spelled out,
    // so a second config UI would share the port, and the token, with the first instead of failing.
    reusePort: false,
    async fetch(req, srv) {
      try {
        // Behind the bridge, Caddy's hop header is what authenticates X-Forwarded-For.
        const peer = srv.requestIP(req)?.address ?? 'unknown'
        const forwarded =
          viaBridge(req) && hopMatches(opts.bridgeHop, req.headers.get(BRIDGE_HOP_HEADER))
            ? req.headers.get('X-Forwarded-For')?.split(',')[0]?.trim()
            : undefined
        return withHeaders(await handle(req, forwarded || peer))
      } catch (err) {
        process.stderr.write(`configsvc: ${errMessage(err)}\n`)
        return withHeaders(jsonError(STATUS_INTERNAL_SERVER_ERROR, 'internal error'))
      }
    },
  })
  const port = server.port as number
  const url =
    opts.bridgeHost === undefined
      ? `http://${LOOPBACK}:${port}/`
      : `https://${opts.bridgeHost}:${CONFIGSVC_TLS_PORT}/`
  const shown = auth.token === undefined ? url : `${url}?token=${auth.token}`
  return {
    port,
    url,
    token: auth.token,
    logLine: `${CONFIGSVC_URL_PREFIX}${shown}`,
    stop: () => {
      server.stop(true)
      ui.stop()
    },
  }
}
