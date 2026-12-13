/** Resolves an OpenAI `model` string to a route for one door endpoint; pure over `Config` and the registry's `get`/`serves`/`entry`, testable without `Bun.serve` or docker. */

import { chainHopRoutes } from './chain.ts'
import { groupCursorModels, resolveCursorVariant } from './cursorModels.ts'
import type { DoorContext } from './doorContext.ts'
import type { EngineRegistry } from './engines.ts'
import { jsonError, STATUS_BAD_REQUEST } from './http.ts'
import type { Inventory } from './inventory.ts'
import { CURSOR_ENGINE_ID } from './modelSources.ts'
import {
  decodeAddressSegment,
  encodeAddressSegment,
  qualifiedSegments,
  routeForHop,
  WILDCARD_MODEL,
} from './routeAddress.ts'
import {
  CONTENT_ENDPOINT_CHAT,
  CONTENT_ENDPOINT_MESSAGES,
  CONTENT_ENDPOINT_RESPONSES,
  CONTENT_ENDPOINT_SPEECH,
  CONTENT_ENDPOINT_TRANSCRIPTIONS,
  routeServes,
} from './routeServes.ts'
import type { Config, Egress, ResolvedRoute } from './types.ts'
import { EGRESS_RANK } from './types.ts'

type ModelDispatch =
  { ok: true; kind: 'model'; route: ResolvedRoute } | { ok: false; error: string }

export type Dispatch =
  ModelDispatch | { ok: true; kind: 'chain'; chain: string; hops: readonly string[] }

/** Everything one resolution reads. No `endpoint` skips the serves check: starting a container asks nothing about which door path the engine answers. `body` is the caller's own JSON, read only for the cursor engine's `reasoning_effort`/`service_tier` -- absent for every caller (start, audio, images) that never carries either. */
interface ResolveCtx {
  endpoint?: string
  config: Config
  registry: EngineRegistry
  body?: Record<string, unknown>
}

/**
 * `@/cursor/<base>` collapses Cursor's flat per-reasoning-level ids onto one address per base (mirrors the `modelsMenu.ts` row). `reasoning_effort`
 * and `service_tier` pick the real route, so this runs ahead of the exact-string lookup, which would hand every request the default variant.
 * `thinking` breaks the tie where a plain and a `-thinking` sibling share an effort word (`resolveCursorVariant`).
 * Gated on every route of the engine being ambient (`upstream === null`): an engine named "cursor" pointed at a real upstream must not have its ids swallowed.
 */
