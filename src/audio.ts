import {
  JSON_CONTENT_TYPE,
  jsonErrorBody,
  NDJSON_CONTENT_TYPE,
  pcmContentType,
  STATUS_BAD_GATEWAY,
  STATUS_CONFLICT,
  STATUS_OK,
} from './http.ts'
import { isRecord, parseRecord } from './records.ts'
import type { UpstreamEndpoint } from './upstream.ts'

/** OpenAI's non-JSON transcript formats; whisper.cpp's server speaks this same dialect. */
export const TEXT_RESPONSE_FORMATS = new Set(['text', 'srt', 'vtt'])
/** Every shipped TTS engine emits WAV only; reject other formats rather than mislabel bytes. */
export const SPEECH_RESPONSE_FORMATS = new Set(['wav'])

/**
 * Markup a TTS engine vocalizes: `**bold**` and a bare URL synthesize several times slower than
 * plain words. Backticks and underscores stay (stripping them mangles code and identifiers).
 * Applied to every request: an opt-in lever would be set only by callers that already normalize.
 */
const MARKDOWN_LINK = /\[([^\]]*)\]\(([^)]*)\)/g
/** The trailing character is pinned to a non-terminator so a sentence-final `https://example.com.` keeps its period. */
const BARE_URL = /\bhttps?:\/\/\S*[^\s.,;:!?)]/g
const LEADING_MARKUP = /^[ \t]*(?:#{1,6}|[-+])[ \t]+/gm
const ASTERISKS = /\*+/g
const WWW = /^www\./

/** A host is speakable, a path is not. */
function spokenUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(WWW, '').replaceAll('.', ' dot ')
  } catch {
    return url
  }
}

/**
 * Text as the voice should receive it. No rule collapses whitespace, so a caller that already
 * normalizes gets its own bytes back. Pronunciation lexicons are per-installation and absent here.
 */
export function speakableText(input: string): string {
  return input
    .replace(MARKDOWN_LINK, '$1')
    .replace(BARE_URL, spokenUrl)
    .replace(LEADING_MARKUP, '')
    .replace(ASTERISKS, '')
}

export interface SpeechRequestBody {
  /** The engine to dispatch through. */
  engine: string
  /** The route's model, set only on an engine whose routes pick a weights file (piper's voice): the start loads that file. */
  model?: string
  input: string
  response_format?: string
  /**
   * Deliver audio as it is synthesized. Opt-in: PCM rather than a WAV, whose header carries a
   * length unknown until the end. `"ndjson"` streams the engine's own frames (progress too), so
   * a caller need not reach past the door, which would skip recording and egress.
   */
  stream?: boolean | 'ndjson'
  /** OpenAI's own speech fields, forwarded under the engine's names for them. */
  voice?: string
  speed?: number
  instructions?: string
  /**
   * Every other body field, forwarded to the engine untouched (the SDKs' `extra_body`), so a new
   * engine capability needs no door edit. Door-only fields are stripped first.
   */
  extra?: Record<string, unknown>
}

/** Fields the door reads itself, and so never passes on as engine parameters. */
export const SPEECH_DOOR_KEYS = new Set([
  'model',
  'input',
  'response_format',
  'stream',
  'voice',
  'speed',
  'instructions',
])

export interface DoorResponse {
  status: number
  contentType: string
  /** A JSON error body, a transcription's bare-text/srt/vtt body, or its parsed JSON — never set on a speech success, which is `bytes` or `stream`. */
  body?: unknown
  bytes?: Uint8Array
  /** Set instead of `bytes` on a streamed reply: speech samples, or a transcript's NDJSON frames. */
  stream?: ReadableStream<Uint8Array>
}

export interface TranscriptionRequestBody {
  /** The engine to dispatch through. */
  engine: string
  /** The model segment of the resolved address, when this engine's routes carry one; absent for a modelless engine. */
  model?: string
  /** Raw audio bytes already read from the multipart upload. */
  file: Blob | Uint8Array<ArrayBuffer>
  /** Reaches the engine on the wire, per request; never written into its spec. */
  language?: string
  response_format?: string
  /**
   * Vocabulary the caller expects to hear (whisper's `initial_prompt`), the only lever for a
   * proper noun the model has never seen. Capped to whisper's window by `cappedBiasPrompt`.
   */
  prompt?: string
  /**
   * Render the speech as English (whisper's `translate`), the difference between translations and
   * transcriptions. Only multilingual routes serve it (`ResolvedRoute.translate`): an English-only
   * model given this flag does not fail, it returns something that reads like a translation.
   */
  translate?: boolean
  /** Deliver each segment as decoded: NDJSON frames rather than one JSON body, so no `response_format` applies. */
  stream?: boolean
}

/**
 * The request with the recording still arriving. A multipart part cannot be read before the
 * next exists, so the audio is the body and every other field is in the query string.
 * `stream` is required: a body with no declared end has no whole transcript to wait for.
 */
