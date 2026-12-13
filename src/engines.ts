/** The one consumer and operator surface: composes config, spec loading and the container lifecycle into the engines, models and start routes. Docker and TOML stay in `docker.ts` and `spec.ts`. */

import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { AgenticGate } from './agenticGate.ts'
import { observeAgentVersion } from './agentVersion.ts'
import { ComfyCatalogCache } from './comfyCatalog.ts'
import {
  COMFY_POLL_INTERVAL_MS,
  ComfyQueueWatch,
  defaultQueueFetch,
  defaultReleaseFetch,
  type ReleaseFetch,
  releaseComfyMemory,
} from './comfyQueue.ts'
import type { DockerLifecycle } from './docker.ts'
import { realPairLifecycle } from './dockerLifecycle.ts'
import {
  baseStatus,
  buildEntries,
  disabledStatus,
  type Entry,
  engineShape,
  hasLocalBinding,
  isLocalLlama,
  statusFrom,
} from './engineEntries.ts'
import { Inventory } from './inventory.ts'
import { InventoryWatch } from './inventoryWatch.ts'
import { writeLocalPreset } from './llamaSpec.ts'
import { ModelResidency, specForModel } from './modelResidency.ts'
import { llamaPresetPath } from './paths.ts'
import { errMessage, MS_PER_SECOND } from './records.ts'
import type { RegistryOptions } from './registryOptions.ts'
import type { EngineResources } from './resources.ts'
import { CONTRACT, type EngineStatus, type EnginesResponse } from './responses.ts'
import type { RuntimeStatus } from './runtimeTable.ts'
import type { SpecLoadOptions } from './spec.ts'
import { isContainerSpec, type Spec } from './specTypes.ts'
import type { Config, EngineEntry, Upstream } from './types.ts'

/** Set at build time by the install script; absent in a working-tree run. */
declare const ENGINED_COMMIT: string | undefined

export class EngineRegistry {
  private readonly lifecycle: DockerLifecycle
  private readonly specOptions: SpecLoadOptions
  private readonly releaseFetch: ReleaseFetch
  private readonly comfy: ComfyQueueWatch
  private readonly agentic: AgenticGate
  private readonly presetHostPathFor: (engineId: string) => string
  /** False when `opts.presetHostPath` overrode the per-engine default -- a test-only path shared across engines that teardown must never delete out from under a sibling. */
  private readonly usesDefaultPresetPath: boolean
  private readonly inventoryWatch: InventoryWatch
  /** The shape each running container was started under, set on start or adopt. Only running engines are asked, so a stale entry cannot report a supersession that is not there. */
  private readonly launchedShape = new Map<string, string>()
  private config: Config
  private entries: Entry[]
  private byId: Map<string, Entry>
  private readonly residency: ModelResidency

  constructor(config: Config, opts: RegistryOptions) {
    this.lifecycle = opts.lifecycle ?? realPairLifecycle(opts)
    this.specOptions = {
      enginesRoot: opts.enginesRoot,
      bunx: opts.bunx,
    }
    this.releaseFetch = opts.releaseFetch ?? defaultReleaseFetch
    this.residency = new ModelResidency(this.lifecycle)
    this.comfy = new ComfyQueueWatch(
      this.lifecycle,
      opts.queueFetch ?? defaultQueueFetch,
      opts.comfyPollIntervalMs ?? COMFY_POLL_INTERVAL_MS,
      new ComfyCatalogCache(),
    )
    this.agentic = new AgenticGate({
      runner: opts.agenticProbeRunner,
      launchNonces: opts.launchNonces ?? new Set(),
      observeAgentVersion:
        opts.observeAgentVersion ??
        ((agent, version) =>
          observeAgentVersion(agent, version, undefined, this.config.windows_sandbox)),
    })
    this.presetHostPathFor = (id) => opts.presetHostPath ?? llamaPresetPath(id)
    this.usesDefaultPresetPath = opts.presetHostPath === undefined
    this.inventoryWatch = new InventoryWatch(opts.inventory ?? new Inventory())
    this.config = config
    this.entries = buildEntries(config, this.specOptions, this.presetHostPathFor)
    this.byId = new Map(this.entries.map((e) => [e.engine.id, e]))
    // Attached here, not in the constructor: `createDoor` builds its own lifecycle to share with the llama routers, and a constructor argument would not reach it.
    this.lifecycle.onChange((id) => {
      this.announce(id)
    })
    this.comfy.watch(this.entries)
  }

