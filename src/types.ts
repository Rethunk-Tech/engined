/** Shapes every module shares plus the pure helpers that read them; depends only on `http.ts` status names so modules never import each other's implementations. */

import { STATUS_NOT_FOUND } from './http.ts'
import type { DiscoveryStatus } from './modelDiscovery.ts'

/** Occupancy is one resident GGUF per role, so the set is closed. */
export type Role = 'chat' | 'vision' | 'embedding' | 'rerank'

/**
 * What a vision route's model does with an image, which `role` does not say:
 * `describe` reads a scene in prose, `read` recognises printed characters.
 * Required on a `vision` route, a parse error elsewhere, and deliberately not
 * defaulted: a reader sent the describe check fails it while working correctly.
 */
export type VisionKind = 'describe' | 'read'

/**
 * Where an upstream's bytes travel, least to most exposed. An ambient route
 * (no upstream) is `"remote"`: the CLI's own login leaves the box like any network call.
 */
export type Egress = 'none' | 'lan' | 'remote'

/** The only legal ordering on `Egress`. Index into this, never compare the strings themselves. */
export const EGRESS_RANK: Record<Egress, number> = { none: 0, lan: 1, remote: 2 }

/**
 * The ONLY membership test on `Egress`, keyed off `EGRESS_RANK` so a new member
 * is admitted by every parser at once. `Object.hasOwn`, never `in`: every
 * object answers `in` for `toString`.
 */
export function isEgress(value: unknown): value is Egress {
  return typeof value === 'string' && Object.hasOwn(EGRESS_RANK, value)
}

/**
 * The ONLY legal comparison on `Egress`. Bare `<`/`<=` is wrong: alphabetically
 * `"lan" < "none"`, which would admit a `lan` hop under a `none` ceiling on a safety boundary.
 */
export function withinCeiling(value: Egress, ceiling: Egress | undefined): boolean {
  if (ceiling === undefined) {
    return true
  }
  return EGRESS_RANK[value] <= EGRESS_RANK[ceiling]
}

export type EngineKind = 'openai-http' | 'agentic-cli' | 'tts' | 'stt' | 'comfy'

/** The two request/response shapes an upstream can speak. An agent CLI speaks one; pairing it with the other is a parse error. */
export type Wire = 'openai' | 'anthropic'

/** How an engine gets an upstream when a route names none: itself (`self`), the ambient CLI login (`optional`), or its one declared upstream (`required`). */
export type UpstreamTrait = 'self' | 'optional' | 'required'

/** Whether a route field is mandatory, forbidden, or takes either -- the split predicate's answer once `kind` is known. */
export type Disposition = 'required' | 'forbidden' | 'allowed'

/** `filename`/`role`/`args`/`translate`/`fim` dispositions for a route on a given engine kind, checked at registry construction once `kind` is known. */
interface RouteFieldRules {
  filename: Disposition
  role: Disposition
  args: Disposition
  /** Only an `stt` route can mean anything by it: every other kind would carry a key nothing reads. */
  translate: Disposition
  /** Only a local llama route speaks `/infill`; every other kind would carry a key nothing reads. */
  fim: Disposition
}

/**
 * What each kind is. A complete record over `EngineKind`, so a new kind fails
 * to compile here; an inline `kind === "a" || ...` elsewhere would silently omit it.
 */
export const KIND_TRAITS: Record<
  EngineKind,
  { container: boolean; upstream: UpstreamTrait; localFile: RouteFieldRules }
> = {
  'openai-http': {
    container: true,
    // A spec-less openai-http engine (openrouter) is a pure proxy: it must
    // name the one upstream it proxies to, there being no "self" to default to.
    upstream: 'required',
    localFile: {
      filename: 'required',
      role: 'required',
      args: 'allowed',
      translate: 'forbidden',
      fim: 'allowed',
    },
  },
  // The only kind that runs no container at all.
  'agentic-cli': {
    container: false,
    upstream: 'optional',
    localFile: {
      filename: 'forbidden',
      role: 'forbidden',
      args: 'forbidden',
      translate: 'forbidden',
      fim: 'forbidden',
    },
  },
  tts: {
    container: true,
    upstream: 'self',
    localFile: {
      filename: 'allowed',
      role: 'forbidden',
      args: 'forbidden',
      translate: 'forbidden',
      fim: 'forbidden',
    },
  },
  stt: {
    container: true,
    upstream: 'self',
    localFile: {
      filename: 'required',
      role: 'forbidden',
      args: 'allowed',
      translate: 'allowed',
      fim: 'forbidden',
    },
  },
  comfy: {
    container: true,
    // comfy runs here or on some peer's `local`, never against a foreign provider.
    upstream: 'self',
    localFile: {
      filename: 'forbidden',
      role: 'forbidden',
      args: 'forbidden',
      translate: 'forbidden',
      fim: 'forbidden',
    },
  },
}

