/**
 * The llama.cpp router: one container, one `llama-server` in router mode, one resident GGUF per
 * role. This file owns the lease/proxy sequence; `llamaSpec.ts` owns the presets INI.
 *
 * `--models-preset` is the only channel proven to reach a child's argv (a `POST /models/load`
 * `args` array left argv unchanged), so every per-model flag goes through the INI.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DockerLifecycle } from './docker.ts'
import { CONTENT_TYPE, type HttpClient, SSE_CONTENT_TYPE } from './http.ts'
import { RoleScheduler } from './llamaRoles.ts'
import {
  classifyPrompt,
  DEFAULT_SLOT_LONG_THRESHOLD,
  LlamaSlotTable,
  renderedPromptText,
} from './llamaSlots.ts'
import { explicitParallel, readIfExists, renderPresetIni, slotsFor } from './llamaSpec.ts'
import { LlamaUpstream, pipeUpstream } from './llamaUpstream.ts'
import { llamaPresetPath } from './paths.ts'
import { isRecord, parseRecord } from './records.ts'
import type { RoleContention } from './responses.ts'
import type { RunnableContainerSpec } from './specTypes.ts'
import { ggufPath } from './tokenizeRoute.ts'
import type { EngineEntry, ResolvedRoute, Role } from './types.ts'

/**
 * The `model` a chat/embeddings response echoes: the INI section name engined wrote, which proves
 * the request reached the engine, not which GGUF answered. Provenance's `model_reported`.
 */
export function reportedModelFrom(body: unknown): string | undefined {
  if (!isRecord(body)) {
    return
  }
  // Anthropic's `message_start` frame nests the model under `message`.
  const model = typeof body.model === 'string' ? body.model : undefined
  if (model !== undefined || !isRecord(body.message)) {
    return model
  }
  return typeof body.message.model === 'string' ? body.message.model : undefined
}

/** Fixed and internal: not configuration, so no operator ever sees or names it. */
const DEFAULT_POLL_INTERVAL_MS = 250
/** One hop's answer, with the GGUF the engine reported holding for the role, read under the same lease. */
export interface LlamaHop {
  response: Response
  modelResident: string | undefined
  /**
   * Time spent waiting for this role's lease once the container was up (`x-engined-queue-ms`);
   * 0 for an idle role. A cold container start is not counted here.
   */
  queueMs: number
  /** How long this call's own container launch took; absent when it found the container up or joined a launch already in flight. */
  startMs?: number
}

/** One `proxy()` call's fields, bundled so `fetchBuffered`/`fetchStreamed` take one object rather than five positional arguments. */
interface HopCall {
  role: Role
  modelId: string
  path: string
  init: RequestInit
  route: ResolvedRoute
}

export interface LlamaRouterOptions {
  /** The registry's spec for this engine, read per start so `devices`/`group_add`/`env` overrides and a reload reach a chat-path cold start exactly as they reach `POST /engined/v1/start`. */
  spec: () => RunnableContainerSpec
  idleStopSeconds: number
  readyTimeoutS: number
  /** Defaults under the one writable state dir; tests always override this. */
  presetHostPath?: string
  httpClient?: HttpClient
  pollIntervalMs?: number
  /** Defaults to the real clock; a test injects one to make `queueMs` deterministic against real-timer jitter. */
  now?: () => number
  /** Read per stream, so a reload's new `stream_stall_seconds` reaches a router it did not replace. */
  streamStallSeconds: () => number
}

/** A warming comment is valid only inside an SSE stream; injecting it into a JSON response would corrupt it. */
function wantsStream(init: RequestInit): boolean {
  const { body } = init
  return typeof body === 'string' && parseRecord(body)?.stream === true
}

export class LlamaRouter {
  private readonly scheduler: RoleScheduler
  private readonly upstream: LlamaUpstream
  private readonly presetHostPath: string
  private totalActive = 0
  /** De-dupes concurrent first-requests: `ensureStarted` has a recreate step that is not safe to double-fire. */
  private ensureStartedPromise: Promise<void> | null = null
  /** See `pinContainer`: at most one, held for the life of the router. */
  private containerLease: 'none' | 'held' = 'none'

  private readonly engine: EngineEntry
  private readonly routes: readonly ResolvedRoute[]
  private readonly lifecycle: DockerLifecycle
  private readonly opts: LlamaRouterOptions
  /** One slot table per resident model id (`placeSlot`); rebuilt, losing history, if a reload changes that model's `parallel`. */
  private readonly slotTables = new Map<string, LlamaSlotTable>()

