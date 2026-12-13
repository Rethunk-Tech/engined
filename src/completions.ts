/**
 * `POST /openai/v1/completions`: the legacy shape mapped onto llama-server's `/infill`
 * (`input_prefix`/`input_suffix`). Only a local llama route opted in with `fim` answers it
 * (`routeServes`). Reuses `LlamaRouter.proxy` as chat does. No chain support: nothing has
 * asked for FIM fallback and a second engine's native completion shape is untestable here.
 */

import { type HopExec, runChain } from './chain.ts'
import { routeAddress } from './control.ts'
import { resolveOrRefuse, routeEgress } from './dispatch.ts'
import type { DoorContext } from './doorContext.ts'
import { getLlamaRouter, recordDoorCall } from './doorContext.ts'
import { timeoutSecondsForKind } from './hop.ts'
import {
  CONTENT_TYPE,
  engineErrorStatus,
  JSON_CONTENT_TYPE,
  jsonError,
  jsonErrorBody,
  SSE_CONTENT_TYPE,
  STATUS_BAD_GATEWAY,
  STATUS_BAD_REQUEST,
  sseDataPayloads,
  sseFrames,
} from './http.ts'
import { HEADER_QUEUE_MS, type Usage } from './provenance.ts'
import { errMessage, isRecord, MS_PER_SECOND, parseRecord } from './records.ts'
import { LOCAL_UPSTREAM } from './routeAddress.ts'
import { CONTENT_ENDPOINT_COMPLETIONS } from './routeServes.ts'

/** llama-server's own FIM verb -- distinct from the door's OpenAI-shaped `pathname`, which never reaches the wire. */
const INFILL_PATH = '/infill'

/** A neighbouring-file hint, forwarded to llama-server's own `input_extra` verbatim. Documented engined extension: `extra: [{filename, text}]` on the request body. */
interface ExtraFile {
  filename: string
  text: string
}

function isExtraFile(value: unknown): value is ExtraFile {
  return isRecord(value) && typeof value.filename === 'string' && typeof value.text === 'string'
}

/** The legacy completions body, read defensively: a wrong-shaped field yields an empty prefix/suffix, since llama-server's own 4xx says more about a malformed request than a guess here. */
export function infillRequestInit(
  rawBody: Record<string, unknown>,
  resolvedModelId: string,
  signal?: AbortSignal,
): RequestInit {
  const extra = Array.isArray(rawBody.extra) ? rawBody.extra.filter(isExtraFile) : undefined
  const body: Record<string, unknown> = {
    model: resolvedModelId,
    input_prefix: typeof rawBody.prompt === 'string' ? rawBody.prompt : '',
    input_suffix: typeof rawBody.suffix === 'string' ? rawBody.suffix : '',
    stream: rawBody.stream === true,
    response_fields: ['content', 'stop', 'stop_type', 'tokens_predicted', 'tokens_evaluated'],
  }
  if (extra !== undefined && extra.length > 0) {
    body.input_extra = extra
  }
  if (typeof rawBody.max_tokens === 'number') {
    body.n_predict = rawBody.max_tokens
  }
  if (typeof rawBody.temperature === 'number') {
    body.temperature = rawBody.temperature
  }
  if (rawBody.stop !== undefined) {
    body.stop = rawBody.stop
  }
  return {
    method: 'POST',
    headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
    body: JSON.stringify(body),
    signal,
  }
}

/** llama-server's own `/infill` (and `/completion`) reply shape -- never OpenAI's, which is exactly why this door maps it rather than forwarding it. */
interface InfillFrame {
  content?: string
  stop?: boolean
  stop_type?: string
  tokens_predicted?: number
  tokens_evaluated?: number
}

function finishReason(frame: InfillFrame): 'stop' | 'length' {
  return frame.stop_type === 'limit' ? 'length' : 'stop'
}

function usageFrom(frame: InfillFrame): Usage | undefined {
  const { tokens_evaluated: promptTokens, tokens_predicted: completionTokens } = frame
  if (promptTokens === undefined && completionTokens === undefined) {
    return undefined
  }
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens:
      promptTokens === undefined || completionTokens === undefined
        ? undefined
        : promptTokens + completionTokens,
  }
}

let completionSeq = 0

