/** What an engine IS as its spec declares it: the container or CLI, its volumes and artifacts, and the readiness probe. */

import type { Artifact, EngineKind, ReadyProbe, UpstreamTrait, Volume } from './types.ts'

interface SpecCommon {
  /** This engine can answer a streamed request (NDJSON frames from `tts`, SSE from `openai-http`, deltas from an agent CLI). Off unless the spec says so: claiming it without chunking 502s every streamed request. */
  streaming: boolean
  serves: string[]
  /** Allowlist. A `--user` unit hands every child the manager's environment. */
  env: string[]
  /** How this engine gets an upstream when a route names none. Required on a spec-full engine; a spec-less one takes it from `KIND_TRAITS` by `kind`. */
  upstream: UpstreamTrait
}

export interface ContainerSpec extends SpecCommon {
  kind: Exclude<EngineKind, 'agentic-cli'>
  command: string[]
  /** Absent on a spec-less engine's built-in spec, which launches nothing; check `isContainerSpec` before reading it. */
  image?: string
  obtain: 'pull' | 'build'
  devices: string[]
  group_add: string[]
  security_opt: string[]
  /**
   * Run under docker's own init so it is PID 1: Linux gives PID 1 no default signal disposition, so
   * a process with no SIGTERM handler ignores `docker stop` and is SIGKILLed after the grace
   * period. Only for an engine that does not handle SIGTERM itself.
   */
  init: boolean
  entrypoint?: string[]
  /** The comfy workflow `POST /openai/v1/images/generations` renders, a path under this spec's `{spec_dir}`. Shipped with the engine because mis-wiring fails silently (a black image or an error naming no graph); only checkpoint filenames vary, from the route. */
  images_workflow?: string
  /** The graph `POST /openai/v1/images/edits` renders: the caller's image encoded into the latent. A separate file because the wiring differs, and a dead LoadImage node would taint every render that uploads nothing. */
  images_edit_workflow?: string
  /** Container paths mounted as tmpfs, so their contents never touch the host disk. */
  tmpfs?: string[]
  volumes: Volume[]
  artifacts: Artifact[]
  /** Env var a start sets to `/models/<filename>` of the route it serves, for an engine that loads its weights from the environment rather than a `-m` argument. */
  route_file_env?: string
  ready: ReadyProbe
}

/**
 * The second dialect, and a short one. Nothing is mounted, so `{spec_dir}` does
 * not apply and there is no bind-mount for a `spec_dir` override to swap.
 */
export interface AgenticSpec extends SpecCommon {
  kind: 'agentic-cli'
  /** Which agent CLI this launches; `agents.ts` holds everything that differs between them. */
  agent: string
}

export type Spec = ContainerSpec | AgenticSpec

/** Where a llama engine's rendered presets INI is bind-mounted; the spec's `{preset_ini}` always resolves here. */
export const PRESET_CONTAINER_PATH = '/preset.ini'

/** A `ContainerSpec` that can actually be run: `image` is the one field a spec-less engine's built-in spec omits, and `isContainerSpec` is the only way to reach this type. */
export type RunnableContainerSpec = ContainerSpec & { image: string }

/** A declared `image`, not `kind !== "agentic-cli"`: a spec-less engine's built-in spec is container-SHAPED but launches nothing, and starting it would `docker run` a proxy with no image. */
export function isContainerSpec(s: Spec): s is RunnableContainerSpec {
  return s.kind !== 'agentic-cli' && s.image !== undefined
}

/** A spec paired with where it was read from, because status reports which won. */
export interface LoadedSpec {
  spec: Spec
  /** The directory it was built from — shipped, or a `spec_dir` override. */
  source: string
}
