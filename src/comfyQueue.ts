/** Comfy's idleness cannot be observed by engined, which proxies nothing for it: this polls Comfy's `/queue` and drives the lifecycle's lease timer from it. It also owns the one other call into a running comfy container, the memory release. */

import type { ComfyCatalogCache } from './comfyCatalog.ts'
import type { DockerLifecycle } from './docker.ts'
import type { Entry } from './engineEntries.ts'
import { CONTENT_TYPE, discardBody, type HttpClient, JSON_CONTENT_TYPE } from './http.ts'
import { parseRecord } from './records.ts'
import { isContainerSpec } from './specTypes.ts'

/** Short relative to `idle_stop_seconds` (minutes), so a started job is noticed before a stale deadline from the last empty poll fires mid-job. */
export const COMFY_POLL_INTERVAL_MS = 15_000

export interface QueueSnapshot {
  queue_running?: unknown
  queue_pending?: unknown
}

export type QueueFetch = (url: string) => Promise<QueueSnapshot>
/** Overridable for tests; the release POST is the only other call engined makes into a running container. */
export type ReleaseFetch = (url: string, body: unknown) => Promise<{ ok: boolean; status: number }>

/** Under the poll interval, so a comfy that stops answering fails a poll rather than stacking them. */
const QUEUE_FETCH_TIMEOUT_MS = 10_000

export async function defaultReleaseFetch(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(QUEUE_FETCH_TIMEOUT_MS),
  })
  // The status is the whole answer here; the body is never read, so release it.
  await discardBody(res)
  return { ok: res.ok, status: res.status }
}

/** comfy's `GET /queue`: each entry is a positional tuple whose second slot is the `prompt_id`. */
const COMFY_QUEUE_PROMPT_ID_INDEX = 1

export function queuedPromptIds(entries: unknown): string[] {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => (Array.isArray(entry) ? entry[COMFY_QUEUE_PROMPT_ID_INDEX] : undefined))
    .filter((id): id is string => typeof id === 'string')
}

/** The gate is held across these calls, so a container that accepts the connection and never answers would park every later submission and cancel behind it. */
export const COMFY_GATED_CALL_TIMEOUT_MS = 30_000

export async function readComfyQueue(
  base: string,
  httpClient: HttpClient,
): Promise<Record<string, unknown> | undefined> {
  const res = await httpClient(`${base}/queue`, {
    signal: AbortSignal.timeout(COMFY_GATED_CALL_TIMEOUT_MS),
  })
  if (!res.ok) {
    await discardBody(res)
    return undefined
  }
  return parseRecord(await res.text()) ?? undefined
}

export async function defaultQueueFetch(url: string): Promise<QueueSnapshot> {
  const queue = await readComfyQueue(new URL(url).origin, (u) =>
    fetch(u, { signal: AbortSignal.timeout(QUEUE_FETCH_TIMEOUT_MS) }),
  )
  if (queue === undefined) {
    throw new Error('comfy queue could not be read')
  }
  return queue
}

function isQueueEmpty(q: QueueSnapshot): boolean {
  const running = Array.isArray(q.queue_running)
    ? q.queue_running
    : queuedPromptIds(q.queue_running)
  const pending = Array.isArray(q.queue_pending)
    ? q.queue_pending
    : queuedPromptIds(q.queue_pending)
  return running.length === 0 && pending.length === 0
}

export class ComfyQueueWatch {
  private readonly lifecycle: DockerLifecycle
  private readonly queueFetch: QueueFetch
  private readonly intervalMs: number
  private timers: ReturnType<typeof setInterval>[] = []
  /** Last observed `/queue` emptiness per comfy-kind engine. The lease is armed once per transition into empty; re-arming every tick would reset the countdown before it elapsed. */
  private readonly lastEmpty = new Map<string, boolean>()
  /** Engines whose previous poll has not settled; a tick for one of them is skipped rather than stacked. */
  private readonly polling = new Set<string>()

