/** Which model a container-kind engine was started for, and the guard that keeps a start asking for another from stopping a container a request holds. */

import type { DockerLifecycle } from './docker.ts'
import { EngineBusyError } from './errors/engineBusy.ts'
import { FatalError } from './errors/fatal.ts'
import { MODELS_CONTAINER_PATH } from './llamaSpec.ts'
import { routeForHop } from './routeAddress.ts'
import { mergeEnv } from './spec.ts'
import type { RunnableContainerSpec } from './specTypes.ts'
import type { ResolvedRoute } from './types.ts'

/** The `-m <path>` pair in a stt engine's command rewritten to a route's weights file (the token differing between `@/whisper/small.en` and `medium.en`). An absent pair is a spec that takes no model file: a startup mistake. */
function withModelFile(spec: RunnableContainerSpec, filename: string): RunnableContainerSpec {
  const idx = spec.command.indexOf('-m')
  if (idx === -1 || spec.command[idx + 1] === undefined) {
    throw new FatalError(
      `image "${spec.image}": no "-m <path>" pair in its command to substitute a model into`,
    )
  }
  const command = [...spec.command]
  command[idx + 1] = `${MODELS_CONTAINER_PATH}/${filename}`
  return { ...spec, command }
}

/** How a route's weights file reaches the container: the env var in `route_file_env`, else a stt engine's `-m`. Any other spec is returned unchanged (config refuses `filename` on one). */
function withRouteFile(spec: RunnableContainerSpec, filename: string): RunnableContainerSpec {
  if (spec.route_file_env !== undefined) {
    return {
      ...spec,
      env: mergeEnv(spec.env, { [spec.route_file_env]: `${MODELS_CONTAINER_PATH}/${filename}` }),
    }
  }
  return spec.kind === 'stt' ? withModelFile(spec, filename) : spec
}

/** The spec a start for `model` on `id` runs: the engine's own with the weights file swapped for the route's. No model takes the first enabled route's file (the spec's `-m` default may be weights never downloaded); throws when a requested model has no route. */
export function specForModel(
  spec: RunnableContainerSpec,
  routes: readonly ResolvedRoute[],
  id: string,
  model: string | undefined,
): RunnableContainerSpec {
  if (model === undefined) {
    const first = routes.find(
      (r) => r.engine === id && r.disabled !== true && r.filename !== undefined,
    )
    return first?.filename === undefined ? spec : withRouteFile(spec, first.filename)
  }
  const route = routeForHop(routes, id, model)
  if (route === undefined) {
    throw new Error(`model "${model}" not found on "${id}"`)
  }
  return route.filename === undefined ? spec : withRouteFile(spec, route.filename)
}

export class ModelResidency {
  private readonly lifecycle: DockerLifecycle
  /** The model each container engine's start last requested (whisper only today); no entry means a plain warm start, i.e. unknown rather than a model id. */
  private readonly resident = new Map<string, string | undefined>()
  /** Starts inside their container work per engine: a lease is taken only after `start` RETURNS and its last step is a multi-round-trip status probe, so a competing switch in that window sees zero leases and would stop a container under an admitted request. */
  private readonly inFlight = new Map<string, number>()

  constructor(lifecycle: DockerLifecycle) {
    this.lifecycle = lifecycle
  }

  /** Stops the running container when `model` differs from the resident one so `lifecycle.start` recreates it. Refuses with `EngineBusyError` while a request holds it: a warm is an optimization, and killing a request in flight for it is worse than warming late. */
  async stopForSwitch(id: string, model: string | undefined): Promise<void> {
    if (model === undefined || this.resident.get(id) === model) {
      return
    }
    if ((this.inFlight.get(id) ?? 0) > 0) {
      throw new EngineBusyError(
        `engine "${id}" is starting for another request; switching to model "${model}" would stop it under a request already admitted`,
      )
    }
    const current = this.lifecycle.getStatus(id)
    if ((current.active_leases ?? 0) > 0) {
      throw new EngineBusyError(
        `engine "${id}" is serving ${current.active_leases} active request(s); switching to model "${model}" would stop them mid-flight`,
      )
    }
    // Claimed before the stop: the record names the model this start commits to, so a racing start sees the switch decided.
    this.resident.set(id, model)
    if (current.state === 'running') {
      await this.lifecycle.stop(id)
    }
  }

  enter(id: string): void {
    this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1)
  }

  /** The `finally` half of `enter`: the entry is dropped at zero rather than left holding a 0. */
  leave(id: string): void {
    const left = (this.inFlight.get(id) ?? 1) - 1
    if (left > 0) {
      this.inFlight.set(id, left)
    } else {
      this.inFlight.delete(id)
    }
  }

  started(id: string, model: string | undefined): void {
    this.resident.set(id, model)
  }
}
