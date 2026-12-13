/** Turns config routes into registry entries: engine capabilities, the shape whose change invalidates a loaded entry, and route/engine-kind contradictions that must refuse at startup. */

import { agentCli } from './agents.ts'
import { buildComfySpec } from './comfy.ts'
import { originOf } from './configOrigin.ts'
import { ParseError } from './errors/parse.ts'
import { STATUS_OK } from './http.ts'
import { buildLlamaSpec, MODELS_CONTAINER_PATH, slotsFor } from './llamaSpec.ts'
import { missing } from './obtain.ts'
import type { EngineStatus } from './responses.ts'
import { LOCAL_UPSTREAM, localRoutesOf, WILDCARD_MODEL } from './routeAddress.ts'
import {
  CONTENT_ENDPOINT_CHAT,
  CONTENT_ENDPOINT_COUNT_TOKENS,
  CONTENT_ENDPOINT_EMBEDDINGS,
  CONTENT_ENDPOINT_MESSAGES,
  CONTENT_ENDPOINT_RERANK,
  CONTENT_ENDPOINT_RESPONSES,
  CONTENT_ENDPOINT_SPEECH,
  CONTENT_ENDPOINT_TRANSCRIPTIONS,
  type EngineCapability,
  routeServes,
} from './routeServes.ts'
import type { RuntimeStatus } from './runtimeTable.ts'
import { applyEngineArgs, loadSpec, mergeEnv, type SpecLoadOptions } from './spec.ts'
import { isContainerSpec, type LoadedSpec, type Spec } from './specTypes.ts'
import {
  type Config,
  type Disposition,
  type EngineEntry,
  type EngineKind,
  KIND_TRAITS,
  type ReadyProbe,
  type ResolvedRoute,
  type Upstream,
} from './types.ts'

/** Applied at parse when `[[engine]]` omits the field. */
export const DEFAULT_IDLE_STOP_SECONDS = 900
export const DEFAULT_READY_TIMEOUT_S = 60

/** A spec-less engine's built-in spec has no spec file, so its `serves` list lives here; mirrors docs/http-api.md. Comfy is never reached this way. */
const KIND_SERVES: Record<EngineKind, string[]> = {
  'openai-http': [
    CONTENT_ENDPOINT_CHAT,
    CONTENT_ENDPOINT_RESPONSES,
    CONTENT_ENDPOINT_MESSAGES,
    CONTENT_ENDPOINT_COUNT_TOKENS,
    CONTENT_ENDPOINT_EMBEDDINGS,
    CONTENT_ENDPOINT_RERANK,
  ],
  'agentic-cli': [CONTENT_ENDPOINT_CHAT],
  tts: [CONTENT_ENDPOINT_SPEECH],
  stt: [CONTENT_ENDPOINT_TRANSCRIPTIONS],
  comfy: [],
}

/** No spec directory exists for a spec-less engine. */
const BUILTIN_SPEC_SOURCE = '(none: spec-less engine)'

/** Never read: `isContainerSpec` is false for a spec-less engine's built-in spec. */
const BUILTIN_READY_PROBE: ReadyProbe = { path: '/', status: STATUS_OK }

/** The spec a spec-less engine takes when config declares `kind`. `agentic-cli` has no built-in launch (no package, CLI or floor to invent), so it is refused; every agentic engine ships a real spec. */
function builtInSpec(engine: EngineEntry, kind: EngineKind): Spec {
  if (kind === 'agentic-cli') {
    throw new ParseError(
      `engine "${engine.id}": a spec-less agentic-cli engine has no built-in launch -- ship engines/${engine.id}/spec.toml`,
      { path: originOf(engine, 'kind') },
    )
  }
  return {
    kind,
    image: undefined,
    obtain: 'pull',
    serves: KIND_SERVES[kind],
    env: [],
    command: [],
    upstream: KIND_TRAITS[kind].upstream,
    devices: [],
    group_add: [],
    security_opt: [],
    init: false,
    streaming: false,
    volumes: [],
    artifacts: [],
    ready: BUILTIN_READY_PROBE,
  }
}

