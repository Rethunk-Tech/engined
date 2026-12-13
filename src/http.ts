/** One name per HTTP status this door returns and the one shape of every JSON error body; a bare status number elsewhere is the bug this file prevents. */

import { holdBody } from './bodyHold.ts'
import { EngineBusyError } from './errors/engineBusy.ts'
import { HeldError } from './errors/held.ts'
import { isRecord, MEBIBYTE, parseRecord } from './records.ts'

export const STATUS_OK = 200
export const STATUS_BAD_REQUEST = 400
export const STATUS_UNAUTHORIZED = 401
export const STATUS_PAYMENT_REQUIRED = 402
export const STATUS_FORBIDDEN = 403
export const STATUS_GONE = 410
export const STATUS_NOT_FOUND = 404
export const STATUS_METHOD_NOT_ALLOWED = 405
export const STATUS_CONFLICT = 409
export const STATUS_PAYLOAD_TOO_LARGE = 413
export const STATUS_REQUEST_TIMEOUT = 408
export const STATUS_UNPROCESSABLE = 422
export const STATUS_TOO_MANY_REQUESTS = 429
/** The client hung up before an answer. Nobody reads this body; it exists so the provenance line and the chain's own return value agree on why it stopped. */
export const STATUS_CLIENT_CLOSED = 499
export const STATUS_BAD_GATEWAY = 502
export const STATUS_UNAVAILABLE = 503
/** A 4xx is the caller's fault rather than the engine's, but the attempt still produced no output, so it is not a success. */
export const HTTP_CLIENT_ERROR_MIN = 400
export const HTTP_SERVER_ERROR_MIN = 500
export const STATUS_INTERNAL_SERVER_ERROR = 500
export const HTTP_SERVER_ERROR_MAX = 600

/** How much of an engine's error body is worth repeating: enough to name the failure, not the whole reply. */
export const ENGINE_ERROR_CHARS = 300

/** The response header and media types this door speaks (JSON, SSE, whisper/TTS bodies), named once so reader and writer of a body cannot spell them differently. */
export const CONTENT_TYPE = 'content-type'
export const JSON_CONTENT_TYPE = 'application/json'
export const SSE_CONTENT_TYPE = 'text/event-stream'
export const TEXT_CONTENT_TYPE = 'text/plain'
export const WAV_CONTENT_TYPE = 'audio/wav'
/** Frame-per-line, so a caller reads progress as it lands rather than after the body ends. */
export const NDJSON_CONTENT_TYPE = 'application/x-ndjson'
/** An upload the door forwards as-is, with no form around it -- the recording a streamed transcription decodes. */
export const OCTET_STREAM_CONTENT_TYPE = 'application/octet-stream'
/**
 * Streamed speech. Rate and encoding ride in the type because there is no
 * container to carry them: signed 16-bit LE mono. The rate is a parameter
 * because engines disagree (piper 22.05 kHz, kokoro 24 kHz) and a wrong one
 * plays at the wrong pitch with no signal.
 */
export function pcmContentType(rate: number): string {
  return `audio/L16; rate=${rate}; channels=1`
}

/** OpenAI's error object for every JSON error here (`/openai/v1/*` and `/engined/v1/*`). `type` derives from status; `param` and `code` stay null. */
type OpenAiErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'insufficient_quota'
  | 'server_error'

interface OpenAiErrorBody {
  error: {
    message: string
    type: OpenAiErrorType
    param: null
    code: null
  }
}

function errorTypeFromStatus(status: number): OpenAiErrorType {
  if (status === STATUS_TOO_MANY_REQUESTS) {
    return 'rate_limit_error'
  }
  if (status === STATUS_UNAUTHORIZED) {
    return 'authentication_error'
  }
  if (status === STATUS_FORBIDDEN) {
    return 'permission_error'
  }
  if (status === STATUS_NOT_FOUND) {
    return 'not_found_error'
  }
  if (status === STATUS_PAYMENT_REQUIRED) {
    return 'insufficient_quota'
  }
  if (status >= HTTP_SERVER_ERROR_MIN) {
    return 'server_error'
  }
  return 'invalid_request_error'
}

/** The one JSON error shape, for a caller that builds its own response envelope (`DoorResponse`, `HopResult`) around it. */
export function jsonErrorBody(status: number, message: string): OpenAiErrorBody {
  return {
    error: {
      message,
      type: errorTypeFromStatus(status),
      param: null,
      code: null,
    },
  }
}

