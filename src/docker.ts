/**
 * Generic managed-engine lifecycle: start-on-demand behind a per-engine start lock,
 * force-remove-and-recreate on every start, port read-back, readiness and idle-stop.
 * Only `dockerExec` and `defaultProbe` touch a process or socket; parsing is pure.
 */

import process from 'node:process'
import { hostBindings, parseHostPort, specDigest } from './dockerArgs.ts'
import { ensureArtifactsChecked, ensureImageChecked } from './dockerChecks.ts'
import {
  findOrphan,
  pairRunning,
  type Result,
  readHostPort,
  readLogs,
  readResources,
  removePair,
  removeProxy,
  runContainer,
  stopPair,
} from './dockerCommands.ts'
import { defaultProbe, type Probe, pollReady } from './dockerReady.ts'
import type { PairReader } from './dockerSocket.ts'
import { HeldError } from './errors/held.ts'
import { StopFailedError } from './errors/stopFailed.ts'
import { binExec, type Exec } from './exec.ts'
import { errMessage, MS_PER_SECOND } from './records.ts'
import type { EngineResources } from './resources.ts'
import { type Runtime, type RuntimeStatus, RuntimeTable } from './runtimeTable.ts'
import type { RunnableContainerSpec } from './specTypes.ts'

/** The prefix on every container engined starts, so a stray one is identifiable by name alone. */
export const NAME_PREFIX = 'engined-'
/** A stuck idle-stop is retried this many times, at the same idle-stop cadence, before it is left to the next real request's `endLease` -- bounded so a persistently wedged daemon does not retry forever. */
const MAX_IDLE_STOP_RETRIES = 3
/**
 * What an adopted orphan counts down from when the finder had no engine config
 * (`probe` from a status GET). A floor: the first `start`/`endLease` re-arms from
 * `idle_stop_seconds`. Without it an orphan never dispatched to holds its GPU until restart.
 */
const ADOPTED_IDLE_STOP_SECONDS = 900

export const dockerExec: Exec = binExec('docker')

export type { Probe }

/** Schedules the idle-stop countdown; real timers unless a test drives it. */
export interface IdleTimers {
  set(fn: () => void, ms: number): object
  clear(handle: object): void
}

const realTimers: IdleTimers = { set: setTimeout, clear: (h) => clearTimeout(h as Timer) }

interface LifecycleOptions {
  idleStopSeconds: number
  readyTimeoutS: number
  /** The spec's own directory (shipped `engines/<id>`, or a `spec_dir` override). */
  specSource?: string
}

export class DockerLifecycle {
  private readonly table: RuntimeTable
  private readonly exec: Exec
  private readonly httpProbe: Probe
  private readonly readPair: PairReader | undefined
  private readonly timers: IdleTimers

  constructor(
    exec: Exec = dockerExec,
    httpProbe: Probe = defaultProbe,
    /** Container name prefix. Overridden only by the local tier: the default would name, and on teardown stop, an installed unit's containers. */
    namePrefix: string = NAME_PREFIX,
    /** `readPair` answers `pairRunning` without a CLI spawn; `timers` is the idle-stop clock. */
    opts: { readPair?: PairReader; timers?: IdleTimers } = {},
  ) {
    this.exec = exec
    this.httpProbe = httpProbe
    this.readPair = opts.readPair
    this.timers = opts.timers ?? realTimers
    this.table = new RuntimeTable(namePrefix, this.timers.clear)
  }

  /**
   * Fired when an engine's state changes. Set, not constructor-injected: a
   * lifecycle is built in two places (the registry and `createDoor`), and a
   * constructor argument is dropped by the second path.
   */
  onChange(listener: (id: string) => void): void {
    this.table.onChange(listener)
  }

  getStatus(id: string): RuntimeStatus {
    return this.table.status(id)
  }

  /** How long a hold on `id` still stands, in ms; zero when none does. */
  heldMsFor(id: string): number {
    return this.table.heldMsFor(id)
  }