/** The fixes a missing image names that a command can supply: the spec's own build or pull. */
export const IMAGE_FIX_RE = /^docker (build|pull) /

/** The phrase a missing [[artifact]] puts in an engine's `last_error`; the config UI keys its Obtain link on it. */
export const ARTIFACT_MISSING = 'artifact missing at'

/** What each kind does, in words for someone choosing an engine. */
export const KIND_LABELS: Record<EngineKind, string> = {
  'openai-http': 'language model',
  'agentic-cli': 'agent CLI',
  tts: 'text to speech',
  stt: 'speech to text',
  comfy: 'image generation',
}

/** There is no `idle`: idle-stop leaves an engine `installed`, which is operationally the same as never started. */
export type EngineState = 'unavailable' | 'installed' | 'warming' | 'running'

/** Names a keyring pair and the header to project it into. Never a value. */
export interface SecretRef {
  service: string
  username: string
  header: string
  /** The auth scheme prefix a provider expects before the credential, e.g. "Bearer". Absent means the header carries the raw value. */
  scheme?: string
}

/** Fields shared by a `[[model]]` row and a `[[route]]`'s overrides of it. */
export interface ModelCapabilities {
  input?: string[]
  output?: string[]
  context_in?: number
  context_out?: number
  reasoning?: string[]
  /**
   * `true` only for a Cursor base whose plain and `-thinking` siblings share an
   * effort word (`hasThinkingAxis`): the caller's `thinking` field picks between them.
   */
  thinking?: boolean
  /** `true` where `response_format: {type: "json_schema"}` is honoured (a claude agentic route); absent elsewhere. */
  json_schema?: boolean
}

/**
 * A name and its capabilities, unrelated to any engine or upstream. A route
 * may name a model with no row here; `/openai/v1/models` then reports empty capabilities.
 */
export interface ModelEntry extends ModelCapabilities {
  id: string
}

/** Names a keyring pair, an address and the wire it speaks -- *where* the bytes for a route come from, never *how* they are produced. */
export interface Upstream {
  id: string
  base_url?: string
  secret?: SecretRef
  egress: Egress
  wire?: Wire
  disabled?: boolean
  /** How long a cached `/models` list stays usable. Required for a wildcard route: a failed fetch otherwise has no age at which to drop the file. */
  inventory_max_age_seconds?: number
  /** Globs (or `/regex/`) over the provider's wire ids; matches are dropped from the catalog. */
  exclude_models?: string[]
  /** Catalog re-fetch interval; absent means 3600 seconds. Must be less than max age when both are set. */
  inventory_refresh_seconds?: number
  /** Extra headers on every remote hop. Keys overriding the `secret` auth header, and `Host`, are refused at parse (case-insensitive). */
  headers?: Record<string, string>
  /** potluck donation fingerprint (64 hex), present only on an exported upstream; liveness reports send it back unchanged. */
  fingerprint?: string
  /**
   * Donor monthly ceiling in USD, against the cost the upstream itself reported
   * for the UTC month. Absent means none; an unreported figure is not zero.
   */
  monthly_cap_usd?: number
}

/** A keyring item by name: `secret-tool` attributes under engined's own service. */
export interface KeyringItemRef {
  service: string
  username: string
}

/** Where engined posts what normal use of a fingerprinted upstream already showed. */
export interface PotluckCallback {
  url: string
  secret: { service: string; username: string }
}

/**
 * One engine paired with one upstream and optionally a `[[model]]` row. The
 * three are independent and many-to-many; only a route says which pairing exists.
 */
