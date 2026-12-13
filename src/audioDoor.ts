import { DEFAULT_IDLE_STOP_SECONDS } from './engineEntries.ts'
/** The door's two audio verbs: the half in front of `src/audio.ts`, resolving which engine answers, holding a lease while the body streams, and recording the one provenance line. */

import type { DoorResponse, EngineStart, SpeechRequestBody } from './audio.ts'
import { SPEECH_DOOR_KEYS } from './audio.ts'
import { handleSpeech } from './audioSpeech.ts'
import { type HopExec, runChain } from './chain.ts'
import { routeAddress } from './control.ts'
import { type Dispatch, resolveOrRefuse, resolveQualified, routeEgress } from './dispatch.ts'
import { type DoorContext, recordDoorCall } from './doorContext.ts'
import { EngineBusyError } from './errors/engineBusy.ts'
import {
  CONTENT_TYPE,
  engineErrorStatus,
  JSON_CONTENT_TYPE,
  jsonErrorBody,
  STATUS_BAD_GATEWAY,
  STATUS_PAYMENT_REQUIRED,
  TEXT_CONTENT_TYPE,
} from './http.ts'
import { errMessage, MS_PER_SECOND } from './records.ts'
import { LOCAL_UPSTREAM, qualifiedSegments, routeForHop } from './routeAddress.ts'
import { CONTENT_ENDPOINT_SPEECH } from './routeServes.ts'
import type { Config, Egress, ResolvedRoute } from './types.ts'
import { resolveUpstream } from './upstream.ts'
import { resolveVoice } from './voices.ts'

/** `headers` carries the answering-route fields already, if any; every branch just adds its own `Content-Type` on top rather than building a fresh header set. */
function doorResponseToResponse(result: DoorResponse, headers?: Headers): Response {
  const out = headers ?? new Headers()
  if (result.stream) {
    out.set(CONTENT_TYPE, result.contentType)
    return new Response(result.stream, { status: result.status, headers: out })
  }
  if (result.bytes) {
    // `Buffer.from`: DoorResponse.bytes is the generic `ArrayBufferLike` view, which Bun's `BodyInit` does not accept.
    out.set(CONTENT_TYPE, result.contentType)
    return new Response(Buffer.from(result.bytes), { status: result.status, headers: out })
  }
  if (result.contentType === TEXT_CONTENT_TYPE) {
    out.set(CONTENT_TYPE, result.contentType)
    return new Response(String(result.body), { status: result.status, headers: out })
  }
  return Response.json(result.body, { status: result.status, headers: out })
}

/** Whether this call's `audioStart` actually took a lease -- the only thing entitled to give one back. */
interface AudioLease {
  held: boolean
}

/**
 * One buffered request per call, with no multi-lease roles like `LlamaRouter`: idle-stop arms here, since engined sees this traffic (unlike Comfy).
 * A call that never took a lease must not release one: paths with none (body refused before start, remote engine, start refused with `conflict`)
 * would drop another request's lease, and `conflict` is refused precisely because a lease is held, so releasing would arm a countdown against a live request.
 */
function armAudioIdleStop(ctx: DoorContext, engineId: string, leased: AudioLease): void {
  if (!leased.held) {
    return
  }
  const engine = ctx.registry.entry(engineId)
  // An engine dropped by a config reload mid-request still holds this lease.
  ctx.lifecycle.endLease(engineId, engine?.idle_stop_seconds ?? DEFAULT_IDLE_STOP_SECONDS)
}

/** One audio verb aimed at one engine, called once per hop with the hop's engine and model. */
export type AudioAttempt = (
  engineId: string,
  model: string | undefined,
  start: EngineStart,
  signal: AbortSignal,
) => Promise<DoorResponse>

/** What one chain hop resolves to for audio. `resolveQualified`, not `parseHop`, because an audio engine is usually modelless (`@/chatterbox-multi/local` names an upstream) and only its routes say which; it also does the per-hop `serves` check. */
function audioHopRoute(ctx: DoorContext, hop: string, endpoint: string) {
  const segments = qualifiedSegments(hop)
  if (segments === undefined) {
    return { ok: false as const, error: `chain hop "${hop}" is not a qualified @/ address` }
  }
  return resolveQualified(segments, {
    endpoint,
    config: ctx.getConfig(),
    registry: ctx.registry,
  })
}