/** The same shape, already wrapped as a `Response` — for a caller returning straight to the door's own `fetch`. */
export function jsonError(status: number, message: string): Response {
  return Response.json(jsonErrorBody(status, message), { status })
}

/**
 * The one status for a registry-driven start/dispatch failure: 409 for a model
 * switch that would kill an in-flight request, 503 (retry) for a held engine,
 * else 502. One function so no call site invents another ordering.
 */
export function engineErrorStatus(err: unknown): number {
  if (err instanceof EngineBusyError) {
    return STATUS_CONFLICT
  }
  if (err instanceof HeldError) {
    return STATUS_UNAVAILABLE
  }
  return STATUS_BAD_GATEWAY
}

/** A known path asked with a method it does not serve. `Allow` names every method that path does. */
export function methodNotAllowed(allow: readonly string[]): Response {
  const res = jsonError(STATUS_METHOD_NOT_ALLOWED, 'method not allowed')
  res.headers.set('Allow', allow.join(', '))
  return res
}

/** A path segment percent-decoded, or `undefined` when its escapes are not valid UTF-8. */
function tryDecodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/** A path segment percent-decoded; one that is not valid UTF-8 escapes stays raw, so it names no id and answers as an unknown one rather than throwing. */
export function decodeSegment(segment: string): string {
  return tryDecodeSegment(segment) ?? segment
}

/** The handler's answer for a decoded path segment, or a 400 when the segment's escapes are malformed. */
export function withDecodedSegment(
  segment: string,
  handle: (decoded: string) => Response | Promise<Response>,
): Response | Promise<Response> {
  const decoded = tryDecodeSegment(segment)
  return decoded === undefined
    ? jsonError(STATUS_BAD_REQUEST, 'malformed percent-escape in the path')
    : handle(decoded)
}

/** The GET answer with its body dropped: HEAD on a GET route. */
export async function headOf(res: Response | Promise<Response>): Promise<Response> {
  const answered = await res
  await discardBody(answered)
  return new Response(null, { status: answered.status, headers: answered.headers })
}

/** The human sentence inside a door error body, whether the body is the current object or a leftover string `error`. */
export function errorMessageOf(body: unknown): string | undefined {
  if (!isRecord(body)) {
    return undefined
  }
  const { error } = body
  if (typeof error === 'string') {
    return error
  }
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message
  }
  return undefined
}

/**
 * The declared Content-Length when a finite number past `max`. An absent or
 * unparseable header is not a refusal (the body is still counted). The 413 wording is the caller's.
 */
export function declaredOverLimit(req: Request, max: number): number | undefined {
  const declared = Number(req.headers.get('content-length') ?? Number.NaN)
  return Number.isFinite(declared) && declared > max ? declared : undefined
}

/** Narrower than `typeof fetch`: Bun's `fetch` type also carries a static `preconnect`, which a plain test double has no reason to fake. */
export type HttpClient = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Releases a response whose body this door will not read. An unread body never
 * reaches its source's cancellation, so the engine would hold its producer open;
 * an explicit `cancel()` does. A rejecting cancel is suppressed so it cannot
 * replace the engine's own error.
 */
export async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined)
}

/** SSE allows LF, CRLF, or CR as the frame separator; matching only `\n\n` drops a CRLF-framed body. */
const SSE_FRAME_BOUNDARY = /\r\n\r\n|\n\n|\r\r/

/** Past this with no frame boundary the body is not SSE, so the scan stops holding it. Generous for one frame; nothing near a whole reply. */
const MAX_CARRY_BYTES = 65_536

/** Bytes kept while discarding so a boundary that straddles two chunks is still seen. Longest boundary is `\r\n\r\n`. */
const DISCARD_BOUNDARY_TAIL = 3

/** One frame boundary at the start of a string, so the separator itself can be stripped once `search` has found where it starts. */
const LEADING_FRAME_BOUNDARY = /^(?:\r\n\r\n|\n\n|\r\r)/

function dropThroughBoundary(carry: string): { carry: string; discarding: boolean } {
  const at = carry.search(SSE_FRAME_BOUNDARY)
  if (at === -1) {
    return {
      carry: carry.slice(Math.max(0, carry.length - DISCARD_BOUNDARY_TAIL)),
      discarding: true,
    }
  }
  return { carry: carry.slice(at).replace(LEADING_FRAME_BOUNDARY, ''), discarding: false }
}