  /**
   * Stops the engine and keeps it stopped for `ttlMs` so a second process can load
   * the same weights without racing for the pool; `start` refuses while held (a
   * caller can wait or fail, where an OOM takes the whole box).
   */
  async hold(id: string, ttlMs: number): Promise<void> {
    // Set before the stop so a start arriving during docker's grace period is
    // refused rather than relaunching the engine the hold is removing.
    this.table.holdFor(id, ttlMs)
    const status = await this.stop(id)
    if (status.state === 'running' || status.state === 'warming') {
      this.table.unhold(id)
      throw new StopFailedError(id, status.last_error ?? 'docker stop failed')
    }
  }

  /** Ends a hold early. Idempotent: releasing one that has already expired is the state the caller wanted. */
  unhold(id: string): void {
    this.table.unhold(id)
  }

  /** Takes a lease holding the container open for one request. Every path must reach `endLease` exactly once: an unreleased lease pins the GPU, as nothing else re-arms the countdown. */
  beginLease(id: string): void {
    const rt = this.table.get(id)
    if (rt?.state !== 'running') {
      return
    }
    rt.activeLeases += 1
    this.table.cancelIdle(rt)
  }

  /** Releases one lease. The countdown re-arms only once the last one is gone, so it can never fire mid-request. */
  endLease(id: string, idleStopSeconds: number): void {
    const rt = this.table.get(id)
    if (rt?.state !== 'running') {
      return
    }
    rt.activeLeases = Math.max(0, rt.activeLeases - 1)
    this.refreshIdle(rt, idleStopSeconds)
  }

  /** Re-arms the countdown whenever nothing holds the container, on every start too: an engine warmed by `POST /v1/engines/:id/start` and never dispatched to has no lease to end. */
  private refreshIdle(rt: Runtime, idleStopSeconds: number): void {
    this.table.cancelIdle(rt)
    if (rt.activeLeases > 0 || rt.state !== 'running') {
      return
    }
    rt.idleStopAttempts = 0
    this.armIdleStop(rt, idleStopSeconds)
  }

  /** A failed `docker stop` leaves the container running with no traffic to retry, so this re-arms itself up to `MAX_IDLE_STOP_RETRIES`. */
  private armIdleStop(rt: Runtime, idleStopSeconds: number): void {
    rt.idleUntil = Date.now() + idleStopSeconds * MS_PER_SECOND
    rt.idleTimer = this.timers.set(() => {
      rt.idleTimer = null
      rt.idleUntil = undefined
      this.stopContainer(rt)
        .then((stopped) => {
          if (!stopped && rt.idleStopAttempts < MAX_IDLE_STOP_RETRIES) {
            rt.idleStopAttempts += 1
            this.armIdleStop(rt, idleStopSeconds)
          }
        })
        .catch((err: unknown) => {
          rt.lastError = errMessage(err)
        })
    }, idleStopSeconds * MS_PER_SECOND)
  }

  /**
   * Concurrent calls for a stopped engine share one in-flight start.
   * `opts.specSource` is the spec's directory; optional only so tests without a
   * `build`-obtain spec can omit it.
   */
  async start(
    id: string,
    spec: RunnableContainerSpec,
    opts: LifecycleOptions,
  ): Promise<RuntimeStatus> {
    const heldMs = this.table.heldMsFor(id)
    if (heldMs > 0) {
      throw new HeldError(id, heldMs)
    }
    const rt = this.table.runtime(id)
    this.table.cancelIdle(rt)
    // Neither trust the map (a crashed or removed container is a corpse) nor
    // start blindly (it may destroy an earlier process's container): reconcile decides.
    const reconciled = await this.reconcile(id, spec, opts.idleStopSeconds)
    if (reconciled.state === 'running' && rt.hostPort !== null) {
      this.refreshIdle(rt, opts.idleStopSeconds)
      return { ...this.table.status(id), launched: false, adopted: reconciled.adopted }
    }
    if (rt.startPromise !== null) {
      // `launched` is per caller; reading it off the shared promise would hand every joiner `true`.
      return { ...(await rt.startPromise), launched: false }
    }
    const promise = this.doStart(id, rt, spec, opts)
      .then(() => {
        this.refreshIdle(rt, opts.idleStopSeconds)
        return this.table.status(id)
      })
      .catch((err: unknown) => {
        this.fail(id, rt, errMessage(err))
        throw err
      })
      .finally(() => {
        rt.startPromise = null
      })
    rt.startPromise = promise
    return { ...(await promise), launched: true }
  }

