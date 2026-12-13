/**
 * The passthrough routes in front of a ComfyUI container: the narrow
 * allowlist a caller may reach, the cancel verb that scopes an interrupt to a
 * prompt this door bound, and the websocket upgrade its progress stream needs.
 */

import { proxyComfyCancel, proxyComfyQueueDelete } from './comfyCancel.ts'
import { proxyComfyHistoryDelete } from './comfyErase.ts'
import {
  COMFY_LOCAL_ORIGIN,
  COMFY_WS_SUFFIX,
  type ComfyMatch,
  type ComfyProxy,
  type ComfyWsData,
  comfyPromptId,
  type EnginedServer,
  forwardComfyGet,
  HTTP_SCHEME_RE,
  noSuchComfyEngine,
  proxyComfyHistory,
  proxyComfyPrompt,
  proxyComfyUpload,
  proxyComfyView,
  resolveComfyTarget,
} from './comfyProxy.ts'
import type { DoorContext } from './doorContext.ts'
import { jsonError, STATUS_BAD_REQUEST, STATUS_NOT_FOUND } from './http.ts'
import { KIBIBYTE, MEBIBYTE } from './records.ts'

/**
 * Everything else the container answers, dispatched by method and sub-path. Every GET is sub-pathed (`/history/{id}`, `/object_info/{type}`); a bare GET matches nothing a real caller sends.
 * `POST /history` is the door's own erase verb, scoped to prompt ids this door bound and temp uploads this origin sent. Never forwarded: bare `GET /queue` (the container's whole global ledger),
 * `POST /free` (evicts weights; `release` is the door's verb, with the lease check) and `POST /interrupt` (unscoped). `POST /cancel` reads the ledger and interrupts for a `prompt_id` this door bound to this caller.
 * Anything not allowlisted is refused: forward nothing by default.
 */
export function handleComfyProxy(
  ctx: DoorContext,
  req: Request,
  { engineSeg, upstreamSeg, rest }: ComfyMatch,
): Response | Promise<Response> {
  const target = resolveComfyTarget(ctx, engineSeg, upstreamSeg)
  if (target === undefined) {
    return noSuchComfyEngine(engineSeg, upstreamSeg)
  }
  const proxy: ComfyProxy = {
    ctx,
    engineId: target.engineId,
    origin: COMFY_LOCAL_ORIGIN,
    base: target.base,
    httpClient: ctx.doorOpts.comfyHttpClient ?? fetch,
  }

  if (rest === COMFY_WS_SUFFIX) {
    // A real upgrade is intercepted by `fetch` before routing; this is reached only by a plain request with no socket (a test's direct `door.fetch`), which cannot be proxied.
    return jsonError(STATUS_BAD_REQUEST, 'this path is a websocket upgrade, not a plain request')
  }
  let forwarded: Promise<Response> | undefined
  if (req.method === 'GET') {
    forwarded = comfyGet(proxy, rest, new URL(req.url))
  } else if (req.method === 'POST') {
    forwarded = comfyPost(proxy, rest, req)
  }
  return forwarded ?? jsonError(STATUS_NOT_FOUND, `"${rest}" is not proxied by this door`)
}

/** Percent-encoded `.` or `/` in one segment: WHATWG leaves `%2e%2e%2f` in place, then a container that unquotes walks `../`. */
const ENCODED_SLASH_OR_DOT = /%2f|%2e/i
const OBJECT_INFO_RE = /^object_info\/[^/]+$/

function comfyGet(proxy: ComfyProxy, rest: string, url: URL): Promise<Response> | undefined {
  if (ENCODED_SLASH_OR_DOT.test(rest) || rest.includes('..')) {
    return undefined
  }
  if (rest === 'system_stats' || OBJECT_INFO_RE.test(rest)) {
    return forwardComfyGet(proxy.base, rest, url.search, proxy.httpClient)
  }
  if (rest === 'view') {
    return proxyComfyView(proxy, url.searchParams)
  }
  if (rest.startsWith('history/')) {
    return proxyComfyHistory(proxy, rest.slice('history/'.length))
  }
  return undefined
}

