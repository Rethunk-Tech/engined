/** `GET /openai/v1/models`: the door's address book; every dispatchable address (route or chain) reports capabilities, state and whether a tool call survives it. */

import { parseHop, routeForChainHop } from './chain.ts'
import { declaredHops } from './configChains.ts'
import {
  cursorBaseDisplayName,
  groupCursorModels,
  parseCursorModelId,
  representativeVariant,
} from './cursorModels.ts'
import {
  CHAIN_ENDPOINTS,
  expandWildcardRoutes,
  resolveServedRoute,
  routeEgress,
} from './dispatch.ts'
import type { DoorContext } from './doorContext.ts'
import { isLocalLlama } from './engineEntries.ts'
import { jsonError, STATUS_NOT_FOUND } from './http.ts'
import { knownContextIn } from './knownContext.ts'
import { explicitParallel, mergedArgs } from './llamaSpec.ts'
import { CURSOR_ENGINE_ID } from './modelSources.ts'
import type { EngineStatus, ModelRow, ModelsResponse } from './responses.ts'
import { addressForRoute, LOCAL_UPSTREAM, routeForHop, WILDCARD_MODEL } from './routeAddress.ts'
import { CONTENT_ENDPOINT_CHAT, routeServes } from './routeServes.ts'
import { DETOKENIZE_PATH, supportsVocabTokenize, TOKENIZE_PATH } from './tokenizeRoute.ts'
import type {
  Config,
  EngineEntry,
  EngineState,
  ModelCapabilities,
  ResolvedRoute,
  Role,
  Upstream,
} from './types.ts'
import { resolveUpstream } from './upstream.ts'

/** Whatever this route's own capability fields are -- undefined fields drop out of the JSON on their own, so a route naming an undeclared model reports empty capabilities with no special case. `contextIn` overrides `route.context_in` for a route whose window was derived rather than declared. */
function routeCapabilities(
  route: ModelCapabilities,
  contextIn: number | undefined = route.context_in,
  contextOut: number | undefined = route.context_out,
): ModelCapabilities {
  return {
    input: route.input,
    output: route.output,
    context_in: contextIn,
    context_out: contextOut,
    reasoning: route.reasoning,
    thinking: route.thinking,
  }
}

/**
 * The context window one request gets on a local llama container when config left
 * `context_in` undeclared: the launcher's `ctx-size`/`parallel`/`kv-unified` merge
 * (`mergedArgs`), divided across slots as llama-server divides its KV pool
 * (`ctx-size / parallel` per slot). An explicit `kv-unified` overrides `parallel`
 * and gives every slot the whole `ctx-size`; absent, it is unified only when
 * `parallel` is not a positive integer. Local llama only (`isLocalLlama`): a remote
 * `openai-http` proxy has no `ctx-size`.
 */
function derivedContextIn(
  engine: EngineEntry,
  route: { args: Record<string, unknown> },
): number | undefined {
  const { 'ctx-size': ctxSize, 'kv-unified': kvUnified } = mergedArgs(engine, route)
  if (typeof ctxSize !== 'number') {
    return undefined
  }
  const parallel = explicitParallel(engine, route)
  return kvUnified === true || parallel === undefined ? ctxSize : ctxSize / parallel
}

/** A route's `context_in`: its own declared value always wins; otherwise derived for a local llama route, else a known provider's published window, else absent. Exported for `modelsMenu.test.ts`, which exercises it directly rather than through a full door. */
export function routeContextIn(
  route: ResolvedRoute,
  engine: EngineEntry | undefined,
  status: EngineStatus | undefined,
  upstream?: Upstream,
): number | undefined {
  if (route.context_in !== undefined) {
    return route.context_in
  }
  if (engine === undefined || status === undefined || !isLocalLlama(engine, status.kind)) {
    return knownContextIn(upstream, route.wire_model ?? route.model ?? '')
  }
  return derivedContextIn(engine, route)
}

