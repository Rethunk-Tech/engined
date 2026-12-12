/**
 * The shapes every door handler is written against: what an installer or a
 * test may inject, the live state a handler reads, and the comfy mediation
 * table that state carries. They live here rather than in `src/main.ts`
 * because the door's verb modules are imported BY main -- a type declared
 * there could only reach them as an import cycle.
 */

import process from 'node:process'
import type { AgenticSpawn } from './agentic.ts'
import type { EnginedServer } from './comfyProxy.ts'
import type { DockerLifecycle } from './docker.ts'
import type { EngineRegistry } from './engines.ts'
import type { Exec as SecretExec } from './exec.ts'
import type { HttpClient } from './http.ts'
import type { KeepWarm } from './keepWarm.ts'
import { LlamaRouter } from './llama.ts'
import type { ModelDiscovery } from './modelDiscovery.ts'
import type { ObtainRunner } from './obtain.ts'
import type { DonorLedger } from './potluck.ts'
import type { ProbeStore } from './probeStore.ts'
import { type CallRecord, recordCall } from './provenance.ts'
import { errMessage } from './records.ts'
import type { RegistryOptions } from './registryOptions.ts'
import { addressForRoute, localRoutesOf, siblingRouteCount } from './routeAddress.ts'
import type { ServedPorts } from './servedPorts.ts'
import { isContainerSpec } from './specTypes.ts'
import type { Config, EngineEntry } from './types.ts'
import type { UsageTracker } from './usage.ts'

export interface Door {
  /** One-arg callers always get a `Response`; `server` is only for the comfy websocket upgrade. */
  fetch: {
    (req: Request): Response | Promise<Response>
    (req: Request, server: EnginedServer): Response | Promise<Response | undefined> | undefined
  }
  /**
   * Re-reads `path`. Invalid TOML keeps the running config and records the
   * error. A change to `listen_port` or `cursor_port` is refused unless
   * `rebind` is given (hard reload); it runs before anything is swapped and
   * moves the listeners, and a throw from it keeps the running config.
   */
  reload: (path: string, rebind?: (next: Config) => void) => void
  /** False until a config has loaded: every route but the engines list answers 503. */
  live: () => boolean
  /** The ports actually bound. */
  served: ServedPorts
  /** Answers every pending request 503; a hard reload is about to stop their containers. */
  interrupt: () => void
  registry: EngineRegistry
  /** The live door state, so a sibling listener reads the same config a reload swapped in. */
  ctx: DoorContext
  /** Provider model lists behind `ctx.getConfig()`; production arms its timers, tests leave it cold. */
  discovery: ModelDiscovery
  configError: () => string | undefined
}

export interface DoorOptions {
  /** Set when no config has loaded yet: the door answers 503 with this message until a reload succeeds. */
  awaitingConfigError?: string
  /** `configFilesSha256` of the files that failed to load, reported with `awaitingConfigError`. */
  awaitingConfigSha256?: string
  /** A test passes one with a fake provider and a scratch state root. */
  discovery?: ModelDiscovery
  /** Runs an obtain step; a test records the image build instead of running docker. */
  obtainRunner?: ObtainRunner
  agenticSpawn?: AgenticSpawn
  llamaHttpClient?: HttpClient
  extrasHttpClient?: HttpClient
  /** Defaults to the real `fetch`; a test overrides it so the comfy proxy never reaches a real container. */
  comfyHttpClient?: HttpClient
  /** How often a held-back comfy prompt re-checks the container's queue; a test passes a few ms. */
  comfyDrainPollMs?: number
  /** How often a finished render's `/history` is re-read; a test passes a few ms. */
  imageHistoryPollMs?: number
  /** Injected so a test can capture the provenance line instead of reading real stdout. */
  write?: (line: string) => void
  /** Reaches both the registry that writes the preset and the router that mounts it; a test overrides it so neither touches the real state dir. */
  llamaPresetHostPath?: string
  /** Defaults to the real `secret-tool`; a test overrides it so a remote-agentic engine's keyring lookup never runs for real. */
  secretExec?: SecretExec
  /** Defaults to the real `process.env`; a test overrides it so a planted ambient secret has somewhere deterministic to not leak from. */
  agenticAmbientEnv?: NodeJS.ProcessEnv
  /** Overrides where `src/usage.ts` persists its per-day counters; a test redirects this so nothing writes under the operator's state. */
  usageStateRoot?: string
}