export interface ResolvedRoute extends ModelCapabilities {
  engine: string
  /** Absent on a MODELLESS route (comfy, and every media engine): this engine runs on this upstream and nothing more. */
  model?: string
  /** The id the upstream knows this model by, when that differs from the name it is addressed by. Sent on the wire in place of `model` whenever present. */
  wire_model?: string
  /** Presentation only: a label a client may show, never an address and not consulted by dispatch. */
  display_name?: string
  /** `null` === ambient: no upstream, the CLI's own login. Egress is `"remote"`. */
  upstream: string | null
  /** Absent by construction whenever `upstream` is not `"local"`: a route proxied elsewhere has no local file to describe. */
  filename?: string
  role?: Role
  /** See `VisionKind`. Absent on any route that is not `role = "vision"`. */
  vision?: VisionKind
  /**
   * Explicit opt-in to `/openai/v1/audio/translations`; an omitted key does not
   * serve the verb (`routeServes`) and the refusal is a 400 naming the address.
   * Opting in is not a claim the English is right: the translation head can
   * return a confident wrong sentence. Declared per route because nothing in a
   * request reveals the model: an English-only model handed the flag silently transcribes.
   */
  translate?: boolean
  /**
   * This route also answers `/openai/v1/completions` via llama-server's
   * `/infill` (`completions.ts`). Not implied by `role = "chat"`: fill-in-the-middle
   * is not every GGUF's strength, and an unopted route gets the door's 4xx.
   */
  fim?: boolean
  /**
   * Chat-route opt-in: address of a `role = "vision"` route (`visionBridge.ts`)
   * that captions an image first, splicing `[Image N: <caption>]` into the
   * request. Fatal at parse on a non-chat route (a vision route has its own image
   * input). Absent means no image path; a caller sending one is refused.
   */
  vision_bridge?: string
  /**
   * Load this GGUF when its engine starts and reload it when its role falls idle:
   * warmth against idleness, never against contention (a request for another
   * model on the role still wins the swap). It pins the container up, since
   * idle-stop stops the whole container, so it is opt-in per route.
   */
  keep_resident?: boolean
  /** Overrides the engine spec's `streaming` for this one route: a provider tier that cannot chunk what its siblings can. Absent means the engine's own answer. */
  streaming?: boolean
  /** Folds successful sub-5s calls into one journal line per minute. Absent logs every call. */
  log?: 'summary'
  /**
   * Token count at or above which `LlamaRouter` slot placement (`llamaSlots.ts`)
   * calls a prompt "long" and reserves one of `ceil(parallel / 2)` long slots.
   * Engined-only: never rendered into the presets INI. Meaningful only where
   * `args.parallel` is an integer `>= 2`; `DEFAULT_SLOT_LONG_THRESHOLD` when unset.
   */
  slot_long_threshold?: number
  /** Opt-in: long string user messages are split at structural boundaries before the llama proxy, so a hybrid model resumes its cached prompt at more points. */
  split_messages?: boolean
  /** Rendered into this model's section of the presets INI, verbatim. */
  args: Record<string, unknown>
  /** Caller JSON keys dropped just before the upstream hop, after engine-args merge. */
  strip_params?: string[]
  /** JSON fields forced onto the body just before the upstream hop, overriding caller and engine-args defaults. A key also in `strip_params` is a parse error. */
  set_params?: Record<string, unknown>
  /** Configured but not served (`disable = true` on route, engine or upstream); kept so a caller asking why a route is unreachable gets an answer. */
  disabled?: boolean
}

export interface EngineEntry {
  id: string
  /** Configured but not served (`disable = true`); kept so `GET /engined/v1/engines` can report "turned off here" versus "gone from the config". */
  disabled?: boolean
  /** Replaces a shipped spec wholesale, never field by field. */
  spec_dir?: string
  models_dir?: string
  models_max?: number
  idle_stop_seconds: number
  /**
   * How long a submission waits for this engine to be free before refusal. Only
   * the comfy proxy holds submissions: one prompt per container is what makes an
   * unscoped `/interrupt` safe (`comfyProxy.ts`). It is a ceiling against a
   * wedged container, not a render estimate: raise it for a longer legitimate render.
   */
  drain_timeout_seconds?: number
  ready_timeout_s: number
  agent_version?: string
  /** The route `model` segment `ModelRow.default` marks on this engine; absent means the discovered newest of the engine's preferred family (`modelDiscovery.ts`). */
  default_model?: string
  /** How often this engine's provider is asked what it serves; `DEFAULT_INVENTORY_REFRESH_SECONDS` when absent. */
  model_refresh_seconds?: number
  /** An engine has no address of its own; every dialect it speaks comes from `kind` or a real shipped spec. */
  kind?: EngineKind
  /** The engine's own process flags. A model's args win over the same key. */
  args: Record<string, unknown>
  /** Replaces the spec's `devices` for this engine's container; empty means none. */
  devices?: string[]
  /** Replaces the spec's `group_add` for this engine's container; empty means none. */
  group_add?: string[]
  /** Merged over the spec's `env`: a key replaces the spec entry of the same name, others append. */
  env?: Record<string, string>
  /** A `tts` engine's BCP-47 language codes, as the operator declared them; `GET /engined/v1/engines` reports them verbatim. No shipped TTS server can be asked, so this is the only source. */
  languages?: string[]
}