/** A route's `context_out`: its own declared value always wins; a local llama route otherwise reports the merged `n-predict` when positive, else the per-slot window `contextIn` it was just derived to. */
export function routeContextOut(
  route: ResolvedRoute,
  engine: EngineEntry | undefined,
  status: EngineStatus | undefined,
  contextIn: number | undefined,
): number | undefined {
  if (route.context_out !== undefined) {
    return route.context_out
  }
  if (engine === undefined || status === undefined || !isLocalLlama(engine, status.kind)) {
    return undefined
  }
  const { 'n-predict': nPredict } = mergedArgs(engine, route)
  return typeof nPredict === 'number' && nPredict > 0 ? nPredict : contextIn
}

/** One request's `resolveUpstream` answers, keyed by upstream id. Must not outlive the request that built it. */
type RemoteOk = Map<string, Promise<boolean>>

/**
 * An engine-wide proof (`EngineStatus.state`) vouches only for what the engine
 * carries, regardless of upstream. A route's own resolvable-address question
 * does not fold in: `@/claude/openrouter/sonnet-5` with no secret, or an upstream
 * with a secret and no `base_url`, would report `installed` and fail on the first
 * request. Asked per row with the resolver the request path uses.
 *
 * comfy is exempt: its proxy dials the local container's private_url, never the upstream's address.
 */
async function remoteRouteState(
  ctx: DoorContext,
  route: ResolvedRoute,
  engineState: EngineState,
  remoteOk: RemoteOk,
): Promise<EngineState> {
  if (
    engineState !== 'installed' ||
    route.upstream === null ||
    route.upstream === LOCAL_UPSTREAM ||
    ctx.registry.get(route.engine)?.kind === 'comfy'
  ) {
    return engineState
  }
  const upstream = ctx.getConfig().upstreams.find((u) => u.id === route.upstream)
  if (upstream === undefined) {
    return 'unavailable'
  }
  let probe = remoteOk.get(route.upstream)
  if (probe === undefined) {
    probe = resolveUpstream(upstream, ctx.doorOpts.secretExec).then((resolved) => resolved.ok)
    remoteOk.set(route.upstream, probe)
  }
  return (await probe) ? engineState : 'unavailable'
}

interface ModelRowOptions {
  route: ResolvedRoute
  siblingCount: number
  config: Config
  statuses: ReadonlyMap<string, EngineStatus>
  remoteOk: RemoteOk
}

async function modelRow(
  ctx: DoorContext,
  { route, siblingCount, config, statuses, remoteOk }: ModelRowOptions,
): Promise<ModelRow> {
  const status = statuses.get(route.engine)
  const state = await remoteRouteState(ctx, route, status?.state ?? 'unavailable', remoteOk)
  const serves = routeServes(route, status?.serves ?? [])
  // Vocab-only tokenize/detokenize need no engine `serves` entry of their
  // own: a route advertises both whenever its GGUF's vocab is one this door
  // can read cold, regardless of whether the engine is even running.
  if (await supportsVocabTokenize(route, config)) {
    serves.push(TOKENIZE_PATH, DETOKENIZE_PATH)
  }
  const engine = config.engines.find((e) => e.id === route.engine)
  const contextIn = routeContextIn(
    route,
    engine,
    status,
    config.upstreams.find((u) => u.id === route.upstream),
  )
  const capabilities = routeCapabilities(
    route,
    contextIn,
    routeContextOut(route, engine, status, contextIn),
  )
  const spec = ctx.registry.specFor(route.engine)
  if (spec?.kind === 'agentic-cli') {
    // Only claude is handed images (as files) and a json_schema; see `agenticRequest.ts`.
    if (spec.agent === 'claude') {
      capabilities.json_schema = true
    } else {
      capabilities.input = capabilities.input?.filter((kind) => kind !== 'image')
    }
  }
  // A bridged route has no image input of its own -- roleCapabilities gives
  // a chat route `input: ["text"]` -- but a caller sending an image gets one
  // handled anyway, so the menu must say so.
  if (route.vision_bridge !== undefined && !capabilities.input?.includes('image')) {
    capabilities.input = [...(capabilities.input ?? []), 'image']
  }
  const id = addressForRoute(route, siblingCount)
  return {
    id,
    object: 'model',
    created: 0,
    owned_by: 'engined',
    engine: route.engine,
    upstream: route.upstream ?? undefined,
    model: route.model,
    display_name: route.display_name,
    default: isDefaultRoute(config, route) ? true : undefined,
    egress: routeEgress(route, config),
    streaming: route.streaming ?? status?.streaming ?? false,
    tools: forwardsTools(status, route.role),
    serves,
    role: route.role,
    vision: route.vision,
    translate: route.translate,
    vision_bridge: route.vision_bridge,
    probe: ctx.probes.forAddress(id),
    state,
    capabilities,
  }
}

