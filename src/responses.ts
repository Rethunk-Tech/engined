/**
 * What the door answers with: the engine, model and start rows a caller reads,
 * and the contract number that says when one of their meanings changed.
 */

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

/**
 * What one role is doing right now: the requests holding its lease, and the
 * ones queued behind them. Reported only for a role that has either, so an
 * idle engine carries none of this rather than a row of zeroes.
 */
export interface RoleContention {
  role: Role
  active: number
  waiting: number
  model?: string
}

/**
 * No `private_url`, on purpose: every control this project has -- call
 * recording, egress ceilings, and later the budgets that decide whose money
 * pays -- lives at the door, and a consumer holding a raw container address
 * routes around all of it. The value stays an internal runtime one --
 * `docker.ts`'s own `RuntimeStatus`, read straight off `DockerLifecycle` by
 * whichever door verb still needs it -- it simply never reaches the wire.
 */
export interface EngineStatus {
  id: string
  kind: EngineKind
  serves: string[]
  state: EngineState
  /**
   * This engine's own `[[engine]]` table carries `disable = true`. Always
   * reported with `state: "unavailable"` — nothing was probed to establish
   * that, so the two are not independent readings — and `fix` names the
   * config edit that undoes it. Absent on every engine that is actually
   * served.
   */
  disabled?: boolean
  /** The literal `docker pull` / `docker build` / `secret-tool store` that fixes it. */
  fix?: string
  /** The spec has an `[[artifact]]` whose host path is absent, so `POST /engined/v1/engines/:id/obtain` has work to do. Absent when nothing is missing. */
  missing?: true
  /**
   * Per-role contention, for the llama engines that have roles at all. Absent
   * when nothing is queued or running, and absent entirely on a kind that has
   * no leases -- the distinction a caller needs is "waiting behind someone"
   * versus "loading", which `state` alone cannot answer. `model` on a row is
   * the resident GGUF id when `active` is greater than zero. When `active` is
   * zero and `waiting` is greater than zero, it is the head-of-queue model
   * id — the GGUF the next caller asked for, which is the only id there is
   * before anything is resident. When both are zero the row is omitted, so
   * the field is too. A loaded role that still has waiters keeps reporting
   * the resident id, not the queue head.
   */
  roles?: RoleContention[]
  /**
   * Whether `"stream": true` is servable by this engine, on whichever route
   * it serves that admits streaming at all. Every kind declares it through
   * `spec.ts`'s `streaming` key, so a real boolean is the honest answer
   * everywhere: `false` means "this engine does not
   * stream", not "unknown". Without it a consumer's only way to learn that an
   * engine cannot chunk is a 502 per request, or a hardcoded engine list that
   * goes stale the moment engined gains an engine.
   */
  streaming: boolean
  /**
   * This container is running under a config generation `reload` has since
   * replaced, and will keep its old shape until it next starts. Absent on
   * anything not running, and on a running engine whose shape still matches.
   *
   * The value is the literal call that resolves it. Nothing acts on this by
   * itself: restarting an engine on an operator's behalf would reload
   * whatever it had resident -- up to ~30 GiB for llama -- because of an edit
   * that may not even have named it. Reporting it is what turns a silent
   * "my config change did nothing" into an answer the operator surface gives.
   */
  superseded?: string
  last_error?: string
  /**
   * Latest translation and rerank probe verdicts for this engine's routes,
   * one per probed address, as `engined --probe` reported them. Absent until
   * a probe has run since the door started: no entry is ever a pass. A row
   * whose `quality` is false is the failure `last_error` cannot carry, since
   * a running engine can fail a probe and `last_error` stays unset.
   */
  probes?: EngineProbe[]
  /**
   * Requests holding this engine open right now. The audio engines serialize
   * every request on one process-wide lock inside the container, so a second
   * caller waits with nothing else reporting that it is waiting; this is how
   * concurrent demand on them is visible at all.
   */
  active_leases?: number
  /**
   * ISO-8601 instant a hold on this engine lapses. Present only while the
   * hold still stands; omitted once it has ended or was never set.
   */
  held_until?: string
  /**
   * ISO-8601 instant an armed idle-stop will fire. Present only on a running
   * engine with no leases and a timer still armed; omitted when the timer is
   * cancelled, a lease is held, or the engine is not running.
   */
  idle_until?: string
  /**
   * What this engine's own model-bearing routes can be asked for, one entry
   * per non-disabled route -- the config surface `[[route]]`/`[[model]]`
   * capability fields exist to answer, so a caller learns it from this
   * listing rather than needing a second source. Absent when the engine has
   * no model-bearing routes at all (comfy, every modelless media engine).
   */
  capabilities?: EngineCapability[]
  /**
   * How many requests this engine runs at once; a caller sending more waits
   * in line. Present on `comfy`, on a `tts` engine engined runs itself (one:
   * the server serializes synthesis), and on a local llama engine (its most
   * generous route's `parallel`, `-1` auto resolving to the child's four).
   * Absent where it is not known: a remote `openai-http` engine, a spec-less
   * `tts` engine, `stt`, an agent CLI.
   */
  max_concurrent?: number
  /**
   * A `tts` engine's BCP-47 language codes, exactly as its `[[engine]]`
   * `languages` declares them. The shipped TTS servers have no endpoint to ask,
   * so an engine whose config declares none omits the field.
   */
  languages?: string[]
  /**
   * Comfy only: what a render here can produce, `image` and/or `video`, read
   * from the node classes the running container has installed. Absent until
   * the container has been running long enough to be asked, and again once it
   * stops, since the answer belongs to one run.
   */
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
  /**
   * The parse error from the most recent failed reload, if one is outstanding.
   * A reload that cannot parse keeps the previous config serving, so this is
   * the only place an operator learns the edit did not take.
   */
  config_error?: string
  /**
   * SHA-256 (lowercase hex) of the text the running config was loaded from:
   * for each file in load order -- `config.toml`, then `config.d/*.toml`
   * sorted by filename -- its UTF-8 text followed by one NUL byte, all fed to
   * one hash. Absent until a config has loaded. A reload that failed leaves it
   * naming the config still serving.
   */
  config_sha256?: string
  /** The same hash of the files the most recent failed attempt read; present with `config_error`, absent when a file could not be read. */
  config_error_sha256?: string
  /** Per `claude`/`cursor` engine, when its provider's model list was last fetched, why the latest refresh failed, and which declared routes discovery makes redundant or stale (`modelDiscovery.ts`). */
  discovery?: Record<string, DiscoveryStatus>
}