  /**
   * The one seam where docker, not this map, decides what is true. The map goes
   * stale when a container is killed from outside, and is empty at startup so an
   * orphan left by an unclean exit is invisible. A transient HTTP failure against
   * a live container leaves the record alone.
   *
   * `spec` enables adoption; a caller reconciling an engine it believes running
   * omits it, and with it `idleStopSeconds`, which only adoption spends.
   */
  async reconcile(
    id: string,
    spec?: RunnableContainerSpec,
    idleStopSeconds?: number,
  ): Promise<RuntimeStatus> {
    const rt = this.table.get(id)
    if (!rt) {
      return this.table.status(id)
    }
    if (rt.adoption !== null) {
      await rt.adoption
      return this.table.status(id)
    }
    // `warming` is a start this process is driving; its container may not
    // exist yet, so asking docker would report a live start as dead.
    if (rt.state === 'warming') {
      return this.table.status(id)
    }
    if (rt.state === 'running') {
      // Whatever holds this name is this process's own from here on.
      rt.adoptChecked = true
      if ((await pairRunning(this.exec, rt.containerName, this.readPair)) === false) {
        // Before the record changes, so a start this marking lets in cannot have its new pair stopped.
        await stopPair(this.exec, rt.containerName)
        this.table.markStopped(rt)
      }
      return this.table.status(id)
    }
    if (spec !== undefined && !rt.adoptChecked) {
      rt.adoptChecked = true
      rt.adoption = this.adopt(rt, spec, idleStopSeconds ?? ADOPTED_IDLE_STOP_SECONDS)
      try {
        if (await rt.adoption) {
          return { ...this.table.status(id), adopted: true }
        }
      } finally {
        rt.adoption = null
      }
    }
    return this.table.status(id)
  }

  /**
   * A container running under this engine's name that this process did not start
   * (only an unclean exit leaves one, and destroying it then is worst: it is still serving).
   *
   * Adopted only when its launch is byte-identical to the current spec, a host
   * binding is published, and its readiness probe answers; otherwise recreated
   * (an old image or argv serves a configuration engined no longer offers), and
   * the recreate is announced. An adopted container counts down like a started
   * one: adoption happens once per process, so nothing else arms it.
   */
  private async adopt(
    rt: Runtime,
    spec: RunnableContainerSpec,
    idleStopSeconds: number,
  ): Promise<boolean> {
    const found = await findOrphan(this.exec, rt.containerName)
    if (found === null) {
      return false
    }
    if (found.digest !== specDigest(spec)) {
      this.declineAdoption(
        rt,
        found.digest === ''
          ? 'it carries no spec digest, so what it was launched from cannot be established'
          : 'its launch does not match the spec now in force',
      )
      return false
    }
    const hostPort = found.ports === null ? null : parseHostPort(hostBindings(found.ports))
    if (hostPort === null) {
      this.declineAdoption(rt, 'no port proxy started with it publishes a host binding')
      return false
    }
    // One attempt, not the start-path poll: a container that has been up long
    // enough to be an orphan is either answering now or is not worth keeping,
    // and this runs on the GET that every operator poll makes.
    if (!(await pollReady(this.httpProbe, hostPort, spec.ready, Date.now()))) {
      this.declineAdoption(rt, `${spec.ready.path} did not answer`)
      return false
    }
    if (rt.state === 'warming' || rt.state === 'running') {
      return false
    }
    rt.hostPort = hostPort
    this.table.transition(rt, 'running')
    this.refreshIdle(rt, idleStopSeconds)
    return true
  }

