/**
 * Resolving a declared route to the engine, upstream and model it actually
 * names, and refusing at parse time the ones the engine's own spec cannot
 * serve: a local file where the kind forbids one, a resident model outside the
 * models directory, or a mix of modelled and model-less routes on one engine.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { argKeysAsFlags, assertNoForbiddenFlags } from './agenticArgs.ts'
import { mergeCapabilities, roleCapabilities } from './capabilities.ts'
import { ROLES, ROUTE_KEYS, VISION_KINDS, WILDCARD_FORBIDDEN_KEYS } from './configKeys.ts'
import {
  asArgs,
  expandConfigPath,
  optional,
  optionalPositive,
  optionalStringArray,
  parseCapabilities,
  parseDisable,
  requireString,
  requireTable,
} from './configParse.ts'
import { ParseError } from './errors/parse.ts'
import { isRecord } from './records.ts'
import { LOCAL_UPSTREAM, localFileForbiddenReason, WILDCARD_MODEL } from './routeAddress.ts'
import type {
  EngineEntry,
  ModelCapabilities,
  ModelEntry,
  ResolvedRoute,
  Role,
  Upstream,
  UpstreamTrait,
  VisionKind,
} from './types.ts'
import { KIND_TRAITS } from './types.ts'

/** A route's shape before its `upstream` is defaulted -- that needs every other route on the same engine, which is not known until all of them have been parsed once. */
export interface RawRoute {
  engine: string
  model?: string
  wire_model?: string
  display_name?: string
  declaredUpstream?: string
  filename?: string
  role?: Role
  vision?: VisionKind
  translate?: boolean
  fim?: boolean
  keep_resident?: boolean
  streaming?: boolean
  log?: 'summary'
  slot_long_threshold?: number
  vision_bridge?: string
  split_messages?: boolean
  args: Record<string, unknown>
  strip_params?: string[]
  set_params?: Record<string, unknown>
  disabledOwn: boolean
  capabilities: ModelCapabilities
  site: string
}

const LINE_BREAK_RE = /[\r\n]/
const INI_SECTION_BREAKER_RE = /[[\]=\r\n]|^[;#]/

/** Wire fields forced onto a hop body. Scalars only: a nested table would JSON as an object the operator did not type as one JSON value. */
function asSetParams(v: unknown, site: string, file: string): Record<string, unknown> | undefined {
  if (v === undefined) {
    return undefined
  }
  if (!isRecord(v)) {
    throw new ParseError(`${site} "set_params" must be a table`, { file, key: 'set_params' })
  }
  for (const [key, value] of Object.entries(v)) {
    const kind = typeof value
    if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') {
      throw new ParseError(
        `${site} "set_params" key "${key}" must be a string, number or boolean`,
        { file, key: 'set_params' },
      )
    }
  }
  return v
}

function parseRouteFilters(
  raw: Record<string, unknown>,
  site: string,
  file: string,
): { strip_params?: string[]; set_params?: Record<string, unknown> } {
  const stripParams = optionalStringArray(raw.strip_params, `${site} "strip_params"`, file)
  const setParams = asSetParams(raw.set_params, site, file)
  if (stripParams !== undefined && setParams !== undefined) {
    const overlap = stripParams.find((key) => Object.hasOwn(setParams, key))
    if (overlap !== undefined) {
      throw new ParseError(`${site} "strip_params" and "set_params" both name "${overlap}"`, {
        file,
        key: 'strip_params',
      })
    }
  }
  return { strip_params: stripParams, set_params: setParams }
}

function parseLog(value: unknown, site: string, file: string): 'summary' | undefined {
  const logStr = optional(value, 'string', `${site} "log"`, file)
  if (logStr === undefined) {
    return undefined
  }
  if (logStr !== 'summary') {
    throw new ParseError(`${site} has invalid "log" "${logStr}"`, { file, key: 'log' })
  }
  return 'summary'
}

