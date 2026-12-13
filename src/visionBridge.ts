/**
 * The opt-in bridge letting an image reach a text-only chat route. `vision_bridge` names a
 * `role = "vision"` address; each image part is captioned there, one request per image, and
 * spliced into the original request as `[Image N: <caption>]` in image order. Dispatches
 * through `buildHopExec` as a chat hop does, so a caller abort cancels it too.
 */

import { classifyResult, type HopResult, parseHop } from './chain.ts'
import type { DoorContext } from './doorContext.ts'
import { buildHopExec } from './hop.ts'
import { jsonError, STATUS_BAD_GATEWAY } from './http.ts'
import type { Attempt } from './provenance.ts'
import { errMessage, isRecord, MS_PER_SECOND } from './records.ts'
import { CONTENT_ENDPOINT_CHAT } from './routeServes.ts'
import { pickUsage } from './streamUsage.ts'

/** Fixed, not configurable: a caller-supplied instruction would be a second unvalidated prompt path into a model the request never named. */
const BRIDGE_SYSTEM_PROMPT =
  'Transcribe any text visible in the image verbatim, then describe the image concisely.'

const BRIDGE_MAX_TOKENS = 512
const BRIDGE_TEMPERATURE = 0.2

interface ImageUrlPart {
  type: 'image_url'
  image_url: { url: string }
}

function isImageUrlPart(value: unknown): value is ImageUrlPart {
  return (
    isRecord(value) &&
    value.type === 'image_url' &&
    isRecord(value.image_url) &&
    typeof value.image_url.url === 'string' &&
    (value.image_url.url.startsWith('data:') ||
      value.image_url.url.startsWith('http://') ||
      value.image_url.url.startsWith('https://'))
  )
}

/** Whether any message carries at least one image content part this bridge can act on. Cheap enough to run on every chat request; a text-only body never even reaches an array `content` field. */
export function bodyHasBridgeableImages(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : []
  return messages.some(
    (m) => isRecord(m) && Array.isArray(m.content) && m.content.some(isImageUrlPart),
  )
}

function usageFromParsed(parsed: unknown): Attempt['usage'] {
  return isRecord(parsed) && isRecord(parsed.usage) ? pickUsage(parsed.usage) : undefined
}

function extractCaption(parsed: unknown): string | undefined {
  if (!(isRecord(parsed) && Array.isArray(parsed.choices))) {
    return undefined
  }
  const [first] = parsed.choices
  if (!(isRecord(first) && isRecord(first.message))) {
    return undefined
  }
  const { content } = first.message
  return typeof content === 'string' && content.trim() !== '' ? content.trim() : undefined
}

/** The bridge hop's reply, whatever its status; always buffered (small JSON). Returns `unknown`, not `parseRecord`: `classifyResult` also reads a non-record error body (a bare string), and narrowing here would lose the failure reason. */
async function readHopJson(result: HopResult): Promise<unknown> {
  if (result.stream) {
    const text = await new Response(result.stream).text()
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }
  return result.body
}

interface CaptionOutcome {
  ok: boolean
  caption?: string
  attempt: Attempt
}

/** One image, one chat request against the bridge address, one attempt -- never the caption text itself (INVARIANT: no door logs prompt content; a caption is content too). */
async function captionOneImage(
  ctx: DoorContext,
  opts: { bridgeAddress: string; url: string; signal: AbortSignal; launchScoped: boolean },
): Promise<CaptionOutcome> {
  const { engine, model } = parseHop(opts.bridgeAddress)
  const start = Date.now()
  const controller = new AbortController()
  const timeoutMs = ctx.getConfig().chat_timeout_seconds * MS_PER_SECOND
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = AbortSignal.any([controller.signal, opts.signal])
  const exec = buildHopExec(
    ctx,
    {
      pathname: CONTENT_ENDPOINT_CHAT,
      rawBody: {
        messages: [
          { role: 'system', content: BRIDGE_SYSTEM_PROMPT },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: opts.url } }] },
        ],
        temperature: BRIDGE_TEMPERATURE,
        max_tokens: BRIDGE_MAX_TOKENS,
        stream: false,
      },
      setContentType: () => undefined,
      toolsHonourableElsewhere: false,
      inChain: false,
    },
    opts.launchScoped,
  )
  try {
    const result = await exec(opts.bridgeAddress, signal)
    clearTimeout(timer)
    const durationMs = Date.now() - start
    const parsed = await readHopJson(result)
    const verdict = classifyResult({ ...result, body: parsed ?? result.body })
    if (!verdict.ok) {
      return {
        ok: false,
        attempt: {
          engine,
          model,
          ok: false,
          failure: verdict.failure,
          duration_ms: durationMs,
          upstream_used: result.upstreamUsed,
        },
      }
    }
    const caption = extractCaption(parsed)
    if (caption === undefined) {
      return {
        ok: false,
        attempt: {
          engine,
          model,
          ok: false,
          failure: 'bridge reply carried no caption text',
          duration_ms: durationMs,
          upstream_used: result.upstreamUsed,
        },
      }
    }
    return {
      ok: true,
      caption,
      attempt: {
        engine,
        model,
        ok: true,
        duration_ms: durationMs,
        upstream_used: result.upstreamUsed,
        usage: usageFromParsed(parsed),
      },
    }
  } catch (err) {
    clearTimeout(timer)
    const durationMs = Date.now() - start
    const failure = (() => {
      if (opts.signal.aborted) {
        return 'client disconnected'
      }
      if (controller.signal.aborted) {
        return 'timeout'
      }
      return `connection failed: ${errMessage(err)}`
    })()
    return { ok: false, attempt: { engine, model, ok: false, failure, duration_ms: durationMs } }
  }
}

