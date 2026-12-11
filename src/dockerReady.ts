import { discardBody } from './http.ts'
import { MS_PER_SECOND, pollUntil } from './records.ts'
import { probeSaysReady, type ReadyProbe } from './types.ts'

export type Probe = (
  url: string,
  method: 'GET' | 'POST',
  signal?: AbortSignal,
) => Promise<{ status: number }>

/**
 * The least one readiness probe is given, so a one-shot check against an
 * already-running container (a deadline of now) still gets an answer.
 */
const PROBE_MIN_MS = 5000
const READY_POLL_INTERVAL_MS = 250

export async function defaultProbe(
  url: string,
  method: 'GET' | 'POST',
  signal?: AbortSignal,
): Promise<{ status: number }> {
  const res = await fetch(url, { method, signal })
  await discardBody(res)
  return { status: res.status }
}

/** Polls until ready or past the deadline: fast for the first 2 s of a start, then slower. */
export async function pollReady(
  httpProbe: Probe,
  hostPort: number,
  ready: ReadyProbe,
  deadline: number,
): Promise<boolean> {
  // A container that accepts the connection and never answers would
  // otherwise hold this probe past the deadline for Bun's idle timeout.
  const probe = (): Promise<boolean> =>
    Promise.resolve()
      .then(() =>
        httpProbe(
          `http://127.0.0.1:${hostPort}${ready.path}`,
          ready.method ?? 'GET',
          AbortSignal.timeout(Math.max(PROBE_MIN_MS, deadline - Date.now())),
        ),
      )
      .then(
        (res) => probeSaysReady(ready, res.status),
        () => false, // not listening yet
      )
  const fastUntil = Math.min(deadline, Date.now() + 2 * MS_PER_SECOND)
  return (
    (await pollUntil(probe, fastUntil, READY_POLL_INTERVAL_MS / 5)) ||
    (Date.now() < deadline && pollUntil(probe, deadline, READY_POLL_INTERVAL_MS))
  )
}