export function parseRouteRaw(
  value: unknown,
  index: number,
  file: string,
  engines: Map<string, EngineEntry>,
): RawRoute {
  const posSite = `route[${index}]`
  const raw = requireTable(value, posSite, ROUTE_KEYS, file)
  const engineId = requireString(raw.engine, `${posSite} "engine"`, file)
  const modelStr = optional(raw.model, 'string', `${posSite} "model"`, file)
  const site = `route[${index}] on engine "${engineId}"${modelStr === undefined ? '' : ` model "${modelStr}"`}`
  if (!engines.has(engineId)) {
    throw new ParseError(`${site} names unknown engine "${engineId}"`, {
      file,
      key: 'engine',
    })
  }
  if (modelStr?.includes('/')) {
    throw new ParseError(
      `${site} has a "model" containing "/", which an address segment cannot express; give it a slash-free "model" and put the id its upstream actually knows in "wire_model"`,
      { file, key: 'model' },
    )
  }
  if (modelStr === WILDCARD_MODEL) {
    // A catalog expansion is not one model: local-file keys, a wire alias,
    // and per-route args would describe a SKU the operator has not named.
    for (const key of WILDCARD_FORBIDDEN_KEYS) {
      if (raw[key] !== undefined) {
        throw new ParseError(`${site} is a wildcard route and must not declare "${key}"`, {
          file,
          key,
        })
      }
    }
  }
  const wireModel = optional(raw.wire_model, 'string', `${site} "wire_model"`, file)
  const displayName =
    raw.display_name === undefined
      ? undefined
      : requireString(raw.display_name, `${site} "display_name"`, file)
  const rawFilename = optional(raw.filename, 'string', `${site} "filename"`, file)
  // Escape from models_dir is `validateFilenameUnderModelsDir`'s; a line break
  // is the one thing that check cannot see, and it would inject a preset line.
  if (rawFilename !== undefined && LINE_BREAK_RE.test(rawFilename)) {
    throw new ParseError(`${site} has a "filename" containing a line break`, {
      file,
      key: 'filename',
    })
  }
  const roleStr = optional(raw.role, 'string', `${site} "role"`, file)
  if (roleStr !== undefined && !ROLES.includes(roleStr as Role)) {
    throw new ParseError(`${site} has invalid "role" "${roleStr}"`, { file, key: 'role' })
  }
  const visionStr = optional(raw.vision, 'string', `${site} "vision"`, file)
  if (visionStr !== undefined && !VISION_KINDS.includes(visionStr as VisionKind)) {
    throw new ParseError(`${site} has invalid "vision" "${visionStr}"`, { file, key: 'vision' })
  }
  // Fatal rather than ignored: a `vision` on a chat route is someone believing
  // it does something, and a silently dropped key never corrects them.
  if (visionStr !== undefined && roleStr !== 'vision') {
    throw new ParseError(`${site} has "vision" but is not role = "vision"`, { file, key: 'vision' })
  }
  // Required rather than defaulted, because the default was the wrong answer
  // for half the vision routes on this box. A reader model left undeclared is
  // sent the describe check and fails it while working correctly, and nothing
  // about that failure says the config is what is wrong. Refusing at parse is
  // the only place that can say so.
  if (roleStr === 'vision' && visionStr === undefined) {
    throw new ParseError(
      `${site} is role = "vision" and must declare "vision" ("describe" for a model that reads a scene back, "read" for one that recognises the characters in an image)`,
      { file, key: 'vision' },
    )
  }
  const visionBridge = optional(raw.vision_bridge, 'string', `${site} "vision_bridge"`, file)
  // Fatal rather than ignored, same reasoning as the `vision`-on-a-non-vision-
  // route check above: a vision route already has its own image input, and a
  // chat-route-only field silently doing nothing on any other role never
  // corrects the config that set it.
  if (visionBridge !== undefined && roleStr !== 'chat') {
    throw new ParseError(`${site} has "vision_bridge" but is not role = "chat"`, {
      file,
      key: 'vision_bridge',
    })
  }
  const args = asArgs(raw.args, site, file)
  assertNoForbiddenFlags(argKeysAsFlags(args), file)
  const { strip_params, set_params } = parseRouteFilters(raw, site, file)
  const slotLongThreshold = optionalPositive(
    raw.slot_long_threshold,
    `${site} "slot_long_threshold"`,
    file,
  )
  return {
    engine: engineId,
    model: modelStr,
    wire_model: wireModel,
    display_name: displayName,
    declaredUpstream: optional(raw.upstream, 'string', `${site} "upstream"`, file),
    filename: rawFilename === undefined ? undefined : expandConfigPath(rawFilename),
    role: roleStr as Role | undefined,
    vision: visionStr as VisionKind | undefined,
    translate: optional(raw.translate, 'boolean', `${site} "translate"`, file),
    fim: optional(raw.fim, 'boolean', `${site} "fim"`, file),
    keep_resident: optional(raw.keep_resident, 'boolean', `${site} "keep_resident"`, file),
    streaming: optional(raw.streaming, 'boolean', `${site} "streaming"`, file),
    log: parseLog(raw.log, site, file),
    slot_long_threshold: slotLongThreshold,
    vision_bridge: visionBridge,
    split_messages: optional(raw.split_messages, 'boolean', `${site} "split_messages"`, file),
    args,
    strip_params,
    set_params,
    disabledOwn: parseDisable(raw, site, file) === true,
    capabilities: parseCapabilities(raw, site, file),
    site,
  }
}