/**
 * One hop of an audio chain: its own engine, lease and provenance attempt. The lease is per hop, since `hold` gives the previous hop's engine back
 * before this one is asked. A hop that will not resolve answers 502, not 400: a 5xx advances, and another hop may serve the endpoint.
 */
function audioHopExec(
  ctx: DoorContext,
  { endpoint, attempt }: AudioChain,
  { setContentType, hold }: HopHooks,
): HopExec {
  return async (hop, signal) => {
    const dispatch = audioHopRoute(ctx, hop, endpoint)
    if (!dispatch.ok) {
      return { status: STATUS_BAD_GATEWAY, body: jsonErrorBody(STATUS_BAD_GATEWAY, dispatch.error) }
    }
    const { route } = dispatch
    const leased: AudioLease = { held: false }
    hold(route.engine, leased)
    const result = await attempt(route.engine, route.model, audioStart(ctx, leased), signal)
    setContentType(result.contentType)
    return {
      // A modelless engine (every TTS route, most STT) has no model id, so the engine id fills in.
      model: route.model ?? route.engine,
      status: result.status,
      body: result.body,
      bytes: result.bytes,
      stream: result.stream,
      upstreamUsed: route.upstream ?? undefined,
    }
  }
}

interface HopHooks {
  setContentType: (ct: string) => void
  hold: (engineId: string, leased: AudioLease) => void
}

interface AudioChain {
  resolved: Extract<Dispatch, { ok: true }>
  requested: string
  endpoint: string
  attempt: AudioAttempt
  signal?: AbortSignal
}

/**
 * An audio call walked by the same `runChain` as chat: one provenance line carrying every hop, the first answering hop wins; a direct `@/...` is the one-hop case.
 * The last hop's lease ends when the line is written (a stream's body end); an earlier hop's as the next is asked.
 * No `maxEgress`: an audio body has no room for it, and an unrecognised speech field is forwarded to the engine as a wire parameter.
 */
export async function runAudioChain(ctx: DoorContext, opts: AudioChain): Promise<Response> {
  let contentType = JSON_CONTENT_TYPE
  let held: { engineId: string; leased: AudioLease } | undefined
  const release = (): void => {
    if (held !== undefined) {
      armAudioIdleStop(ctx, held.engineId, held.leased)
      held = undefined
    }
  }
  const config = ctx.getConfig()
  const { resolved } = opts
  const result = await runChain(
    resolved.kind === 'chain' ? [...resolved.hops] : [routeAddress(resolved.route, config.routes)],
    {
      chain: resolved.kind === 'chain' ? resolved.chain : null,
      requested: opts.requested,
      egressOf: (hop): Egress => {
        const dispatch = audioHopRoute(ctx, hop, opts.endpoint)
        // Fail closed like the chat door's egressOf: a hop resolving to no route could be anything, so it is remote.
        return dispatch.ok ? routeEgress(dispatch.route, config) : 'remote'
      },
      // Every audio hop is a container or a vendor HTTP endpoint, never an agentic CLI, so one budget.
      timeoutMs: () => config.chat_timeout_seconds * MS_PER_SECOND,
      stallMs: config.stream_stall_seconds * MS_PER_SECOND,
      signal: opts.signal,
      exec: audioHopExec(ctx, opts, {
        setContentType: (ct) => {
          contentType = ct
        },
        hold: (engineId, leased) => {
          release()
          held = { engineId, leased }
        },
      }),
      record: (record) => {
        // A direct address that failed answered nothing: the line names no engine, as for every single-engine verb.
        const failed = record.chain === null && record.attempts.at(-1)?.ok !== true
        recordDoorCall(ctx, failed ? { ...record, engine_used: null, upstream_used: null } : record)
        release()
      },
    },
  )
  return doorResponseToResponse(
    {
      status: result.status,
      // Nothing answered, so the body is the chain's JSON refusal; the last failed hop's content type would type it as sound it never produced.
      contentType: result.engineUsed === null ? JSON_CONTENT_TYPE : contentType,
      body: result.body,
      bytes: result.bytes,
      stream: result.stream,
    },
    result.headers,
  )
}