  constructor(
    engine: EngineEntry,
    routes: readonly ResolvedRoute[],
    lifecycle: DockerLifecycle,
    opts: LlamaRouterOptions,
  ) {
    this.engine = engine
    this.routes = routes
    this.lifecycle = lifecycle
    this.opts = opts
    this.upstream = new LlamaUpstream({
      engineId: engine.id,
      lifecycle,
      httpClient: opts.httpClient ?? fetch,
      readyTimeoutS: opts.readyTimeoutS,
      pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      ensureStarted: () => this.ensureStarted(),
    })
    this.scheduler = new RoleScheduler({
      swap: async (from, to) => {
        if (from !== null) {
          await this.upstream.unload(from)
        }
        await this.upstream.loadAndWait(to)
      },
      capacityFor: (role, modelId) => this.capacityFor(role, modelId),
      pinnedModel: (role) => this.pinnedFor(role)?.model,
      slots: engine.models_max ?? Number.POSITIVE_INFINITY,
    })
    this.presetHostPath = opts.presetHostPath ?? llamaPresetPath(engine.id)
  }

  private clock(): number {
    return this.opts.now?.() ?? Date.now()
  }

  /** The model id resident for `role`, or `null`; occupancy is per role. */
  residentModel(role: Role): string | null {
    return this.scheduler.residentModel(role)
  }

  /**
   * A `keep_resident` model needs the container to stay up, and idle-stop stops the container
   * without unloading. So the engine holds one never-released lifecycle lease, taken on the first
   * lease and again on each fresh start.
   */
  private pinContainer(): void {
    if (this.containerLease === 'held') {
      return
    }
    if (!this.routes.some((r) => r.keep_resident === true)) {
      return
    }
    this.containerLease = 'held'
    this.lifecycle.beginLease(this.engine.id)
  }

  /** Ends the keep_resident pin; a reload that retires this router must call it, or idle-stop never fires. */
  dispose(): void {
    if (this.containerLease !== 'held') {
      return
    }
    this.containerLease = 'none'
    this.lifecycle.endLease(this.engine.id, this.opts.idleStopSeconds)
  }

  /** The route this role returns to when nothing is waiting, if config pinned one. */
  private pinnedFor(role: Role): (ResolvedRoute & { model: string }) | undefined {
    return this.routes.find(
      (r): r is ResolvedRoute & { model: string } =>
        r.role === role && r.keep_resident === true && r.model !== undefined,
    )
  }

  /**
   * Makes `route` resident for its role and lets go, so the next request skips the cold load.
   * Goes through the ordinary lease so a warm cannot jump the queue or break one-model-per-role
   * occupancy; idle-stop is armed as usual, `keep_resident` is what makes residency last.
   */
  async warm(route: ResolvedRoute, signal?: AbortSignal | null): Promise<boolean> {
    const { role, model } = route
    if (role === undefined || model === undefined) {
      throw new Error(`route on engine "${route.engine}" has no role or model to warm`)
    }
    await this.ensureStarted()
    const swapped = await this.beginLease(role, model, signal)
    this.finishLease(role)
    return swapped
  }

  /** Unloads the models no lease holds, container left up; see `RoleScheduler.unloadIdle`. */
  release(model?: string): Promise<{ unloaded: string[] } | { busy: string[] }> {
    return this.scheduler.unloadIdle((id) => this.upstream.unload(id), model)
  }

  /** Every role currently doing something, for the door's own status report; takes no lease. */
  contention(): RoleContention[] {
    return this.scheduler.contention()
  }

  /**
   * True while any started request still holds a lease. A reload must not swap this router out
   * then: a new router for the same container would be a second occupancy tracker over one llama-server.
   */
  hasOutstandingLeases(): boolean {
    return this.totalActive > 0
  }

  /**
   * A merged `parallel` of `<= 0` (llama.cpp's `-1` auto, or unset) still admits a fixed number of
   * slots, so the door caps at `AUTO_PARALLEL` rather than let a burst queue invisibly in
   * llama-server. Writing a positive `parallel` into config instead turns off the child's
   * `kv_unified` and divides `ctx-size` across slots (`modelsMenu.ts`'s `derivedContextIn`).
   */
  private capacityFor(role: Role, modelId: string): number {
    const route = this.routes.find(
      (r) => r.engine === this.engine.id && r.role === role && r.model === modelId,
    )
    return slotsFor(this.engine, route)
  }

  /** `ensureStarted`, plus the launch's duration when this very call was the one that started a container that was down. */
  private async startTimed(): Promise<number | undefined> {
    const launching =
      this.ensureStartedPromise === null &&
      this.lifecycle.getStatus(this.engine.id).state !== 'running'
    const began = this.clock()
    await this.ensureStarted()
    return launching ? this.clock() - began : undefined
  }

  /** Shared by every caller in flight; see `ensureStartedPromise`. */
  private ensureStarted(): Promise<void> {
    if (!this.ensureStartedPromise) {
      this.ensureStartedPromise = this.doEnsureStarted().finally(() => {
        this.ensureStartedPromise = null
      })
    }
    return this.ensureStartedPromise
  }