/** What a route's own validation needs to know about the engine it names, read from the one place that carries it. */
export interface SpecFacts {
  trait: UpstreamTrait
  /** A spec-full engine's kind, which config does not restate. `undefined` only when the config's own `kind` already answered. */
  kind?: string
  /** Set on an agentic spec. Host checks use it to skip an agent whose engines are all disabled. */
  agent?: string
}

/**
 * A spec-less engine's trait comes from the built-in table keyed by `kind`;
 * a spec-full one declares its own in `engines/<id>/spec.toml`, read directly
 * here rather than through the full `loadSpec` pipeline -- that pipeline also
 * substitutes placeholders and validates the read-only floor, none of which
 * this one flat key needs, and engine parsing must finish before spec loading
 * (`engines.ts`'s `buildEntries`) ever starts.
 */
export function specFactsFor(engine: EngineEntry, enginesRoot: string): SpecFacts {
  if (engine.kind !== undefined) {
    return { trait: KIND_TRAITS[engine.kind].upstream, kind: engine.kind }
  }
  const specDir = engine.spec_dir ?? join(enginesRoot, engine.id)
  const specFile = join(specDir, 'spec.toml')
  let raw: unknown
  try {
    raw = Bun.TOML.parse(readFileSync(specFile, 'utf8'))
  } catch (cause) {
    throw new ParseError(
      `${specFile}: engine "${engine.id}": cannot read its spec to resolve an upstream trait`,
      { cause },
    )
  }
  const trait = isRecord(raw) ? raw.upstream : undefined
  if (trait !== 'self' && trait !== 'optional' && trait !== 'required') {
    throw new ParseError(
      `engine "${engine.id}": spec is missing required "upstream" ("self"|"optional"|"required")`,
      specFile,
    )
  }
  return {
    trait,
    kind: isRecord(raw) && typeof raw.kind === 'string' ? raw.kind : undefined,
    agent: isRecord(raw) && typeof raw.agent === 'string' ? raw.agent : undefined,
  }
}

/** Every upstream some OTHER route on this engine already names explicitly -- the basis a `required`-trait engine's own default is drawn from. */
function distinctDeclaredUpstreams(engineId: string, raws: readonly RawRoute[]): Set<string> {
  return new Set(
    raws
      .filter((r) => r.engine === engineId && r.declaredUpstream !== undefined)
      .map((r) => r.declaredUpstream as string),
  )
}

/**
 * By the engine's trait: `self` -> `"local"`, `optional` -> `null` (ambient),
 * `required` -> the one upstream every other route on this engine already
 * agrees on -- a `ParseError` naming what was found if there is zero or more
 * than one candidate, since there is no single answer to default to.
 */
function defaultUpstreamFor({
  engineId,
  trait,
  site,
  allRaws,
  file,
}: {
  engineId: string
  trait: UpstreamTrait
  site: string
  allRaws: readonly RawRoute[]
  file: string
}): string | null {
  if (trait === 'optional') {
    return null
  }
  if (trait === 'self') {
    return LOCAL_UPSTREAM
  }
  const distinct = distinctDeclaredUpstreams(engineId, allRaws)
  if (distinct.size !== 1) {
    const names = [...distinct].join(', ') || 'none'
    throw new ParseError(
      `${site} names no "upstream" and engine "${engineId}" is "required" to have exactly one across its routes; found: ${names}`,
      { file, key: 'upstream' },
    )
  }
  return [...distinct][0] as string
}

