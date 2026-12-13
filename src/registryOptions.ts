/** What an `EngineRegistry` is built with; everything past the engines root is injectable for tests. */

import type { AgenticProbeRunner } from './agenticProbe.ts'
import type { ObservedVersion } from './agentVersion.ts'
import type { QueueFetch, ReleaseFetch } from './comfyQueue.ts'
import type { DockerLifecycle, Probe } from './docker.ts'
import type { Exec } from './exec.ts'
import type { Inventory } from './inventory.ts'

export interface RegistryOptions {
  /** Root of the shipped `engines/` directory, passed straight through to `loadSpec`. */
  enginesRoot: string
  bunx: string
  /** Injected together so the image probe below agrees with a test's fake lifecycle. */
  exec?: Exec
  probe?: Probe
  lifecycle?: DockerLifecycle
  /** Overridable for tests: a fast interval against a fake `/queue` response. */
  queueFetch?: QueueFetch
  releaseFetch?: ReleaseFetch
  comfyPollIntervalMs?: number
  /** Absent by default: an agentic-cli engine whose pin has never been proved stays `unavailable` until one is injected. */
  agenticProbeRunner?: AgenticProbeRunner
  /** The door's live launch nonces, in which a round-trip probe's launch is registered while it runs. A registry built without the set still scopes the probe's URL, but a probe calling back is refused as unknown. */
  launchNonces?: Set<string>
  /** Overridable for tests: an agent's actual running version, checked against the proved one on every status poll. Real subprocess only for an agent that resolves its own binary (cursor); an npm-pinned one's `bunx` pin is already the observed version. */
  observeAgentVersion?: (agent: string, configuredVersion: string) => Promise<ObservedVersion>
  /** Defaults per-engine under the writable state dir; must be the path the door hands `LlamaRouter` for that engine id, since one writes the file the other mounts. Tests override. */
  presetHostPath?: string
  /** Provider catalog cache. Tests pass a pre-filled instance; production builds one in `createDoor`. */
  inventory?: Inventory
}
