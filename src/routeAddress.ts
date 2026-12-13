/**
 * `[[route]] model` sentinel that expands from a remote provider catalog.
 * It is never a served address: `@/engine/*` is a 400, not a dispatchable id.
 */

import type { ResolvedRoute } from './types.ts'

export const WILDCARD_MODEL = '*'

const ENCODED_SLASH = '%2F'

/** Address segment for a provider id: only `/` becomes `%2F`. An id already containing it, or the wildcard sentinel, cannot round-trip and is skipped. */
export function encodeAddressSegment(providerId: string): string | undefined {
  if (providerId === WILDCARD_MODEL || providerId.includes(ENCODED_SLASH)) {
    return
  }
  return providerId.replaceAll('/', ENCODED_SLASH)
}

/** Reverse of `encodeAddressSegment`: only `%2F` becomes `/`. */
export function decodeAddressSegment(segment: string): string {
  return segment.replaceAll(ENCODED_SLASH, '/')
}

/** Reserved id of THIS box's own upstream — the one `config` refuses to let an operator name a remote. */
export const LOCAL_UPSTREAM = 'local'

/** This engine's routes that resolve to THIS box's own upstream. */
export function localRoutesOf(routes: readonly ResolvedRoute[], engineId: string): ResolvedRoute[] {
  return routes.filter((r) => r.engine === engineId && r.upstream === LOCAL_UPSTREAM)
}

/** The qualified address an operator or caller writes: `@/model`, `@/engine/model` (or `@/engine/upstream` for a modelless engine), `@/engine/upstream/model`. One regex with nested optional groups, so three segments are reached only via a present second; segment count decides the reading (`qualifiedSegments`). */
const QUALIFIED_MODEL_RE = /^@\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/

/** `QUALIFIED_MODEL_RE`'s match, as the one, two or three non-empty segments it captured. `undefined` when `model` is not a qualified `@/...` address at all. */
export function qualifiedSegments(model: string): string[] | undefined {
  const match: RegExpExecArray | null = QUALIFIED_MODEL_RE.exec(model)
  if (!match) {
    return undefined
  }
  return [match[1], match[2], match[3]].filter((seg): seg is string => seg !== undefined)
}

/** A route on one engine by model id, and on one upstream when given. A modelless route never matches: `undefined === model` is never true. */
function findModelOnEngine<T extends { engine: string; model?: string; upstream: string | null }>(
  routes: readonly T[],
  engineId: string,
  model: string,
  upstream: string,
): T | undefined {
  return routes.find((r) => r.engine === engineId && r.model === model && r.upstream === upstream)
}

/**
 * The one route a resolved `@/engine/[upstream/]model` hop names. Two segments default the upstream as the dispatcher does (ambient, then `local`), never the first declared
 * match, which would run an ambient dispatch on a keyed upstream. A disabled route is never the hop; a modelless lookup excludes the same set itself.
 */
export function routeForHop<
  T extends { engine: string; model?: string; upstream: string | null; disabled?: boolean },
>(routes: readonly T[], engineId: string, model: string, upstream?: string): T | undefined {
  const served = routes.filter((r) => r.disabled !== true)
  if (upstream !== undefined) {
    return findModelOnEngine(served, engineId, model, upstream)
  }
  const matches = served.filter((r) => r.engine === engineId && r.model === model)
  return matches.length === 1 ? matches[0] : pickDefaultUpstream(matches)
}

/** Among routes sharing one `(engine, model)`, the default upstream: ambient first, then this box's own `local`. Anything else is a real ambiguity the caller must break with the three-segment form. */
function pickDefaultUpstream<T extends { upstream: string | null }>(
  matches: readonly T[],
): T | undefined {
  return (
    matches.find((r) => r.upstream === null) ?? matches.find((r) => r.upstream === LOCAL_UPSTREAM)
  )
}

/** Sibling routes claiming this route's `(engine, model)` among `routes`, the ambiguity the three-segment form breaks; a disabled route is never listed, so never a sibling. */
export function siblingRouteCount<T extends { engine: string; model?: string; disabled?: boolean }>(
  route: Pick<T, 'engine' | 'model'>,
  routes: readonly T[],
): number {
  if (route.model === undefined) {
    return 1
  }
  return routes.filter(
    (r) => r.disabled !== true && r.engine === route.engine && r.model === route.model,
  ).length
}

/** The addressable `@/...` string: two-segment when the only route claiming this `(engine, model)`, else three-segment (siblings on different upstreams would collide). The one builder for the models menu and every answering-route header, so a header value pasted into `model` returns the same route. */
export function addressForRoute<
  T extends { engine: string; model?: string; upstream: string | null },
>(route: T, siblingCount: number): string {
  if (route.model === undefined) {
    return `@/${route.engine}/${route.upstream}`
  }
  if (siblingCount > 1 && route.upstream !== null) {
    return `@/${route.engine}/${route.upstream}/${route.model}`
  }
  return `@/${route.engine}/${route.model}`
}

/** Why a route may not carry a local `filename`/`role`/`args`, or undefined when it may; the config parser and the config UI both ask. */
export function localFileForbiddenReason(
  model: string | undefined,
  upstreamId: string | null,
  engine: { id: string; models_dir?: string },
): string | undefined {
  if (model === undefined) {
    return 'there is no model whose weights they could describe'
  }
  if (upstreamId !== LOCAL_UPSTREAM) {
    return 'a route proxied elsewhere has no local file to describe'
  }
  if (engine.models_dir === undefined) {
    return `engine "${engine.id}" has no local model store to host it`
  }
  return undefined
}
