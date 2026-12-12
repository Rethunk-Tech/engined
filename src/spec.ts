/**
 * Loads, validates and resolves an engine spec: the shipped `engines/<id>/spec.toml`,
 * or a `spec_dir` override that replaces it wholesale. See `agenticArgs.ts` for the
 * shapes and the agentic floor this module enforces on every launch.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { argvFromArgs, assertNoForbiddenFlags } from './agenticArgs.ts'
import { AGENT_IDS, agentCli } from './agents.ts'
import { asArray, assertKnownKeys, optional, requireString } from './configParse.ts'
import { ParseError } from './errors/parse.ts'
import { stateDir } from './paths.ts'
import { isRecord } from './records.ts'
import {
  type AgenticSpec,
  type ContainerSpec,
  isContainerSpec,
  type LoadedSpec,
  PRESET_CONTAINER_PATH,
  type Spec,
} from './specTypes.ts'
import {
  type Artifact,
  type EngineEntry,
  type EngineKind,
  KIND_TRAITS,
  type ReadyProbe,
  type UpstreamTrait,
  type Volume,
} from './types.ts'

export interface SpecLoadOptions {
  /** Root of the shipped `engines/` directory. */
  enginesRoot: string
  /** Absolute `bunx` path the install script resolved and recorded. */
  bunx: string
}

/** Keys that belong to the container dialect only; fatal on an agentic-cli spec. */
const CONTAINER_ONLY_KEYS = [
  'image',
  'obtain',
  'devices',
  'group_add',
  'security_opt',
  'init',
  'entrypoint',
  'volume',
  'tmpfs',
  'artifact',
  'ready',
] as const

/** A spec declares no port: the container side is the image's EXPOSE, the host side is docker's. */
const PORT_KEYS = new Set(['port', 'ports', 'expose'])

/** Keys both dialects read. `description` and `homepage` are for people: the config UI shows them. */
const COMMON_KEYS = [
  'kind',
  'upstream',
  'serves',
  'env',
  'streaming',
  'description',
  'homepage',
] as const

const AGENTIC_KEYS: ReadonlySet<string> = new Set([...COMMON_KEYS, 'agent'])
const CONTAINER_KEYS: ReadonlySet<string> = new Set([
  ...COMMON_KEYS,
  ...CONTAINER_ONLY_KEYS,
  'command',
  'images_workflow',
  'images_edit_workflow',
  'route_file_env',
])
const READY_KEYS: ReadonlySet<string> = new Set(['path', 'status', 'method', 'accept'])
const ACCEPT_KEYS: ReadonlySet<string> = new Set(['min', 'max'])
const VOLUME_KEYS: ReadonlySet<string> = new Set(['name', 'path', 'read_only', 'optional'])
const ARTIFACT_KEYS: ReadonlySet<string> = new Set(['path', 'obtain', 'route_file'])

export function loadSpec(engine: EngineEntry, opts: SpecLoadOptions): LoadedSpec {
  const overridden = engine.spec_dir !== undefined
  const specDir = overridden ? (engine.spec_dir as string) : join(opts.enginesRoot, engine.id)
  const file = join(specDir, 'spec.toml')

  if (!existsSync(file)) {
    throw new ParseError(`no spec directory for engine "${engine.id}"`, file)
  }
  if (engine.agent_version === 'latest' || engine.agent_version === '@latest') {
    throw new ParseError('agent_version must not be "latest" or "@latest"', file)
  }

  const raw = Bun.TOML.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  assertNoPortKey(raw, file)
  assertAbout(raw, file)

  const kind = requireString(raw.kind, '"kind"', file)
  let spec: Spec =
    kind === 'agentic-cli' ? parseAgentic(raw, file) : parseContainer(raw, file, kind)

  const subs = buildSubs(engine, opts, specDir)
  if (spec.kind !== 'agentic-cli') {
    spec = dropUnresolvable(spec, subs)
  }
  spec = substituteDeep(spec, subs, file)

  if (isContainerSpec(spec)) {
    assertNoForbiddenFlags(spec.command, file)
    if (spec.entrypoint) {
      assertNoForbiddenFlags(spec.entrypoint, file)
    }
  }

  return { spec, source: specDir }
}

