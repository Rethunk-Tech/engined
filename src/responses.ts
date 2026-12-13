/** What the door answers with: the engine, model and start rows a caller reads, and the contract number. */

import type { DiscoveryStatus } from './modelDiscovery.ts'
import type { EngineProbe, ProbeResult } from './probeStore.ts'
import type { EngineCapability } from './routeServes.ts'
import type {
  Egress,
  EngineKind,
  EngineState,
  ModelCapabilities,
  Role,
  VisionKind,
} from './types.ts'

/** What one role is doing now: requests holding its lease and those queued. Reported only for a role with either. */
export interface RoleContention {
  role: Role
  active: number
  waiting: number
  model?: string
}

/**
 * No `private_url`, on purpose: call recording, egress ceilings and budgets live at the door, and a raw container address routes around all of them.
 * The internal `RuntimeStatus` in `docker.ts` stays, but never reaches the wire.
 */
export interface EngineStatus {
  id: string
  kind: EngineKind
  serves: string[]
  state: EngineState
  /** `[[engine]]` carries `disable = true`: always `state: "unavailable"` (not probed), and `fix` names the config edit that undoes it. Absent on served engines. */
  disabled?: boolean
  /** The literal `docker pull` / `docker build` / `secret-tool store` that fixes it. */
  fix?: string
  /** The spec has an `[[artifact]]` whose host path is absent, so `POST /engined/v1/engines/:id/obtain` has work to do. Absent when nothing is missing. */
  missing?: true
  /** Per-role contention on llama engines; absent when nothing is queued or running and on kinds without leases. `model` is the resident GGUF id when `active > 0`, else the head-of-queue id (the only id before anything is resident). */
  roles?: RoleContention[]
  /** Whether `"stream": true` is servable. A real boolean everywhere: `false` means it does not stream, not unknown; otherwise a consumer learns it from a 502 per request. */
  streaming: boolean
  /**
   * Running under a config generation `reload` has since replaced; keeps the old shape until it next restarts. The value is the literal call that resolves it.
   * Nothing restarts on its own: that would reload whatever the engine had resident (up to ~30 GiB for llama) over an edit that may not name it.
   */
  superseded?: string
  last_error?: string
  /** Latest translation and rerank probe verdicts per probed address from `engined --probe`; absent until a probe has run since the door started, and no entry is ever a pass. A `quality: false` row is the failure `last_error` cannot carry. */
  probes?: EngineProbe[]
  /** Requests holding this engine open. Audio engines serialize on one lock in the container, so this is the only sign a second caller is waiting. */
  active_leases?: number
  /** ISO-8601 instant a hold lapses; only while it stands. */
  held_until?: string
  /** ISO-8601 instant an armed idle-stop fires; only on a running engine with no leases and an armed timer. */
  idle_until?: string
  /** Capabilities of this engine's non-disabled model-bearing routes; absent when it has none (comfy, modelless media engines). */
  capabilities?: EngineCapability[]
  /**
   * Requests this engine runs at once; a caller sending more waits. Present on comfy, an engined-run `tts` (one), and local llama
   * (its most generous route's `parallel`, `-1` auto = 4). Absent where unknown: remote `openai-http`, spec-less `tts`, `stt`, agent CLIs.
   */
  max_concurrent?: number
  /** A `tts` engine's BCP-47 codes as its `[[engine]]` `languages` declares them (the servers have no endpoint to ask); omitted when none. */
  languages?: string[]
  /** Comfy only: what a render can produce (`image`/`video`), read from the container's installed node classes. Absent until it can be asked, and once it stops. */
  output?: ComfyOutput[]
  /** Comfy only: loader checkpoint names from ComfyUI's `/object_info`, split by what they make. Absent whenever `output` is. */
  checkpoints?: { image: string[]; video: string[] }
}

export type ComfyOutput = 'image' | 'video'

export interface EnginesResponse {
  /** Bumped when a consumer-visible shape changes. */
  contract: number
  /** The source revision, written into the bundle by the install script. */
  commit: string
  engines: EngineStatus[]
  /** Parse error of the latest failed reload: the only sign the edit did not take, since the previous config keeps serving. */
  config_error?: string
  /** SHA-256 hex of the loaded config text: each file in load order (`config.toml`, then `config.d/*.toml` by filename), UTF-8 text plus one NUL byte, fed to one hash. Absent until a config has loaded. */
  config_sha256?: string
  /** The same hash of the files the most recent failed attempt read; present with `config_error`, absent when a file could not be read. */
  config_error_sha256?: string
  /** Per `claude`/`cursor` engine, when its provider's model list was last fetched, why the latest refresh failed, and which declared routes discovery makes redundant or stale (`modelDiscovery.ts`). */
  discovery?: Record<string, DiscoveryStatus>
}

