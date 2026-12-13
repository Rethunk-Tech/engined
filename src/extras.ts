/**
 * The llama.cpp extras proxy. In router mode `/tokenize` and `/apply-template` 400 unless a model
 * is named; consumers send none, so the injection is the feature. The door warms the local chat
 * route first. The caller passes the engine-side path: llama-server serves these bare, and the
 * door's own path would ask for a route only this door knows.
 */
import {
  CONTENT_TYPE,
  ENGINE_ERROR_CHARS,
  type HttpClient,
  JSON_CONTENT_TYPE,
  jsonError,
  readCappedText,
  readJsonBody,
  STATUS_UNAVAILABLE,
} from './http.ts'
import { errMessage } from './records.ts'

/** Tokenize/apply-template answers are small; an uncapped read is how a runaway llama-server pins the door. */
const EXTRAS_SUCCESS_CHARS = 1_048_576

/** A body that already names its own model is forwarded untouched. */
function injectModel(parsed: Record<string, unknown>, model: string): string {
  return JSON.stringify(parsed.model === undefined ? { ...parsed, model } : parsed)
}

/** Where the request goes: the engine's own base URL, and its own path for this verb. */
interface ExtrasTarget {
  /** Read inside the lease: taking it can recreate the container on a new port. */
  baseUrl: () => string | null
  enginePath: string
  /** Chat-path lease: idle-stop must not fire while this extras call is in flight. */
  hold?: (work: () => Promise<Response>) => Promise<Response>
}

/** Forwards one extras request to the resident llama-server, injecting the resident model where router mode requires one. The body is capped so a runaway llama-server cannot pin the door. */
export async function proxyExtras(
  req: Request,
  target: ExtrasTarget,
  residentModel: string | null,
  httpClient: HttpClient = fetch,
): Promise<Response> {
  // Read before the lease: a trickled upload must not hold the chat role.
  const body = await readExtrasBody(req, residentModel)
  if (body instanceof Response) {
    return body
  }
  const hold = target.hold ?? ((work: () => Promise<Response>) => work())
  return hold(async () => {
    const baseUrl = target.baseUrl()
    if (baseUrl === null) {
      return jsonError(STATUS_UNAVAILABLE, 'engine is not running')
    }
    const url = new URL(req.url)
    const upstream = new URL(target.enginePath + url.search, baseUrl)
    try {
      const answered = await httpClient(upstream.toString(), {
        method: req.method,
        headers: body === undefined ? undefined : { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
        body,
        signal: req.signal,
      })
      const cap = answered.ok ? EXTRAS_SUCCESS_CHARS : ENGINE_ERROR_CHARS
      const text = (await answered.text()).slice(0, cap)
      return new Response(text, { status: answered.status, headers: answered.headers })
    } catch (err) {
      return jsonError(STATUS_UNAVAILABLE, errMessage(err))
    }
  })
}

/** The body to forward, capped at the JSON routes' ceiling whether or not a model is injected into it. */
async function readExtrasBody(
  req: Request,
  residentModel: string | null,
): Promise<string | undefined | Response> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return undefined
  }
  if (residentModel !== null) {
    const parsed = await readJsonBody(req)
    return parsed instanceof Response ? parsed : injectModel(parsed, residentModel)
  }
  return readCappedText(req)
}