export function isLocalLlama(engine: EngineEntry, kind: EngineKind): boolean {
  return kind === 'openai-http' && engine.models_dir !== undefined
}

/** Whether any of this engine's routes resolve to this box's own upstream, which `reload`'s second pass keys a container teardown on. */
export function hasLocalBinding(engineId: string, routes: readonly ResolvedRoute[]): boolean {
  return localRoutesOf(routes, engineId).length > 0
}

export interface Entry {
  engine: EngineEntry
  spec: LoadedSpec
}

/**
 * Picks the builder from the loaded spec's `kind` and the engine's config, never a hardcoded id
 * (an operator may rename the llama engine and still needs its models mount). An engine declaring
 * `kind` in config is spec-less and takes the built-in spec; the rest load `engines/<id>/spec.toml`.
 */
function loadEngineSpec(
  engine: EngineEntry,
  specOptions: SpecLoadOptions,
  presetHostPathFor: (engineId: string) => string,
): LoadedSpec {
  if (engine.kind !== undefined) {
    return { spec: builtInSpec(engine, engine.kind), source: BUILTIN_SPEC_SOURCE }
  }
  const loaded = loadSpec(engine, specOptions)
  if (!isContainerSpec(loaded.spec)) {
    return loaded
  }
  if (loaded.spec.kind === 'comfy' && engine.models_dir !== undefined) {
    return { ...loaded, spec: buildComfySpec(engine, loaded) }
  }
  if (isLocalLlama(engine, loaded.spec.kind)) {
    return { ...loaded, spec: buildLlamaSpec(engine, loaded, presetHostPathFor(engine.id)) }
  }
  return { ...loaded, spec: applyEngineArgs(engine, loaded.spec) }
}

/**
 * The config-settable container fields, applied after whichever builder
 * produced the spec so llama and comfy get them too. A key naming a field a
 * non-container engine has nowhere to put is refused rather than ignored.
 */
function withContainerOverrides(engine: EngineEntry, loaded: LoadedSpec): LoadedSpec {
  const set = (['devices', 'group_add', 'env'] as const).filter((k) => engine[k] !== undefined)
  if (!isContainerSpec(loaded.spec)) {
    const first = set[0]
    if (first !== undefined && !engine.disabled) {
      throw new ParseError(
        `engine "${engine.id}" sets "${first}", but it does not run a container`,
        { path: originOf(engine, first) },
      )
    }
    return loaded
  }
  return {
    ...loaded,
    spec: {
      ...loaded.spec,
      devices: engine.devices ?? loaded.spec.devices,
      group_add: engine.group_add ?? loaded.spec.group_add,
      env: mergeEnv(loaded.spec.env, engine.env),
    },
  }
}

/** Drops the `route_file` weights no enabled route on `engineId` names, so a start never waits on a model nobody asked for. */
function withRoutedArtifacts(
  loaded: LoadedSpec,
  engineId: string,
  routes: readonly ResolvedRoute[],
): LoadedSpec {
  if (!isContainerSpec(loaded.spec)) {
    return loaded
  }
  const named = new Set(
    routes
      .filter((r) => r.engine === engineId && r.disabled !== true && r.filename !== undefined)
      .map((r) => `${MODELS_CONTAINER_PATH}/${r.filename}`),
  )
  const artifacts = loaded.spec.artifacts.filter((a) => a.route_file !== true || named.has(a.path))
  return { ...loaded, spec: { ...loaded.spec, artifacts } }
}

/** One field's disposition against whether the route declared it. The error carries the route's config path but no file prefix: kind is unknown until the spec has loaded. */
function assertFieldDisposition(
  disposition: Disposition,
  present: boolean,
  route: ResolvedRoute,
  loc: { field: string; site: string },
): void {
  if (disposition === 'required' && !present) {
    throw new ParseError(`${loc.site} is missing required "${loc.field}"`, {
      path: originOf(route, loc.field),
    })
  }
  if (disposition === 'forbidden' && present) {
    throw new ParseError(`${loc.site} must not declare "${loc.field}"`, {
      path: originOf(route, loc.field),
    })
  }
}