  /**
   * A container not already running has nothing loaded (`--no-models-autoload`). A reload can also
   * create a NEW router whose container still runs the OLD preset: router-mode llama-server parses
   * `--models-preset` once, at process start. Rewriting the mounted file changed nothing, so a
   * changed preset has one lever, recreating the container. Safe because `main.ts` holds the
   * outgoing router until its leases drain to zero.
   */
  private async doEnsureStarted(): Promise<void> {
    const nextPreset = renderPresetIni(this.engine, this.routes)
    const wasRunning = this.lifecycle.getStatus(this.engine.id).state === 'running'
    if (wasRunning) {
      if (readIfExists(this.presetHostPath) === nextPreset) {
        return
      }
      await this.lifecycle.removeEngine(this.engine.id)
    }
    mkdirSync(dirname(this.presetHostPath), { recursive: true })
    writeFileSync(this.presetHostPath, nextPreset, 'utf8')
    await this.lifecycle.start(this.engine.id, this.opts.spec(), {
      idleStopSeconds: this.opts.idleStopSeconds,
      readyTimeoutS: this.opts.readyTimeoutS,
    })
    this.scheduler.forgetResidents()
    // A fresh container starts with no leases; re-take the ones this router still owes it, or idle-stop arms under them.
    if (this.totalActive > 0) {
      this.lifecycle.beginLease(this.engine.id)
    }
    this.containerLease = 'none'
    this.pinContainer()
  }

  /**
   * Independent proof of which GGUF answered for `role`, read from `GET /v1/models` rather than
   * trusted from `residentModel`, which records what this router commanded. Provenance's
   * `model_resident`. Read while the lease is held so a promoted waiter cannot swap occupancy
   * in between. Not cached: the independence is the point.
   */
  async residentModelId(role: Role): Promise<string | undefined> {
    const listed = await this.upstream.listedModels()
    const roleIds = new Set(
      this.routes.filter((r) => r.role === role && r.model !== undefined).map((r) => r.model),
    )
    return listed.find((m) => roleIds.has(m.id) && m.status?.value === 'loaded')?.id
  }

  /**
   * Starts the container if needed, waits for this role's lease, then proxies. A cold wait gets an
   * SSE `: warming` comment before the first real byte, only for a streaming request.
   *
   * Both paths carry the upstream's real status: `runChain` advances on a 5xx but not a 4xx, so
   * a hop's `Response` must not be committed before the upstream answers. `fetchStreamed` awaits
   * start/lease/fetch first, then pipes the open body through.
   */
  proxy(route: ResolvedRoute, path: string, init: RequestInit): Promise<LlamaHop> {
    const { role, model } = route
    if (role === undefined || model === undefined) {
      throw new Error(`route on engine "${route.engine}" has no role or model to proxy`)
    }
    const call: HopCall = { role, modelId: model, path, init, route }
    return wantsStream(init) ? this.fetchStreamed(call) : this.fetchBuffered(call)
  }

  /** Rebuilt when a reload changes this model's merged `parallel`; a cold slot table is cheaper than tracking one. */
  private slotTableFor(modelId: string, parallel: number): LlamaSlotTable {
    const existing = this.slotTables.get(modelId)
    if (existing !== undefined && existing.parallel === parallel) {
      return existing
    }
    const table = new LlamaSlotTable(parallel)
    this.slotTables.set(modelId, table)
    return table
  }

  /**
   * Folds a chosen `id_slot` into `init`'s body (`llamaSlots.ts`). `init` comes back untouched and
   * `release` is a no-op when `parallel` is not an integer `>= 2`, the body is not JSON or already
   * names `id_slot` (which wins), or no slot in the prompt's size class is idle.
   */
  private async placeSlot(
    route: ResolvedRoute,
    modelId: string,
    init: RequestInit,
  ): Promise<{ init: RequestInit; release: () => void }> {
    const untouched = { init, release: () => undefined }
    const parallel = explicitParallel(this.engine, route)
    if (parallel === undefined || parallel < 2) {
      return untouched
    }
    if (typeof init.body !== 'string') {
      return untouched
    }
    const body = parseRecord(init.body)
    if (body === null || body.id_slot !== undefined) {
      return untouched
    }
    const { sizeClass, fingerprint } = await classifyPrompt(
      ggufPath(route, this.engine.models_dir),
      renderedPromptText(body),
      route.slot_long_threshold ?? DEFAULT_SLOT_LONG_THRESHOLD,
    )
    const slotId = this.slotTableFor(modelId, parallel).acquire(sizeClass, fingerprint)
    if (slotId === undefined) {
      return untouched
    }
    return {
      init: { ...init, body: JSON.stringify({ ...body, id_slot: slotId }) },
      release: () =>
        this.slotTableFor(modelId, parallel).release(slotId, fingerprint, this.clock()),
    }
  }