/**
 * One `GET /openai/v1/models` row: an address with its own capabilities,
 * never a bare id. `id` is the addressable `@/...` string a caller can put
 * straight into `model` -- the two-segment form when it is unambiguous on
 * its own, the three-segment form when a sibling route shares its
 * `(engine, model)` pair on a different upstream. A chain row omits
 * `engine`/`upstream`/`model`/`egress`: no single one answers for every hop,
 * so `streaming` and `capabilities` are its first hop's instead -- that is
 * the hop a request starts on -- except `capabilities.context_in`/
 * `context_out`, which are the minimum reported by any hop, since a fallback
 * onto a smaller hop must not overflow a window sized against the first.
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
  /**
   * Presentation only. Present when the route declared one; omitted otherwise
   * and on every chain row. Never an address.
   */
  display_name?: string
  /** `true` on the one route per engine a client should preselect: the operator's `default_model`, else the newest of the engine's preferred family. Absent elsewhere. */
  default?: boolean
  egress?: Egress
  streaming: boolean
  /**
   * Whether a request that actually demands a tool call -- a non-empty
   * `tools`, a `tool_choice` naming one, a `response_format` that is not
   * plain text -- is forwarded rather than refused here. An agent CLI takes
   * a prompt string and prints answer text, so it has no channel for either
   * half of a tool loop and the door refuses such a request outright; an
   * embeddings row is `false` for the same reason from the other side, with
   * no tool-call channel to forward one down. A chain row is `true` only
   * when EVERY hop forwards them, since a fallback onto a hop that cannot is
   * exactly what turns a tool call into prose. `false` never means the
   * upstream model is bad at tool calling; that is the upstream's own answer
   * to give, and it says nothing about the values that demand nothing (an
   * empty `tools`, `tool_choice: "none"`), which every row honours.
   */
  tools: boolean
  serves: string[]
  /**
   * The route's inference role, and the only field that says an address does
   * vision: `serves` separates an embedding route from everything else and
   * nothing more, because chat and vision answer the same door path. Absent
   * on a route declaring no role, and on a chain row, which names no single
   * route to take one from.
   */
  role?: Role
  /**
   * See `VisionKind`. A vision address that reads characters and one that
   * describes a scene are the same `role` and the same `serves`, so this is
   * what a consumer picks on -- and what decides which ground-truth check
   * `src/probe.ts` sends it.
   */
  vision?: VisionKind
  /**
   * See `ResolvedRoute.translate`. Present and `true` only on a route that
   * explicitly opted in to `/openai/v1/audio/translations`. That opt-in is
   * not a claim the English is right: the translation can be confidently
   * wrong while transcription of the same audio is fine. Reported because
   * `serves` says the address answers the path but not that the route was
   * the one allowed to -- and `src/probe.ts` reads it to know which
   * transcription routes must REFUSE that verb. Absent unless declared.
   */
  translate?: boolean
  /**
   * The `role = "vision"` address this route bridges an image through before
   * answering (`src/visionBridge.ts`). Present only on a route that declared
   * `vision_bridge`; `capabilities.input` on such a row includes `"image"`
   * alongside this field, so a consumer can show an image-attach affordance
   * for a route that has no image input of its own.
   */
  vision_bridge?: string
  /**
   * This address's latest probe verdict (`ProbeResult`); `probe.quality` is
   * the boolean `refuseTranslate(translate, probe)` reads. Absent when no
   * probe has run for the address since the door started. Absent is never a
   * pass.
   */
  probe?: ProbeResult
  /**
   * Whether this address can answer at all. On a chain that is the first hop
   * that can: a chain advances past a hop it cannot reach, so one reachable
   * hop anywhere makes the chain `installed` even when earlier ones are not.
   * `unavailable_hops` is what tells those two apart.
   */
  state: EngineState
  /**
   * A chain's hops, in order, and the only thing on the row that says where
   * it goes: a chain is not any one engine's route, so `engine`, `upstream`,
   * `model` and `egress` are all absent from it. Present on every chain row
   * and absent on every route row, which is what tells the two apart -- and
   * what lets a caller see that a chain and a route it wraps are the same
   * destination rather than two models. A healthy chain reports nothing at
   * all about itself without this, since `unavailable_hops` is absent
   * exactly when nothing is broken.
   */
  hops?: string[]
  /**
   * The hop strings as written, in order, including `@/<chain-id>`. Present
   * on every chain row, including one where it equals `hops` because every
   * hop was already a route. Absent on every non-chain row. `hops` stays the
   * expanded leaves dispatch walks.
   */
  declared_hops?: string[]
  /**
   * The hops of a chain that cannot answer -- an engine that is not
   * installed, or an upstream whose address or secret does not resolve.
   * A subset of `hops`. Absent when every hop can answer, and on every
   * non-chain row. A chain whose hops are ALL listed here is one nothing can
   * answer, and its `state` says `unavailable` to match.
   */
  unavailable_hops?: string[]
  /**
   * `capabilities.thinking: true` is Cursor-specific: it marks a base where a
   * plain and a `-thinking` sibling share one effort word, so `reasoning`'s
   * collapsed ladder alone reaches only the lower-effort one at that word.
   * A caller who needs the other sends `thinking: true`/`false` on the
   * request (`cursorModels.ts`'s `resolveCursorVariant`) rather than relying
   * on the effort word alone. Absent on every non-Cursor row and on a
   * Cursor base with no such collision.
   */
  capabilities: ModelCapabilities
}

export interface ModelsResponse {
  object: 'list'
  data: ModelRow[]
}

/**
 * One `POST /engined/v1/start` row: the route this call acted on and what
 * became of it. No `url` — an engine sits behind the door, and where its
 * container happens to listen is the door's own business, never the
 * caller's. Byte-identical to a peer-forwarded answer, so nothing about this
 * shape changes when a later delivery has a peer answer instead of this box.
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