/**
 * Everything a content handler needs, bundled so each handler stays a
 * top-level function instead of a deep closure. `getConfig` rather than a
 * captured `Config` because `reload` swaps it out from under an in-flight
 * request's later lookups.
 */
export interface DoorContext {
  getConfig: () => Config
  registry: EngineRegistry
  lifecycle: DockerLifecycle
  /** Defers an engine's idle-stop for a bounded time (`POST /engined/v1/start` with `keep_for_seconds`). */
  keepWarm: KeepWarm
  registryOpts: RegistryOptions
  doorOpts: DoorOptions
  llamaRouters: Map<string, LlamaRouter>
  /**
   * Engine ids whose cached router belongs to a config generation `reload`
   * has since superseded. Swapped for a fresh one lazily, on the first call
   * after its own outstanding leases drain to zero -- never mid-flight, so
   * a request that arrives after a reload but while an earlier one is still
   * reading from the container joins the SAME occupancy tracker instead of
   * getting a second one that has no idea what the first still has resident.
   */
  staleLlamaRouters: Set<string>
  /**
   * Live launch-scoped nonces: minted where an agent is launched -- this
   * door's own dispatch and the registry's round-trip probe, which shares
   * this very set -- and deleted the moment that launch returns. A request
   * naming one that is not in this set -- expired, or never minted -- is
   * refused outright, whether or not it names an agentic engine: a leaked or
   * reused URL is not a standing key.
   */
  launchNonces: Set<string>
  /**
   * Nonce to upstream id, for a dispatch-path launch routed to a real
   * upstream: its child's keyless `/engined/v1/upstream/<nonce>/` route
   * forwards there. Set and released beside `launchNonces`; an ambient launch
   * or the probe never adds an entry, so its nonce is refused on that route.
   */
  launchUpstreams: Map<string, string>
  /**
   * Dispatch-path agentic launches currently running. The round-trip probe
   * is not counted: it shares `launchNonces` but is not a caller fan-out.
   */
  agenticInFlight: number
  /** Comfy proxy mediation state, reload-durable. */
  comfyBindings: ComfyBindings
  /**
   * Names this origin uploaded to this engine with `type=temp`. In memory
   * only: a tmpfs dies with the container, and a door restart that forgot
   * the set simply refuses to delete a name it can no longer vouch for.
   */
  comfyTempUploads: Map<string, Set<string>>
  /** One submission gate per comfy engine -- see `ComfySlots`. */
  comfySlots: ComfySlots
  /** Per-day, per-route call counters -- see `src/usage.ts`. */
  usage: UsageTracker
  /** Latest translation and rerank probe verdicts, reported to `/engined/v1/probes`. */
  probes: ProbeStore
  /**
   * Monthly donor ceilings and the potluck liveness posts. Set by the door.
   * A fixture that never serves a donated upstream leaves it unset.
   */
  donorSpend?: DonorLedger
}

/**
 * The gate that keeps a comfy container holding at most one prompt at a time,
 * one promise chain per engine id.
 *
 * comfy's `/interrupt` stops whatever is running and carries no id to scope
 * it, so a cancel is only ever safe when nothing can inherit the GPU from the
 * prompt being cancelled. Holding submissions here is what makes that true by
 * construction: `POST /prompt` waits for the container's queue to drain before
 * it forwards, so there is never a successor queued behind the running job.
 *
 * In memory only, and deliberately: every submission re-reads the container's
 * own queue rather than trusting this map, so a door restart mid-render costs
 * one round trip and not a wrong answer. The GPU is one, so the gate is per
 * engine and not per origin.
 */
type ComfySlots = Map<string, Promise<unknown>>