function resolveCursorBase(
  engineRoutes: readonly ResolvedRoute[],
  seg: string,
  body: Record<string, unknown> | undefined,
): ResolvedRoute | undefined {
  const served = engineRoutes.filter((r) => !r.disabled && r.model !== undefined)
  if (served.length === 0 || !served.every((r) => r.upstream === null)) {
    return undefined
  }
  const groups = groupCursorModels(served.map((r) => r.model as string))
  const group = groups.get(seg)
  if (group === undefined) {
    return undefined
  }
  const reasoningEffort =
    typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : undefined
  const serviceTier = typeof body?.service_tier === 'string' ? body.service_tier : undefined
  const thinking = typeof body?.thinking === 'boolean' ? body.thinking : undefined
  const picked = resolveCursorVariant(group, { reasoningEffort, serviceTier, thinking })
  return picked === undefined ? undefined : served.find((r) => r.model === picked.id)
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/** `engine.serves(endpoint)`, or the model-less form when the route has no model. The one funnel every resolved dispatch passes through, so the disabled check lives here rather than in each resolver. */
function withEndpointCheck(route: ResolvedRoute, ctx: ResolveCtx): ModelDispatch {
  const { engine, model } = route
  if (ctx.registry.entry(engine)?.disabled) {
    return fail(`engine "${engine}" is disabled in config`)
  }
  if (
    ctx.endpoint !== undefined &&
    !routeServes(route, ctx.registry.serves(engine)).includes(ctx.endpoint)
  ) {
    const what = model === undefined ? `engine "${engine}"` : `"@/${engine}/${model}"`
    return fail(`${what} does not serve ${ctx.endpoint}`)
  }
  return { ok: true, kind: 'model', route }
}

/** Where this route's bytes travel. Ambient (`upstream === null`) is `"remote"`, matching `Upstream`'s own doc: no upstream leaves the box the same as any other network call. */
export function routeEgress(route: ResolvedRoute, config: Config): Egress {
  if (route.upstream === null) {
    return 'remote'
  }
  return config.upstreams.find((u) => u.id === route.upstream)?.egress ?? 'remote'
}

/** `@/<model>`: the highest-preference route naming it across every engine (local, `lan`, `remote`, declaration order), resolved to exactly ONE route with no walk on failure; fallback is a chain. */
function resolveOneSegment(model: string, ctx: ResolveCtx): ModelDispatch {
  const candidates = ctx.config.routes.filter((r) => !r.disabled && r.model === model)
  if (candidates.length === 0) {
    return fail(`model "${model}" does not exist`)
  }
  const [winner] = [...candidates].sort(
    (a, b) => EGRESS_RANK[routeEgress(a, ctx.config)] - EGRESS_RANK[routeEgress(b, ctx.config)],
  )
  return withEndpointCheck(winner as ResolvedRoute, ctx)
}

/** `@/<engine>/<seg>`: engine+model, or engine+upstream when the engine's routes declare no model (read from the declaration, not from whether `seg` matches an upstream id). Single-valued only because config parse refuses an engine mixing modelless and model-bearing routes. */
function resolveTwoSegments(engineSeg: string, seg: string, ctx: ResolveCtx): ModelDispatch {
  if (!ctx.config.engines.some((e) => e.id === engineSeg)) {
    return fail(`"@/${engineSeg}/${seg}": engine "${engineSeg}" does not exist`)
  }
  // Ahead of the route lookup, which would report a disabled engine's dropped routes as never existing.
  if (ctx.registry.entry(engineSeg)?.disabled) {
    return fail(`engine "${engineSeg}" is disabled in config`)
  }
  const engineRoutes = ctx.config.routes.filter((r) => r.engine === engineSeg)
  if (engineSeg === CURSOR_ENGINE_ID) {
    const cursorRoute = resolveCursorBase(engineRoutes, seg, ctx.body)
    if (cursorRoute !== undefined) {
      return withEndpointCheck(cursorRoute, ctx)
    }
  }
  const { candidates, modelless } = chainHopRoutes(engineRoutes, `@/${engineSeg}/${seg}`)
  if (modelless) {
    const route = candidates.find((r) => !r.disabled)
    if (!route) {
      return fail(`"@/${engineSeg}/${seg}": no route on "${engineSeg}" with upstream "${seg}"`)
    }
    return withEndpointCheck(route, ctx)
  }
  const matches = candidates.filter((r) => !r.disabled)
  if (matches.length === 0) {
    const invented = resolveServedRoute({
      config: ctx.config,
      engineId: engineSeg,
      modelSeg: seg,
      inventory: ctx.registry.inventory,
    })
    if (invented !== undefined) {
      return withEndpointCheck(invented, ctx)
    }
    return fail(`"@/${engineSeg}/${seg}": model "${seg}" does not exist on "${engineSeg}"`)
  }
  const route = routeForHop(engineRoutes, engineSeg, seg)
  if (route === undefined) {
    const qualified = matches.map((r) => `@/${engineSeg}/${r.upstream}/${seg}`).join(', ')
    return fail(`"@/${engineSeg}/${seg}" is ambiguous across upstreams; use one of: ${qualified}`)
  }
  return withEndpointCheck(route, ctx)
}

/** The wildcard template on this engine, optionally pinned to one upstream. */
function wildcardTemplate(
  routes: readonly ResolvedRoute[],
  engineId: string,
  upstream?: string,
): ResolvedRoute | undefined {
  const wild = routes.filter(
    (r) => r.disabled !== true && r.engine === engineId && r.model === WILDCARD_MODEL,
  )
  if (upstream !== undefined) {
    return wild.find((r) => r.upstream === upstream)
  }
  return wild.length === 1 ? wild[0] : undefined
}

/** Declared routes win. A miss against a catalog wildcard becomes a synthesized route only when the cache already lists that wire id; an empty inventory is a 400, not a parse failure. */
export function resolveServedRoute({
  config,
  engineId,
  modelSeg,
  upstreamSeg,
  inventory,
}: {
  config: Config
  engineId: string
  modelSeg: string
  upstreamSeg?: string
  inventory: Inventory
}): ResolvedRoute | undefined {
  if (modelSeg === '' || modelSeg === WILDCARD_MODEL) {
    return
  }
  const declared = routeForHop(config.routes, engineId, modelSeg, upstreamSeg)
  if (declared !== undefined) {
    return declared
  }
  const template = wildcardTemplate(config.routes, engineId, upstreamSeg)
  if (template === undefined || template.upstream === null) {
    return
  }
  const upstream = config.upstreams.find((u) => u.id === template.upstream)
  if (upstream === undefined) {
    return
  }
  const wireId = decodeAddressSegment(modelSeg)
  if (encodeAddressSegment(wireId) !== modelSeg) {
    return
  }
  if (!inventory.peek(upstream).includes(wireId)) {
    return
  }
  return {
    ...template,
    model: modelSeg,
    wire_model: wireId,
    context_in: template.context_in ?? inventory.contextIn(upstream, wireId),
  }
}

/** `@/<engine>/<upstream>/<model>`: fully explicit, the one form with no default to apply. */
function resolveThreeSegments(
  engineSeg: string,
  upstreamSeg: string,
  modelSeg: string,
  ctx: ResolveCtx,
): ModelDispatch {
  if (!ctx.config.engines.some((e) => e.id === engineSeg)) {
    return fail(`"@/${engineSeg}/${upstreamSeg}/${modelSeg}": engine "${engineSeg}" does not exist`)
  }
  if (ctx.registry.entry(engineSeg)?.disabled) {
    return fail(`engine "${engineSeg}" is disabled in config`)
  }
  const route = routeForHop(ctx.config.routes, engineSeg, modelSeg, upstreamSeg)
  if (!route) {
    const invented = resolveServedRoute({
      config: ctx.config,
      engineId: engineSeg,
      modelSeg,
      upstreamSeg,
      inventory: ctx.registry.inventory,
    })
    if (invented !== undefined) {
      return withEndpointCheck(invented, ctx)
    }
    return fail(
      `"@/${engineSeg}/${upstreamSeg}/${modelSeg}": model "${modelSeg}" does not exist on "${engineSeg}"/"${upstreamSeg}"`,
    )
  }
  return withEndpointCheck(route, ctx)
}

/** A `@/...` address by segment count. Exported for `/engined/v1/start`, which resolves the same two- and three-segment forms with no endpoint to check. */
export function resolveQualified(segments: readonly string[], ctx: ResolveCtx): ModelDispatch {
  if (segments.includes(WILDCARD_MODEL)) {
    return fail(`"${WILDCARD_MODEL}" is the wildcard sentinel, not a served address`)
  }
  const [first, second, third] = segments
  if (segments.length === 1) {
    return resolveOneSegment(first as string, ctx)
  }
  if (segments.length === 2) {
    return resolveTwoSegments(first as string, second as string, ctx)
  }
  return resolveThreeSegments(first as string, second as string, third as string, ctx)
}

/**
 * The endpoints a fallback list means anything on. Embeddings are absent deliberately: a second engine's vector is not comparable with the first's.
 * Rerank is absent because no consumer sends it through a chain, so admitting it would ship an untested path (one line adds it when one does).
 * Per-hop `serves` is not checked here: a hop that cannot serve fails as itself and the next is tried, and the caller gets every hop's own reason.
 */
export const CHAIN_ENDPOINTS: ReadonlySet<string> = new Set([
  CONTENT_ENDPOINT_CHAT,
  CONTENT_ENDPOINT_MESSAGES,
  CONTENT_ENDPOINT_RESPONSES,
  CONTENT_ENDPOINT_SPEECH,
  CONTENT_ENDPOINT_TRANSCRIPTIONS,
])

/** Chain hops by caller id. `Object.hasOwn` so inherited Object keys never resolve as chains. */
export function hopsOfChain(config: Config, id: string): string[] | undefined {
  return Object.hasOwn(config.chains, id) ? config.chains[id] : undefined
}

function resolveChain(model: string, endpoint: string, config: Config): Dispatch | undefined {
  const hops = hopsOfChain(config, model)
  if (hops === undefined) {
    return
  }
  if (!CHAIN_ENDPOINTS.has(endpoint)) {
    return fail(`chain "${model}" does not serve ${endpoint}`)
  }
  return { ok: true, kind: 'chain', chain: model, hops }
}

/**
 * `model` resolution for one endpoint. A caller that has not said where its prompt runs has not said whether it may leave the machine, so absent or
 * empty is fatal, not defaulted. A bare string resolves only as a chain name; one-segment `@/<chain-id>` is that chain and wins over a route model id;
 * any other one-segment address is the highest-preference route; a bare model or engine id is 400.
 */
export function resolveModel(
  model: string | undefined,
  endpoint: string,
  ctx: { config: Config; registry: EngineRegistry; body?: Record<string, unknown> },
): Dispatch {
  if (model === undefined || model === '') {
    return fail('model is required')
  }

  const segments = qualifiedSegments(model)
  if (segments !== undefined) {
    const [only] = segments
    if (segments.length === 1 && only !== undefined) {
      const chain = resolveChain(only, endpoint, ctx.config)
      if (chain !== undefined) {
        return chain
      }
    }
    return resolveQualified(segments, { endpoint, ...ctx })
  }

  return resolveChain(model, endpoint, ctx.config) ?? fail(`unknown model "${model}"`)
}

/** `resolveModel` against the door's live config, or the 400 its refusal becomes. */
export function resolveOrRefuse(
  ctx: DoorContext,
  model: string | undefined,
  endpoint: string,
  body?: Record<string, unknown>,
): Extract<Dispatch, { ok: true }> | Response {
  const resolved = resolveModel(model, endpoint, {
    config: ctx.getConfig(),
    registry: ctx.registry,
    body,
  })
  return resolved.ok ? resolved : jsonError(STATUS_BAD_REQUEST, resolved.error)
}

/** Every model and wire id a concrete route already claims on the wildcard template's engine and upstream. */
function claimedIds(config: Config, template: ResolvedRoute): Set<string> {
  const claimed = new Set<string>()
  for (const r of config.routes) {
    if (
      r.disabled ||
      r.engine !== template.engine ||
      r.upstream !== template.upstream ||
      r.model === WILDCARD_MODEL
    ) {
      continue
    }
    if (r.model !== undefined) {
      claimed.add(r.model)
    }
    if (r.wire_model !== undefined) {
      claimed.add(r.wire_model)
    }
  }
  return claimed
}

/** Catalog rows synthesized from each wildcard template; an id whose wire id or address segment a declared non-wildcard route on that engine+upstream already claims is omitted (the alias stays). */
export function expandWildcardRoutes(config: Config, inventory: Inventory): ResolvedRoute[] {
  const out: ResolvedRoute[] = []
  for (const template of config.routes) {
    if (template.disabled || template.model !== WILDCARD_MODEL || template.upstream === null) {
      continue
    }
    const upstream = config.upstreams.find((u) => u.id === template.upstream)
    if (upstream === undefined) {
      continue
    }
    const claimed = claimedIds(config, template)
    for (const wireId of inventory.peek(upstream)) {
      if (claimed.has(wireId)) {
        continue
      }
      const segment = encodeAddressSegment(wireId)
      if (segment === undefined || claimed.has(segment)) {
        continue
      }
      out.push({
        ...template,
        model: segment,
        wire_model: wireId,
        context_in: template.context_in ?? inventory.contextIn(upstream, wireId),
      })
    }
  }
  return out
}