/**
 * The kind-dependent half of the filename/role/args split the parse tier leaves open: whisper
 * requires `filename` and forbids `role`, llama requires both. Reached only for a route the
 * parse tier did not already forbid; a filename-less llama route stays invalid because of this.
 */
function checkLocalFileDisposition(
  engine: EngineEntry,
  kind: EngineKind,
  routes: readonly ResolvedRoute[],
): void {
  const rules = KIND_TRAITS[kind].localFile
  for (const r of localRoutesOf(routes, engine.id)) {
    if (r.model === undefined || engine.models_dir === undefined) {
      continue
    }
    const site = `route on engine "${engine.id}" model "${r.model}"`
    assertFieldDisposition(rules.filename, r.filename !== undefined, r, {
      field: 'filename',
      site,
    })
    assertFieldDisposition(rules.role, r.role !== undefined, r, { field: 'role', site })
    assertFieldDisposition(rules.translate, r.translate !== undefined, r, {
      field: 'translate',
      site,
    })
    assertFieldDisposition(rules.fim, r.fim !== undefined, r, { field: 'fim', site })
    if (rules.args === 'forbidden' && Object.keys(r.args).length > 0) {
      throw new ParseError(`${site} must not declare "args"`, { path: originOf(r, 'args') })
    }
  }
}

/**
 * Kind is not known until the spec loads. A wildcard is only legal on remote
 * openai-http: llama, media and agentic have no provider catalog to expand.
 */
function checkWildcardRouteKind(
  engine: EngineEntry,
  kind: EngineKind,
  routes: readonly ResolvedRoute[],
): void {
  for (const r of routes) {
    if (r.engine !== engine.id || r.model !== WILDCARD_MODEL) {
      continue
    }
    const site = `route on engine "${engine.id}" model "${WILDCARD_MODEL}"`
    if (kind !== 'openai-http' || engine.models_dir !== undefined) {
      throw new ParseError(
        `${site} is a wildcard and only a remote openai-http engine may carry one`,
        { path: originOf(r, 'model') },
      )
    }
  }
}

/**
 * The wire an agentic-cli engine speaks comes from its agent (`AgenticSpec.agent` -> `agentCli`),
 * so this runs only once specs have loaded. The door forwards an agent's native wire straight to
 * its upstream without translating (`resolveRedirect`), so a mismatch means every request
 * arrives in a shape the upstream cannot parse. Ambient routes are exempt; an upstream with no
 * `wire` is treated as `"openai"`.
 */
function checkAgenticWire(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
  upstreams: readonly Upstream[],
): void {
  if (spec.kind !== 'agentic-cli') {
    return
  }
  const agentWire = agentCli(spec.agent)?.wire ?? 'openai'
  for (const r of routes) {
    if (r.engine !== engine.id || r.upstream === null) {
      continue
    }
    const upstreamWire = upstreams.find((u) => u.id === r.upstream)?.wire ?? 'openai'
    if (upstreamWire !== agentWire) {
      throw new ParseError(
        `route on engine "${engine.id}" names upstream "${r.upstream}" (wire "${upstreamWire}"), but agent "${spec.agent}" speaks "${agentWire}" -- the door forwards the agent's own wire unchanged, so a mismatched pairing can never actually work`,
        { path: originOf(r, 'upstream') },
      )
    }
  }
}

/**
 * A `self`-trait engine (comfy, every media kind) has no LLM-completions wire, so it can only
 * proxy to another engined box's `local`, or an upstream that declares no `wire` (a `wire` marks
 * an LLM provider; ElevenLabs' STT upstream has none). An upstream that DOES declare a wire is a
 * foreign LLM provider no `self` kind can speak to, and is refused.
 */
