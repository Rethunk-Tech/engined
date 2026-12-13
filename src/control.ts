/** The `/engined/v1` control surface: what the door reports about its engines and the verbs that start, hold, release, stop or read logs of one. */

import { routeForChainHop } from './chain.ts'
import { hopsOfChain, resolveQualified } from './dispatch.ts'
import { type DoorContext, getLlamaRouter } from './doorContext.ts'
import type { EngineRegistry } from './engines.ts'
import { StopFailedError } from './errors/stopFailed.ts'
import {
  engineErrorStatus,
  jsonError,
  readModelBody,
  STATUS_BAD_GATEWAY,
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
} from './http.ts'
import { followLogs } from './logFollow.ts'
import { errMessage } from './records.ts'
import type { EngineStatus, StartResponse, StartRow } from './responses.ts'
import {
  addressForRoute,
  LOCAL_UPSTREAM,
  qualifiedSegments,
  siblingRouteCount,
} from './routeAddress.ts'
import type { ResolvedRoute } from './types.ts'

/** How long a hold stands unrenewed: long enough for the slowest local suite that loads llama or comfy, short enough that a run killed mid-hold (the likeliest holder) does not keep the engine out of service. */
const DEFAULT_HOLD_SECONDS = 1800
const MAX_HOLD_SECONDS = 3600
/** Enough to see a crash's stack without streaming a whole boot log by default. */
const DEFAULT_LOG_TAIL = 200
const MAX_LOG_TAIL = 5000

/**
 * Contention comes from the routers, which the door owns and the registry does not know, so it is
 * added here. An engine no request has touched has no router and reports no roles. Shared by
 * `GET /engined/v1/engines` and the events frames so a subscriber sees what a poller does.
 */
export function attachLlamaRoles(ctx: DoorContext, engines: EngineStatus[]): void {
  for (const engine of engines) {
    const busy = ctx.llamaRouters.get(engine.id)?.contention()
    if (busy !== undefined && busy.length > 0) {
      engine.roles = busy
    }
  }
}

/** Live SSE frames are one engine; the poller's loop is the same reading. */
export function engineWithLlamaRoles(ctx: DoorContext, status: EngineStatus): EngineStatus {
  const busy = ctx.llamaRouters.get(status.id)?.contention()
  if (busy === undefined || busy.length === 0) {
    return status
  }
  return { ...status, roles: busy }
}

/** The outstanding failed config load: why, and the hash of the files it read. */
export interface ConfigFault {
  message: string
  sha256?: string
}

export async function handleEngines(
  ctx: DoorContext,
  fault: ConfigFault | undefined,
): Promise<Response> {
  const listed = await ctx.registry.list()
  attachLlamaRoles(ctx, listed.engines)
  for (const engine of listed.engines) {
    const probes = ctx.probes.forEngine(engine.id)
    if (probes.length > 0) {
      engine.probes = probes
    }
  }
  listed.config_error = fault?.message
  listed.config_error_sha256 = fault?.sha256
  listed.config_sha256 = ctx.getConfig().source_sha256
  listed.discovery = ctx.getConfig().model_discovery
  return Response.json(listed)
}

/** `/engined/v1/start`'s target: a chain resolves to its FIRST hop only (starting every hop spins up containers the first will answer for); a bare `@/<model>` resolves to every route offering it; two/three-segment forms are already engine-specific. */
function resolveStartRoutes(
  model: string,
  ctx: DoorContext,
): { ok: true; routes: readonly ResolvedRoute[] } | { ok: false; error: string } {
  const config = ctx.getConfig()
  const chainHops = hopsOfChain(config, model)
  if (chainHops !== undefined) {
    const [first] = chainHops
    if (first === undefined) {
      return { ok: false, error: `chain "${model}" has no hops` }
    }
    const route = routeForChainHop(config.routes, first)
    return route === undefined
      ? { ok: false, error: `chain "${model}"'s first hop "${first}" does not resolve to a route` }
      : { ok: true, routes: [route] }
  }
  const segments = qualifiedSegments(model)
  if (segments === undefined) {
    return { ok: false, error: `unknown model "${model}"` }
  }
  if (segments.length === 1) {
    const modelId = segments[0] as string
    const candidates = config.routes.filter((r) => !r.disabled && r.model === modelId)
    return candidates.length === 0
      ? { ok: false, error: `model "${modelId}" does not exist` }
      : { ok: true, routes: candidates }
  }
  const resolved = resolveQualified(segments, { config, registry: ctx.registry })
  return resolved.ok ? { ok: true, routes: [resolved.route] } : resolved
}

/** The canonical `@/...` a route answers for, as `GET /openai/v1/models` lists it; `routes` breaks ties (`addressForRoute`/`siblingRouteCount`). */
export function routeAddress(route: ResolvedRoute, routes: readonly ResolvedRoute[]): string {
  return addressForRoute(route, siblingRouteCount(route, routes))
}

/**
 * One resolved route's action by engine class: the local llama router `warm`s; a container
 * engine with a per-model route (whisper) does the stop-and-restart in `EngineRegistry.start`
 * with `model` carried through (its 409-on-held-leases applies); anything else local is that
 * same availability check; a non-`"local"` upstream is a no-op that says so. A non-llama engine
 * never goes through `getLlamaRouter`: a whisper route has no `role` and `warm` throws on one.
 */