/**
 * The parse-tier half of the filename/role/args split: everything decidable
 * without `kind`, which is not known until specs load in `engines.ts`'s
 * `buildEntries`. That is where the kind-dependent half of this same
 * question -- whisper requires `filename` and forbids `role`, llama requires
 * both -- is checked instead.
 */
export function resolveRoute({
  raw,
  allRaws,
  engines,
  upstreams,
  models,
  traitFor,
  file,
}: {
  raw: RawRoute
  allRaws: readonly RawRoute[]
  engines: Map<string, EngineEntry>
  upstreams: Map<string, Upstream>
  models: Map<string, ModelEntry>
  traitFor: (engine: EngineEntry) => SpecFacts
  file: string
}): ResolvedRoute {
  const engine = engines.get(raw.engine) as EngineEntry
  const upstreamId =
    raw.declaredUpstream === undefined
      ? defaultUpstreamFor({
          engineId: raw.engine,
          trait: traitFor(engine).trait,
          site: raw.site,
          allRaws,
          file,
        })
      : raw.declaredUpstream
  if (upstreamId !== null && !upstreams.has(upstreamId)) {
    throw new ParseError(`${raw.site} names unknown upstream "${upstreamId}"`, {
      file,
      key: 'upstream',
    })
  }
  const upstream = upstreamId === null ? undefined : upstreams.get(upstreamId)

  const reason = localFileForbiddenReason(raw.model, upstreamId, engine)
  if (reason !== undefined) {
    if (raw.filename !== undefined) {
      throw new ParseError(`${raw.site} must not declare "filename": ${reason}`, {
        file,
        key: 'filename',
      })
    }
    if (raw.role !== undefined) {
      throw new ParseError(`${raw.site} must not declare "role": ${reason}`, { file, key: 'role' })
    }
    // A comfy route is the exception, and only for args: it is modelless, so
    // there is no GGUF for these to describe, but `POST /openai/v1/images/
    // generations` reads them as the checkpoint names its shipped graph loads.
    // `filename` and `role` above stay forbidden -- those really are about a
    // local weights file, and comfy has none.
    if (Object.keys(raw.args).length > 0 && traitFor(engine).kind !== 'comfy') {
      throw new ParseError(`${raw.site} declares "args" that nothing reads: ${reason}`, {
        file,
        key: 'args',
      })
    }
  }

  // A local llama route's model is a `[section]` header in its preset INI,
  // so these would split or comment out the section rather than name it.
  // `reason === undefined` already means a local route on a models_dir
  // engine; the kind is what separates llama from whisper, and is read last
  // because a spec-full engine's kind costs a spec read.
  if (
    reason === undefined &&
    INI_SECTION_BREAKER_RE.test(raw.model as string) &&
    traitFor(engine).kind === 'openai-http'
  ) {
    throw new ParseError(
      `${raw.site} has a "model" containing "[", "]", "=", a line break, or a leading ";" or "#", which the llama preset INI cannot carry as a section name`,
      { file, key: 'model' },
    )
  }

  const baseCaps = raw.model === undefined ? {} : (models.get(raw.model) ?? {})
  const disabled =
    raw.disabledOwn || engine.disabled === true || upstream?.disabled === true ? true : undefined

  return {
    engine: raw.engine,
    model: raw.model,
    wire_model: raw.wire_model,
    display_name: raw.display_name,
    upstream: upstreamId,
    filename: raw.filename,
    role: raw.role,
    vision: raw.vision,
    translate: raw.translate,
    fim: raw.fim,
    keep_resident: raw.keep_resident,
    streaming: raw.streaming,
    log: raw.log,
    slot_long_threshold: raw.slot_long_threshold,
    vision_bridge: raw.vision_bridge,
    split_messages: raw.split_messages,
    args: raw.args,
    strip_params: raw.strip_params,
    set_params: raw.set_params,
    disabled,
    ...mergeCapabilities(baseCaps, roleCapabilities(raw.role), raw.capabilities),
  }
}
