/** How an agent child's stdout and stderr are drained: stdout tee'd and trimmed to what the parser reads, stderr held only as a tail. */

import { readFileSync } from 'node:fs'

export const STDERR_TAIL_CHARS = 300
// stderrTail reads only the final STDERR_TAIL_CHARS, so keeping a runaway agent's whole log buys only risk; slack covers whitespace that collapses in stderrTail.
const STDERR_CAPTURE_SLACK_FACTOR = 4
const STDERR_CAPTURE_CHARS = STDERR_TAIL_CHARS * STDERR_CAPTURE_SLACK_FACTOR

/** The stream as text, trimmed to its last `STDERR_CAPTURE_CHARS` as each chunk arrives -- never holds more than that in memory regardless of how much the child writes. */
export async function tailText(stream: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<string> {
  let tail = ''
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    tail = (tail + chunk).slice(-STDERR_CAPTURE_CHARS)
  }
  return tail
}

/** The stream as text, with each chunk also handed to `onChunk` as it lands; with `retain`, only the lines it accepts are kept. */
export async function teeText(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  onChunk?: (chunk: string) => void,
  retain?: (line: string) => boolean,
): Promise<string> {
  if (onChunk === undefined) {
    return new Response(stream).text()
  }
  let kept = ''
  let pending = ''
  const keep = (line: string): void => {
    if (retain === undefined || retain(line)) {
      kept += `${line}\n`
    }
  }
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    onChunk(text)
    const lines = (pending + text).split('\n')
    pending = lines.pop() ?? ''
    lines.forEach(keep)
  }
  if (pending !== '') {
    keep(pending)
  }
  return kept
}

/**
 * bwrap prefixes its own setup errors, printed before the agent exists, so the line alone says the sandbox failed; its text stays out of the
 * result because the agent's stderr shares the stream.
 */
const SANDBOX_FAILED = /^bwrap: /m
const NO_NEW_PRIVS = /^NoNewPrivs:\s*1$/m

/** Inside pasta, bwrap under no_new_privs cannot regain CAP_DAC_OVERRIDE and its Bun cache overlay fails EACCES; the version proof binds the cache instead, so it passes. */
function doorHasNoNewPrivs(): boolean {
  try {
    return NO_NEW_PRIVS.test(readFileSync('/proc/self/status', 'utf8'))
  } catch {
    return false
  }
}

export function launchFailure(failure: string | undefined, stderr: string): string | undefined {
  if (!SANDBOX_FAILED.test(stderr)) {
    return failure
  }
  const cause = doorHasNoNewPrivs()
    ? '; engined runs under no_new_privs (NoNewPrivileges= or a seccomp directive such as RestrictAddressFamilies= in its unit), which stops bwrap mounting the Bun cache overlay: drop those directives'
    : ''
  return `${failure ?? 'agentic call failed'}: bwrap could not build the sandbox, so the agent never ran${cause}`
}