function checkSelfUpstream(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
  upstreams: readonly Upstream[],
): void {
  if (spec.upstream !== 'self') {
    return
  }
  for (const r of routes) {
    if (r.engine !== engine.id || r.upstream === null || r.upstream === LOCAL_UPSTREAM) {
      continue
    }
    const found = upstreams.find((u) => u.id === r.upstream)
    if (found?.wire !== undefined) {
      throw new ParseError(
        `route on engine "${engine.id}" is "self" and cannot be pointed at upstream "${r.upstream}", which speaks "${found.wire}" -- a self engine only ever proxies to a peer's own "local", never a wire-shaped provider`,
        { path: originOf(r, 'upstream') },
      )
    }
  }
}

/** Whether a route declares any of its own capability fields, model-bearing or not. */
function routeHasCapability(r: ResolvedRoute): boolean {
  return (
    r.input !== undefined ||
    r.output !== undefined ||
    r.context_in !== undefined ||
    r.context_out !== undefined ||
    r.reasoning !== undefined
  )
}

/**
 * A route may declare capability fields on an engine whose spec serves no endpoint to ask it
 * through; `GET /openai/v1/models` would drop it (`modelsMenu`'s `servedEngines`), turning a
 * config mistake into a silently missing address. Checked here because `serves` comes from the
 * spec, which loads after `loadConfig()`.
 */
function checkCapabilityServed(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
): void {
  if (spec.serves.length > 0) {
    return
  }
  for (const r of routes) {
    if (r.engine !== engine.id || !routeHasCapability(r)) {
      continue
    }
    throw new ParseError(
      `route on engine "${engine.id}" model "${r.model ?? ''}" declares a capability, but engine "${engine.id}" (kind "${spec.kind}") serves no endpoint to ask it through`,
      { path: originOf(r, 'model') },
    )
  }
}

/**
 * A route `filename` is only read by an engine whose spec says how: a stt
 * `-m <path>` argument or a `route_file_env`. Anything else would carry a
 * weights file nothing loads, so it is refused here, where `command` is known.
 */
function checkRouteFileTaken(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
): void {
  if (
    !isContainerSpec(spec) ||
    (spec.kind !== 'stt' && spec.kind !== 'tts') ||
    spec.route_file_env !== undefined ||
    spec.command.includes('-m')
  ) {
    return
  }
  for (const r of routes) {
    if (r.engine === engine.id && r.filename !== undefined) {
      throw new ParseError(`engine "${engine.id}" does not take a weights file from its routes`, {
        path: originOf(r, 'filename'),
      })
    }
  }
}

function checkLanguagesKind(engine: EngineEntry, kind: EngineKind): void {
  if (engine.languages !== undefined && kind !== 'tts') {
    throw new ParseError(`engine "${engine.id}" sets "languages", but it is a ${kind} engine`, {
      path: originOf(engine, 'languages'),
    })
  }
}

export function buildEntries(
  config: Config,
  specOptions: SpecLoadOptions,
  presetHostPathFor: (engineId: string) => string,
): Entry[] {
  return config.engines.map((engine) => {
    const spec = withRoutedArtifacts(
      withContainerOverrides(engine, loadEngineSpec(engine, specOptions, presetHostPathFor)),
      engine.id,
      config.routes,
    )
    // `disable = true` must reach the checks that would refuse the boot: a disabled engine cannot be why the daemon will not start.
    if (!engine.disabled) {
      checkLanguagesKind(engine, spec.spec.kind)
      checkLocalFileDisposition(engine, spec.spec.kind, config.routes)
      checkRouteFileTaken(engine, spec.spec, config.routes)
      checkWildcardRouteKind(engine, spec.spec.kind, config.routes)
      checkAgenticWire(engine, spec.spec, config.routes, config.upstreams)
      checkSelfUpstream(engine, spec.spec, config.routes, config.upstreams)
      checkCapabilityServed(engine, spec.spec, config.routes)
    }
    return { engine, spec }
  })
}

/**
 * What `id`'s routes can be asked for: one entry per non-disabled route naming a model or
 * declaring a capability field, with a route's own field beating its `[[model]]` row. Several
 * routes report several entries (see `EngineCapability`). `undefined` rather than `[]` when empty.
 */