  /** Refilled from the same poll, so a comfy that is up keeps a current answer without the listing ever asking. */
  readonly catalog: ComfyCatalogCache

  constructor(
    lifecycle: DockerLifecycle,
    queueFetch: QueueFetch,
    intervalMs: number,
    catalog: ComfyCatalogCache,
  ) {
    this.catalog = catalog
    this.lifecycle = lifecycle
    this.queueFetch = queueFetch
    this.intervalMs = intervalMs
  }

  /** One poll timer per `comfy`-kind engine, replacing any armed before; idleness for it comes from nowhere else. */
  watch(entries: Entry[]): void {
    this.stop()
    this.timers = entries
      .filter((e) => !e.engine.disabled && e.spec.spec.kind === 'comfy')
      .map((entry) =>
        setInterval(() => {
          const {
            engine: { id },
          } = entry
          if (this.polling.has(id)) {
            return
          }
          this.polling.add(id)
          this.poll(entry)
            .catch(() => undefined)
            .finally(() => this.polling.delete(id))
        }, this.intervalMs),
      )
  }

  /** A fresh start's first queue observation must be a real transition, not one suppressed by stale emptiness from an earlier session. */
  forget(id: string): void {
    this.lastEmpty.delete(id)
    this.catalog.forget(id)
  }

  stop(): void {
    for (const timer of this.timers) {
      clearInterval(timer)
    }
    this.timers = []
  }

  /** A transition into empty arms the idle-stop lease once; into non-empty takes it back, cancelling the pending stop. Not every tick: `endLease` resets its countdown each call, which would defer the stop forever. */
  private async poll(entry: Entry): Promise<void> {
    if (!isContainerSpec(entry.spec.spec)) {
      return
    }
    const { engine } = entry
    const status = this.lifecycle.getStatus(engine.id)
    if (status.state !== 'running' || status.private_url === null) {
      this.lastEmpty.delete(engine.id)
      this.catalog.forget(engine.id)
      return
    }
    let queue: QueueSnapshot
    try {
      queue = await this.queueFetch(`http://${status.private_url}/queue`)
    } catch {
      // A refused poll is the only signal this container died underneath (nothing else asks docker about comfy between starts); `reconcile` lets docker decide.
      const reconciled = await this.lifecycle.reconcile(engine.id)
      if (reconciled.state !== 'running') {
        this.lastEmpty.delete(engine.id)
        this.catalog.forget(engine.id)
      }
      return
    }
    this.catalog.refresh(engine.id, `http://${status.private_url}`).catch(() => undefined)
    const empty = isQueueEmpty(queue)
    // Unknown starts as empty so a first BUSY observation is a real transition and takes a lease, instead of a working Comfy counting down against its start's idle-stop.
    const wasEmpty = this.lastEmpty.get(engine.id) ?? true
    this.lastEmpty.set(engine.id, empty)
    if (empty && !wasEmpty) {
      this.lifecycle.endLease(engine.id, engine.idle_stop_seconds)
    } else if (!empty && wasEmpty) {
      // Take the lease synchronously: a docker round trip leaves a window with neither lease nor countdown, where a model switch would stop a comfy the queue just reported working. The queue answering is better proof of life than a reconcile.
      this.lifecycle.beginLease(engine.id)
    }
  }
}

/** Drops a comfy engine's loaded weights without stopping it: for between phases when the GPU is needed elsewhere, avoiding the custom-node reload a stop would charge. */
export async function releaseComfyMemory(
  id: string,
  lifecycle: DockerLifecycle,
  releaseFetch: ReleaseFetch,
): Promise<{ released: true } | { error: string }> {
  const status = lifecycle.getStatus(id)
  if (status.state !== 'running' || status.private_url === null) {
    // Nothing is loaded, so the caller's intent is already met; failing would make them special-case it.
    return { released: true }
  }
  const res = await releaseFetch(`http://${status.private_url}/free`, {
    unload_models: true,
    free_memory: true,
  })
  return res.ok ? { released: true } : { error: `${id}: release failed with HTTP ${res.status}` }
}