/** One OpenAI legacy-completions envelope, buffered or one streamed chunk -- the same shape either way, `finish_reason`/`usage` present only once `frame.stop` says generation actually ended. */
function completionEnvelope(modelId: string, frame: InfillFrame): Record<string, unknown> {
  completionSeq += 1
  const usage = frame.stop === true ? usageFrom(frame) : undefined
  return {
    id: `cmpl-${Date.now()}-${completionSeq}`,
    object: 'text_completion',
    created: Math.floor(Date.now() / MS_PER_SECOND),
    model: modelId,
    choices: [
      {
        index: 0,
        text: frame.content ?? '',
        logprobs: null,
        finish_reason: frame.stop === true ? finishReason(frame) : null,
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  }
}

/** Every `data:` line in one SSE frame that parses as JSON, mapped through `completionEnvelope` and re-encoded on the door's own OpenAI-shaped wire. Reports whether anything was enqueued. */
function emitMappedFrame(
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  frame: string,
  modelId: string,
): boolean {
  let enqueued = false
  for (const data of sseDataPayloads(frame)) {
    const parsed = parseRecord(data)
    if (parsed === null) {
      continue
    }
    controller.enqueue(
      encoder.encode(`data: ${JSON.stringify(completionEnvelope(modelId, parsed))}\n\n`),
    )
    enqueued = true
  }
  return enqueued
}

/** llama-server's infill stream (one `data:` frame per token or batch) re-encoded as OpenAI-shaped SSE. llama-server never sends `[DONE]`, so it is added at stream end, as `agenticSse` does. */
export function mapInfillStream(
  source: ReadableStream<Uint8Array>,
  modelId: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const reader = source.getReader()
  const gen = sseFrames(reader)
  let pulling = false
  return new ReadableStream({
    start(controller) {
      // The source can fail while nothing pulls -- its stall timer fires
      // precisely because nobody is reading -- and that failure must still
      // reach whoever wraps this stream, the way `wrapStream` watches its own.
      reader.closed.catch((err: unknown) => {
        if (!pulling) {
          controller.error(err)
        }
      })
    },
    // A pull that enqueues nothing is never followed by another, so a
    // keepalive or comment frame must not end the pull on its own.
    async pull(controller) {
      pulling = true
      try {
        for (let step = await gen.next(); ; step = await gen.next()) {
          const { done, value } = step
          if (done) {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
            return
          }
          if (emitMappedFrame(controller, encoder, value, modelId)) {
            return
          }
        }
      } finally {
        pulling = false
      }
    },
    // `gen.return()` alone queues behind a pull parked in `gen.next()`, so the cancel would
    // reach llama only after prefill. Cancelling the reader resolves that parked read as done.
    async cancel(reason) {
      await reader.cancel(reason)
      await gen.return(undefined)
    },
  })
}

export async function handleCompletions(
  ctx: DoorContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const rawModel = typeof body.model === 'string' ? body.model : undefined
  const resolved = resolveOrRefuse(ctx, rawModel, CONTENT_ENDPOINT_COMPLETIONS)
  if (resolved instanceof Response) {
    return resolved
  }
  if (resolved.kind === 'chain') {
    return jsonError(STATUS_BAD_REQUEST, `chain "${resolved.chain}" does not serve completions`)
  }
  const { route } = resolved
  const engineEntry = ctx.registry.entry(route.engine)
  // The endpoint check already refused routes without `fim`; this refuses what it cannot: a route on
  // another engine kind or a remote upstream that a config mistake named. Only a local llama route's
  // role+model are what `LlamaRouter.proxy` can dial.
  if (
    engineEntry === undefined ||
    route.upstream !== LOCAL_UPSTREAM ||
    route.role === undefined ||
    route.model === undefined
  ) {
    return jsonError(
      STATUS_BAD_GATEWAY,
      `"${routeAddress(route, ctx.getConfig().routes)}" cannot serve completions`,
    )
  }
  const modelId = route.model
  const router = getLlamaRouter(ctx, engineEntry)
  const config = ctx.getConfig()
  const hop = routeAddress(route, config.routes)
  const exec: HopExec = async (_hop, hopSignal) => {
    try {
      const { response, queueMs } = await router.proxy(
        route,
        INFILL_PATH,
        infillRequestInit(body, modelId, hopSignal),
      )
      const headers = new Headers({ [HEADER_QUEUE_MS]: String(queueMs) })
      const answer = { status: response.status, upstreamUsed: LOCAL_UPSTREAM, headers }
      if (!response.ok) {
        const text = await response.text()
        return {
          ...answer,
          body:
            parseRecord(text) ?? (text === '' ? undefined : jsonErrorBody(response.status, text)),
        }
      }
      if ((response.headers.get(CONTENT_TYPE) ?? '').includes(SSE_CONTENT_TYPE) && response.body) {
        headers.set(CONTENT_TYPE, SSE_CONTENT_TYPE)
        return { ...answer, stream: mapInfillStream(response.body, modelId) }
      }
      const parsed: unknown = await response.json().catch(() => ({}))
      return { ...answer, body: completionEnvelope(modelId, isRecord(parsed) ? parsed : {}) }
    } catch (err) {
      // The caller hanging up is not a transport failure, and neither is the
      // hop budget firing; `err`'s own shape says neither.
      let failure = `connection failed: ${errMessage(err)}`
      if (signal?.aborted) {
        failure = 'client disconnected'
      } else if (hopSignal.aborted) {
        failure = 'timeout'
      }
      const status = engineErrorStatus(err)
      return { status, body: jsonErrorBody(status, errMessage(err)), failure }
    }
  }
  const result = await runChain([hop], {
    chain: null,
    requested: rawModel ?? '',
    egressOf: () => routeEgress(route, config),
    timeoutMs: () => timeoutSecondsForKind(engineEntry.kind, config) * MS_PER_SECOND,
    stallMs: config.stream_stall_seconds * MS_PER_SECOND,
    signal,
    exec,
    record: (record) => recordDoorCall(ctx, record),
  })
  if (result.stream) {
    return new Response(result.stream, { status: result.status, headers: result.headers })
  }
  return result.body === undefined
    ? new Response(null, { status: result.status, headers: result.headers })
    : Response.json(result.body, { status: result.status, headers: result.headers })
}
