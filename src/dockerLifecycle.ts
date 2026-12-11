import { DockerLifecycle, dockerExec, NAME_PREFIX, type Probe } from './docker.ts'
import { socketPairReader } from './dockerSocket.ts'
import type { Exec } from './exec.ts'

/**
 * The lifecycle for a door. Only the real docker CLI is paired with the real
 * socket: an injected exec stands in for docker itself, so reading the socket
 * beside it would answer for a daemon the caller never meant to ask.
 */
export function realPairLifecycle(opts: { exec?: Exec; probe?: Probe }): DockerLifecycle {
  return new DockerLifecycle(opts.exec ?? dockerExec, opts.probe, NAME_PREFIX, {
    readPair: opts.exec === undefined ? socketPairReader() : undefined,
  })
}