/**
 * What this door has actually seen pass through a comfy engine's proxy:
 * every `prompt_id` `POST /prompt` handed back, keyed on the origin that
 * submitted it as well as the engine, and under each one the output
 * filenames a completed `/history` read surfaced for THAT prompt. `GET
 * /view`, `POST /queue` and `POST /history` are mediated against this table rather than
 * against anything the caller merely claims -- comfy's output directory is
 * shared, so a caller-supplied filename must never become a URL on its own
 * say-so, and one engine-wide filename set would hand every origin every
 * other origin's outputs.
 */
export type ComfyBindings = Map<string, ComfyBinding>

/**
 * One bound prompt: when this door bound it, and the output filenames a
 * completed `/history` read has surfaced for it since.
 *
 * `at` is creation time and is never refreshed by a later `/history` read, so
 * age means "how long ago this prompt was submitted" and not "how recently
 * someone polled it" -- a consumer cannot hold a binding open by polling.
 */
export interface ComfyBinding {
  at: number
  /** `(filename, subfolder, type)` as `/history` named them; `/view` rebuilds its query from this, never the caller's params. */
  views: { filename: string; subfolder: string; type: string }[]
}

/**
 * The one place a verb hands off a finished call record, so writing the
 * provenance line and crediting usage can never drift apart: a handler that
 * did only one would bill a call nobody can see logged, or log one usage
 * never counted.
 */
function logModeFor(ctx: DoorContext, record: CallRecord): 'summary' | undefined {
  const routes = ctx.getConfig().routes
  // Sibling counts need the whole list, but only a route that sets `log` can
  // answer, so no address is built for the rest.
  const route = routes.find(
    (r) =>
      r.log !== undefined && addressForRoute(r, siblingRouteCount(r, routes)) === record.requested,
  )
  return route?.log
}

export function recordDoorCall(ctx: DoorContext, record: CallRecord): void {
  recordCall(record, ctx.doorOpts.write, { log: logModeFor(ctx, record) })
  ctx.usage.record(record)
  const donorSpend = ctx.donorSpend
  if (donorSpend !== undefined) {
    donorSpend.observe(ctx, record).catch((err: unknown) => {
      process.stderr.write(`potluck: ${errMessage(err)}\n`)
    })
  }
}

export function getLlamaRouter(ctx: DoorContext, engine: EngineEntry): LlamaRouter {
  const cached = ctx.llamaRouters.get(engine.id)
  if (cached && (!ctx.staleLlamaRouters.has(engine.id) || cached.hasOutstandingLeases())) {
    return cached
  }
  cached?.dispose()
  ctx.staleLlamaRouters.delete(engine.id)
  const routes = localRoutesOf(ctx.getConfig().routes, engine.id)
  const router = new LlamaRouter(engine, routes, ctx.lifecycle, {
    spec: () => {
      const spec = ctx.registry.specFor(engine.id)
      if (spec === undefined || !isContainerSpec(spec)) {
        throw new Error(`engine "${engine.id}" has no container spec`)
      }
      return spec
    },
    idleStopSeconds: engine.idle_stop_seconds,
    readyTimeoutS: engine.ready_timeout_s,
    httpClient: ctx.doorOpts.llamaHttpClient,
    presetHostPath: ctx.doorOpts.llamaPresetHostPath,
    streamStallSeconds: () => ctx.getConfig().stream_stall_seconds,
  })
  ctx.llamaRouters.set(engine.id, router)
  return router
}

/**
 * After a reload, every cached router is stale-marked so its next
 * `getLlamaRouter` rebuilds it against the new routes.
 */
export function retireLlamaRouters(ctx: DoorContext, next: Config): void {
  const remainingIds = new Set(next.engines.map((e) => e.id))
  for (const [id, router] of ctx.llamaRouters) {
    if (remainingIds.has(id)) {
      ctx.staleLlamaRouters.add(id)
      continue
    }
    // Dropped from config entirely: nothing will ever call
    // getLlamaRouter for this id again, so leaving it stale-marked
    // would leak it forever. An outstanding lease still gets to finish
    // -- the stale mark is the only trace left for it.
    if (router.hasOutstandingLeases()) {
      ctx.staleLlamaRouters.add(id)
      continue
    }
    router.dispose()
    ctx.llamaRouters.delete(id)
    ctx.staleLlamaRouters.delete(id)
  }
}
