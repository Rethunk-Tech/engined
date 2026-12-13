import { execAgentic } from './agenticHop.ts'
import { resolveUpstreamModelId } from './agenticRedirect.ts'
import { type HopExec, type HopResult, parseHop } from './chain.ts'
import { resolveServedRoute, routeEgress } from './dispatch.ts'
import { type DoorContext, getLlamaRouter } from './doorContext.ts'
import { EngineBusyError } from './errors/engineBusy.ts'
import { HeldError } from './errors/held.ts'
import {
  CONTENT_TYPE,
  engineErrorStatus,
  JSON_CONTENT_TYPE,
  jsonErrorBody,
  SSE_CONTENT_TYPE,
  STATUS_BAD_GATEWAY,
  STATUS_BAD_REQUEST,
  STATUS_FORBIDDEN,
  STATUS_PAYMENT_REQUIRED,
  STATUS_TOO_MANY_REQUESTS,
  sseDataPayloads,
  sseFrames,
} from './http.ts'
import { reportedModelFrom } from './llama.ts'
import { splitLongUserMessages } from './promptSplit.ts'
import { HEADER_QUEUE_MS, HEADER_START_MS, type Usage } from './provenance.ts'
import { errMessage, isRecord, parseRecord } from './records.ts'
import { LOCAL_UPSTREAM } from './routeAddress.ts'
import { CONTENT_ENDPOINT_RESPONSES } from './routeServes.ts'
import { pickUsage } from './streamUsage.ts'
import type { Config, Egress, EngineEntry, EngineKind, ResolvedRoute } from './types.ts'
import { forgetUpstreamSecret, resolveUpstream, upstreamPath, upstreamUrl } from './upstream.ts'

/** Executing one hop: engine and upstream, body shaping, and the three ways a hop is answered (local llama router, remote HTTP provider, agentic CLI). */

/** Anthropic refuses a call without this header; an operator's own `headers` still win. */
const ANTHROPIC_VERSION = '2023-06-01'
/** The door's OpenAI surface is prefixed but llama-server and remote providers serve unprefixed paths; strip ours before forwarding. */
const DOOR_PREFIX = /^\/(?:openai|anthropic)(?=\/)/
function enginePath(doorPath: string): string {
  return doorPath.replace(DOOR_PREFIX, '')
}

/**
 * A caller's explicit `null` unsets a wire default instead of being forwarded; otherwise a vendor answering 400 for a parameter is
 * unrecoverable, as engined puts the configured value back on retry. A null in `[engine.args]` is the operator's instruction to send one.
 */
function withoutCallerNulls(
  merged: Record<string, unknown>,
  caller: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...merged }
  for (const [key, value] of Object.entries(caller)) {
    if (value === null) {
      delete out[key]
    }
  }
  return out
}

function stripField(body: Record<string, unknown>, field: string): Record<string, unknown> {
  const rest = { ...body }
  delete rest[field]
  return rest
}

/** Per-route filters after engine-args merge and caller-null unsets: `strip_params` drops keys, then `set_params` forces values. */
function applyRouteFilters(
  body: Record<string, unknown>,
  route: ResolvedRoute | undefined,
): Record<string, unknown> {
  if (route === undefined) {
    return body
  }
  const out = { ...body }
  for (const key of route.strip_params ?? []) {
    delete out[key]
  }
  return route.set_params === undefined ? out : { ...out, ...route.set_params }
}

function maybeSplitMessages(
  body: Record<string, unknown>,
  route: ResolvedRoute,
): Record<string, unknown> {
  return route.split_messages === true ? splitLongUserMessages(body) : body
}

/**
 * `rawBody.model` is whatever the caller named (chain, alias), not this hop's resolved id, so it is overwritten. `workdir` and `max_egress` are
 * door-only and stripped. Shared by the local llama proxy and the remote HTTP proxy, which differ only in destination and credential.
 */
function openAiRequestInit(
  rawBody: Record<string, unknown>,
  resolvedModelId: string,
  signal: AbortSignal,
): RequestInit {
  return {
    method: 'POST',
    headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
    body: JSON.stringify({
      ...stripField(stripField(rawBody, 'workdir'), 'max_egress'),
      model: resolvedModelId,
    }),
    signal,
  }
}