async function startRoute(ctx: DoorContext, route: ResolvedRoute): Promise<StartRow> {
  const address = routeAddress(route, ctx.getConfig().routes)
  const { engine: engineId, upstream } = route
  if (upstream !== LOCAL_UPSTREAM) {
    const status = ctx.registry.get(engineId)
    const row = {
      address,
      engine: engineId,
      upstream,
      state: status?.state ?? 'unavailable',
      fix: `upstream "${upstream ?? 'ambient'}" is not local; nothing to start here`,
      started: false,
    }
    return row
  }
  if (ctx.registry.isLocalLlama(engineId)) {
    const engineEntry = ctx.registry.entry(engineId)
    if (engineEntry === undefined) {
      const row = {
        address,
        engine: engineId,
        upstream,
        state: 'unavailable' as const,
        fix: `unknown engine "${engineId}"`,
        started: false,
      }
      return row
    }
    // `warm` reports per caller whether this call swapped the resident, so two concurrent starts on one cold model never both claim it.
    const started = await getLlamaRouter(ctx, engineEntry).warm(route)
    const status = ctx.registry.get(engineId)
    const row = {
      address,
      engine: engineId,
      upstream,
      state: status?.state ?? 'unavailable',
      fix: status?.fix,
      started,
    }
    return row
  }
  const status = await ctx.registry.start(engineId, route.model)
  const row = {
    address,
    engine: engineId,
    upstream,
    state: status.state,
    fix: status.fix,
    started: status.launched,
  }
  return row
}

/** `keep_for_seconds` from a start body: absent is `undefined`, a non-number below 1 is a 400, anything above the hold ceiling is clamped to it. */
function keepForSeconds(value: unknown): number | undefined | Response {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return jsonError(STATUS_BAD_REQUEST, 'keep_for_seconds must be a number of at least 1')
  }
  return Math.min(Math.trunc(value), MAX_HOLD_SECONDS)
}

/** `POST /engined/v1/start`: a model address or chain name, started where "started" means something. Never returns a `url`; reaching the engine is a separate request to the door. */
export async function handleStart(ctx: DoorContext, req: Request): Promise<Response> {
  const parsed = await readModelBody(req)
  if (parsed instanceof Response) {
    return parsed
  }
  const resolved = resolveStartRoutes(parsed.model, ctx)
  if (!resolved.ok) {
    return jsonError(STATUS_BAD_REQUEST, resolved.error)
  }
  const keepSeconds = keepForSeconds(parsed.body.keep_for_seconds)
  if (keepSeconds instanceof Response) {
    return keepSeconds
  }
  try {
    const rows = await Promise.all(resolved.routes.map((route) => startRoute(ctx, route)))
    const data =
      keepSeconds === undefined
        ? rows
        : rows.map((row) => {
            const until =
              row.upstream === LOCAL_UPSTREAM
                ? ctx.keepWarm.keep(row.engine, keepSeconds)
                : undefined
            return until === undefined ? row : { ...row, keep_until: new Date(until).toISOString() }
          })
    return Response.json({ object: 'list', data } satisfies StartResponse)
  } catch (err) {
    return jsonError(engineErrorStatus(err), errMessage(err))
  }
}

/** `?seconds=` clamped to the documented ceiling; absent, empty, zero or non-numeric means the default. */
export function holdSeconds(url: URL): number {
  const asked = Math.trunc(Number(url.searchParams.get('seconds')))
  return asked >= 1 ? Math.min(asked, MAX_HOLD_SECONDS) : DEFAULT_HOLD_SECONDS
}

/**
 * `POST /engined/v1/engines/<id>/hold`: stops this engine and keeps it stopped so a second process
 * can load the same weights without racing the door for the pool (two copies of comfy or llama
 * do not fit). A start refuses while it stands: a caller told "held" retries, where an OOM takes
 * the box.
 */
export function handleHold(registry: EngineRegistry, id: string, url: URL): Promise<Response> {
  const seconds = holdSeconds(url)
  return answer(
    () => registry.hold(id, seconds),
    (err) => (err instanceof StopFailedError ? STATUS_BAD_GATEWAY : STATUS_NOT_FOUND),
  )
}

/** `POST /engined/v1/engines/<id>/unhold`: ends a hold early rather than waiting out its TTL. */
export function handleUnhold(registry: EngineRegistry, id: string): Promise<Response> {
  return answer(() => registry.unhold(id))
}

export function handleStop(registry: EngineRegistry, id: string): Promise<Response> {
  return answer(() => registry.stop(id))
}

async function answer(
  work: () => Promise<unknown>,
  status: (err: unknown) => number = () => STATUS_NOT_FOUND,
): Promise<Response> {
  try {
    return Response.json(await work())
  } catch (err) {
    return jsonError(status(err), errMessage(err))
  }
}

/** `?tail=` is clamped rather than rejected (asking for more than the door serves wants as many as it can get); `?follow=true` streams (`logFollow.ts`). */
export async function handleLogs(
  ctx: DoorContext,
  id: string,
  url: URL,
  signal: AbortSignal,
): Promise<Response> {
  const raw = url.searchParams.get('tail')
  const asked = Number(raw === null || raw === '' ? DEFAULT_LOG_TAIL : raw)
  const tail = Number.isFinite(asked)
    ? Math.min(Math.max(1, Math.trunc(asked)), MAX_LOG_TAIL)
    : DEFAULT_LOG_TAIL
  if (url.searchParams.get('follow') === 'true') {
    return followLogs(ctx, id, tail, signal)
  }
  const res = await ctx.registry.logs(id, tail)
  return 'error' in res ? jsonError(STATUS_NOT_FOUND, res.error) : Response.json(res)
}

export async function handleRelease(registry: EngineRegistry, id: string): Promise<Response> {
  const res = await registry.release(id)
  return 'error' in res ? jsonError(STATUS_BAD_REQUEST, res.error) : Response.json(res)
}

export async function handleResources(registry: EngineRegistry, id: string): Promise<Response> {
  const res = await registry.resources(id)
  return 'error' in res ? jsonError(STATUS_NOT_FOUND, res.error) : Response.json(res)
}