/** The one ambient route per engine `config.default_models` names; a cursor default may be a variant, which its collapsed base row stands for. */
function isDefaultRoute(config: Config, route: ResolvedRoute): boolean {
  const named = config.default_models?.[route.engine]
  if (named === undefined || route.upstream !== null) {
    return false
  }
  return (
    route.model === (route.engine === CURSOR_ENGINE_ID ? parseCursorModelId(named).base : named)
  )
}

/**
 * Whether the door hands this route's upstream the body with tool-calling fields
 * intact. Only a chat-serving `openai-http` route does: an agentic hop refuses
 * tool-demanding values (`unhonourableFields`) and an embeddings route has no
 * tool channel. Says nothing about whether the upstream honours them.
 */
function forwardsTools(status: EngineStatus | undefined, role: Role | undefined): boolean {
  return (
    status?.kind === 'openai-http' &&
    routeServes({ role }, status.serves).includes(CONTENT_ENDPOINT_CHAT)
  )
}

/** The same question for one `@/engine/model` hop, which carries its route's role only once resolved. Shared by the `models` menu and by the dispatch that decides whether refusing a tool call is terminal. */
export function hopForwardsTools(
  hop: string,
  routes: Config['routes'],
  statusOf: (engineId: string) => EngineStatus | undefined,
): boolean {
  const { engine, upstream, model } = parseHop(hop)
  return forwardsTools(statusOf(engine), routeForHop(routes, engine, model, upstream)?.role)
}

/** One hop of a chain, resolved once: the route it names, its engine's status, and whether it can answer at all. Exported for `modelsMenu.test.ts`'s `chainContext` coverage. */
export interface ChainHop {
  hop: string
  route: ResolvedRoute | undefined
  status: EngineStatus | undefined
  state: EngineState
}

/** Every hop of one chain, each asked the same resolvable-address question a direct row is asked, so the menu cannot disagree with itself about the same address. */
function chainHops({
  ctx,
  hops,
  config,
  statuses,
  remoteOk,
}: {
  ctx: DoorContext
  hops: readonly string[]
  config: Config
  statuses: ReadonlyMap<string, EngineStatus>
  remoteOk: RemoteOk
}): Promise<ChainHop[]> {
  return Promise.all(
    hops.map(async (hop) => {
      const parsed = parseHop(hop)
      // The chain reading, not `routeForHop`'s: an audio hop names an upstream
      // where a chat hop names a model, and the menu must not report a route
      // unavailable that the door will dispatch without complaint.
      const route =
        routeForChainHop(config.routes, hop) ??
        resolveServedRoute({
          config,
          engineId: parsed.engine,
          modelSeg: parsed.model,
          upstreamSeg: parsed.upstream,
          inventory: ctx.registry.inventory,
        })
      const status = statuses.get(parsed.engine)
      return {
        hop,
        route,
        status,
        state:
          route === undefined
            ? 'unavailable'
            : await remoteRouteState(ctx, route, status?.state ?? 'unavailable', remoteOk),
      }
    }),
  )
}