/** The `[configsvc]` table. engined only carries it; `engined --configsvc` reads it. */
export interface ConfigsvcSettings {
  enable: boolean
  host: string
  port: number
  /** An argon2id hash from `Bun.password.hash`. Absent: the config UI mints a token on every start, valid until the unit stops, and logs its URL. */
  password_hash?: string
}

export interface Config {
  listen_port: number
  /** h2c listener for the Cursor turn stream; see `cursorAgent.ts`. */
  cursor_port: number
  chat_timeout_seconds: number
  agent_timeout_seconds: number
  /** How long a streamed answer may sit unread by its client before the stream is aborted and its lease released. */
  stream_stall_seconds: number
  /** Live dispatch-path agentic launches allowed at once. Probe launches are not counted. */
  agentic_concurrency: number
  /** Directories tmpfs-masked inside the agent sandbox before the workdir bind. */
  sandbox_mask: string[]
  /** Windows only: `appcontainer` runs the agent CLIs in an AppContainer; `off` refuses them. */
  windows_sandbox: 'off' | 'appcontainer'
  /** DNS names, beyond IPs, `localhost` and this machine's own, the door and Cursor listener accept in `Host`. */
  allowed_hosts: string[]
  /** Absent unless this install reports donated-upstream liveness back to potluck. */
  potluck?: PotluckCallback
  /** Keyring item holding a Cursor API key; launches get a short-lived token minted from it, never the key. */
  cursor_secret?: KeyringItemRef
  configsvc: ConfigsvcSettings
  /** Set by `loadConfig`: `configTextSha256` of the files this config was parsed from. */
  source_sha256?: string
  engines: EngineEntry[]
  upstreams: Upstream[]
  /** The route table. A `[[model]]` row is not carried here: parse folds its capabilities into every route that names it, and that fold is the only form anything reads. */
  routes: ResolvedRoute[]
  /** Expanded leaf addresses, one array per served chain (nested `@/<chain-id>` already replaced); the operator's text rides as `declared_hops`. */
  chains: Record<string, string[]>
  /** Engine id -> the route `model` its menu row marks `default`. Set only on the view `ModelDiscovery.apply` returns, never by parse. */
  default_models?: Record<string, string>
  /** Engine id -> what model discovery last found; set only on the view `ModelDiscovery.apply` returns. */
  model_discovery?: Record<string, DiscoveryStatus>
}

export interface Volume {
  name: string
  path: string
  /** Mount `:ro`: the container reads the model store and presets INI once and must not be able to rewrite its own occupancy configuration. */
  read_only?: boolean
  /** Dropped, rather than fatal, when its `name` carries a placeholder this engine's config cannot resolve (`{models_dir}` on an engine with no `models_dir`). */
  optional?: boolean
}

/** Declared so `installed` can be honest about what a pulled image still lacks. */
export interface Artifact {
  path: string
  /** The literal command that supplies it, surfaced verbatim in status. */
  obtain: string
  /** Weights a route selects with `filename`: required only while an enabled route on the engine names it. */
  route_file?: true
}

/** A TCP connect is not readiness, so each spec names its own probe. */
export interface ReadyProbe {
  path: string
  /** The exact status meaning ready, when `accept` is absent. */
  status: number
  /** Defaults to GET. Some engines answer their dialect path only to POST. */
  method?: 'GET' | 'POST'
  /** When set, any status in this inclusive range except 404 means ready: an inference-only route answers an empty probe with a 4xx, which proves it exists; a 404 does not. */
  accept?: { min: number; max: number }
}

/** Whether a probe response means the engine is ready to serve. */
export function probeSaysReady(probe: ReadyProbe, status: number): boolean {
  if (status === STATUS_NOT_FOUND) {
    return false
  }
  if (probe.accept === undefined) {
    return status === probe.status
  }
  return status >= probe.accept.min && status <= probe.accept.max
}
