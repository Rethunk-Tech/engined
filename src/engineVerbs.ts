/** The `POST /engined/v1/engines/:id/<verb>` routes, so the door's router names them in one place. */
import { handleHold, handleRelease, handleStop, handleUnhold } from './control.ts'
import { type DoorContext, getLlamaRouter } from './doorContext.ts'
import {
  decodeSegment,
  jsonError,
  STATUS_BAD_GATEWAY,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
} from './http.ts'
import { handleObtain } from './obtain.ts'
import { errMessage } from './records.ts'
import { ENGINED_ENGINES_PATH } from './usage.ts'

const VERB_RE = new RegExp(`^${ENGINED_ENGINES_PATH}/([^/]+)/(stop|release|hold|unhold|obtain)$`)

const UPSTREAM_REFRESH_RE = /^\/engined\/v1\/upstreams\/([^/]+)\/refresh$/

export function isEngineVerbPath(pathname: string): boolean {
  return VERB_RE.test(pathname) || UPSTREAM_REFRESH_RE.test(pathname)
}

/** `POST .../engines/:id/release` on a llama engine: unloads what no lease holds (`?model=` narrows it), 409 while one does. */
async function handleLlamaRelease(ctx: DoorContext, id: string, url: URL): Promise<Response> {
  const engine = ctx.getConfig().engines.find((e) => e.id === id)
  if (engine === undefined) {
    return jsonError(STATUS_NOT_FOUND, `unknown engine "${id}"`)
  }
  const model = url.searchParams.get('model') ?? undefined
  try {
    const res = await getLlamaRouter(ctx, engine).release(model)
    return 'busy' in res
      ? jsonError(STATUS_CONFLICT, `"${id}" is leased; busy models: ${res.busy.join(', ')}`)
      : Response.json({ released: true, unloaded: res.unloaded })
  } catch (err) {
    return jsonError(STATUS_BAD_GATEWAY, errMessage(err))
  }
}

/** `POST /engined/v1/upstreams/:id/refresh`: fetches that upstream's model list now and caches it. */
async function handleUpstreamRefresh(ctx: DoorContext, id: string): Promise<Response> {
  const upstream = ctx.getConfig().upstreams.find((u) => u.id === id)
  if (upstream === undefined) {
    return jsonError(STATUS_NOT_FOUND, `unknown upstream "${id}"`)
  }
  const lookup = await ctx.registry.inventory.refresh(upstream)
  return Response.json({ upstream: id, ids: lookup.ids.length, fetch_error: lookup.fetchError })
}

export function routeEngineVerb(
  ctx: DoorContext,
  req: Request,
  pathname: string,
): Response | Promise<Response> | undefined {
  const refresh = UPSTREAM_REFRESH_RE.exec(pathname)?.[1]
  if (refresh !== undefined) {
    return handleUpstreamRefresh(ctx, decodeSegment(refresh))
  }
  const match = VERB_RE.exec(pathname)
  const id = match?.[1]
  if (id === undefined) {
    return undefined
  }
  switch (match?.[2]) {
    case 'stop':
      return handleStop(ctx.registry, id)
    case 'release':
      return ctx.registry.isLocalLlama(id)
        ? handleLlamaRelease(ctx, id, new URL(req.url))
        : handleRelease(ctx.registry, id)
    case 'hold':
      return handleHold(ctx.registry, id, new URL(req.url))
    case 'unhold':
      return handleUnhold(ctx.registry, id)
    default:
      return handleObtain(ctx, req, id, ctx.doorOpts.obtainRunner)
  }
}
