import { isRecord } from './records.ts'

/**
 * Whether every named container is running, as the Engine API reports it:
 * `false` when any is absent or stopped, `true` when all run, `undefined`
 * when the socket could not be read, which the caller answers with the CLI.
 */
export type PairReader = (names: readonly string[]) => Promise<boolean | undefined>

export const DOCKER_SOCKET = '/var/run/docker.sock'

async function readRunning(socketPath: string, name: string): Promise<boolean | undefined> {
  try {
    const res = await fetch(`http://localhost/containers/${encodeURIComponent(name)}/json`, {
      unix: socketPath,
    })
    if (res.status === 404) {
      await res.body?.cancel()
      return false
    }
    if (!res.ok) {
      await res.body?.cancel()
      return
    }
    const body: unknown = await res.json()
    const state = isRecord(body) ? body.State : undefined
    return isRecord(state) && typeof state.Running === 'boolean' ? state.Running : undefined
  } catch {
    return
  }
}

export function socketPairReader(socketPath: string = DOCKER_SOCKET): PairReader {
  return async (names) => {
    const states = await Promise.all(names.map((name) => readRunning(socketPath, name)))
    if (states.includes(false)) {
      return false
    }
    return states.includes(undefined) ? undefined : true
  }
}