const PLACEHOLDER_RE = /\{([a-z_]+)\}/g

function buildSubs(
  engine: EngineEntry,
  opts: SpecLoadOptions,
  specDir: string,
): Record<string, string> {
  // `state_dir` needs no config key: it is the daemon's own writable
  // directory, the same one every engine's state already lives under, so a
  // spec that mounts a door-owned directory names it rather than being
  // configured with a host path an operator could point anywhere.
  const subs: Record<string, string> = {
    spec_dir: specDir,
    bunx: opts.bunx,
    state_dir: stateDir(),
    preset_ini: PRESET_CONTAINER_PATH,
  }
  if (engine.models_dir !== undefined) {
    subs.models_dir = engine.models_dir
  }
  if (engine.agent_version !== undefined) {
    subs.agent_version = engine.agent_version
  }
  if (engine.models_max !== undefined) {
    subs.models_max = String(engine.models_max)
  }
  return subs
}

function hasUnresolved(s: string, subs: Record<string, string>): boolean {
  return [...s.matchAll(PLACEHOLDER_RE)].some((m) => subs[m[1] as string] === undefined)
}

/**
 * An optional volume, and a `route_file` artifact, that name a placeholder
 * this engine cannot supply are dropped rather than fatal: with no
 * `models_dir` there is no model store to mount and no route may name a file
 * in it (the parse tier refuses `filename` there), so neither could be used.
 */
function dropUnresolvable(spec: ContainerSpec, subs: Record<string, string>): ContainerSpec {
  return {
    ...spec,
    volumes: spec.volumes.filter((v) => !(v.optional === true && hasUnresolved(v.name, subs))),
    artifacts: spec.artifacts.filter(
      (a) =>
        !(a.route_file === true && (hasUnresolved(a.path, subs) || hasUnresolved(a.obtain, subs))),
    ),
  }
}

const SHELL_SAFE_RE = /^[\w@%+=:,./-]+$/

