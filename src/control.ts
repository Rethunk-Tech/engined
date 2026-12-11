/**
 * The `/engined/v1` control surface: what the door reports about its engines,
 * and the verbs that start, hold, release, stop, or read the logs of one.
 * Every one of them answers about engines rather than serving content.
 */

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

/**
 * How long a hold stands without being renewed. Long enough for the slowest
 * local suite that loads llama or comfy, short enough that a run killed
 * mid-hold does not keep the engine out of service for an operator who never
 * asked for it -- the caller most likely to want a hold is a test run, which is
 * the caller most likely to die holding one.
 */
const DEFAULT_HOLD_SECONDS = 1800
const MAX_HOLD_SECONDS = 3600
/** Enough to see a crash's stack without streaming a whole boot log by default. */
const DEFAULT_LOG_TAIL = 200
const MAX_LOG_TAIL = 5000

/**
 * Contention comes from the routers, which the door owns and the registry has
 * never heard of -- so it is added here rather than by giving `EngineRegistry`
 * a back-reference to the door. An engine no request has touched yet has no
 * router, and so reports no roles, which is the honest answer.
 *
 * Shared by `GET /engined/v1/engines` and the events snapshot/live frames so
 * a subscriber cannot see a quieter picture than a poller.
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

/**
 * `/engined/v1/start`'s target: a chain name resolves to its FIRST hop only
 * (warming exists to avoid a cold first turn; starting every hop spins up
 * containers for requests the first hop will answer), a bare `@/<model>`
 * resolves to every route offering it -- one address can name more than one
 * engine, unlike the single-winner pick a chat dispatch makes -- and the
 * two/three-segment forms are already engine-specific.
 */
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

/**
 * The canonical `@/...` a route answers for -- the same address
 * `GET /openai/v1/models` lists it under, never a URL. A start row reports
 * it; a chat dispatch walks it as the one hop `runChain` takes; an
 * answering-route header names it. `routes` is the table to break ties
 * against -- `addressForRoute`/`siblingRouteCount` in `routeAddress.ts`.
 */
export function routeAddress(route: ResolvedRoute, routes: readonly ResolvedRoute[]): string {
  return addressForRoute(route, siblingRouteCount(route, routes))
}

/**
 * One resolved route's action, by engine class:
 *  - the local llama router: `warm`, the only start path there is now.
 *  - a container engine with a per-model route (whisper): the stop-and-restart
 *    already in `EngineRegistry.start`, `model` carried through so its own
 *    409-on-held-leases applies.
 *  - anything else local (comfy, a container-less agentic-cli route): the
 *    same `EngineRegistry.start` call, which is already a plain availability
 *    check with nothing to start for a spec that runs no container.
 *  - a route whose upstream is not `"local"` at all: a no-op that says so,
 *    never an error -- warming a peer or provider is not this delivery's job.
 * Never routes a non-llama engine through `getLlamaRouter`: a whisper route
 * carries `filename` and no `role`, and `warm` throws on a roleless model.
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
    // `warm` reports whether this call is the one that swapped the resident
    // -- its own lease queue already knows, computed per caller -- so two
    // concurrent starts on one cold model never both claim they started it.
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

/**
 * `POST /engined/v1/start`: a model address or a chain name, resolved to the
 * route(s) it names and started where "started" means something. Never hands
 * back a `url` -- reaching the engine is a separate request, to the door, by
 * address; this verb only answers what state it is in.
 */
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
 * `POST /engined/v1/engines/<id>/hold`: stop this engine and keep it stopped,
 * so a second process can load the same weights without racing the door for
 * the pool. comfy is ~42 GiB and llama ~30 GiB on this box; two copies of
 * either, or one of each, is what there is no room for.
 *
 * A hold degrades service deliberately -- a start refuses while it stands --
 * which is the trade it exists to make: a caller told "held" retries, where an
 * OOM takes the box and everything else running on it.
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

/**
 * `?tail=` is clamped rather than rejected: a consumer asking for more lines
 * than the door will serve wants as many as it can get, not a 400.
 * `?follow=true` streams instead of dumping: see `logFollow.ts`.
 */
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
