/** The engines this install ships (`engines/<id>/spec.toml`), as the starter wizard needs to see them. */
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expandConfigPath } from './configParse.ts'
import { isRecord } from './records.ts'

export interface ShippedEngine {
  id: string
  kind: string
  upstream: string
  agent?: string
  /** The installed version of that agent's CLI, which the Starter pins; dispatch refuses an agentic engine without one. */
  agent_version?: string
  /** What the engine does and where its project lives, for the people choosing it. */
  description?: string
  homepage?: string
  /** The spec declares `[[artifact]]` entries `obtain` can fetch. */
  artifacts: boolean
  /** Weights a route can name that the spec pins a download for, in the spec's order of preference. */
  downloads: string[]
  /** Files the engine loads on its own (a VAD model), which no route may name. */
  support_files: string[]
  /** Host devices the container needs; the doctor's `/dev/...` checks gate on them. */
  devices: string[]
  /** Where weights are kept, when the engine needs a models_dir; the config writes this tilde form. */
  models_dir?: string
  /** What `models_dir` expands to on this machine. */
  models_path?: string
}

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

/** The directory a shipped engine's weights default to; llama's is `llm` by the example config's convention. */
function defaultModelsDir(id: string): string {
  return `~/.local/share/engined-models/${id === 'llama' ? 'llm' : id}`
}

function artifactFiles(artifacts: unknown, routeFile: boolean): string[] {
  if (!Array.isArray(artifacts)) {
    return []
  }
  return artifacts.flatMap((a) =>
    isRecord(a) && (a.route_file === true) === routeFile && typeof a.path === 'string'
      ? [basename(a.path)]
      : [],
  )
}

const homed = (dir: string, modelsHome?: string): string =>
  modelsHome === undefined ? dir : join(modelsHome, basename(dir))

/**
 * `modelsHome` replaces where `models_path` is read from, never the tilde
 * `models_dir` the config writes; a test points it at a scratch dir so the
 * operator's real downloads are not walked.
 */
export function shippedEngines(enginesRoot: string, modelsHome?: string): ShippedEngine[] {
  let ids: string[]
  try {
    ids = readdirSync(enginesRoot).sort()
  } catch {
    return []
  }
  return ids.flatMap((id): ShippedEngine[] => {
    let text: string
    try {
      text = readFileSync(join(enginesRoot, id, 'spec.toml'), 'utf8')
    } catch {
      return []
    }
    const spec: unknown = Bun.TOML.parse(text)
    if (!(isRecord(spec) && typeof spec.kind === 'string' && typeof spec.upstream === 'string')) {
      return []
    }
    const needsModels =
      text.includes('{models_dir}') || spec.kind === 'comfy' || spec.kind === 'openai-http'
    const dir = needsModels ? defaultModelsDir(id) : undefined
    return [
      {
        id,
        kind: spec.kind,
        upstream: spec.upstream,
        agent: typeof spec.agent === 'string' ? spec.agent : undefined,
        description: typeof spec.description === 'string' ? spec.description : undefined,
        homepage: typeof spec.homepage === 'string' ? spec.homepage : undefined,
        artifacts: Array.isArray(spec.artifact) && spec.artifact.length > 0,
        downloads: artifactFiles(spec.artifact, true),
        support_files: artifactFiles(spec.artifact, false),
        devices: stringList(spec.devices),
        models_dir: dir,
        models_path: dir === undefined ? undefined : expandConfigPath(homed(dir, modelsHome)),
      },
    ]
  })
}
