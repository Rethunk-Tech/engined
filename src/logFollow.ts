import { SSE_CONTENT_TYPE } from './http.ts'

/**
 * `docker logs -f --tail N` as SSE, one `line` event per log line (`stream` is
 * the container's own stdout or stderr) and a final `exit`. The child dies
 * with the caller's connection, so a hung-up follower never leaves a `docker
 * logs` process behind. `bin` is the docker binary, overridable only by tests.
 */
export function followLogsResponse(
  containerName: string,
  tail: number,
  signal: AbortSignal,
  bin = 'docker',
): Response {
  const encoder = new TextEncoder()
  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch {
          // The caller hung up; the kill is already under way.
        }
      }
      try {
        proc = Bun.spawn([bin, 'logs', '-f', '--tail', String(tail), containerName], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          signal,
        })
      } catch (err) {
        send('exit', { exitCode: 1, error: err instanceof Error ? err.message : String(err) })
        controller.close()
        return
      }
      const pump = async (source: 'stdout' | 'stderr', body: ReadableStream<Uint8Array>) => {
        let pending = ''
        for await (const text of body.pipeThrough(new TextDecoderStream())) {
          const lines = (pending + text).split('\n')
          pending = lines.pop() ?? ''
          for (const line of lines) {
            send('line', { stream: source, line })
          }
        }
        if (pending !== '') {
          send('line', { stream: source, line: pending })
        }
      }
      await Promise.all([pump('stdout', proc.stdout), pump('stderr', proc.stderr)])
      send('exit', { exitCode: await proc.exited })
      try {
        controller.close()
      } catch {
        // Already closed by the caller's cancel.
      }
    },
    cancel() {
      proc?.kill()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-cache' },
  })
}