/** Split complete SSE frames off `carry`. A carry past `MAX_CARRY_BYTES` is dropped: that body is not framed, and holding it would grow with the reply. After a drop, further input is discarded through the next frame boundary so the oversized frame's tail is never yielded. */
export function splitSseFrames(
  carry: string,
  discarding = false,
): { frames: string[]; carry: string; discarding: boolean } {
  let pending = carry
  if (discarding) {
    const dropped = dropThroughBoundary(carry)
    if (dropped.discarding) {
      return { frames: [], carry: dropped.carry, discarding: true }
    }
    pending = dropped.carry
  }
  const parts = pending.split(SSE_FRAME_BOUNDARY)
  const next = parts.pop() ?? ''
  if (next.length > MAX_CARRY_BYTES) {
    return { frames: parts, carry: '', discarding: true }
  }
  return { frames: parts, carry: next, discarding: false }
}

const SSE_LINE_BREAK = /\r\n|\r|\n/

/** JSON payloads from `data:` lines in one frame. Comment, event, and empty/`[DONE]` lines are not payloads. */
export function sseDataPayloads(frame: string): string[] {
  const payloads: string[] = []
  for (const line of frame.split(SSE_LINE_BREAK)) {
    if (!line.startsWith('data:')) {
      continue
    }
    const data = line.slice('data:'.length).trim()
    if (data === '' || data === '[DONE]') {
      continue
    }
    payloads.push(data)
  }
  return payloads
}