/** A hop's egress is the upstream ITS resolved route names, never the engine id (a two-upstream engine cannot answer for itself). Fail-closed `"remote"` when no route resolves. */
export function egressOf(ctx: DoorContext, hop: string): Egress {
  const config = ctx.getConfig()
  const { engine: engineId, upstream: upstreamSeg, model } = parseHop(hop)
  const route = resolveServedRoute({
    config,
    engineId,
    modelSeg: model,
    upstreamSeg,
    inventory: ctx.registry.inventory,
  })
  return route === undefined ? 'remote' : routeEgress(route, config)
}

export interface HopRequest {
  pathname: string
  rawBody: Record<string, unknown>
  setContentType: (ct: string) => void
  /** Whether ANY hop of the chain this one belongs to forwards tool-calling fields, which is what makes an agentic hop's refusal advance rather than terminate. */
  toolsHonourableElsewhere: boolean
  /** Whether the caller addressed a chain rather than one engine. Nothing in the hops themselves answers this, and a chain caller owns none of the omissions a single hop's own shape needs. */
  inChain: boolean
}

/** One `openai-http` hop, resolved: the engine answering it, the model segment it was addressed by, and the route (if any) that segment resolved to. */
interface HttpHop {
  engineEntry: EngineEntry
  modelSeg: string
  route: ResolvedRoute | undefined
  req: HopRequest & { signal: AbortSignal }
}

/** The `openai-http` case: proxy via this engine's `LlamaRouter`, `workdir` stripped. `req.signal` is forwarded into `RequestInit` so a slow upstream is cut off at the `chatTimeoutMs` budget. */
async function execLlama(
  ctx: DoorContext,
  { engineEntry, modelSeg, route, req }: HttpHop,
): Promise<HopResult> {
  if (!route) {
    return {
      status: STATUS_BAD_GATEWAY,
      body: jsonErrorBody(
        STATUS_BAD_GATEWAY,
        `model "${modelSeg}" not found on "${engineEntry.id}"`,
      ),
    }
  }
  const router = getLlamaRouter(ctx, engineEntry)
  // Both fetchBuffered and fetchStreamed take this `init`, so rewriting `model` once fixes both.
  const init = openAiRequestInit(
    maybeSplitMessages(applyRouteFilters(req.rawBody, route), route),
    route.model ?? modelSeg,
    req.signal,
  )
  // `modelResident` is read under the same lease from the engine's /v1/models, never the router's command bookkeeping nor model_reported: they answer different questions.
  try {
    const { response, modelResident, queueMs, startMs } = await router.proxy(
      route,
      enginePath(req.pathname),
      init,
    )
    const { stream, modelReported, usage } = await readHopBody(response, req.setContentType)
    return {
      status: response.status,
      stream,
      modelReported,
      usage,
      modelResident,
      // `finalizeTerminal` merges this onto the answering route, so a chain carries the queue time of the hop that answered.
      headers: new Headers({
        [HEADER_QUEUE_MS]: String(queueMs),
        ...(startMs === undefined ? {} : { [HEADER_START_MS]: String(startMs) }),
      }),
    }
  } catch (err) {
    // Busy and Held are answered here; anything else stays a throw so `runChain`'s catch can tell a timeout from a client abort from a transport failure.
    if (err instanceof EngineBusyError || err instanceof HeldError) {
      const status = engineErrorStatus(err)
      return { status, body: jsonErrorBody(status, err.message) }
    }
    throw err
  }
}

/**
 * The kind-independent half of response handling: pick the content type, hand the caller its bytes untouched, learn the model the upstream used.
 * A buffered JSON body is parsed from a clone; an SSE body is teed (one branch to the caller, the other sniffed for the first `data:` frame's model).
 */
async function readHopBody(
  response: Response,
  setContentType: (ct: string) => void,
): Promise<{
  stream: ReadableStream<Uint8Array> | undefined
  modelReported: string | undefined
  usage?: Usage
}> {
  const contentType = response.headers.get(CONTENT_TYPE) ?? JSON_CONTENT_TYPE
  setContentType(contentType)
  if (contentType.includes(JSON_CONTENT_TYPE)) {
    // `.clone()` before `.body` is touched: reading the getter first disturbs the body Bun's clone() tees from.
    const parsed: unknown = await response
      .clone()
      .json()
      .catch(() => undefined)
    // Usage comes from this parse: the chain's frame scanner drops a carry past its cap, so a long JSON reply would lose it.
    const usage = isRecord(parsed) && isRecord(parsed.usage) ? pickUsage(parsed.usage) : undefined
    return { stream: response.body ?? undefined, modelReported: reportedModelFrom(parsed), usage }
  }
  if (contentType.includes(SSE_CONTENT_TYPE) && response.body) {
    const [forCaller, forSniff] = response.body.tee()
    return { stream: forCaller, modelReported: await firstReportedModel(forSniff) }
  }
  return { stream: response.body ?? undefined, modelReported: undefined }
}

