/** A finite number, or `undefined`. Never coerced: a string `"1234"` is a shape we do not understand, not a figure to guess at. */
export function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** A TOML table, as distinct from an array or a scalar. Arrays are objects too, which is the trap. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Parses JSON text to a table, or `null` for anything unparseable or not a table -- neither counts as one. */
export function parseRecord(text: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  return isRecord(parsed) ? parsed : null
}

/** Whatever a `catch` produced, as a string — an `Error`'s message, anything else stringified. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const MS_PER_SECOND = 1000
export const MS_PER_MINUTE = 60 * MS_PER_SECOND
export const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
export const KIBIBYTE = 1024
export const MEBIBYTE = KIBIBYTE * KIBIBYTE

/**
 * Every "wait for the engine to become able to serve" loop: check, then give
 * up only if the deadline has already passed, then sleep. `true` means the
 * check passed, `false` that the deadline did -- what to do about a `false`
 * differs at each call site, so it is the caller's to decide.
 *
 * The check runs before the deadline is ever consulted, so a deadline of
 * `Date.now()` is one probe rather than none. An `AbortSignal` that is already
 * aborted, or that aborts between probes, is `false` the same as a deadline —
 * the caller distinguishes the two, because what to do about a hang-up is not
 * what to do about time running out.
 */
export async function pollUntil(
  check: () => Promise<boolean>,
  deadline: number,
  intervalMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  while (signal?.aborted !== true) {
    if (await check()) {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await sleepUnlessAborted(Math.min(intervalMs, Math.max(0, deadline - Date.now())), signal)
  }
  return false
}

/** A sleep an abort cuts short, so a hang-up is not paid for as a full interval. */
async function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await Bun.sleep(ms)
    return
  }
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => resolve(), { once: true })
  await promise
  clearTimeout(timer)
}