  get inventory(): Inventory {
    return this.inventoryWatch.inventory
  }

  /** How many catalog refresh intervals are armed. Tests the clear-and-restart, not a live signal. */
  inventoryWatchCount(): number {
    return this.inventoryWatch.count()
  }

  /** Arm catalog timers and kick a fetch without waiting: listen must not sit on the provider, so the first menu after boot may be empty. */
  startInventoryRefresh(): void {
    this.inventoryWatch.start(this.config)
  }

  /** A set, so a dropped connection removes exactly its own listener and a reconnect is a fresh entry. */
  private readonly watchers = new Set<(status: EngineStatus) => void>()

  /** Subscribe to state changes; returns the unsubscribe. Callers get the full status, since an id alone forces the polling the stream exists to remove. */
  watch(listener: (status: EngineStatus) => void): () => void {
    this.watchers.add(listener)
    return () => this.watchers.delete(listener)
  }

  /** A listener that throws must not stop the others from hearing about it. */
  private announce(id: string): void {
    const entry = this.byId.get(id)
    if (!entry || this.watchers.size === 0) {
      return
    }
    // syncStatus, not statusFor: the async one probes docker on every transition and can itself transition, so announcing from inside it would recurse.
    const status = this.syncStatus(entry)
    for (const listener of this.watchers) {
      try {
        listener(status)
      } catch {
        // A broken subscriber is its own problem; the transition already happened.
      }
    }
  }

  /** What `getStatus`/spec loading already know, with no docker round trip or version proof: optimistic `installed`. `statusFor` is the authoritative async check. */
  private syncStatus(entry: Entry): EngineStatus {
    const { engine } = entry
    if (engine.disabled) {
      return disabledStatus(entry, this.config.routes)
    }

    const { spec } = entry.spec
    if (!isContainerSpec(spec)) {
      return this.inventoryWatch.withFix({
        ...baseStatus(engine, spec, this.config.routes),
        state: 'installed',
      })
    }

    const runtime = this.lifecycle.getStatus(engine.id)
    return this.inventoryWatch.withFix(
      this.withCatalog(
        statusFrom({
          engine,
          spec,
          runtime,
          routes: this.config.routes,
          superseded: this.supersededBy(entry, runtime),
        }),
      ),
    )
  }

  /** What the comfy catalog cache holds for a running comfy engine; never fetched here, so a listing costs no round trip to comfy. */
  private withCatalog(status: EngineStatus): EngineStatus {
    const catalog =
      status.kind === 'comfy' && status.state === 'running'
        ? this.comfy.catalog.get(status.id)
        : undefined
    return catalog === undefined ? status : { ...status, ...catalog }
  }

  /** The literal call that brings a running container up to the config now in force, or `undefined`. Only asked of running engines: a stopped one reads its config at next start. */
  private supersededBy(entry: Entry, runtime: RuntimeStatus): string | undefined {
    if (runtime.state !== 'running') {
      return undefined
    }
    const launched = this.launchedShape.get(entry.engine.id)
    if (
      launched === undefined ||
      launched === engineShape(entry.engine, entry.spec.spec, this.config.routes)
    ) {
      return undefined
    }
    return `curl -s -X POST localhost:${this.config.listen_port}/engined/v1/engines/${entry.engine.id}/stop`
  }

  /** `shape` is built from the config in force when the proving call was made, not when it returns: a reload in between would record the new config for a container running the old. */
  private recordShape(id: string, proved: boolean | undefined, shape: string): void {
    if (proved === true) {
      this.launchedShape.set(id, shape)
    }
  }

