/** The version-proof gate an agentic-cli engine's status passes through: a never-proved binary reports `unavailable`, not served on faith. Holds the probe and version-observation caches that keep a status poll from spawning an agent each time. */

import { realpathSync, statSync } from 'node:fs'
import { pruneAgentInstallCaches } from './agentCaches.ts'
import {
  type AgenticProbeOutcome,
  type AgenticProbeRunner,
  agentBinaryUnresolvedFix,
  noAgentVersionConfiguredFix,
  noProbeRunnerConfiguredFix,
  probeFailedFix,
  readVerifiedVersion,
  writeVerifiedVersion,
} from './agenticProbe.ts'
import { agentCli } from './agents.ts'
import type { ObservedVersion } from './agentVersion.ts'
import { baseStatus } from './engineEntries.ts'
import { errMessage } from './records.ts'
import type { EngineStatus } from './responses.ts'
import type { AgenticSpec } from './specTypes.ts'
import type { Config, EngineEntry } from './types.ts'

export type ObserveAgentVersion = (
  agent: string,
  configuredVersion: string,
) => Promise<ObservedVersion>

function observationKey(agent: string, configuredVersion: string): string {
  const resolveBinary = agentCli(agent)?.resolveBinary
  if (resolveBinary === undefined) {
    return configuredVersion
  }
  try {
    const binary = realpathSync(resolveBinary())
    return `${binary}:${statSync(binary).mtimeMs}`
  } catch {
    return configuredVersion
  }
}

export type AgenticGateOptions = {
  runner: AgenticProbeRunner | undefined
  observeAgentVersion: ObserveAgentVersion
  /** Config as it stands now — a pin added while a probe runs must still be kept. */
  currentConfig?: () => Config
}

/** The just-proved version plus every `agent_version` the current config pins. */
function keepInstallVersions(config: Config, proved: string): ReadonlySet<string> {
  const keep = new Set<string>([proved])
  for (const engine of config.engines) {
    if (engine.agent_version !== undefined && engine.agent_version !== '') {
      keep.add(engine.agent_version)
    }
  }
  return keep
}

export class AgenticGate {
  private readonly runner: AgenticProbeRunner | undefined
  private readonly observeAgentVersion: ObserveAgentVersion
  private readonly currentConfig: (() => Config) | undefined
  /** Per-engine agentic-probe cache/dedupe; see `runProbe`. */
  private readonly probeState = new Map<
    string,
    { version: string; outcome?: AgenticProbeOutcome; promise?: Promise<AgenticProbeOutcome> }
  >()
  /** Last version observation per agentic engine id, and the one refresh in flight for it; see `observedVersion`. */
  private readonly versionObservations = new Map<
    string,
    { configured: string; last?: ObservedVersion; inFlight?: Promise<ObservedVersion> }
  >()

  constructor(opts: AgenticGateOptions) {
    this.runner = opts.runner
    this.observeAgentVersion = opts.observeAgentVersion
    this.currentConfig = opts.currentConfig
  }

  /**
   * The floor is version-scoped, so what must match the last-proved version is what the binary reports NOW (`observeAgentVersion`), not the configured pin:
   * a self-updating agent with no pin mechanism (cursor) drifts between polls, and a proof for a binary that no longer exists proves nothing.
   * Re-verification runs only when the observed version differs from the last proved; a FAILED pin is cached per version too, and polls racing on
   * one unproved version share one in-flight probe (`runProbe`).
   */
  async status(
    engine: EngineEntry,
    spec: AgenticSpec,
    fresh: boolean,
    config: Config,
  ): Promise<EngineStatus> {
    const base = baseStatus(engine, spec, config.routes)
    const provable = await this.provableVersion(engine, spec.agent, fresh)
    if ('fix' in provable) {
      return { ...base, state: 'unavailable', fix: provable.fix }
    }
    const { version } = provable
    const proved = readVerifiedVersion(engine.id)
    if (proved === version) {
      return { ...base, state: 'installed' }
    }
    if (this.runner === undefined) {
      return {
        ...base,
        state: 'unavailable',
        fix: noProbeRunnerConfiguredFix(engine.id, version, proved),
      }
    }
    const outcome = await this.runProbe(engine, { version, agent: spec.agent }, this.runner)
    if (!outcome.ok) {
      return {
        ...base,
        state: 'unavailable',
        fix: probeFailedFix({
          engineId: engine.id,
          observed: version,
          proved,
          failedProbe: outcome.failedProbe ?? 'unknown',
          detail: outcome.detail,
        }),
      }
    }
    writeVerifiedVersion(engine.id, version)
    pruneAgentInstallCaches(
      spec.agent,
      keepInstallVersions(this.currentConfig?.() ?? config, version),
    )
    this.probeState.delete(engine.id)
    return { ...base, state: 'installed' }
  }