/** POSIX single-quoting, skipped for values that need none so a plain path reads as itself. */
export function shellQuote(v: string): string {
  return SHELL_SAFE_RE.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`
}

function substitute(
  s: string,
  subs: Record<string, string>,
  file: string,
  quote: (v: string) => string = (v) => v,
): string {
  return s.replace(PLACEHOLDER_RE, (whole, key: string) => {
    const v = subs[key]
    if (v === undefined) {
      throw new ParseError(`unresolved placeholder ${whole}`, file)
    }
    return quote(v)
  })
}

/**
 * Substitutes every string value anywhere in a parsed spec, so no field can
 * carry an unresolved placeholder past parse. Mirrors `assertNoPortKey`'s
 * traversal deliberately: a hand-list of which fields to substitute leaves
 * whatever it forgets (image, obtain, serves, env, devices, artifact.path,
 * ...) silently unscanned.
 */
function substituteDeep<T>(
  value: T,
  subs: Record<string, string>,
  file: string,
  quote?: (v: string) => string,
): T {
  if (typeof value === 'string') {
    return substitute(value, subs, file, quote) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteDeep(item, subs, file, quote)) as unknown as T
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      // `obtain` runs under `sh -c`, so a substituted path stays one word there.
      out[k] = substituteDeep(v, subs, file, k === 'obtain' ? shellQuote : quote)
    }
    return out as T
  }
  return value
}

function assertAbout(raw: Record<string, unknown>, file: string): void {
  optional(raw.description, 'string', '"description"', file)
  const homepage = optional(raw.homepage, 'string', '"homepage"', file)
  if (homepage !== undefined && !homepage.startsWith('https://')) {
    throw new ParseError('"homepage" must be an https:// URL', file)
  }
}

function assertNoPortKey(obj: unknown, file: string): void {
  if (Array.isArray(obj)) {
    for (const item of obj) {
      assertNoPortKey(item, file)
    }
    return
  }
  if (isRecord(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (PORT_KEYS.has(k)) {
        throw new ParseError(
          `"${k}" is not a spec field: the container side is the image's EXPOSE, the host side is docker's`,
          file,
        )
      }
      assertNoPortKey(v, file)
    }
  }
}

function requireStringArray(v: unknown, field: string, file: string): string[] {
  if (!(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
    throw new ParseError(`"${field}" must be an array of strings`, file)
  }
  return v as string[]
}

/**
 * Every spec must declare its own trait: a spec-full engine has no other
 * source of truth for how it gets an upstream when a route names none.
 */
function requireUpstreamTrait(raw: Record<string, unknown>, file: string): UpstreamTrait {
  const { upstream } = raw
  if (upstream !== 'self' && upstream !== 'optional' && upstream !== 'required') {
    throw new ParseError('spec needs "upstream", one of: "self", "optional", "required"', file)
  }
  return upstream
}

function parseAgentic(raw: Record<string, unknown>, file: string): AgenticSpec {
  for (const key of CONTAINER_ONLY_KEYS) {
    if (key in raw) {
      throw new ParseError(`"${key}" is a container-only key, invalid on an agentic-cli spec`, file)
    }
  }
  assertKnownKeys(raw, 'spec', AGENTIC_KEYS, file)
  const agentId = requireString(raw.agent, '"agent"', file)
  const agent = agentCli(agentId)
  if (agent === undefined) {
    throw new ParseError(
      `unknown agent "${agentId}"; engined launches one of: ${AGENT_IDS.join(', ')}`,
      file,
    )
  }
  return {
    kind: 'agentic-cli',
    agent: agent.id,
    serves: requireStringArray(raw.serves, 'serves', file),
    env: raw.env === undefined ? [] : requireStringArray(raw.env, 'env', file),
    upstream: requireUpstreamTrait(raw, file),
    streaming: raw.streaming === true,
  }
}

function parseContainer(raw: Record<string, unknown>, file: string, kind: string): ContainerSpec {
  if (!(Object.hasOwn(KIND_TRAITS, kind) && KIND_TRAITS[kind as EngineKind].container)) {
    throw new ParseError(`unknown engine kind "${kind}"`, file)
  }
  assertKnownKeys(raw, 'spec', CONTAINER_KEYS, file)
  const image = requireString(raw.image, '"image"', file)
  if (raw.obtain !== 'pull' && raw.obtain !== 'build') {
    throw new ParseError('"obtain" must be "pull" or "build"', file)
  }
  return {
    kind: kind as ContainerSpec['kind'],
    image,
    obtain: raw.obtain,
    serves: requireStringArray(raw.serves, 'serves', file),
    env: raw.env === undefined ? [] : requireStringArray(raw.env, 'env', file),
    command: requireStringArray(raw.command, 'command', file),
    upstream: requireUpstreamTrait(raw, file),
    devices: raw.devices === undefined ? [] : requireStringArray(raw.devices, 'devices', file),
    group_add:
      raw.group_add === undefined ? [] : requireStringArray(raw.group_add, 'group_add', file),
    init: raw.init === true,
    streaming: raw.streaming === true,
    security_opt:
      raw.security_opt === undefined
        ? []
        : requireStringArray(raw.security_opt, 'security_opt', file),
    entrypoint:
      raw.entrypoint === undefined
        ? undefined
        : requireStringArray(raw.entrypoint, 'entrypoint', file),
    images_workflow:
      raw.images_workflow === undefined
        ? undefined
        : requireString(raw.images_workflow, '"images_workflow"', file),
    images_edit_workflow:
      raw.images_edit_workflow === undefined
        ? undefined
        : requireString(raw.images_edit_workflow, '"images_edit_workflow"', file),
    route_file_env: optional(raw.route_file_env, 'string', '"route_file_env"', file),
    volumes: parseVolumes(raw.volume, file),
    tmpfs: raw.tmpfs === undefined ? undefined : requireStringArray(raw.tmpfs, 'tmpfs', file),
    artifacts: parseArtifacts(raw.artifact, file),
    ready: parseReady(raw.ready, file),
  }
}

function parseReady(raw: unknown, file: string): ReadyProbe {
  if (!isRecord(raw)) {
    throw new ParseError(
      'container spec has no readiness probe: a TCP connect is not readiness',
      file,
    )
  }
  assertKnownKeys(raw, '[ready]', READY_KEYS, file)
  const path = requireString(raw.path, '[ready] "path"', file)
  if (typeof raw.status !== 'number') {
    throw new ParseError('[ready] "status" must be a number', file)
  }
  const probe: ReadyProbe = { path, status: raw.status }
  if (raw.method !== undefined) {
    if (raw.method !== 'GET' && raw.method !== 'POST') {
      throw new ParseError('[ready] "method" must be "GET" or "POST"', file)
    }
    probe.method = raw.method
  }
  if (raw.accept !== undefined) {
    if (
      !isRecord(raw.accept) ||
      typeof raw.accept.min !== 'number' ||
      typeof raw.accept.max !== 'number'
    ) {
      throw new ParseError('[ready.accept] needs numeric "min" and "max"', file)
    }
    assertKnownKeys(raw.accept, '[ready.accept]', ACCEPT_KEYS, file)
    probe.accept = { min: raw.accept.min, max: raw.accept.max }
  }
  return probe
}

function parseVolumes(raw: unknown, file: string): Volume[] {
  return asArray(raw, 'volume', file).map((v) => {
    if (!isRecord(v)) {
      throw new ParseError('malformed [[volume]] entry', file)
    }
    assertKnownKeys(v, '[[volume]]', VOLUME_KEYS, file)
    return {
      name: requireString(v.name, '[[volume]] "name"', file),
      path: requireString(v.path, '[[volume]] "path"', file),
      read_only: optional(v.read_only, 'boolean', '[[volume]] "read_only"', file),
      optional: optional(v.optional, 'boolean', '[[volume]] "optional"', file),
    }
  })
}

function parseArtifacts(raw: unknown, file: string): Artifact[] {
  return asArray(raw, 'artifact', file).map((a) => {
    if (!isRecord(a)) {
      throw new ParseError('malformed [[artifact]] entry', file)
    }
    assertKnownKeys(a, '[[artifact]]', ARTIFACT_KEYS, file)
    return {
      path: requireString(a.path, '[[artifact]] "path"', file),
      obtain: requireString(a.obtain, '[[artifact]] "obtain"', file),
      ...(optional(a.route_file, 'boolean', '[[artifact]] "route_file"', file) === true
        ? { route_file: true as const }
        : {}),
    }
  })
}

/**
 * Every container kind's own [engine.args]. llama does not come through
 * here at all -- its builder routes them into the preset INI instead, because
 * a CLI flag would override the preset for every model. `buildRunArgs` renders as
 * `image, ...entrypoint, ...command`, so an empty `command` means "run the
 * image's own baked-in CMD unmodified" (chatterbox/kokoro's real shape: it
 * is already correct, nothing to extend) and appending flags to it does not
 * extend that CMD, it REPLACES "use the image's own" with "run these flags
 * as the command" -- silently corrupting the launch, not merely leaving the
 * args unused. That is rejected here instead: an operator who sets
 * `[engine.args]` gets its effect or an error, the same contract
 * config.ts's own closed key sets hold one layer up.
 */
export function applyEngineArgs(engine: EngineEntry, spec: ContainerSpec): ContainerSpec {
  const argv = argvFromArgs(engine.args)
  if (argv.length === 0) {
    return spec
  }
  if (spec.command.length === 0) {
    throw new Error(
      `engine "${engine.id}": [engine.args] is set, but this engine's command is image-defined (empty) -- appending flags would replace the image's own CMD, not extend it; use [engine.env] for an image that reads its settings from the environment`,
    )
  }
  return { ...spec, command: [...spec.command, ...argv] }
}

/** A config key replaces the spec's entry of the same name in place; the rest append. */
export function mergeEnv(
  specEnv: readonly string[],
  overrides: Record<string, string> | undefined,
): string[] {
  const rest = new Map(Object.entries(overrides ?? {}))
  const merged = specEnv.map((entry) => {
    const eq = entry.indexOf('=')
    const key = eq === -1 ? entry : entry.slice(0, eq)
    const replacement = rest.get(key)
    rest.delete(key)
    return replacement === undefined ? entry : `${key}=${replacement}`
  })
  return [...merged, ...[...rest].map(([k, v]) => `${k}=${v}`)]
}
