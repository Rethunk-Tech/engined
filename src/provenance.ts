/** One structured line to journald per call, not per attempt: a `systemd --user` service's stdout is journald, so a JSON line to stdout is the whole mechanism. */

import process from 'node:process'
import type { Egress } from './types.ts'

/**
 * What one attempt cost, exactly as the engine reported it: never derived, estimated or converted (paid upstreams report the OpenAI `usage` shape).
 * Fields are optional since engines differ (embeddings have no completion half; llama-server rerank sends only prompt and total). A field not
 * received is absent, never zero, which a sum would trust.
 */
export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  /** Dollars, where the thing that ran worked it out itself (agentic CLIs, whose tokens cannot be summed into a price). Never engined's tokens-times-rate-card: no rate card lives here and it would be wrong the week a provider repriced. */
  cost_usd?: number
}

export interface Attempt {
  engine: string
  model: string
  ok: boolean
  failure?: string
  /** Clocked from when this attempt started, never from when the call arrived — queue wait is not an attempt's latency. */
  duration_ms: number
  /** Time the call waited for a local llama role lease once the container was up. Absent on every other engine. */
  queue_ms?: number
  /** Time this call spent launching a container that was down. Absent when it found one up. */
  start_ms?: number
  /** The router id the engine echoed back. Proves the request reached the engine, not which GGUF answered. */
  model_reported?: string
  /** Read per attempt from that engine's `GET /v1/models`. The value that names the GGUF that actually answered. */
  model_resident?: string
  /** The pin that actually launched, for an agentic attempt only. Absent, never an empty string, for every other kind. */
  version?: string
  /** This hop's resolved `[[upstream]]` id, or `"local"`. Absent for an ambient hop, which named no upstream at all. */
  upstream_used?: string
  /** This hop's own egress category (`routeEgress`'s fail-closed `"remote"` when the hop cannot be resolved at all). `src/usage.ts` is the one reader. */
  egress?: Egress
  /** Present only when this agentic call used the web-only research floor. */
  research?: true
  /** What the engine said this attempt cost. Absent whenever it reported nothing -- see `streamed`, and `Usage`. */
  usage?: Usage
  /**
   * This attempt answered with a stream. `usage`, when present, was read from the frames; when absent the upstream stated none (an OpenAI-shaped one
   * needs `stream_options: {include_usage: true}`). Recorded either way so a sum can tell "cost nothing" from "cost unknown".
   */
  streamed?: true
}

export interface CallRecord {
  chain: string | null
  requested: string
  attempts: Attempt[]
  engine_used: string | null
  /** The upstream of the attempt that actually answered. `null` alongside `engine_used: null` — nothing answered. */
  upstream_used: string | null
  /** One entry per image `src/visionBridge.ts` sent to a route's `vision_bridge` address, in order; never the caption text (no door logs prompt content). Absent without an image or bridge. */
  vision_bridge?: Attempt[]
}

/** Exported so everything engined puts on the record shares one writer, rather than growing a second `process.stdout` site per caller. */
export function writeToStdout(line: string): void {
  process.stdout.write(`${line}\n`)
}

/** Picks only the known fields so a spread headers object never leaks into the line; runtime, since a cast to `Attempt` defeats excess-property checking and journald cannot recall a leaked bearer token. */
function serializeAttempt(attempt: Attempt): Attempt {
  return {
    engine: attempt.engine,
    model: attempt.model,
    ok: attempt.ok,
    failure: attempt.failure,
    duration_ms: attempt.duration_ms,
    queue_ms: attempt.queue_ms,
    start_ms: attempt.start_ms,
    model_reported: attempt.model_reported,
    model_resident: attempt.model_resident,
    version: attempt.version,
    upstream_used: attempt.upstream_used,
    research: attempt.research,
    usage: attempt.usage,
    streamed: attempt.streamed,
    egress: attempt.egress,
  }
}

/** The caller-visible names for what `answeringHeaders` sets, so a consumer reads one constant rather than a string it has to get byte-for-byte right. */
const HEADER_ROUTE = 'x-engined-route'
const HEADER_UPSTREAM = 'x-engined-upstream'
const HEADER_EGRESS = 'x-engined-egress'
const HEADER_CHAIN = 'x-engined-chain'
/** Only ever set for an agentic hop that reported its own dollar cost -- see `Usage.cost_usd`. Absent, never a fabricated zero, for every other engine. */
const HEADER_COST_USD = 'x-engined-cost-usd'
/** Time waited for a llama role/container lease before reaching the upstream (`LlamaHop.queueMs`). Set on every llama-routed answer, 0 included: a resident role still goes through the gate. */
export const HEADER_QUEUE_MS = 'x-engined-queue-ms'
/** Set only on the call that launched a downed llama container; carries the launch's milliseconds. */
export const HEADER_START_MS = 'x-engined-start-ms'