  /** Supersedes `syncStatus` for a container engine's non-running case: `lifecycle.probe` checks image and artifact presence read-only, so a never-started engine with either missing reports `unavailable` on the first listing. */
  private async statusFor(entry: Entry, fresh = true): Promise<EngineStatus> {
    if (entry.engine.disabled) {
      return disabledStatus(entry, this.config.routes)
    }
    const { spec, source } = entry.spec
    if (!isContainerSpec(spec)) {
      if (spec.kind === 'agentic-cli') {
        return this.agentic.status(entry.engine, spec, fresh, this.config)
      }
      // A spec-less proxy has nothing to probe or hold resident; syncStatus's optimistic `installed` already says so.
      return this.syncStatus(entry)
    }
    const { engine } = entry
    const { routes } = this.config
    const shape = engineShape(engine, spec, routes)
    const runtime = await this.lifecycle.probe(engine.id, spec, source, engine.idle_stop_seconds)
    this.recordShape(engine.id, runtime.adopted, shape)
    return this.inventoryWatch.withFix(
      this.withCatalog(statusFrom({ engine, spec, runtime, routes })),
    )
  }

  async list(): Promise<EnginesResponse> {
    const engines = await Promise.all(this.entries.map((e) => this.statusFor(e, false)))
    return {
      contract: CONTRACT,
      commit: typeof ENGINED_COMMIT === 'string' ? ENGINED_COMMIT : 'unknown',
      engines,
    }
  }

  /** Whether an id names the local llama, which is the only engine the extras routes can address. */
  isLocalLlama(id: string): boolean {
    const entry = this.byId.get(id)
    return entry !== undefined && isLocalLlama(entry.engine, entry.spec.spec.kind)
  }

  /** Endpoints a given *engine* id serves, for the door's model/endpoint mismatch check. */
  serves(id: string): string[] {
    return this.byId.get(id)?.spec.spec.serves ?? []
  }

  /** The configured engine itself — secret, base_url, args, timeouts — as distinct from `get`'s runtime status. */
  entry(id: string): EngineEntry | undefined {
    return this.byId.get(id)?.engine
  }

  /** This engine's resolved spec, for a door verb that reads something the spec ships (a comfy engine's `images_workflow`). */
  specFor(id: string): Spec | undefined {
    return this.byId.get(id)?.spec.spec
  }

  private entryOrThrow(id: string): Entry {
    const entry = this.byId.get(id)
    if (!entry) {
      throw new Error(`unknown engine "${id}"`)
    }
    return entry
  }

  /** Sync accessor: reports the lifecycle's cached state — no image probe, no keyring lookup. */
  get(id: string): EngineStatus | undefined {
    const entry = this.byId.get(id)
    return entry ? this.syncStatus(entry) : undefined
  }