  private declineAdoption(rt: Runtime, reason: string): void {
    process.stderr.write(
      `${rt.containerName}: left running by an unclean exit and will be replaced on the next start -- ${reason}\n`,
    )
  }

  /** Reports what an engine's artifacts say, without starting it. */
  async probe(
    id: string,
    spec: RunnableContainerSpec,
    specSource?: string,
    idleStopSeconds?: number,
  ): Promise<RuntimeStatus> {
    const rt = this.table.runtime(id)
    // `running`/`installed` are only believed here: the map outlives a dead container
    // and is empty for one an unclean exit left running. Both go to docker first;
    // whatever reconcile leaves not running falls through to the installability check.
    const reconciled = await this.reconcile(id, spec, idleStopSeconds)
    if (reconciled.state === 'running' || reconciled.state === 'warming') {
      return reconciled
    }
    const checked = await this.checkInstallable(id, rt, spec, specSource)
    if (!checked.ok) {
      return checked.status
    }
    this.table.transition(rt, 'installed')
    rt.fix = undefined
    rt.lastError = undefined
    return this.table.status(id)
  }

  /** Image then artifacts, in that order: an absent image is the cheaper and more likely fault, and its error names the pull. */
  private async checkInstallable(
    id: string,
    rt: Runtime,
    spec: RunnableContainerSpec,
    specSource?: string,
  ): Promise<{ ok: true; containerPort: number } | { ok: false; status: RuntimeStatus }> {
    const image = await ensureImageChecked(this.exec, rt, spec, specSource)
    if (!image.ok) {
      return { ok: false, status: this.fail(id, rt, image.error, image.fix) }
    }
    const artifacts = await ensureArtifactsChecked(this.exec, rt, spec)
    if (!artifacts.ok) {
      return { ok: false, status: this.fail(id, rt, artifacts.error, artifacts.fix) }
    }
    return { ok: true, containerPort: image.containerPort }
  }

  private fail(id: string, rt: Runtime, error: string, fix?: string): RuntimeStatus {
    this.table.transition(rt, 'unavailable')
    rt.fix = fix
    rt.lastError = error
    return this.table.status(id)
  }

  private async doStart(
    id: string,
    rt: Runtime,
    spec: RunnableContainerSpec,
    opts: LifecycleOptions,
  ): Promise<RuntimeStatus> {
    this.table.transition(rt, 'warming')
    rt.fix = undefined
    rt.lastError = undefined

    const checked = await this.checkInstallable(id, rt, spec, opts.specSource)
    if (!checked.ok) {
      return checked.status
    }
    await rt.stopping?.catch(() => false) // whatever its outcome, removePair takes over
    const ran = await runContainer(this.exec, rt.containerName, spec, checked.containerPort)
    if (!ran.ok) {
      return await this.failAfterRun(id, rt, ran.error)
    }
    if (rt.state !== 'warming') {
      return await this.abandon(id, rt)
    }
    const hostPort = await readHostPort(this.exec, rt.containerName, checked.containerPort)
    if (hostPort === null) {
      return await this.failAfterRun(
        id,
        rt,
        `${rt.containerName}: docker port returned no host binding`,
      )
    }
    const ready = await pollReady(
      this.httpProbe,
      hostPort,
      spec.ready,
      Date.now() + opts.readyTimeoutS * MS_PER_SECOND,
    )
    if (rt.state !== 'warming') {
      return await this.abandon(id, rt)
    }
    if (!ready) {
      return await this.failAfterRun(
        id,
        rt,
        `${rt.containerName}: ${spec.ready.path} did not reach ${spec.ready.status} within ${opts.readyTimeoutS}s`,
      )
    }

    rt.hostPort = hostPort
    this.table.transition(rt, 'running')
    rt.imageCheck = null
    rt.artifactCheck = null
    return this.table.status(id)
  }