/** The route an audio call resolves to; a modelless route has no model segment to look one up by, so it is found by engine id alone, excluding disabled routes exactly as `routeForHop` does for the rest. */
function audioRoute(
  config: Config,
  id: string,
  model: string | undefined,
): ResolvedRoute | undefined {
  return model === undefined
    ? config.routes.find((r) => r.disabled !== true && r.engine === id && r.model === undefined)
    : routeForHop(config.routes, id, model)
}

async function remoteAudioStart(
  ctx: DoorContext,
  id: string,
  upstreamId: string,
): Promise<Awaited<ReturnType<EngineStart>>> {
  const upstream = ctx.getConfig().upstreams.find((u) => u.id === upstreamId)
  if (upstream === undefined) {
    return { private_url: null, unavailable: `engine "${id}" has no resolvable upstream` }
  }
  const capHit = ctx.donorSpend?.refusal(upstream)
  if (capHit !== undefined) {
    return { private_url: null, unavailable: capHit, status: STATUS_PAYMENT_REQUIRED }
  }
  const resolution = await resolveUpstream(upstream, ctx.doorOpts.secretExec)
  return resolution.ok
    ? { private_url: null, remote: resolution.endpoint }
    : { private_url: null, unavailable: resolution.error }
}

/**
 * The audio door's `EngineStart`. A remote engine resolves to an address and header instead of starting; an unresolvable secret is a null
 * `private_url` with no `remote` and no `status` (the handlers' fixed 503 fits). `EngineBusyError` surfaces as `conflict`, which callers turn into a 409.
 */
export function audioStart(ctx: DoorContext, leased: AudioLease): EngineStart {
  return async (id: string, model?: string) => {
    const engine = ctx.registry.entry(id)
    const route = audioRoute(ctx.getConfig(), id, model)
    const upstreamId = route?.upstream ?? null
    if (engine && upstreamId !== null && upstreamId !== LOCAL_UPSTREAM) {
      return remoteAudioStart(ctx, id, upstreamId)
    }
    try {
      // The lease is the registry's to take: taken here it would be a microtask late, and a competing switch reading zero leases would stop the container under this request. Paired with `armAudioIdleStop`, which releases only what was taken.
      await ctx.registry.start(id, model, { lease: true })
    } catch (err) {
      if (err instanceof EngineBusyError) {
        return { private_url: null, conflict: err.message }
      }
      return { private_url: null, unavailable: errMessage(err), status: engineErrorStatus(err) }
    }
    // `EngineStatus` carries no container address (the runtime read is `lifecycle`'s, as the comfy proxy uses).
    const status = ctx.lifecycle.getStatus(id)
    // `active_leases` is reported only for a running container, the one condition `beginLease` takes a lease under: in the same tick it says whether the start took one.
    leased.held = status.active_leases !== undefined
    if (status.private_url === null) {
      return {
        private_url: null,
        unavailable: status.fix ?? status.last_error,
      }
    }
    return { private_url: status.private_url }
  }
}

export function handleAudioSpeech(
  ctx: DoorContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Response | Promise<Response> {
  const rawModel = typeof body.model === 'string' ? body.model : undefined
  const resolved = resolveOrRefuse(ctx, rawModel, CONTENT_ENDPOINT_SPEECH)
  if (resolved instanceof Response) {
    return resolved
  }
  const voice = resolveVoice(typeof body.voice === 'string' ? body.voice : undefined)
  if (voice instanceof Response) {
    return voice
  }
  const extra = Object.fromEntries(
    Object.entries(body).filter(([key]) => !SPEECH_DOOR_KEYS.has(key)),
  )
  // A hop's model is a voice file where routes pick one (piper); most TTS routes are modelless.
  const attempt: AudioAttempt = (hopEngine, hopModel, start, hopSignal) => {
    const speechReq: SpeechRequestBody = {
      engine: hopEngine,
      ...(hopModel === undefined ? {} : { model: hopModel }),
      input: typeof body.input === 'string' ? body.input : '',
      response_format: typeof body.response_format === 'string' ? body.response_format : undefined,
      stream: body.stream === 'ndjson' ? 'ndjson' : body.stream === true,
      voice,
      speed: typeof body.speed === 'number' ? body.speed : undefined,
      instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    }
    return handleSpeech(speechReq, start, fetch, hopSignal)
  }

  return runAudioChain(ctx, {
    resolved,
    requested: rawModel ?? '',
    endpoint: CONTENT_ENDPOINT_SPEECH,
    attempt,
    signal,
  })
}