/**
 * One `GET /openai/v1/models` row: an address with its own capabilities, never a bare id. `id` is the `@/...` string for `model`: two-segment when unambiguous, three-segment when a sibling route shares `(engine, model)` on another upstream.
 * A chain row omits `engine`/`upstream`/`model`/`egress`; `streaming` and `capabilities` are its first hop's, except `context_in`/`context_out`, the minimum over all hops so a fallback onto a smaller one cannot overflow.
 */
export interface ModelRow {
  id: string
  /** OpenAI Model object fields; a strict decoder rejects a row that omits them. */
  object: 'model'
  created: number
  owned_by: string
  engine?: string
  upstream?: string
  model?: string
  /** Presentation only; never an address. Omitted on chain rows. */
  display_name?: string
  /** `true` on the one route per engine a client should preselect: the operator's `default_model`, else the newest of the engine's preferred family. Absent elsewhere. */
  default?: boolean
  egress?: Egress
  streaming: boolean
  /**
   * Whether a request demanding a tool call (non-empty `tools`, a `tool_choice` naming one, non-text `response_format`) is forwarded rather than refused.
   * Agent CLIs and embeddings have no channel for it. A chain is `true` only when every hop forwards, since a fallback onto one that cannot turns a tool call into prose.
   */
  tools: boolean
  serves: string[]
  /** The route's inference role, the only field that says an address does vision (`serves` only separates embeddings). Absent without a role and on chain rows. */
  role?: Role
  /** See `VisionKind`. OCR and scene-description addresses share `role` and `serves`, so a consumer picks on this; it also decides which ground-truth check `src/probe.ts` sends. */
  vision?: VisionKind
  /** See `ResolvedRoute.translate`. `true` only on an explicit opt-in to `/openai/v1/audio/translations`, which is not a claim the English is right; `src/probe.ts` reads it to know which transcription routes must refuse the verb. */
  translate?: boolean
  /** The `role = "vision"` address this route bridges images through (`src/visionBridge.ts`); only with `vision_bridge`, and `capabilities.input` then includes `"image"`. */
  vision_bridge?: string
  /** Latest probe verdict (`ProbeResult`); absent when none has run since the door started, and absent is never a pass. */
  probe?: ProbeResult
  /** Whether this address can answer. On a chain, the first hop that can: one reachable hop makes it `installed`; `unavailable_hops` says which are not. */
  state: EngineState
  /** A chain's hops, in order; chain rows only, which is how a caller tells a chain from a route (`engine`/`upstream`/`model`/`egress` are absent on one). */
  hops?: string[]
  /** Hop strings as written, including `@/<chain-id>`; chain rows only. `hops` stays the expanded leaves dispatch walks. */
  declared_hops?: string[]
  /** Hops that cannot answer (uninstalled engine, unresolved upstream address or secret); a subset of `hops`, chain rows only. All hops listed means `state` is `unavailable`. */
  unavailable_hops?: string[]
  /**
   * Cursor only: marks a base whose plain and `-thinking` siblings share one effort word, so `reasoning` alone
   * reaches only the lower one; send `thinking: true`/`false` (`resolveCursorVariant`) for the other.
   */
  capabilities: ModelCapabilities
}

export interface ModelsResponse {
  object: 'list'
  data: ModelRow[]
}

/**
 * One `POST /engined/v1/start` row. No `url`: where the container listens is the door's business, and the shape is byte-identical to a peer-forwarded answer.
 */
export interface StartRow {
  address: string
  engine: string
  upstream: string | null
  state: EngineState
  /** True when this call launched the engine; false when it was already running. */
  started: boolean
  /** When the engine's idle-stop is deferred to, present only when the call asked for `keep_for_seconds` and the engine is running. */
  keep_until?: string
  fix?: string
}

export interface StartResponse {
  object: 'list'
  data: StartRow[]
}

/** Bumped when a field is removed, a state renamed, a route's meaning altered, or a consumer-visible field added. */
export const CONTRACT = 6