/** What a chain can be sent: the union of what its hops serve (not the intersection), since the chain advances past hops that do not serve an endpoint. */
function chainServes(walked: readonly ChainHop[]): string[] {
  const union = new Set<string>()
  for (const hop of walked) {
    for (const path of routeServes(hop.route ?? {}, hop.status?.serves ?? [])) {
      if (CHAIN_ENDPOINTS.has(path)) {
        union.add(path)
      }
    }
  }
  return [...union]
}

/** A single hop's `context_in`, declared-or-derived as a direct route row reports it, so one address never shows two numbers. */
function hopContextIn(hop: ChainHop, config: Config): number | undefined {
  if (hop.route === undefined) {
    return undefined
  }
  return routeContextIn(
    hop.route,
    config.engines.find((e) => e.id === hop.route?.engine),
    hop.status,
    config.upstreams.find((u) => u.id === hop.route?.upstream),
  )
}

function hopContextOut(hop: ChainHop, config: Config): number | undefined {
  if (hop.route === undefined) {
    return undefined
  }
  return routeContextOut(
    hop.route,
    config.engines.find((e) => e.id === hop.route?.engine),
    hop.status,
    hopContextIn(hop, config),
  )
}

/**
 * `context_in`/`context_out` across a chain: the MINIMUM of the hops reporting one,
 * since a fallback onto a smaller window must not be overflowed by a request built
 * for the first hop. A hop reporting neither is skipped, not "unknown" for the chain.
 */
export function chainContext(
  walked: readonly ChainHop[],
  config: Config,
): Pick<ModelCapabilities, 'context_in' | 'context_out'> {
  const ins = walked.map((h) => hopContextIn(h, config)).filter((v): v is number => v !== undefined)
  const outs = walked
    .map((h) => hopContextOut(h, config))
    .filter((v): v is number => v !== undefined)
  return {
    context_in: ins.length === 0 ? undefined : Math.min(...ins),
    context_out: outs.length === 0 ? undefined : Math.min(...outs),
  }
}

/**
 * A chain omits engine/upstream/model/egress; `hops` stands in for them (the ordered
 * leaf addresses it resolves to), and `declared_hops` is the operator's text
 * including `@/<chain-id>`. Without `hops` a healthy chain would be the least
 * informative row and `ornith` vs `@/llama/ornith` would not read as one destination.
 *
 * `streaming` and `capabilities` come from the FIRST hop (where a request starts),
 * except `context_in`/`context_out` (`chainContext`, the minimum).
 *
 * `state` and `tools` take EVERY hop, for opposite reasons. `runChain` advances past
 * a hop that cannot answer, so `state` is the first hop that can and
 * `unavailable_hops` names the rest (none able: `unavailable`, all listed). `tools`
 * demands every hop: a fallback is when a tool call would land on an agent that
 * cannot honour it.
 */
async function chainRow({
  ctx,
  chainId,
  hops,
  config,
  statuses,
  remoteOk,
}: {
  ctx: DoorContext
  chainId: string
  hops: readonly string[]
  config: Config
  statuses: ReadonlyMap<string, EngineStatus>
  remoteOk: RemoteOk
}): Promise<ModelRow> {
  const walked = await chainHops({ ctx, hops, config, statuses, remoteOk })
  const [lead] = walked
  const dead = walked.filter((h) => h.state === 'unavailable').map((h) => h.hop)
  return {
    id: chainId,
    object: 'model',
    created: 0,
    owned_by: 'engined',
    streaming: lead?.route?.streaming ?? lead?.status?.streaming ?? false,
    tools: walked.every((h) => forwardsTools(h.status, h.route?.role)),
    serves: chainServes(walked),
    state: walked.find((h) => h.state !== 'unavailable')?.state ?? 'unavailable',
    capabilities: {
      ...(lead?.route === undefined ? {} : routeCapabilities(lead.route)),
      ...chainContext(walked, config),
    },
    hops: walked.map((h) => h.hop),
    declared_hops: [...declaredHops(hops)],
    unavailable_hops: dead.length === 0 ? undefined : dead,
  }
}