function engineCapabilities(
  engineId: string,
  routes: readonly ResolvedRoute[],
  engineServes: readonly string[],
): EngineCapability[] | undefined {
  const capabilities = routes
    .filter((r) => r.engine === engineId && r.disabled !== true && r.model !== WILDCARD_MODEL)
    .filter((r) => r.model !== undefined || routeHasCapability(r))
    .map(
      (r): EngineCapability => ({
        model: r.model,
        serves: routeServes(r, engineServes),
        role: r.role,
        vision: r.vision,
        input: r.input,
        output: r.output,
        context_in: r.context_in,
        context_out: r.context_out,
        reasoning: r.reasoning,
      }),
    )
  return capabilities.length > 0 ? capabilities : undefined
}

/**
 * How many requests run at once, from what actually limits it: comfy's submission gate
 * (`comfyProxy.ts`); engined's TTS apps' process-wide lock (a spec-less tts engine's limit is
 * unknown); a local llama engine's most generous route `parallel` (`slotsFor`).
 * `undefined` is "not known", never "unlimited".
 */
function maxConcurrent(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
): number | undefined {
  if (spec.kind === 'comfy' || (spec.kind === 'tts' && isContainerSpec(spec))) {
    return 1
  }
  if (!isLocalLlama(engine, spec.kind)) {
    return undefined
  }
  const slots = localRoutesOf(routes, engine.id)
    .filter((r) => r.disabled !== true && r.role !== undefined)
    .map((r) => slotsFor(engine, r))
  return slots.length === 0 ? undefined : Math.max(...slots)
}

/** The identity an engine reports whatever produced its runtime state: everything an `EngineStatus` carries that a probe cannot change. */
export function baseStatus(engine: EngineEntry, spec: Spec, routes: readonly ResolvedRoute[]) {
  const concurrent = maxConcurrent(engine, spec, routes)
  return {
    ...(concurrent === undefined ? {} : { max_concurrent: concurrent }),
    ...(engine.languages === undefined ? {} : { languages: engine.languages }),
    id: engine.id,
    kind: spec.kind,
    serves: spec.serves,
    streaming: spec.streaming,
    capabilities: engineCapabilities(engine.id, routes, spec.serves),
    ...(isContainerSpec(spec) && missing(spec.artifacts, spec.volumes).length > 0
      ? { missing: true as const }
      : {}),
  }
}

/** The reported shape of an engine, whichever way its runtime state was obtained. */
export function statusFrom({
  engine,
  spec,
  runtime,
  routes,
  superseded,
}: {
  engine: EngineEntry
  spec: Spec
  runtime: RuntimeStatus
  routes: readonly ResolvedRoute[]
  superseded?: string
}): EngineStatus {
  return {
    ...baseStatus(engine, spec, routes),
    state: runtime.state,
    fix: runtime.fix,
    superseded,
    last_error: runtime.last_error,
    active_leases: runtime.active_leases,
    ...(runtime.held_until === undefined ? {} : { held_until: runtime.held_until }),
    ...(runtime.idle_until === undefined ? {} : { idle_until: runtime.idle_until }),
  }
}

/**
 * Everything a container start bakes in, as one comparable string: the resolved spec, the
 * lifecycle timings, and this engine's routes (whose args render the presets INI llama-server
 * reads once at startup). Both sides are built here, so key order matches.
 */
export function engineShape(
  engine: EngineEntry,
  spec: Spec,
  routes: readonly ResolvedRoute[],
): string {
  return JSON.stringify({
    spec,
    idle: engine.idle_stop_seconds,
    ready: engine.ready_timeout_s,
    routes: routes.filter((r) => r.engine === engine.id),
  })
}

/** Reported, not inspected: `unavailable` is the honest state, and `disabled` separates it from one the operator must fix. `fix` names the edit that undoes it. */
export function disabledStatus(entry: Entry, routes: readonly ResolvedRoute[]): EngineStatus {
  const { engine, spec } = entry
  return {
    ...baseStatus(engine, spec.spec, routes),
    state: 'unavailable',
    disabled: true,
    fix: `set "disable = false" on engine "${engine.id}" in config.toml`,
  }
}
