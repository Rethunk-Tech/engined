/** What this process believes about each managed container: state, port, leases, idle countdown and hold. Every state write goes through `transition` so a change is always announced. */

import type { Result } from './dockerCommands.ts'
import type { EngineState } from './types.ts'

export interface RuntimeStatus {
  state: EngineState
  private_url: string | null
  fix?: string
  last_error?: string
  /** Requests holding this engine open right now. Absent unless it is running. */
  active_leases?: number
  /** ISO-8601 instant a hold lapses; present only while `heldMsFor` is positive. */
  held_until?: string
  /** The container's deterministic name, for a caller that talks to docker about it directly. */
  container_name?: string
  /** Changes whenever a stop wipes the engine's leases, so a holder can tell its lease did not survive. */
  lease_epoch?: number
  /** ISO-8601 instant the idle-stop timer fires; present only while armed on a running engine with no leases. */
  idle_until?: string
  /** Set only by `start()`: whether this call ran `doStart`, as opposed to finding the container running or joining another caller's start. */
  launched?: boolean
  /** Set only on the return whose call adopted a container an unclean exit left running; the caller alone knows which config its spec came from. */
  adopted?: boolean
}

export interface Runtime {
  id: string
  containerName: string
  state: EngineState
  hostPort: number | null
  fix?: string
  lastError?: string
  startPromise: Promise<RuntimeStatus> | null
  /** The latest stop. A start waits it out, so the proxy and network a stop removes once docker stop returns are never the new pair's. */
  stopping: Promise<boolean> | null
  idleTimer: object | null
  imageCheck: Promise<Result<{ containerPort: number }>> | null
  artifactCheck: Promise<Result> | null
  /** Reset on every fresh `endLease`; counts retries within one continuous idle-stop attempt sequence. */
  idleStopAttempts: number
  /** Requests holding this container open. Idle-stop is armed only at zero, so a start with no traffic behind it still counts down. */
  activeLeases: number
  /** Bumped whenever a stop wipes `activeLeases`, so a holder can tell its lease was wiped with the container it was taken on. */
  leaseEpoch: number
  /** Epoch ms the armed idle-stop timer fires; cleared with the timer so a status read never reports a stale instant. */
  idleUntil?: number
  /** Whether this process already asked docker about a same-named container it did not start. Only an unclean exit leaves one, so after engined starts or stops it itself the map is truth and polling docker buys nothing. */
  adoptChecked: boolean
  /** The adoption in flight, which every reconcile awaits: deciding mid-adoption would start over, and remove, the container being adopted. */
  adoption: Promise<boolean> | null
  /** Epoch ms until which something outside this process wants this engine down; the local test tier takes one before loading llama or comfy, as the box has no room for two copies. */
  heldUntil?: number
}

export class RuntimeTable {
  private readonly runtimes = new Map<string, Runtime>()
  private readonly namePrefix: string
  private onStateChange: (id: string) => void = () => undefined

  private readonly clearTimer: (handle: object) => void

  constructor(
    namePrefix: string,
    clearTimer: (handle: object) => void = (h) => clearTimeout(h as Timer),
  ) {
    this.namePrefix = namePrefix
    this.clearTimer = clearTimer
  }

  onChange(listener: (id: string) => void): void {
    this.onStateChange = listener
  }

  /** The only place `state` is assigned, so a state reached by a later-added path is announced without it remembering to say so. A write of the same value is not a change. */
  transition(rt: Runtime, state: EngineState): void {
    if (rt.state === state) {
      return
    }
    rt.state = state
    this.onStateChange(rt.id)
  }

  get(id: string): Runtime | undefined {
    return this.runtimes.get(id)
  }

  /** The record for `id`, created in its resting state the first time it is asked for. */
  runtime(id: string): Runtime {
    let rt = this.runtimes.get(id)
    if (!rt) {
      rt = {
        id,
        containerName: `${this.namePrefix}${id}`,
        state: 'installed',
        hostPort: null,
        startPromise: null,
        stopping: null,
        idleTimer: null,
        imageCheck: null,
        artifactCheck: null,
        idleStopAttempts: 0,
        activeLeases: 0,
        leaseEpoch: 0,
        adoptChecked: false,
        adoption: null,
      }
      this.runtimes.set(id, rt)
    }
    return rt
  }

  delete(id: string): void {
    this.runtimes.delete(id)
  }

  all(): Runtime[] {
    return [...this.runtimes.values()]
  }

  status(id: string): RuntimeStatus {
    const rt = this.runtimes.get(id)
    if (!rt) {
      return { state: 'installed', private_url: null }
    }
    return {
      state: rt.state,
      private_url:
        rt.state === 'running' && rt.hostPort !== null ? `127.0.0.1:${rt.hostPort}` : null,
      fix: rt.fix,
      last_error: rt.lastError,
      active_leases: rt.state === 'running' ? rt.activeLeases : undefined,
      container_name: rt.containerName,
      lease_epoch: rt.leaseEpoch,
      ...(rt.heldUntil !== undefined && this.heldMsFor(id) > 0
        ? { held_until: new Date(rt.heldUntil).toISOString() }
        : {}),
      ...(rt.state === 'running' &&
      rt.activeLeases === 0 &&
      rt.idleTimer !== null &&
      rt.idleUntil !== undefined
        ? { idle_until: new Date(rt.idleUntil).toISOString() }
        : {}),
    }
  }

  cancelIdle(rt: Runtime): void {
    if (rt.idleTimer !== null) {
      this.clearTimer(rt.idleTimer)
      rt.idleTimer = null
    }
    rt.idleUntil = undefined
  }

  /** Everything that stops being true once the container no longer serves (countdown, state, port, leases). Shared by every path that learns it is gone: a surviving lease would pin the GPU, since `refreshIdle` will not arm while one is held. */
  markStopped(rt: Runtime): void {
    this.cancelIdle(rt)
    this.transition(rt, 'installed')
    rt.hostPort = null
    rt.activeLeases = 0
    rt.leaseEpoch += 1
  }

  /** Refuses to keep an engine down forever: a holder that dies mid-run (a test run, most likely) would wedge it. Re-holding extends. */
  heldMsFor(id: string): number {
    const until = this.runtimes.get(id)?.heldUntil
    return until === undefined ? 0 : Math.max(0, until - Date.now())
  }

  /** `runtime`, not a `get`: an engine that never started has no entry yet, and holding one down before its first start is exactly a second process's case. */
  holdFor(id: string, ttlMs: number): void {
    this.runtime(id).heldUntil = Date.now() + ttlMs
  }

  /** Ends a hold early. Idempotent: releasing one that has already expired is the state the caller wanted. */
  unhold(id: string): void {
    const rt = this.runtimes.get(id)
    if (rt) {
      rt.heldUntil = undefined
    }
  }
}