  /**
   * `model` selects which of the engine's routes should be resident; only `kind === "stt"` (whisper) uses it, as it loads its model at container start.
   * `opts.lease` hands back a container already held for the caller: a lease taken after this resolves races a competing model switch, which
   * would read zero leases and no start in flight and stop a container under an admitted request.
   */
  async start(
    id: string,
    model?: string,
    opts?: { lease?: boolean },
  ): Promise<EngineStatus & { launched: boolean }> {
    const entry = this.entryOrThrow(id)
    // Listed by `GET /engined/v1/engines` and startable differ: the operator sees it is off, and starting it is the config edit.
    if (entry.engine.disabled) {
      throw new Error(`engine "${id}" is disabled in config`)
    }
    if (!isContainerSpec(entry.spec.spec)) {
      // No standing container to warm up.
      return { ...(await this.statusFor(entry)), launched: false }
    }
    this.comfy.forget(id)
    // The preset file records what a running llama was launched with, which `LlamaRouter` compares to decide on a recreate; rewriting it would make that lie.
    const { state } = this.lifecycle.getStatus(id)
    if (
      isLocalLlama(entry.engine, entry.spec.spec.kind) &&
      state !== 'running' &&
      state !== 'warming'
    ) {
      writeLocalPreset(this.presetHostPathFor(entry.engine.id), entry.engine, this.config.routes)
    }
    const spec = specForModel(entry.spec.spec, this.config.routes, id, model)
    const shape = engineShape(entry.engine, entry.spec.spec, this.config.routes)
    await this.residency.stopForSwitch(id, model)
    this.residency.enter(id)
    try {
      // `launched` is the lifecycle start lock's own answer, not a pre-read snapshot: two concurrent calls on one cold engine yield exactly one `true`.
      const { launched, adopted } = await this.lifecycle.start(id, spec, {
        idleStopSeconds: entry.engine.idle_stop_seconds,
        readyTimeoutS: entry.engine.ready_timeout_s,
        specSource: entry.spec.source,
      })
      // Only the launching call records its model: a joiner resolves off the launcher's promise with its own model unapplied, and recording it would make the next start recreate the container.
      if (launched === true || adopted === true) {
        this.residency.started(id, model)
      }
      // A start that found the container already up did not apply this shape; recording it would hide the restart the old one still needs.
      this.recordShape(id, launched === true || adopted === true, shape)
      if (opts?.lease === true) {
        this.lifecycle.beginLease(id)
      }
      // Read after the lease so it reports it; probing again would repeat the `docker inspect` `lifecycle.start` just made.
      return {
        ...this.inventoryWatch.withFix(
          statusFrom({
            engine: entry.engine,
            spec: entry.spec.spec,
            runtime: this.lifecycle.getStatus(id),
            routes: this.config.routes,
          }),
        ),
        launched: launched ?? false,
      }
    } finally {
      this.residency.leave(id)
    }
  }

  /** Why a per-container read cannot answer for this engine, or `undefined`; a spec-less proxy or agentic-cli engine says so rather than returning an empty result that reads like a quiet one. */
  private containerRefusal(id: string): { error: string } | undefined {
    const entry = this.byId.get(id)
    if (!entry) {
      return { error: `unknown engine "${id}"` }
    }
    if (!isContainerSpec(entry.spec.spec)) {
      return { error: `"${id}" runs no container of its own` }
    }
    return undefined
  }

  /** `docker logs --tail` for a container-backed engine. */
  async logs(id: string, tail: number): Promise<{ lines: string[] } | { error: string }> {
    const refusal = this.containerRefusal(id)
    if (refusal) {
      return refusal
    }
    const res = await this.lifecycle.logs(id, tail)
    return res.ok ? { lines: res.lines } : { error: res.error }
  }

  /** What a running container holds. See resources.ts for why RAM alone is not the answer. */
  async resources(id: string): Promise<EngineResources | { error: string }> {
    const refusal = this.containerRefusal(id)
    if (refusal) {
      return refusal
    }
    const res = await this.lifecycle.resources(id)
    return res.ok ? res.resources : { error: res.error }
  }

  /** Explicit stop to reclaim the GPU instead of waiting out the idle countdown; stopping a stopped engine is a no-op reporting the same state. */
  async stop(id: string): Promise<EngineStatus> {
    const entry = this.entryOrThrow(id)
    if (isContainerSpec(entry.spec.spec)) {
      this.comfy.forget(id)
      await this.lifecycle.stop(id)
    }
    return this.statusFor(entry)
  }

  /** Stops this engine and keeps it stopped so something outside can load the same weights without racing the door. Container engines only. */
  async hold(id: string, seconds: number): Promise<EngineStatus> {
    const entry = this.entryOrThrow(id)
    if (!isContainerSpec(entry.spec.spec)) {
      throw new Error(`engine "${id}" runs no container, so there is nothing to hold`)
    }
    this.comfy.forget(id)
    await this.lifecycle.hold(id, seconds * MS_PER_SECOND)
    return this.statusFor(entry)
  }

