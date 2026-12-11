import type { DoorContext } from './doorContext.ts'
import { jsonError, SSE_CONTENT_TYPE, STATUS_NOT_FOUND } from './http.ts'
import { isContainerSpec } from './specTypes.ts'

/** `GET .../logs?follow=true`: 404 for an engine that is unknown or runs no container, else the followed stream. */
export function followLogs(
  ctx: DoorContext,
  id: string,
  tail: number,
  signal: AbortSignal,
): Response {
  const spec = ctx.registry.specFor(id)
  if (spec === undefined || !isContainerSpec(spec)) {
    return jsonError(STATUS_NOT_FOUND, `"${id}" is unknown or runs no container of its own`)
  }
  return followLogsResponse(ctx.lifecycle.getStatus(id).container_name ?? id, tail, signal)
}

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
        const decoder = new TextDecoder()
        for await (const chunk of body) {
          const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
          pending = lines.pop() ?? ''
          for (const line of lines) {
            send('line', { stream: source, line })
          }
        }
        pending += decoder.decode()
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
