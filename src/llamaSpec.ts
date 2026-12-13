/**
 * The presets INI and the container spec one llama.cpp engine runs under. `--models-preset`
 * is the only channel proven to reach a child's argv (a `POST /models/load` `args` array
 * left argv unchanged), so every per-model flag goes through the INI.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import { ParseError } from './errors/parse.ts'
import { localRoutesOf } from './routeAddress.ts'
import {
  isContainerSpec,
  type LoadedSpec,
  PRESET_CONTAINER_PATH,
  type RunnableContainerSpec,
} from './specTypes.ts'
import type { EngineEntry, ResolvedRoute } from './types.ts'

export const MODELS_CONTAINER_PATH = '/models'

function iniLines(args: Record<string, unknown>): string[] {
  return Object.entries(args).map(([k, v]) => `${k} = ${String(v)}`)
}

/** `undefined` on a first start (nothing mounted yet) rather than throwing -- absence is the normal case, not an error. */
export function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/**
 * The slot count `parallel = -1` auto resolves to: four on the pinned build (`docs/tuning.md`),
 * sharing one unified KV pool. The door needs a number to admit against; `test/local/llama.test.ts`
 * checks it against llama-server's own `GET /props?model=<id>`, hence the export.
 */
export const AUTO_PARALLEL = 4

/** A route key beats the engine key naming it. The preset INI and the door's capacity ceiling must read the same merged table, or the door admits concurrency the child never agreed to. */
export function mergedArgs(
  engine: EngineEntry,
  route: { args: Record<string, unknown> } | undefined,
): Record<string, unknown> {
  return { ...engine.args, ...route?.args }
}

/** The merged `parallel` when it is a positive integer the door can admit against; `undefined` for auto (`-1`) or an unset/non-integer key, which is `AUTO_PARALLEL` at the call site. */
export function explicitParallel(
  engine: EngineEntry,
  route: { args: Record<string, unknown> } | undefined,
): number | undefined {
  const { parallel } = mergedArgs(engine, route)
  return typeof parallel === 'number' && Number.isInteger(parallel) && parallel > 0
    ? parallel
    : undefined
}

/** How many requests the door admits to one resident model on this route: its merged `parallel`, or the child's own `AUTO_PARALLEL` when the key is auto or unset. */
export function slotsFor(
  engine: EngineEntry,
  route: { args: Record<string, unknown> } | undefined,
): number {
  return explicitParallel(engine, route) ?? AUTO_PARALLEL
}

const FIRST_PRINTABLE = 0x20

/** `filename` as a normalised path inside the models mount; an INI line must hold neither a line break nor a way out of it. */
function modelsRelative(model: string, filename: string): string {
  const rel = posix.normalize(filename)
  if (
    [...rel].some((ch) => ch.charCodeAt(0) < FIRST_PRINTABLE) ||
    posix.isAbsolute(rel) ||
    rel === '..' ||
    rel.startsWith('../')
  ) {
    throw new ParseError(
      `model "${model}" "filename" must be a plain path under models_dir`,
      undefined,
    )
  }
  return rel
}

/** One `[model]` section per route: the engine's process-flag defaults with the route's keys on top, passed through verbatim. A headless GGUF's `[route.args]` omits `spec-*`, so MTP never applies process-wide. */
export function renderPresetIni(engine: EngineEntry, routes: readonly ResolvedRoute[]): string {
  return routes
    .filter(
      (r): r is ResolvedRoute & { filename: string; model: string } =>
        r.engine === engine.id && r.filename !== undefined && r.model !== undefined,
    )
    .map((r) => {
      const args = mergedArgs(engine, r)
      const lines = [
        `model = ${MODELS_CONTAINER_PATH}/${modelsRelative(r.model, r.filename)}`,
        ...iniLines(args),
      ]
      return `[${r.model}]\n${lines.join('\n')}`
    })
    .join('\n\n')
}

/**
 * Composes `loadSpec` (structural flags, never edited here) with the two bind mounts.
 * `engine.args` is deliberately NOT on the command line: a CLI flag overrides the preset
 * for every model, flattening each `[model.args]` to the engine value (a model's own
 * `ctx-size` was silently ignored). `renderPresetIni` already layers engine defaults under
 * each section.
 */
export function buildLlamaSpec(
  engine: EngineEntry,
  loaded: LoadedSpec,
  presetHostPath: string,
): RunnableContainerSpec {
  if (!isContainerSpec(loaded.spec)) {
    throw new ParseError(
      `engine "${engine.id}": llama spec must be a container spec`,
      loaded.source,
    )
  }
  if (engine.models_dir === undefined) {
    throw new ParseError(`engine "${engine.id}": llama engine has no models_dir`, loaded.source)
  }
  const { spec } = loaded
  spec.volumes = [
    ...spec.volumes,
    { name: engine.models_dir, path: MODELS_CONTAINER_PATH, read_only: true },
    { name: presetHostPath, path: PRESET_CONTAINER_PATH, read_only: true },
  ]
  return spec
}

/** The bind-mounted INI llama-server reads once at startup, re-rendered on every start so config edits land at the next real start. Filtered on `(engine, upstream === "local")`: a peer-proxied route has nothing resident here. */
export function writeLocalPreset(
  path: string,
  engine: EngineEntry,
  allRoutes: readonly ResolvedRoute[],
): void {
  const routes = localRoutesOf(allRoutes, engine.id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, renderPresetIni(engine, routes), 'utf8')
}