  /** The version the agent's binary reports right now, or the `fix` naming why nothing can be proved; three ways to have none and one to have one, hence not inline. */
  private async provableVersion(
    engine: EngineEntry,
    agent: string,
    fresh: boolean,
  ): Promise<{ version: string } | { fix: string }> {
    if (engine.agent_version === undefined) {
      return { fix: noAgentVersionConfiguredFix(engine.id) }
    }
    const observed = await this.observedVersion(engine.id, agent, engine.agent_version, fresh)
    if (!observed.ok) {
      return { fix: agentBinaryUnresolvedFix(engine.id, observed.error ?? 'unknown') }
    }
    return observed.version === undefined
      ? { fix: agentBinaryUnresolvedFix(engine.id, 'no version reported') }
      : { version: observed.version }
  }

  /**
   * An agent resolving its own binary observes its version by running it, and cursor reaches the network on `--version`: a stall nothing here bounds.
   * A launch pays it regardless (`proveAgenticPin` runs before every call; a stale read would let a self-updated binary run on the old proof).
   * A listing answers from the last observation for the current binary key, one observation in flight per key, so a stalled binary cannot accumulate a spawn per poll.
   * Keyed by the binary's realpath and mtime when the agent resolves its own file (cursor: versions/<ver>/), else by the configured pin. A successful
   * observation of a binary key is final until the binary changes; a failed one is retried; a pin key spawns nothing, so it refreshes every call.
   */
  private observedVersion(
    engineId: string,
    agent: string,
    configuredVersion: string,
    fresh: boolean,
  ): Promise<ObservedVersion> {
    const key = observationKey(agent, configuredVersion)
    const cached = this.versionObservations.get(engineId)
    const state = cached?.configured === key ? cached : { configured: key }
    this.versionObservations.set(engineId, state)
    if (state.last?.ok === true && key !== configuredVersion) {
      return Promise.resolve(state.last)
    }
    state.inFlight ??= this.observeAgentVersion(agent, configuredVersion)
      .catch((err): ObservedVersion => ({ ok: false, error: errMessage(err) }))
      .then((observed) => {
        state.last = observed
        state.inFlight = undefined
        return observed
      })
    return fresh || state.last === undefined ? state.inFlight : Promise.resolve(state.last)
  }

  /**
   * One real probe per (engine, pin) in flight: a pin being probed hands every caller the same promise, a failed pin the cached outcome with no runner call.
   * Keyed by version, so a pin bump (the only way to re-arm this gate) misses the cache.
   */
  private runProbe(
    engine: EngineEntry,
    { version, agent }: { version: string; agent: string },
    runner: AgenticProbeRunner,
  ): Promise<AgenticProbeOutcome> {
    const cached = this.probeState.get(engine.id)
    if (cached?.version === version) {
      if (cached.promise !== undefined) {
        return cached.promise
      }
      if (cached.outcome) {
        return Promise.resolve(cached.outcome)
      }
    }
    const promise = runner(version, agent).then((outcome) => {
      this.probeState.set(engine.id, {
        version,
        outcome: outcome.ok ? undefined : outcome,
      })
      return outcome
    })
    this.probeState.set(engine.id, { version, promise })
    return promise
  }
}