interface StreamedTranscriptionRequestBody
  extends Omit<TranscriptionRequestBody, 'file' | 'stream'> {
  file: ReadableStream<Uint8Array>
  stream: true
}

/** Either shape of the same verb; `liveUpload` tells them apart. */
export type AnyTranscriptionRequestBody =
  TranscriptionRequestBody | StreamedTranscriptionRequestBody

export function liveUpload(
  req: AnyTranscriptionRequestBody,
): req is StreamedTranscriptionRequestBody {
  return req.file instanceof ReadableStream
}

/**
 * Starts an engine on demand and reports where it landed (`EngineRegistry.start`). `model`
 * selects which model-bearing route should be resident. A non-local route has no container, so
 * `remote` carries its address instead of `private_url`; the two are mutually exclusive.
 */
export type EngineStart = (id: string, model?: string) => Promise<StartedEngine>

export interface StartedEngine {
  private_url: string | null
  remote?: UpstreamEndpoint
  /** The runnable fix for an unreachable engine (a `secret-tool store` line, usually); kept because it is always specific. */
  unavailable?: string
  /** `EngineStatus.fix` when start returned a status instead of throwing. */
  fix?: string
  /** `EngineStatus.last_error` when start returned a status instead of throwing. */
  last_error?: string
  /** The status `unavailable` answers with when it came from a caught start error: 503 for a hold, else `engineErrorStatus` (`http.ts`). Absent means 503. */
  status?: number
  /** Set instead of starting: switching models would stop a request in flight, and a warm is not worth that. */
  conflict?: string
}

/**
 * The first NDJSON line carrying a non-empty `audio` field. An engine that starts emitting
 * chunked audio needs this to concatenate, or it is silently truncated to its first chunk.
 */
export function extractAudioFromNdjson(body: string): { audio?: string; error?: string } {
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      continue
    }
    const frame = parseRecord(trimmed)
    if (frame === null) {
      continue
    }
    // The engine says why it refused (an unknown voice, say); "no audio" would send the caller to the door.
    if (frame.phase === 'error' && typeof frame.detail === 'string') {
      return { error: frame.detail }
    }
    if (typeof frame.audio === 'string' && frame.audio.length > 0) {
      return { audio: frame.audio }
    }
  }
  return {}
}

export interface Frame {
  phase?: unknown
  pcm?: unknown
  rate?: unknown
  words?: unknown
  detail?: unknown
  step?: unknown
  step_limit?: unknown
  audio?: unknown
  /** A transcription frame: one decoded segment, and where it sits in the recording. */
  text?: unknown
  start?: unknown
  end?: unknown
}

/**
 * Every parseable NDJSON line, including an unterminated last one. A consumer that stops early
 * cancels the upstream body. A generator queues `return()` behind a pending `next()`, and an
 * engine with nothing to say never resolves that read, so `return()` cancels the reader first.
 */
export function ndjsonFrames(body: ReadableStream<Uint8Array<ArrayBuffer>>): AsyncGenerator<Frame> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  const frames = parseNdjson(reader)
  const finish = frames.return.bind(frames)
  frames.return = async (value) => {
    await reader.cancel().catch(() => undefined)
    return finish(value)
  }
  return frames
}

async function* parseNdjson(reader: {
  read(): Promise<{ done: boolean; value?: string }>
}): AsyncGenerator<Frame> {
  // Only the new piece is searched for a newline; a frame spanning reads is joined once.
  let pieces: string[] = []
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    const lines = (read.value ?? '').split('\n')
    const tail = lines.pop() ?? ''
    for (const [i, line] of lines.entries()) {
      if (i === 0) {
        pieces.push(line)
        const frame = parseRecord(pieces.join(''))
        pieces = []
        if (frame !== null) {
          yield frame
        }
      } else {
        const frame = parseRecord(line)
        if (frame !== null) {
          yield frame
        }
      }
    }
    pieces.push(tail)
  }
  const last = parseRecord(pieces.join(''))
  if (last !== null) {
    yield last
  }
}

/**
 * Holds the reply open until the first `chunk` frame: it carries the sample rate, and the content
 * type must be written before any body byte. A stream that ends with no audio is a 502 here
 * instead of a 200 whose body never arrives. Later frames are forwarded, the terminal whole-WAV
 * dropped. Raw PCM because a WAV header's length is unknown until synthesis ends.
 */