/** The first `data:` line in one SSE frame that parses to an object carrying `model`, if any. */
function reportedModelFromFrame(frame: string): string | undefined {
  for (const data of sseDataPayloads(frame)) {
    const model = reportedModelFrom(parseRecord(data))
    if (model !== undefined) {
      return model
    }
  }
  return undefined
}

/** Reads only to the first `data:` frame with a `model` field, then cancels; the tee's other branch keeps flowing. No such frame resolves `undefined`: absent is honest, guessed is not. */
async function firstReportedModel(sniff: ReadableStream<Uint8Array>): Promise<string | undefined> {
  try {
    for await (const frame of sseFrames(sniff)) {
      const model = reportedModelFromFrame(frame)
      if (model !== undefined) {
        return model
      }
      if (sseDataPayloads(frame).length > 0) {
        return
      }
    }
  } catch {
    // A sniff-read failure is not the caller's: the tee's other branch reports independently.
  }
  return undefined
}

/**
 * The remote `openai-http` case: the OpenAI body posted at a configured address with the engine's secret. No router, occupancy or `model_resident`:
 * nothing is loaded here, and inventing one would put an unbacked claim in provenance. `max_egress` is stripped with `workdir`, as a strict provider rejects unknown fields.
 */
async function execRemoteHttp(
  ctx: DoorContext,
  { engineEntry, modelSeg, route, req }: HttpHop,
): Promise<HopResult> {
  const config = ctx.getConfig()
  // The route's own upstream carries the address and secret; the engine
  // itself has none of its own.
  const upstream =
    route?.upstream === undefined || route.upstream === null
      ? undefined
      : config.upstreams.find((u) => u.id === route.upstream)
  if (upstream === undefined) {
    return {
      status: STATUS_BAD_GATEWAY,
      body: jsonErrorBody(
        STATUS_BAD_GATEWAY,
        `engine "${engineEntry.id}" has no resolvable upstream`,
      ),
    }
  }
  const wire = upstream.wire ?? 'openai'
  const wantsWire = req.pathname.startsWith('/anthropic/') ? 'anthropic' : 'openai'
  const mismatch =
    wire !== wantsWire && (wantsWire === 'anthropic' || req.pathname === CONTENT_ENDPOINT_RESPONSES)
  if (mismatch) {
    // A chain's next hop may speak this wire, so the refusal must advance there.
    const status = req.inChain ? STATUS_BAD_GATEWAY : STATUS_BAD_REQUEST
    return {
      status,
      body: jsonErrorBody(
        status,
        `upstream "${upstream.id}" speaks the ${wire} wire and cannot serve ${req.pathname}`,
      ),
    }
  }
  const capHit = ctx.donorSpend?.refusal(upstream)
  if (capHit !== undefined) {
    return {
      status: STATUS_PAYMENT_REQUIRED,
      body: jsonErrorBody(STATUS_PAYMENT_REQUIRED, capHit),
    }
  }
  const resolution = await resolveUpstream(upstream, ctx.doorOpts.secretExec)
  if (!resolution.ok) {
    return { status: resolution.status, body: jsonErrorBody(resolution.status, resolution.error) }
  }
  const modelId = resolveUpstreamModelId(config, engineEntry.id, modelSeg, upstream.id)
  if (modelId === undefined) {
    return {
      status: STATUS_BAD_GATEWAY,
      body: jsonErrorBody(
        STATUS_BAD_GATEWAY,
        `engine "${engineEntry.id}" requires a model, and none was named`,
      ),
    }
  }
  // [engine.args] are engine-level wire defaults; the caller's own body wins, as [model.args] wins over [engine.args].
  const callerBody = stripField(req.rawBody, 'max_egress')
  const body = applyRouteFilters(
    withoutCallerNulls({ ...engineEntry.args, ...callerBody }, callerBody),
    route,
  )
  const init = openAiRequestInit(body, modelId, req.signal)
  let response: Response
  try {
    response = await fetch(upstreamUrl(resolution.endpoint.base_url, upstreamPath(req.pathname)), {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(upstream.wire === 'anthropic' ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
        ...resolution.endpoint.headers,
      },
      redirect: 'error',
    })
  } catch (err) {
    return { status: STATUS_BAD_GATEWAY, body: jsonErrorBody(STATUS_BAD_GATEWAY, errMessage(err)) }
  }
  forgetUpstreamSecret(upstream, response.status)
  const { stream, modelReported, usage } = await readHopBody(response, req.setContentType)
  return { status: response.status, stream, modelReported, usage }
}

