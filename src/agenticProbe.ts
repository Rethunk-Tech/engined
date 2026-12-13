/** Proving an agentic CLI is the version its engine pins. A proof is version-specific and recorded per engine, so the read-only floor is claimed only for the version that answered. */

import { readFileSync } from 'node:fs'
import type { AgentTarget } from './agents.ts'
import { launchScopedBaseUrl } from './launchNonce.ts'
import { stateDir, writeFileAtomic } from './paths.ts'
import { localRoutesOf } from './routeAddress.ts'
import type { Config } from './types.ts'

/** The read-only floor is version-specific, so a proof covers only its version. One file per engine, mirroring the llama preset's directory shape under the state directory. */
export const agenticVerifiedDir = (engineId: string): string => `${stateDir()}/agentic/${engineId}`
export const verifiedVersionPath = (engineId: string): string =>
  `${agenticVerifiedDir(engineId)}/verified_version`

export function readVerifiedVersion(engineId: string): string | undefined {
  try {
    return readFileSync(verifiedVersionPath(engineId), 'utf8').trim()
  } catch {
    // No file yet, or an unreadable one: this engine has no proved version.
  }
  return undefined
}

export function writeVerifiedVersion(engineId: string, version: string): void {
  writeFileAtomic(verifiedVersionPath(engineId), version)
}

export interface AgenticProbeOutcome {
  ok: boolean
  /** Which probe failed -- e.g. "byte-identical" or "no-hook-fires". Present only when `ok` is false. */
  failedProbe?: string
  /** Why that probe failed, when it can say. */
  detail?: string
}

/** Runs the two probes: a create-a-file completion (worktree-hashed before and after) and a planted `UserPromptSubmit` hook checked for silence. Injected because each run is a real billed call to Anthropic. */
export type AgenticProbeRunner = (
  agentVersion: string,
  /** From the spec, never the engine entry: the floor is a property of the agent. */
  agent: string,
  /** Where a real model-answer probe would dial, if free (`roundTripTargetFor`). Absent when the route leaves the box (claude, cursor): a status poll must not pay a third party. Present for opencode, whose `local` upstream runs on this box's GPU. */
  roundTrip?: AgentTarget,
) => Promise<AgenticProbeOutcome>

/** The one route on `engineId` that names a model and keeps its prompt on this box, or `undefined`. `local` egress is the same marker opencode's route uses for "does not leave the machine". */
export function roundTripTargetFor(
  engineId: string,
  config: Config,
  nonce: string,
): AgentTarget | undefined {
  const route = localRoutesOf(config.routes, engineId).find(
    (r) => !r.disabled && r.model !== undefined,
  )
  if (route?.model === undefined) {
    return undefined
  }
  // `wire_model` first, for the same reason the real launch dials it: this
  // route's own segment names the agent, so handing it back points the child
  // at itself rather than at a model that answers.
  return {
    // The launch-scoped surface a caller's agentic dispatch gets: a probe spawns a real agent, so
    // the hop reaching back here must carry the same nonce or recursion control has a hole.
    baseUrl: launchScopedBaseUrl(config.listen_port, nonce),
    model: route.wire_model ?? route.model,
  }
}

export function noAgentVersionConfiguredFix(engineId: string): string {
  return `engine "${engineId}" is agentic-cli with no agent_version configured`
}

/** The binary itself could not be identified at all -- `resolveBinary` threw, or `--version` printed nothing. Distinct from a version mismatch: there is no "observed" version to compare here. */
export function agentBinaryUnresolvedFix(engineId: string, reason: string): string {
  return `engine "${engineId}" agent binary could not be resolved: ${reason}`
}

/** `proved` is `readVerifiedVersion`'s return: `undefined` for an engine never probed, another string for a binary that drifted (a self-update). Both name `observed`; only drift names the stale proof, to explain why a box that worked yesterday stopped. */
export function noProbeRunnerConfiguredFix(
  engineId: string,
  observed: string,
  proved: string | undefined,
): string {
  if (proved === undefined) {
    return `engine "${engineId}" pin ${observed} has not been proved and no agentic probe runner is configured`
  }
  return `engine "${engineId}" binary reports version ${observed}, but its read-only floor was last proved for ${proved} -- a self-updated binary invalidates that proof, and no agentic probe runner is configured to re-prove it`
}

export function probeFailedFix({
  engineId,
  observed,
  proved,
  failedProbe,
  detail,
}: {
  engineId: string
  observed: string
  proved: string | undefined
  failedProbe: string
  detail: string | undefined
}): string {
  const why = detail === undefined ? '' : `: ${detail}`
  if (proved === undefined) {
    return `engine "${engineId}" pin ${observed} failed the "${failedProbe}" probe${why}`
  }
  return `engine "${engineId}" binary reports version ${observed}, but its read-only floor was last proved for ${proved} -- re-proving for ${observed} failed the "${failedProbe}" probe${why}`
}
