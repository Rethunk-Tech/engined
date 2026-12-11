/** How an agent child's stdout and stderr are drained: stdout tee'd and trimmed to what the parser reads, stderr held only as a tail. */

export const STDERR_TAIL_CHARS = 300
// stderrTail only ever reads the final STDERR_TAIL_CHARS of what is captured
// here, so keeping the whole run in memory -- a runaway agent's endless
// retry log, say -- buys nothing but risk. Some slack over STDERR_TAIL_CHARS
// covers whitespace that collapses away in stderrTail itself.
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