export function buildHopExec(ctx: DoorContext, req: HopRequest, launchScoped: boolean): HopExec {
  return async (hop, signal) => {
    const { engine: engineId, upstream: upstreamSeg, model: modelSeg } = parseHop(hop)
    const kind = ctx.registry.get(engineId)?.kind
    // Which proxy applies is the resolved route's question: `upstream === "local"` is this box's llama-server, anything else has no local router. Also `upstream_used`; absent for an ambient route.
    const route = resolveServedRoute({
      config: ctx.getConfig(),
      engineId,
      modelSeg,
      upstreamSeg,
      inventory: ctx.registry.inventory,
    })
    const upstreamUsed = route?.upstream ?? undefined
    const result = await execHop(ctx, req, {
      engineId,
      modelSeg,
      kind,
      route,
      launchScoped,
      signal,
    })
    return { ...result, upstreamUsed }
  }
}

interface HopDispatch {
  engineId: string
  modelSeg: string
  kind: EngineKind | undefined
  route: ResolvedRoute | undefined
  launchScoped: boolean
  signal: AbortSignal
}

async function execHop(ctx: DoorContext, req: HopRequest, d: HopDispatch): Promise<HopResult> {
  const { engineId, modelSeg, kind, route, launchScoped, signal } = d
  // Keyed on the RESOLVED engine, not the caller's literal model string: a one-segment address resolving to an agentic route is the same attack.
  // `envelopeFailure: true` keeps it a terminal refusal; 403 is otherwise a credential-shaped status `classifyResult` advances past.
  if (launchScoped && kind === 'agentic-cli') {
    return {
      status: STATUS_FORBIDDEN,
      envelopeFailure: true,
      body: jsonErrorBody(
        STATUS_FORBIDDEN,
        `engine "${engineId}" is agentic and cannot be reached from a launch-scoped door`,
      ),
    }
  }
  if (kind === 'agentic-cli') {
    const cap = ctx.getConfig().agentic_concurrency
    if (ctx.agenticInFlight >= cap) {
      return {
        status: STATUS_TOO_MANY_REQUESTS,
        envelopeFailure: true,
        body: jsonErrorBody(STATUS_TOO_MANY_REQUESTS, `agentic concurrency cap (${cap}) reached`),
        headers: new Headers({ 'Retry-After': '1' }),
      }
    }
    ctx.agenticInFlight += 1
    // A streamed launch outlives this call: its slot is held until the child exits, or eight streamed calls would run eight children under a cap of four.
    let handedOff = false
    try {
      return await execAgentic(ctx, {
        engineId,
        modelSeg,
        route,
        req: {
          rawBody: req.rawBody,
          signal,
          setContentType: req.setContentType,
          toolsHonourableElsewhere: req.toolsHonourableElsewhere,
          inChain: req.inChain,
          onHandoff: (run) => {
            handedOff = true
            run.then(
              () => {
                ctx.agenticInFlight -= 1
              },
              () => {
                ctx.agenticInFlight -= 1
              },
            )
          },
        },
      })
    } finally {
      if (!handedOff) {
        ctx.agenticInFlight -= 1
      }
    }
  }
  const engineEntry = ctx.registry.entry(engineId)
  if (
    kind === 'openai-http' &&
    engineEntry &&
    route !== undefined &&
    route.upstream !== LOCAL_UPSTREAM
  ) {
    return await execRemoteHttp(ctx, { engineEntry, modelSeg, route, req: { ...req, signal } })
  }
  if (kind === 'openai-http' && engineEntry) {
    return await execLlama(ctx, { engineEntry, modelSeg, route, req: { ...req, signal } })
  }
  return {
    status: STATUS_BAD_GATEWAY,
    body: jsonErrorBody(
      STATUS_BAD_GATEWAY,
      `engine "${engineId}" of kind "${kind}" cannot serve this request`,
    ),
  }
}

/** The budget for one hop, keyed on THAT hop's engine kind, not on whether the request is a chain: an all-llama chain must not inherit the long agentic budget. */
export function timeoutSecondsForKind(kind: EngineKind | undefined, config: Config): number {
  return kind === 'agentic-cli' ? config.agent_timeout_seconds : config.chat_timeout_seconds
}