/**
 * Cursor lists dozens of ids per base model (reasoning depth, priority tier;
 * `cursorModels.ts`). This collapses them to one row per base whose `reasoning`
 * lists the levels `resolveCursorBase` can reach, so menu and dispatcher agree.
 */
export function collapseCursorRoutes(routes: readonly ResolvedRoute[]): ResolvedRoute[] {
  const cursorRoutes = routes.filter((r) => r.engine === CURSOR_ENGINE_ID && r.model !== undefined)
  if (cursorRoutes.length === 0 || !cursorRoutes.every((r) => r.upstream === null)) {
    return [...routes]
  }
  const rest = routes.filter((r) => !(r.engine === CURSOR_ENGINE_ID && r.model !== undefined))
  const byModel = new Map(cursorRoutes.map((r) => [r.model as string, r]))
  const groups = groupCursorModels(cursorRoutes.map((r) => r.model as string))
  const collapsed: ResolvedRoute[] = []
  for (const [base, group] of groups) {
    const repRoute = byModel.get(representativeVariant(group.variants).id)
    if (repRoute === undefined) {
      continue
    }
    collapsed.push({
      ...repRoute,
      model: base,
      display_name: cursorBaseDisplayName(
        group.variants,
        (id) => byModel.get(id)?.display_name,
        base,
      ),
      reasoning: group.reasoning,
      thinking: group.hasThinkingAxis ? true : undefined,
    })
  }
  return [...rest, ...collapsed]
}

/**
 * `GET /openai/v1/models`: every dispatchable address with its own capabilities;
 * async, so `state` reflects a real probe, not the sync lifecycle cache.
 *
 * `comfy` is listed too: addressable like every engine. Its `capabilities` is
 * empty (no `[[model]]` shape) but `serves` tells a caller it does not speak chat.
 */
async function listRows(ctx: DoorContext): Promise<ModelRow[]> {
  const config = ctx.getConfig()
  const { engines } = await ctx.registry.list()
  const statuses = new Map(engines.map((e) => [e.id, e]))
  const servedEngines = new Set(engines.filter((e) => e.serves.length > 0).map((e) => e.id))

  const listed = collapseCursorRoutes([
    ...config.routes.filter((r) => !r.disabled && r.model !== WILDCARD_MODEL),
    ...expandWildcardRoutes(config, ctx.registry.inventory),
  ])
  const siblingCounts = new Map<string, number>()
  for (const route of listed) {
    if (route.model === undefined) {
      continue
    }
    const key = `${route.engine}\0${route.model}`
    siblingCounts.set(key, (siblingCounts.get(key) ?? 0) + 1)
  }
  const remoteOk: RemoteOk = new Map()
  const rows: ModelRow[] = []
  for (const route of listed) {
    if (!servedEngines.has(route.engine)) {
      continue
    }
    const siblingCount =
      route.model === undefined ? 1 : (siblingCounts.get(`${route.engine}\0${route.model}`) ?? 1)
    rows.push(await modelRow(ctx, { route, siblingCount, config, statuses, remoteOk }))
  }
  for (const [chainId, hops] of Object.entries(config.chains)) {
    rows.push(await chainRow({ ctx, chainId, hops, config, statuses, remoteOk }))
  }
  return rows
}

export async function modelsMenu(ctx: DoorContext): Promise<Response> {
  return Response.json({ object: 'list', data: await listRows(ctx) } satisfies ModelsResponse)
}

/** `GET /openai/v1/models/{id}`: the same row the list would have carried, or 404. */
export async function modelById(ctx: DoorContext, id: string): Promise<Response> {
  const row = (await listRows(ctx)).find((r) => r.id === id)
  return row === undefined
    ? jsonError(STATUS_NOT_FOUND, `unknown model "${id}"`)
    : Response.json(row)
}