/** Yields each complete SSE frame, then a trimmed leftover. The reader is cancelled on exit, including an early return from `for await`; a caller watching `closed` passes its own reader. */
export async function* sseFrames(
  body:
    | ReadableStream<Uint8Array>
    | { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<void> },
): AsyncGenerator<string> {
  const reader = body instanceof ReadableStream ? body.getReader() : body
  const decoder = new TextDecoder()
  let carry = ''
  let discarding = false
  try {
    for (let chunk = await reader.read(); ; chunk = await reader.read()) {
      const { done, value } = chunk
      if (value) {
        carry += decoder.decode(value, { stream: true })
      }
      if (done) {
        carry += decoder.decode()
      }
      const {
        carry: nextCarry,
        discarding: nextDiscarding,
        frames,
      } = splitSseFrames(carry, discarding)
      carry = nextCarry
      discarding = nextDiscarding
      for (const frame of frames) {
        yield frame
      }
      if (!done) {
        continue
      }
      if (!discarding && carry.trim() !== '') {
        yield carry
      }
      return
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }
}

/** An uploaded image is held whole in memory, so an oversized one is refused rather than read. */
export const MAX_IMAGE_UPLOAD_BYTES = 33_554_432

/** One wording for the image ceiling, so the declared length and what actually arrived cannot drift apart. */
export function imageTooLarge(bytes: number): Response {
  return jsonError(
    STATUS_PAYLOAD_TOO_LARGE,
    `"image" is ${bytes} bytes; the limit is ${MAX_IMAGE_UPLOAD_BYTES}`,
  )
}

/** JSON routes share this ceiling; the Bun server's larger upload cap is for audio, not tables. */
const JSON_BODY_LIMIT_MEBIBYTES = 32
export const MAX_JSON_BODY_BYTES = JSON_BODY_LIMIT_MEBIBYTES * MEBIBYTE

/** No request-body chunk for this long and the read is abandoned; the idle timeout only bounds the headers. */
const BODY_STALL_MS = 30_000

const RETRY_AFTER_SECONDS = '5'

/**
 * Request-body bytes buffered across every concurrent read. One audio upload's cap
 * (256 MiB) is all the unit's MemoryMax leaves room for, so a body pushing the total
 * past it gets 503, not the OOM killer. `limit` is a field so a test can use a small one.
 */
export const bodyBudget = { limit: 268_435_456, inFlight: 0 }

function overBudget(): Response {
  const res = jsonError(STATUS_UNAVAILABLE, 'too many request bodies in flight; retry shortly')
  res.headers.set('Retry-After', RETRY_AFTER_SECONDS)
  return res
}

/** The next chunk, or `undefined` when none arrived within `ms`. */
async function readOrStall(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read'>,
  ms: number,
): Promise<Awaited<ReturnType<typeof reader.read>> | undefined> {
  const stall = AbortSignal.timeout(ms)
  const stalled = new Promise<undefined>((resolve) => {
    stall.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  return await Promise.race([reader.read(), stalled])
}

/**
 * A body within `max` bytes, or the 413/400 to return. The cap counts bytes as they
 * arrive, so a chunked body with no Content-Length is cancelled at the cap. A client
 * hanging up mid-upload throws on read: the caller's malformed request, not this door's failure.
 */
async function readBudgeted(
  req: Request,
  max: number,
  tooLarge: (bytes: number) => Response,
  stallMs: number = BODY_STALL_MS,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; release: () => void } | Response> {
  const declared = declaredOverLimit(req, max)
  if (declared !== undefined) {
    return tooLarge(declared)
  }
  if (req.body === null) {
    return { bytes: new Uint8Array(), release: () => undefined }
  }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  // What this read has added to the shared budget; released on every exit.
  let held = 0
  const fail = (res: Response): Response => {
    bodyBudget.inFlight -= held
    return res
  }
  try {
    for (
      let chunk = await readOrStall(reader, stallMs);
      ;
      chunk = await readOrStall(reader, stallMs)
    ) {
      if (chunk === undefined) {
        reader.cancel().catch(() => undefined)
        return fail(jsonError(STATUS_REQUEST_TIMEOUT, 'request body stalled'))
      }
      if (chunk.done) {
        break
      }
      total += chunk.value.byteLength
      if (total > max) {
        reader.cancel().catch(() => undefined)
        return fail(tooLarge(total))
      }
      bodyBudget.inFlight += chunk.value.byteLength
      held = total
      if (bodyBudget.inFlight > bodyBudget.limit) {
        reader.cancel().catch(() => undefined)
        return fail(overBudget())
      }
      chunks.push(chunk.value)
    }
  } catch {
    return fail(jsonError(STATUS_BAD_REQUEST, 'request body could not be read'))
  }
  const release = (): void => {
    bodyBudget.inFlight -= held
  }
  return { bytes: Buffer.concat(chunks), release }
}

export async function readCappedBytes(
  req: Request,
  max: number,
  tooLarge: (bytes: number) => Response,
  stallMs: number = BODY_STALL_MS,
): Promise<Uint8Array<ArrayBuffer> | Response> {
  const read = await readBudgeted(req, max, tooLarge, stallMs)
  if (read instanceof Response) {
    return read
  }
  read.release()
  return read.bytes
}

/** What `Request.formData()` resolves to; Bun types it apart from the global `FormData` an outgoing form is built with. */
export type RequestForm = Awaited<ReturnType<Request['formData']>>

/** A multipart form within `max` bytes, or the 413/400; `undefined` for a whole body that is not a form (each verb words that 400). */
export async function readCappedForm(
  req: Request,
  max: number,
  tooLarge: (bytes: number) => Response,
  stallMs: number = BODY_STALL_MS,
): Promise<RequestForm | Response | undefined> {
  const read = await readBudgeted(req, max, tooLarge, stallMs)
  if (read instanceof Response) {
    return read
  }
  holdBody(req, read.release)
  // The boundary lives in the caller's Content-Type, so the headers travel with the bytes.
  return await new Response(read.bytes, { headers: req.headers }).formData().catch(() => undefined)
}

/** A request body within the JSON routes' ceiling, decoded, or the 413/400 to return instead. */
export async function readCappedText(req: Request): Promise<string | Response> {
  const bytes = await readCappedBytes(req, MAX_JSON_BODY_BYTES, () =>
    jsonError(STATUS_PAYLOAD_TOO_LARGE, 'JSON body too large'),
  )
  return bytes instanceof Response ? bytes : new TextDecoder().decode(bytes)
}

/**
 * A JSON body that is a table, or the 400: `null`, arrays and scalars parse as valid
 * JSON but lack the fields a handler reads. A returned `Response` is returned unchanged by the caller.
 */
export async function readJsonBody(req: Request): Promise<Record<string, unknown> | Response> {
  const read = await readBudgeted(req, MAX_JSON_BODY_BYTES, () =>
    jsonError(STATUS_PAYLOAD_TOO_LARGE, 'JSON body too large'),
  )
  if (read instanceof Response) {
    return read
  }
  holdBody(req, read.release)
  const raw = new TextDecoder().decode(read.bytes)
  return parseRecord(raw) ?? jsonError(STATUS_BAD_REQUEST, 'invalid JSON body')
}

/** `readJsonBody` plus the "model is required" check every model-taking verb repeats; returns the body too for verbs with other fields. */
export async function readModelBody(
  req: Request,
): Promise<{ body: Record<string, unknown>; model: string } | Response> {
  const body = await readJsonBody(req)
  if (body instanceof Response) {
    return body
  }
  const model = typeof body.model === 'string' ? body.model : ''
  if (model === '') {
    return jsonError(STATUS_BAD_REQUEST, 'model is required')
  }
  return { body, model }
}
