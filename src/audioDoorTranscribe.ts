/** The transcription verb at the door: the multipart form it arrives as, the upload ceiling, and whether the caller asked to stream. */

import type { AnyTranscriptionRequestBody } from './audio.ts'
import { type AudioAttempt, runAudioChain } from './audioDoor.ts'
import { handleTranscription } from './audioTranscribe.ts'
import { resolveOrRefuse } from './dispatch.ts'
import type { DoorContext } from './doorContext.ts'
import {
  CONTENT_TYPE,
  jsonError,
  readCappedForm,
  STATUS_BAD_REQUEST,
  STATUS_PAYLOAD_TOO_LARGE,
} from './http.ts'
import { CONTENT_ENDPOINT_TRANSCRIPTIONS, CONTENT_ENDPOINT_TRANSLATIONS } from './routeServes.ts'

interface TranscriptionForm {
  rawModel: string | null
  /** A stream when the recording is still being made; the Blob of a finished multipart upload. */
  file: Blob | ReadableStream<Uint8Array>
  language: string | undefined
  responseFormat: string | undefined
  prompt: string | undefined
  stream: boolean
  /** Set by the translations verb alone; the transcriptions verb never sets it, whatever the caller sends. */
  translate?: boolean
}

/**
 * The live shape: `?stream=true` with the recording as the body and the form's fields in
 * the query string. Not multipart, since a part is readable only after its closing boundary,
 * so a form cannot deliver audio still being spoken. `undefined` for every other request.
 */
function liveTranscription(req: Request): TranscriptionForm | undefined {
  const query = new URL(req.url).searchParams
  // A multipart body is a form however the query is spelled: reading its parts
  // as raw audio would send whisper the boundaries too.
  if (
    query.get('stream') !== 'true' ||
    req.body === null ||
    (req.headers.get(CONTENT_TYPE) ?? '').startsWith('multipart/')
  ) {
    return undefined
  }
  return {
    rawModel: query.get('model'),
    file: req.body,
    language: query.get('language') ?? undefined,
    responseFormat: query.get('response_format') ?? undefined,
    prompt: query.get('prompt') ?? undefined,
    stream: true,
  }
}

/** `undefined` when the body is not multipart at all -- an empty POST, or a wrong content type. */
async function parseTranscriptionForm(
  req: Request,
): Promise<TranscriptionForm | Response | undefined> {
  const form = await readCappedForm(req, MAX_AUDIO_UPLOAD_BYTES, tooLarge)
  if (form === undefined || form instanceof Response) {
    return form
  }
  const rawModel = form.get('model')
  const file = form.get('file')
  const language = form.get('language')
  const responseFormat = form.get('response_format')
  const prompt = form.get('prompt')
  const stream = form.get('stream')
  return {
    rawModel: typeof rawModel === 'string' ? rawModel : null,
    file: file instanceof Blob ? file : new Blob(),
    language: typeof language === 'string' ? language : undefined,
    responseFormat: typeof responseFormat === 'string' ? responseFormat : undefined,
    prompt: typeof prompt === 'string' ? prompt : undefined,
    // A multipart field is a string, so the flag arrives spelled out. Only the
    // one spelling counts: treating every non-empty value as true would make
    // `stream=false` stream.
    stream: stream === 'true',
  }
}

/**
 * A multipart upload is read whole into memory, so a larger request is refused rather than
 * buffered; a longer recording belongs in segments. Also Bun's `maxRequestBodySize` for the
 * door: Bun answers a body past it with a bodiless 413 no handler sees, and the JSON refusal
 * below is what a direct `fetch` gets.
 */
export const MAX_AUDIO_UPLOAD_BYTES = 268_435_456

/** One wording for the ceiling, so the declared length and what actually arrived cannot drift apart. */
function tooLarge(bytes: number): Response {
  return jsonError(
    STATUS_PAYLOAD_TOO_LARGE,
    `upload is ${bytes} bytes; the limit is ${MAX_AUDIO_UPLOAD_BYTES}`,
  )
}

/**
 * Whether this upload is refused before dispatch. The ceiling was enforced as the form was
 * read; a live body is never held here, so the engine wrapper enforces it. Zero bytes would
 * reach whisper as a valid-looking empty upload and return an empty transcript that reads like silence.
 */
function uploadRefusal(file: TranscriptionForm['file']): Response | undefined {
  if (file instanceof ReadableStream || file.size > 0) {
    return undefined
  }
  return jsonError(STATUS_BAD_REQUEST, 'multipart form carried no `file` part')
}

/** This upload aimed at one engine. A live body is always `stream: true` (no buffered read of a recording still being made); a multipart one streams only if the caller asked for segments as decoded. */
function transcriptionAttempt(form: TranscriptionForm): AudioAttempt {
  return (hopEngine, hopModel, start, signal) => {
    const common = {
      engine: hopEngine,
      model: hopModel,
      language: form.language,
      response_format: form.responseFormat,
      prompt: form.prompt,
      translate: form.translate,
    }
    const transcriptionReq: AnyTranscriptionRequestBody =
      form.file instanceof ReadableStream
        ? { ...common, file: form.file, stream: true }
        : { ...common, file: form.file, stream: form.stream }
    return handleTranscription(transcriptionReq, start, fetch, signal)
  }
}

/** The upload and per-request fields, or the 400 ending the request before anything is resolved; split out because every refusal here concerns the body alone. */
async function readAudioUpload(
  req: Request,
  translating: boolean,
): Promise<TranscriptionForm | Response> {
  const parsed = liveTranscription(req) ?? (await parseTranscriptionForm(req))
  if (parsed === undefined) {
    return jsonError(STATUS_BAD_REQUEST, 'expected a multipart form with a `file` part')
  }
  if (parsed instanceof Response) {
    return parsed
  }
  return uploadRefusal(parsed.file) ?? (translating ? { ...parsed, translate: true } : parsed)
}

/**
 * Transcriptions and translations are one verb over one upload, differing in a single field
 * whisper-server reads per request, so they share this handler. `endpoint` decides which
 * routes may answer: only a `translate` route serves translations (`routeServes`), so an
 * English-only model is refused by address rather than returning an untranslated transcript.
 */
export async function handleAudioTranscription(
  ctx: DoorContext,
  req: Request,
  endpoint: string = CONTENT_ENDPOINT_TRANSCRIPTIONS,
): Promise<Response> {
  const form = await readAudioUpload(req, endpoint === CONTENT_ENDPOINT_TRANSLATIONS)
  if (form instanceof Response) {
    return form
  }
  const resolved = resolveOrRefuse(ctx, form.rawModel ?? undefined, endpoint)
  if (resolved instanceof Response) {
    return resolved
  }
  const live = form.file instanceof ReadableStream
  if (resolved.kind === 'chain' && live) {
    // The upload is the request and the hop that reads it consumes it; a second hop would get a
    // drained body, transcribe silence and report success. The buffered form chains: its bytes can be sent twice.
    return jsonError(
      STATUS_BAD_REQUEST,
      'a recording streamed as the request body cannot be replayed on a second hop; send it as a multipart upload to use a chain',
    )
  }
  return runAudioChain(ctx, {
    resolved,
    requested: form.rawModel ?? '',
    endpoint,
    attempt: transcriptionAttempt(form),
    signal: req.signal,
  })
}
