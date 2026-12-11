import type { DockerLifecycle } from './docker.ts'
import { MS_PER_SECOND } from './records.ts'

/**
 * Defers an engine's idle-stop for a bounded time by holding one lease of its
 * own per engine, ended by a timer: a later, longer ask extends it and a
 * shorter one is ignored.
 */
export class KeepWarm {
  private readonly keeps = new Map<
    string,
    { until: number; timer: ReturnType<typeof setTimeout> }
  >()
  private readonly lifecycle: DockerLifecycle
  private readonly idleStopOf: (id: string) => number | undefined

  /** `idleStopOf` is the engine's own `idle_stop_seconds`, read when the deferral ends. */
  constructor(lifecycle: DockerLifecycle, idleStopOf: (id: string) => number | undefined) {
    this.lifecycle = lifecycle
    this.idleStopOf = idleStopOf
  }

  /** The instant the deferral ends, or `undefined` when the engine is not running (nothing to keep). */
  keep(id: string, seconds: number): number | undefined {
    const idleStopSeconds = this.idleStopOf(id)
    if (idleStopSeconds === undefined || this.lifecycle.getStatus(id).state !== 'running') {
      return undefined
    }
    const until = Date.now() + seconds * MS_PER_SECOND
    const held = this.keeps.get(id)
    if (held === undefined) {
      this.lifecycle.beginLease(id)
    } else {
      if (held.until >= until) {
        return held.until
      }
      clearTimeout(held.timer)
    }
    const timer = setTimeout(() => {
      this.keeps.delete(id)
      this.lifecycle.endLease(id, idleStopSeconds)
    }, seconds * MS_PER_SECOND)
    timer.unref?.()
    this.keeps.set(id, { until, timer })
    return until
  }

  stop(): void {
    for (const { timer } of this.keeps.values()) {
      clearTimeout(timer)
    }
    this.keeps.clear()
  }
}
