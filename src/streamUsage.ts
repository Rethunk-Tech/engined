/**
 * Cost stated by a streamed reply; the provenance line is deferred until the stream ends.
 * Scans rather than buffers: SSE frames are newline-delimited, so it keeps one partial line,
 * and the `"usage"` substring guard keeps ordinary token deltas unparsed. The LAST usage
 * wins (cumulative upstreams end on the total).
 *
 * llama-server carries NO `usage` frame unless the caller sent `stream_options:
 * {include_usage: true}`; its `timings` (`prompt_n`/`predicted_n`) are deliberately not read:
 * with a prefix-cache hit `prompt_n` is only the uncached remainder, and llama is local, which
 * no budget counts. The paid upstreams speak `usage` or nothing.
 */

import { usageOrUndefined } from './agents.ts'
import { splitSseFrames, sseDataPayloads } from './http.ts'
import type { Usage } from './provenance.ts'
import { finiteNumber, isRecord, parseRecord } from './records.ts'

/** One reported `usage` object as engined records it, or `undefined` for one it understood no field of -- which is not a cost record. */
export function pickUsage(raw: Record<string, unknown>): Usage | undefined {
  return usageOrUndefined({
    // `input_tokens`/`output_tokens` are the Anthropic Messages and OpenAI
    // Responses spellings of the same two figures.
    prompt_tokens: finiteNumber(raw.prompt_tokens) ?? finiteNumber(raw.input_tokens),
    completion_tokens: finiteNumber(raw.completion_tokens) ?? finiteNumber(raw.output_tokens),
    total_tokens: finiteNumber(raw.total_tokens),
    // The upstream's own dollar figure, when it sent one (`cost` is the
    // OpenRouter spelling, `cost_usd` anyone who already speaks ours). Never
    // a token count multiplied by a rate this repo does not have.
    cost_usd: finiteNumber(raw.cost_usd) ?? finiteNumber(raw.cost),
  })
}

export class StreamUsage {
  private readonly decoder = new TextDecoder()
  private carry = ''
  private found: Usage | undefined

  push(chunk: Uint8Array): void {
    this.carry += this.decoder.decode(chunk, { stream: true })
    const { frames, carry } = splitSseFrames(this.carry)
    this.carry = carry
    for (const frame of frames) {
      for (const payload of sseDataPayloads(frame)) {
        this.consider(payload)
      }
    }
  }

  /** The figure to record, after the last frame. The final line needs considering too: a stream may end without a trailing newline. */
  done(): Usage | undefined {
    for (const payload of sseDataPayloads(this.carry)) {
      this.consider(payload)
    }
    // A remote JSON reply is handed to the caller as the original byte
    // stream, so it never passes through a buffered body. With no SSE
    // framing the whole object is still sitting in `carry`.
    if (this.found === undefined) {
      const usage = parseRecord(this.carry)?.usage
      if (isRecord(usage)) {
        this.found = pickUsage(usage)
      }
    }
    return this.found
  }

  private consider(payload: string): void {
    if (!payload.includes('"usage"')) {
      return
    }
    const frame = parseRecord(payload)
    // Anthropic states input tokens in `message_start`'s `message.usage` and
    // output in `message_delta`'s `usage`; Responses ends on
    // `response.completed`'s `response.usage`.
    const usage = [
      frame?.usage,
      isRecord(frame?.message) ? frame.message.usage : undefined,
      isRecord(frame?.response) ? frame.response.usage : undefined,
    ].find(isRecord)
    const picked = usage === undefined ? undefined : pickUsage(usage)
    if (picked !== undefined) {
      // A later frame that omits a figure (message_delta has no input) keeps the earlier one.
      const defined = Object.fromEntries(Object.entries(picked).filter(([, v]) => v !== undefined))
      this.found = { ...this.found, ...defined }
    }
  }
}
