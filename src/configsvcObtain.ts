/**
 * `POST /api/shipped/:id/obtain?file=NAME`: fetches one of a shipped engine's pinned
 * weights into its default models folder, plus any file the engine always needs, so
 * the Starter can offer an engine before any config names it.
 */
import { basename } from 'node:path'
import type { ConfigsvcDeps } from './configsvcApi.ts'
import { shippedEngines } from './configsvcShipped.ts'
import { DEFAULT_IDLE_STOP_SECONDS, DEFAULT_READY_TIMEOUT_S } from './engineEntries.ts'
import { jsonError, STATUS_CONFLICT, STATUS_NOT_FOUND } from './http.ts'
import { missing, type ObtainRunner, obtainStream } from './obtain.ts'
import { errMessage } from './records.ts'
import { loadSpec } from './spec.ts'
import { isContainerSpec } from './specTypes.ts'

const running = new Set<string>()

export function obtainShipped(
  req: Request,
  deps: ConfigsvcDeps,
  id: string,
  runner?: ObtainRunner,
): Response {
  const file = new URL(req.url).searchParams.get('file') ?? ''
  const shipped = shippedEngines(deps.enginesRoot, deps.modelsHome).find((e) => e.id === id)
  if (shipped?.models_path === undefined || !shipped.downloads.includes(file)) {
    return jsonError(STATUS_NOT_FOUND, `engine "${id}" ships no download named "${file}"`)
  }
  let spec: ReturnType<typeof loadSpec>['spec']
  try {
    ;({ spec } = loadSpec(
      {
        id,
        args: {},
        idle_stop_seconds: DEFAULT_IDLE_STOP_SECONDS,
        ready_timeout_s: DEFAULT_READY_TIMEOUT_S,
        models_dir: shipped.models_path,
      },
      { enginesRoot: deps.enginesRoot, bunx: deps.bunx },
    ))
  } catch (err) {
    return jsonError(STATUS_NOT_FOUND, `engine "${id}": ${errMessage(err)}`)
  }
  if (!isContainerSpec(spec)) {
    return jsonError(STATUS_NOT_FOUND, `engine "${id}" declares no obtain`)
  }
  if (running.has(id)) {
    return jsonError(STATUS_CONFLICT, `a download is already running for engine "${id}"`)
  }
  running.add(id)
  const wanted = spec.artifacts.filter((a) => a.route_file !== true || basename(a.path) === file)
  return obtainStream(missing(wanted, spec.volumes), spec.volumes, req.signal, {
    runner,
    done: () => running.delete(id),
  })
}