export async function streamedSpeech(
  engineId: string,
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<DoorResponse> {
  const frames = ndjsonFrames(body)
  /**
   * Only the success path hands `frames` to a consumer that will cancel it. Any other exit abandons
   * the generator mid-yield, which skips `finally`, so this explicit call releases the engine's body.
   * Awaited so it is released before the door replies; suppressed so a throwing cleanup cannot
   * replace the real failure.
   */
  const fail = async (message: string): Promise<DoorResponse> => {
    await frames.return(undefined).catch(() => undefined)
    return errorResponse(STATUS_BAD_GATEWAY, message)
  }
  for (let frame = await frames.next(); ; frame = await frames.next()) {
    const { done, value } = frame
    if (done) {
      return await fail(`${engineId}: /v1/tts streamed no audio`)
    }
    if (value.phase === 'error') {
      const detail = typeof value.detail === 'string' ? value.detail : 'no detail'
      return await fail(`${engineId}: /v1/tts failed: ${detail}`)
    }
    if (value.phase !== 'chunk' || typeof value.pcm !== 'string') {
      continue
    }
    if (typeof value.rate !== 'number') {
      return await fail(`${engineId}: /v1/tts chunk carried no sample rate`)
    }
    return {
      status: STATUS_OK,
      contentType: pcmContentType(value.rate),
      stream: pcmStream(Buffer.from(value.pcm, 'base64'), frames),
    }
  }
}

/**
 * Forwards the engine's own frames (`synthesizing`, `chunk` with base64 `pcm`, `error`),
 * re-serialized through a vetted field list so a new engine field is not silently contract.
 * The terminal whole-utterance `audio` is forwarded only when no chunk carried samples: a
 * chunking engine already sent them, a non-chunking one (chatterbox) has sent nothing else.
 * No content type depends on a first chunk, so the response commits immediately and a silent
 * synthesis ends as an `error` frame instead of a 502.
 */
export function ndjsonSpeech(body: ReadableStream<Uint8Array<ArrayBuffer>>): DoorResponse {
  let sentChunk = false
  return ndjsonRelay(ndjsonFrames(body), (frame) => {
    const out = vettedFrame(frame, sentChunk)
    if (out?.phase === 'chunk') {
      sentChunk = true
    }
    return out
  })
}

/**
 * The engine's frames, re-serialized through `vet` and forwarded as they land; a rejected frame
 * is dropped. The response commits before the first frame, so an engine producing nothing ends
 * as a terminal `error` frame. `cancel` is the cancellation path: dropping the body instead
 * would leave the engine decoding for nobody.
 */
export function ndjsonRelay(
  frames: AsyncGenerator<Frame>,
  vet: (frame: Frame) => Record<string, unknown> | undefined,
): DoorResponse {
  const encoder = new TextEncoder()
  return {
    status: STATUS_OK,
    contentType: NDJSON_CONTENT_TYPE,
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await frames.next()
        if (done) {
          controller.close()
          return
        }
        const out = vet(value)
        if (out !== undefined) {
          controller.enqueue(encoder.encode(`${JSON.stringify(out)}\n`))
        }
      },
      async cancel() {
        await frames.return(undefined)
      },
    }),
  }
}

/** A spoken word and where it sits in the utterance, in seconds, when the engine can tell. */
function isWord(value: unknown): value is { text: string; start: number; end: number } {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number'
  )
}

/** The fields the door forwards, and nothing an engine invents beside them. */
function vettedFrame(frame: Frame, sentChunk: boolean): Record<string, unknown> | undefined {
  if (typeof frame.phase !== 'string') {
    return undefined
  }
  const out: Record<string, unknown> = { phase: frame.phase }
  if (typeof frame.step === 'number') {
    out.step = frame.step
  }
  if (typeof frame.step_limit === 'number') {
    out.step_limit = frame.step_limit
  }
  if (typeof frame.detail === 'string') {
    out.detail = frame.detail
  }
  if (frame.phase === 'chunk' && typeof frame.pcm === 'string' && typeof frame.rate === 'number') {
    out.pcm = frame.pcm
    out.rate = frame.rate
    if (Array.isArray(frame.words)) {
      out.words = frame.words.filter(isWord)
    }
  }
  if (frame.phase === 'done' && !sentChunk && typeof frame.audio === 'string') {
    out.audio = frame.audio
  }
  return out
}

/** An error frame cannot become a status once bytes are committed, so it ends the stream; short audio is the honest signal. */
function pcmStream(first: Uint8Array, frames: AsyncGenerator<Frame>): ReadableStream<Uint8Array> {
  let head: Uint8Array | undefined = first
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (head !== undefined) {
        controller.enqueue(head)
        head = undefined
        return
      }
      for (let frame = await frames.next(); ; frame = await frames.next()) {
        const { done, value } = frame
        if (done || value.phase === 'error') {
          // Closing the caller's stream does not reach the source, so release the engine's body here.
          await frames.return(undefined).catch(() => undefined)
          controller.close()
          return
        }
        if (value.phase === 'chunk' && typeof value.pcm === 'string') {
          controller.enqueue(Buffer.from(value.pcm, 'base64'))
          return
        }
      }
    },
    cancel() {
      frames.return(undefined).catch(() => undefined)
    },
  })
}

export function errorResponse(status: number, message: string): DoorResponse {
  return { status, contentType: JSON_CONTENT_TYPE, body: jsonErrorBody(status, message) }
}

/** `undefined` when `start()` handed back a usable engine; a 409 response otherwise. */
export function conflictResponse(engine: StartedEngine): DoorResponse | undefined {
  return engine.conflict === undefined ? undefined : errorResponse(STATUS_CONFLICT, engine.conflict)
}