/**
 * The one place an answering attempt becomes caller headers, built from the fields `recordCall` writes so a header cannot claim what the line does not.
 * `chain` is set only when the request named one. `costUsd` is absent for a streaming hop: an agentic CLI's cost is known only at exit, after these headers
 * went out, and reaches the caller in the stream's final chunk (`agenticSse`).
 */
export function answeringHeaders(fields: {
  route: string
  upstreamUsed: string | null | undefined
  egress: Egress
  chain: string | null
  costUsd?: number
  queueMs?: number
}): Headers {
  const headers = new Headers({
    [HEADER_ROUTE]: fields.route,
    [HEADER_EGRESS]: fields.egress,
  })
  if (fields.upstreamUsed !== undefined && fields.upstreamUsed !== null) {
    headers.set(HEADER_UPSTREAM, fields.upstreamUsed)
  }
  if (fields.chain !== null) {
    headers.set(HEADER_CHAIN, fields.chain)
  }
  if (fields.costUsd !== undefined) {
    headers.set(HEADER_COST_USD, String(fields.costUsd))
  }
  if (fields.queueMs !== undefined) {
    headers.set(HEADER_QUEUE_MS, String(fields.queueMs))
  }
  return headers
}

/** Slow enough that an operator grepping the journal should still see the call, not only the minute's p50. */
const FOLD_MAX_MS = 5000
const SUMMARY_WINDOW_MS = 60_000

interface SummaryBucket {
  window: number
  durations: number[]
}

export class CallSummaries {
  private readonly buckets = new Map<string, SummaryBucket>()
  private readonly now: () => number

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now
  }

  record(record: CallRecord, write: (line: string) => void, log?: 'summary'): void {
    this.flushElapsed(write)
    if (log === 'summary' && foldable(record)) {
      this.add(record.requested, Math.max(...record.attempts.map((attempt) => attempt.duration_ms)))
      return
    }
    write(callLine(record))
  }

  flush(write: (line: string) => void): void {
    for (const [route, bucket] of this.buckets) {
      if (bucket.durations.length > 0) {
        write(summaryLine(route, bucket.durations))
      }
    }
    this.buckets.clear()
  }

  private add(route: string, durationMs: number): void {
    const window = Math.floor(this.now() / SUMMARY_WINDOW_MS)
    let bucket = this.buckets.get(route)
    if (bucket === undefined) {
      bucket = { window, durations: [] }
      this.buckets.set(route, bucket)
    }
    bucket.durations.push(durationMs)
  }

  private flushElapsed(write: (line: string) => void): void {
    const window = Math.floor(this.now() / SUMMARY_WINDOW_MS)
    for (const [route, bucket] of this.buckets) {
      if (bucket.window < window) {
        write(summaryLine(route, bucket.durations))
        this.buckets.delete(route)
      }
    }
  }
}

const defaultSummaries = new CallSummaries()

function foldable(record: CallRecord): boolean {
  return (
    record.attempts.length > 0 &&
    record.attempts.every((attempt) => attempt.ok && attempt.duration_ms < FOLD_MAX_MS)
  )
}

function p50Ms(durations: number[]): number {
  const sorted = durations.slice().sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0
}

function summaryLine(route: string, durations: number[]): string {
  return JSON.stringify({
    route,
    count: durations.length,
    p50_ms: p50Ms(durations),
    max_ms: Math.max(...durations),
  })
}

export function flushCallSummaries(
  write: (line: string) => void = writeToStdout,
  summaries: CallSummaries = defaultSummaries,
): void {
  summaries.flush(write)
}

function callLine(record: CallRecord): string {
  return JSON.stringify({
    chain: record.chain,
    requested: record.requested,
    attempts: record.attempts.map(serializeAttempt),
    engine_used: record.engine_used,
    upstream_used: record.upstream_used,
    ...(record.vision_bridge === undefined
      ? {}
      : { vision_bridge: record.vision_bridge.map(serializeAttempt) }),
  })
}

export function recordCall(
  record: CallRecord,
  write: (line: string) => void = writeToStdout,
  opts?: { log?: 'summary'; summaries?: CallSummaries },
): void {
  const summaries = opts?.summaries ?? defaultSummaries
  summaries.record(record, write, opts?.log)
}