  /** A start that fails after `docker run` must not leave the container holding its GPU while the record says it is down. */
  private async failAfterRun(id: string, rt: Runtime, error: string): Promise<RuntimeStatus> {
    await removePair(this.exec, rt.containerName)
    return this.fail(id, rt, error)
  }

  /** A stop or hold landed while this start was in flight: it won, so the pair this start made must not outlive it. */
  private async abandon(id: string, rt: Runtime): Promise<RuntimeStatus> {
    await removePair(this.exec, rt.containerName)
    return this.table.status(id)
  }

  /**
   * A failed `docker stop` leaves the real state (running) alone and records why;
   * returns whether it stopped. The record leaves `running` before `docker stop`
   * is issued: the stop waits out the SIGTERM grace, and a reader meanwhile would
   * take a lease on a `private_url` about to die.
   */
  private stopContainer(rt: Runtime): Promise<boolean> {
    rt.stopping = this.stopEngine(rt)
    return rt.stopping
  }

  private async stopEngine(rt: Runtime): Promise<boolean> {
    const priorState = rt.state
    const priorPort = rt.hostPort
    this.table.markStopped(rt)
    const res = await this.exec(['stop', rt.containerName])
    if (res.exitCode !== 0) {
      rt.lastError = res.stderr.trim() || `docker stop failed for ${rt.containerName}`
      // A start that arrived during the grace has already replaced everything
      // `markStopped` cleared; only an untouched record may be handed back the
      // truth it held before the attempt.
      if (rt.state === 'installed' && rt.hostPort === null) {
        rt.hostPort = priorPort
        this.table.transition(rt, priorState)
      }
      return false
    }
    // Only now: a failed stop leaves the engine serving, which still needs its proxy.
    await removeProxy(this.exec, rt.containerName)
    rt.lastError = undefined
    return true
  }

  /** `docker logs --tail`, stdout and stderr merged. Keyed off the deterministic container name, not the runtime map, so a previous engined's engine still has logs. */
  async logs(id: string, tail: number): Promise<Result<{ lines: string[] }>> {
    return await readLogs(this.exec, this.table.runtime(id).containerName, tail)
  }

  /** What the container holds right now, in one `docker exec`. Only meaningful while running: a stopped engine has no processes or cgroup, which differs from "holds nothing". */
  async resources(id: string): Promise<Result<{ resources: EngineResources }>> {
    const rt = this.table.get(id)
    return rt?.state === 'running'
      ? await readResources(this.exec, rt.containerName)
      : { ok: false, error: `"${id}" is not running` }
  }

  /** Operator-driven stop down the idle-stop path, so it cancels the pending countdown and resets the leases. */
  async stop(id: string): Promise<RuntimeStatus> {
    const rt = this.table.get(id)
    await (rt?.state === 'running' || rt?.state === 'warming' ? this.stopContainer(rt) : undefined)
    return this.table.status(id)
  }

  /** A stop that fails keeps the runtime and rejects, so `shutdown` can still reach a container this process could not kill. */
  async removeEngine(id: string): Promise<void> {
    const rt = this.table.get(id)
    if (!rt) {
      return
    }
    if ((rt.state === 'running' || rt.state === 'warming') && !(await this.stopContainer(rt))) {
      throw new Error(rt.lastError ?? `docker stop failed for ${rt.containerName}`)
    }
    this.table.delete(id)
  }

  /** Stops every container this process started. Rejects if any stop failed. */
  async shutdown(): Promise<void> {
    const live = this.table.all().filter((rt) => rt.state === 'running' || rt.state === 'warming')
    const ok = await Promise.all(live.map((rt) => this.stopContainer(rt)))
    const errors = live.flatMap((rt, i) =>
      ok[i] ? [] : [rt.lastError ?? `docker stop failed for ${rt.containerName}`],
    )
    if (errors.length > 0) {
      throw new Error(errors.join('; '))
    }
  }
}