  /** Ends a hold early. Idempotent, because the state the caller wants is "not held" either way. */
  unhold(id: string): Promise<EngineStatus> {
    const entry = this.entryOrThrow(id)
    this.lifecycle.unhold(id)
    return this.statusFor(entry)
  }

  /**
   * Drops an engine's loaded weights without stopping it, for a consumer between phases (ComfyUI reloads its custom nodes on boot, which `stop` would charge).
   * Only comfy has such an endpoint: llama residency is engined's own (an outside release would fight it) and TTS/STT reload in about a second.
   * Never silently a no-op: a caller told memory was released when it was not would schedule work that cannot fit.
   */
  async release(id: string): Promise<{ released: true } | { error: string }> {
    const entry = this.byId.get(id)
    if (!entry) {
      return { error: `unknown engine "${id}"` }
    }
    const { kind } = entry.spec.spec
    if (kind !== 'comfy') {
      return { error: `"${id}" (${kind}) has no release endpoint; stop it instead` }
    }
    return await releaseComfyMemory(id, this.lifecycle, this.releaseFetch)
  }

  /** A reload's teardown, in the background because `reload` is synchronous. A failed stop is reported, not swallowed: `removeEngine` keeps the runtime so `shutdown` can still reach it. */
  private teardown(id: string): void {
    this.launchedShape.delete(id)
    this.lifecycle.removeEngine(id).catch((err: unknown) => {
      process.stderr.write(`${id}: teardown after reload failed: ${errMessage(err)}\n`)
    })
    // Only under the per-engine default path: a test override shares one path across engines.
    if (this.usesDefaultPresetPath && this.isLocalLlama(id)) {
      rmSync(dirname(this.presetHostPathFor(id)), { recursive: true, force: true })
    }
  }

  /** In-flight work keeps the entries captured at call time. An engine dropped from `config` is stopped in the background; a running container whose shape changed is left until its next start. */
  reload(config: Config): void {
    const newEntries = buildEntries(config, this.specOptions, this.presetHostPathFor)
    // A newly-disabled engine keeps its entry so the route can report it, but nothing of it may keep running.
    const newIds = new Set(newEntries.filter((e) => !e.engine.disabled).map((e) => e.engine.id))
    for (const old of this.entries) {
      if (!newIds.has(old.engine.id)) {
        this.teardown(old.engine.id)
      }
    }
    // Second pass: an engine in BOTH configs whose LOCAL binding changed (llama routes repointed away from "local" change no id, orphaning its container).
    // Kept apart from the id diff: an engine with no routes (comfy) has no binding either way.
    for (const old of this.entries) {
      if (!newIds.has(old.engine.id)) {
        continue
      }
      const hadLocal = hasLocalBinding(old.engine.id, this.config.routes)
      const hasLocal = hasLocalBinding(old.engine.id, config.routes)
      if (hadLocal && !hasLocal) {
        this.teardown(old.engine.id)
      }
    }
    this.inventoryWatch.forget(
      changedOrRemovedUpstreamIds(this.config.upstreams, config.upstreams),
      this.config,
    )
    this.config = config
    this.entries = newEntries
    this.byId = new Map(newEntries.map((e) => [e.engine.id, e]))
    this.comfy.watch(newEntries)
    this.startInventoryRefresh()
  }

  async shutdown(): Promise<void> {
    this.comfy.stop()
    this.inventoryWatch.stop()
    await this.lifecycle.shutdown()
  }
}

/** Ids of every upstream removed, or whose entry differs between the two configs: exactly the catalogs `InventoryWatch.forget` drops. */
function changedOrRemovedUpstreamIds(
  before: readonly Upstream[],
  after: readonly Upstream[],
): Set<string> {
  const afterById = new Map(after.map((u) => [u.id, u]))
  const changed = new Set<string>()
  for (const u of before) {
    const next = afterById.get(u.id)
    if (next === undefined || JSON.stringify(next) !== JSON.stringify(u)) {
      changed.add(u.id)
    }
  }
  return changed
}
