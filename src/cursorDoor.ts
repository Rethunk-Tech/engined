/**
 * The unary half of the Cursor protocol: what cursor-agent asks for before a turn. The CLI boots
 * through fixed Connect RPCs and only the model list carries anything (read from three messages,
 * and not accepted from fewer); the rest take an empty message of their own response type. The
 * bidirectional turn is in `cursorAgent.ts` (HTTP/2). Schemas come from a pinned cursor-agent bundle.
 */

import { bytesField, intField, message, stringField } from './cursorProto.ts'
import type { DoorContext } from './doorContext.ts'
import { CONTENT_TYPE, STATUS_OK } from './http.ts'
import type { ResolvedRoute } from './types.ts'

const AISERVER_PREFIX = '/aiserver.v1.'
const AGENT_PREFIX = '/agent.v1.'
const PROTO_TYPE = 'application/proto'

export function isCursorPath(pathname: string): boolean {
  return pathname.startsWith(AISERVER_PREFIX) || pathname.startsWith(AGENT_PREFIX)
}

function protoResponse(body: Uint8Array): Response {
  return new Response(body, {
    status: STATUS_OK,
    headers: { [CONTENT_TYPE]: PROTO_TYPE },
  })
}

/** Every enabled chat route on this box. Display name is `route.model`. */
export function chatModels(ctx: DoorContext): ResolvedRoute[] {
  return ctx
    .getConfig()
    .routes.filter((r) => r.role === 'chat' && r.model !== undefined && r.disabled !== true)
}

/** `AvailableModelsResponse`, `GetUsableModelsResponse` and `GetDefaultModelForCliResponse` carry the same list and the CLI reads all three; answering only the first leaves its picker empty ("Cannot use this model"). */
const MODEL_ROW_FIELD = 2
const MODEL_NAME_FIELD = 1
const MODEL_DEFAULT_ON_FIELD = 2
const MODEL_SUPPORTS_AGENT_FIELD = 5
const MODEL_SUPPORTS_PLAN_MODE_FIELD = 22
const PROTO_BOOL_TRUE = 1

function availableModels(models: string[]): Uint8Array {
  const rows = models.map((name) =>
    bytesField(
      MODEL_ROW_FIELD,
      message(
        stringField(MODEL_NAME_FIELD, name),
        intField(MODEL_DEFAULT_ON_FIELD, PROTO_BOOL_TRUE),
        intField(MODEL_SUPPORTS_AGENT_FIELD, PROTO_BOOL_TRUE),
        intField(MODEL_SUPPORTS_PLAN_MODE_FIELD, PROTO_BOOL_TRUE),
      ),
    ),
  )
  return message(...rows, ...models.map((name) => stringField(MODEL_NAME_FIELD, name)))
}

function modelDetails(models: string[]): Uint8Array {
  return message(...models.map((name) => bytesField(1, message(stringField(1, name)))))
}

function defaultModel(models: string[]): Uint8Array {
  const [first] = models
  return first === undefined ? new Uint8Array() : bytesField(1, message(stringField(1, first)))
}

export function handleCursor(ctx: DoorContext, pathname: string): Response {
  const models = chatModels(ctx).flatMap((r) => (r.model === undefined ? [] : [r.model]))
  if (pathname.endsWith('/AvailableModels')) {
    return protoResponse(availableModels(models))
  }
  if (pathname.endsWith('/GetUsableModels')) {
    return protoResponse(modelDetails(models))
  }
  if (pathname.endsWith('ModelForCli')) {
    return protoResponse(defaultModel(models))
  }
  // Identity, marketplaces, plugins, privacy, telemetry and server config take an empty message. Server config must NOT ask for HTTP/1.1: that forces a server-streaming fallback that cannot carry tool calls.
  return protoResponse(new Uint8Array())
}