/** A caller hanging up after `/prompt` was forwarded still owns the prompt_id; the same gated cancel `POST /cancel` fires stops the GPU job, and the submission gate keeps the queue empty so it cannot stop a successor. */
async function proxyComfyPromptAndCancelOnAbort(
  proxy: ComfyProxy,
  req: Request,
): Promise<Response> {
  const answered = await proxyComfyPrompt(proxy, req)
  if (req.signal.aborted !== true) {
    return answered
  }
  const promptId = comfyPromptId(await answered.clone().text())
  if (promptId !== undefined) {
    await proxyComfyCancel(
      proxy,
      new Request(req.url, {
        method: 'POST',
        body: JSON.stringify({ prompt_id: promptId }),
      }),
    )
  }
  return answered
}

function comfyPost(proxy: ComfyProxy, rest: string, req: Request): Promise<Response> | undefined {
  if (rest === 'prompt') {
    return proxyComfyPromptAndCancelOnAbort(proxy, req)
  }
  if (rest === 'upload/image') {
    return proxyComfyUpload(proxy, req)
  }
  if (rest === 'history') {
    return proxyComfyHistoryDelete(proxy, req)
  }
  if (rest === 'queue') {
    return proxyComfyQueueDelete(proxy, req)
  }
  if (rest === 'cancel') {
    return proxyComfyCancel(proxy, req)
  }
  return undefined
}

/**
 * `GET /ws?clientId=`, upgraded: the door mints its own `clientId`, since comfy filters progress frames by that id with no ownership check and a caller-chosen one could subscribe to another's job.
 * It is announced as the first text frame (`comfyWebSocketHandlers.open`), as an upgrade response has no body; a later `POST /prompt` must carry it as `client_id` for comfy to correlate.
 */
export function handleComfyWsUpgrade(
  ctx: DoorContext,
  req: Request,
  server: EnginedServer,
  { engineSeg, upstreamSeg }: ComfyMatch,
): Response | undefined {
  const target = resolveComfyTarget(ctx, engineSeg, upstreamSeg)
  if (target === undefined) {
    return noSuchComfyEngine(engineSeg, upstreamSeg)
  }
  const clientId = crypto.randomUUID().replace(/-/g, '')
  const upstreamWsUrl = `${target.base.replace(HTTP_SCHEME_RE, 'ws')}/ws?clientId=${clientId}`
  const data: ComfyWsData = { upstreamUrl: upstreamWsUrl, clientId }
  return server.upgrade(req, { data })
    ? undefined
    : jsonError(STATUS_BAD_REQUEST, 'websocket upgrade failed')
}

/** What `comfyWebSocketHandlers.open` announces first, so the caller learns the door-assigned `clientId` before it ever needs one for `POST /prompt`. */
const CLIENT_ID_MESSAGE_TYPE = 'client_id'

const BACKPRESSURE_LIMIT_MEBIBYTES = 16
const BACKPRESSURE_LIMIT_BYTES = BACKPRESSURE_LIMIT_MEBIBYTES * MEBIBYTE
const MAX_CALLER_FRAME_KIBIBYTES = 64
const MAX_CALLER_FRAME_BYTES = MAX_CALLER_FRAME_KIBIBYTES * KIBIBYTE

/** Bridges the caller's upgraded socket to a fresh connection to the container, one per caller. Comfy's protocol is server-to-client only, so `message` is a deliberate no-op. */
export const comfyWebSocketHandlers: Bun.WebSocketHandler<ComfyWsData> = {
  // A caller that stops reading is closed once this much is queued for it;
  // Bun's default would drop frames and leave it waiting on a lost "executed".
  closeOnBackpressureLimit: true,
  backpressureLimit: BACKPRESSURE_LIMIT_BYTES,
  // Nothing a caller sends is forwarded, so only a ping-sized frame is legitimate.
  maxPayloadLength: MAX_CALLER_FRAME_BYTES,
  open(ws) {
    const upstream = new WebSocket(ws.data.upstreamUrl)
    upstream.binaryType = 'arraybuffer'
    ws.data.upstream = upstream
    upstream.addEventListener('open', () => {
      ws.send(
        JSON.stringify({ type: CLIENT_ID_MESSAGE_TYPE, data: { client_id: ws.data.clientId } }),
      )
    })
    upstream.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        ws.send(ev.data)
      } else {
        ws.send(new Uint8Array(ev.data as ArrayBuffer))
      }
    })
    upstream.addEventListener('close', () => ws.close())
    upstream.addEventListener('error', () => ws.close())
  },
  message() {
    // See the doc comment above: nothing a caller sends is ever forwarded.
  },
  close(ws) {
    ws.data.upstream?.close()
  },
}