/** Memory only, never written or logged: a caption describes the caller's image. */
const CAPTION_CACHE_MAX = 64
const captionCaches = new WeakMap<DoorContext, Map<string, Promise<CaptionOutcome>>>()

/** One caption per (image url, bridge address): a hit or in-flight caption is shared. Only the call that starts it returns `started`, so provenance lists captions actually run. A failure is never kept. */
function captionShared(
  ctx: DoorContext,
  args: Parameters<typeof captionOneImage>[1],
): { outcome: Promise<CaptionOutcome>; started: boolean } {
  let cache = captionCaches.get(ctx)
  if (!cache) {
    cache = new Map()
    captionCaches.set(ctx, cache)
  }
  const key = `${args.bridgeAddress}\0${new Bun.CryptoHasher('sha256').update(args.url).digest('hex')}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return { outcome: hit, started: false }
  }
  // Detached from every caller: one caller hanging up must not fail the
  // others sharing this caption, so each waiter races its own signal instead.
  const outcome = captionOneImage(ctx, { ...args, signal: new AbortController().signal }).then(
    (o) => {
      if (!o.ok) {
        cache.delete(key)
      }
      return o
    },
  )
  cache.set(key, outcome)
  if (cache.size > CAPTION_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  return { outcome, started: true }
}

/** The shared caption, or a client-disconnect failure the moment this caller's own signal aborts. */
function waitFor(
  outcome: Promise<CaptionOutcome>,
  signal: AbortSignal,
  bridgeAddress: string,
): Promise<CaptionOutcome> {
  const { engine, model } = parseHop(bridgeAddress)
  const start = Date.now()
  const gone = (): CaptionOutcome => ({
    ok: false,
    attempt: {
      engine,
      model,
      ok: false,
      failure: 'client disconnected',
      duration_ms: Date.now() - start,
    },
  })
  if (signal.aborted) {
    return Promise.resolve(gone())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(gone())
    signal.addEventListener('abort', onAbort, { once: true })
    outcome.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export type BridgeResult =
  | { ok: true; body: Record<string, unknown>; attempts: Attempt[] }
  | { ok: false; response: Response; attempts: Attempt[] }

/** Every image part replaced by its caption, other parts untouched. Stops at the first failure and refuses the request naming the bridge and image index, rather than dropping the image or sending what the caller never sent. */
export async function bridgeImages(
  ctx: DoorContext,
  opts: {
    bridgeAddress: string
    body: Record<string, unknown>
    signal: AbortSignal
    launchScoped: boolean
  },
): Promise<BridgeResult> {
  const messages = Array.isArray(opts.body.messages) ? opts.body.messages : []
  const attempts: Attempt[] = []
  let imageIndex = 0
  const rewritten: unknown[] = []
  for (const message of messages) {
    if (!(isRecord(message) && Array.isArray(message.content))) {
      rewritten.push(message)
      continue
    }
    const parts: unknown[] = []
    for (const part of message.content) {
      if (!isImageUrlPart(part)) {
        parts.push(part)
        continue
      }
      imageIndex += 1
      const shared = captionShared(ctx, {
        bridgeAddress: opts.bridgeAddress,
        url: part.image_url.url,
        signal: opts.signal,
        launchScoped: opts.launchScoped,
      })
      const outcome = await waitFor(shared.outcome, opts.signal, opts.bridgeAddress)
      if (shared.started || !outcome.ok) {
        attempts.push(outcome.attempt)
      }
      if (!outcome.ok || outcome.caption === undefined) {
        return {
          ok: false,
          attempts,
          response: jsonError(
            STATUS_BAD_GATEWAY,
            `vision bridge "${opts.bridgeAddress}" failed for image ${imageIndex}: ${outcome.attempt.failure ?? 'unknown error'}`,
          ),
        }
      }
      parts.push({ type: 'text', text: `[Image ${imageIndex}: ${outcome.caption}]` })
    }
    rewritten.push({ ...message, content: parts })
  }
  return { ok: true, attempts, body: { ...opts.body, messages: rewritten } }
}