  /**
   * The acquire half of a lease; pair with `finishLease`, called exactly once on every path.
   * Callers `ensureStarted()` first, outside their queue-wait timing: a cold start is not lease
   * contention and must not land in `x-engined-queue-ms`.
   */
  private async beginLease(
    role: Role,
    modelId: string,
    signal?: AbortSignal | null,
  ): Promise<boolean> {
    const swapped = await this.scheduler.acquire(role, modelId, signal)
    this.totalActive += 1
    if (this.totalActive === 1) {
      this.lifecycle.beginLease(this.engine.id)
    }
    this.pinContainer()
    return swapped
  }

  private finishLease(role: Role): void {
    this.totalActive -= 1
    this.scheduler.release(role)
    if (this.totalActive === 0) {
      this.lifecycle.endLease(this.engine.id, this.opts.idleStopSeconds)
    }
  }

  /** Ensures the container, takes the lease, runs `fn` with the time waited, then releases; the start precedes the queue timer. */
  async withLease<T>(
    role: Role,
    modelId: string,
    signal: AbortSignal | null | undefined,
    fn: (queueMs: number, startMs?: number) => Promise<T>,
  ): Promise<T> {
    const startMs = await this.startTimed()
    const queueStart = this.clock()
    await this.beginLease(role, modelId, signal)
    try {
      return await fn(this.clock() - queueStart, startMs)
    } finally {
      this.finishLease(role)
    }
  }

  /** Buffered so the lease stays held until the whole body is read. Slot placement runs inside the lease, so an untouched slot table costs nothing. */
  private fetchBuffered({ role, modelId, path, init, route }: HopCall): Promise<LlamaHop> {
    return this.withLease(role, modelId, init.signal, async (queueMs, startMs) => {
      const { init: placed, release: releaseSlot } = await this.placeSlot(route, modelId, init)
      try {
        const upstream = await this.upstream.fetch(path, placed, modelId)
        const body = await upstream.arrayBuffer()
        return {
          response: new Response(body, { status: upstream.status, headers: upstream.headers }),
          modelResident: await this.residentModelId(role),
          queueMs,
          startMs,
        }
      } finally {
        releaseSlot()
      }
    })
  }

  /**
   * Mirrors `fetchBuffered`'s ordering: start/lease/fetch are awaited before the `Response` is built,
   * so `runChain` sees the real status. Only the body stays lazy. `: warming` is emitted but can
   * no longer be what commits the response. The lease is released only when the pipe ends, fails
   * or is cancelled.
   */
  private async fetchStreamed({ role, modelId, path, init, route }: HopCall): Promise<LlamaHop> {
    const startMs = await this.startTimed()
    const queueStart = this.clock()
    const emitWarming = !this.scheduler.isResident(role, modelId)
    await this.beginLease(role, modelId, init.signal)
    const queueMs = this.clock() - queueStart
    const { init: placed, release: releaseSlot } = await this.placeSlot(route, modelId, init)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const release = this.streamRelease(
      role,
      init.signal,
      (reason) => {
        reader?.cancel(reason).catch(() => undefined)
      },
      releaseSlot,
    )
    // Anything between the lease and the `Response` can throw (the fetch, or `res.json()` on a non-JSON body); without this the lease is never released and idle-stop never re-arms.
    try {
      const upstream = await this.upstream.fetch(path, placed, modelId)
      reader = upstream.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined
      const modelResident = await this.residentModelId(role)
      const contentType = upstream.ok
        ? SSE_CONTENT_TYPE
        : (upstream.headers.get(CONTENT_TYPE) ?? SSE_CONTENT_TYPE)
      return {
        response: new Response(
          pipeUpstream(reader, emitWarming, release, this.opts.streamStallSeconds()),
          {
            status: upstream.status,
            headers: { [CONTENT_TYPE]: contentType },
          },
        ),
        modelResident,
        queueMs,
        startMs,
      }
    } catch (err) {
      release()
      throw err
    }
  }

  /**
   * The one idempotent release of a streamed hop's lease; whichever terminus arrives first counts
   * (drain, error, cancel, a throw before the stream exists, or abort). The abort listener is
   * needed because a client that vanishes without the runtime pulling or cancelling reaches none
   * of the consumer-driven paths.
   */
  private streamRelease(
    role: Role,
    signal: AbortSignal | null | undefined,
    cancelUpstream: (reason: unknown) => void,
    releaseSlot: () => void,
  ): () => void {
    let released = false
    const release = () => {
      if (released) {
        return
      }
      released = true
      signal?.removeEventListener('abort', onAbort)
      this.finishLease(role)
      releaseSlot()
    }
    const onAbort = () => {
      release()
      cancelUpstream(signal?.reason)
    }
    if (signal?.aborted) {
      onAbort()
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
    }
    return release
  }
}
