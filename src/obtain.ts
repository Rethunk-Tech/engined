/**
 * `POST /engined/v1/engines/:id/obtain`: runs the spec's `[[artifact]]` obtain
 * commands that are not satisfied yet, streaming their output as SSE. The
 * commands are the spec's own (trusted code, placeholders already resolved);
 * a caller supplies none of it.
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { hostPathFor } from './dockerArgs.ts'
import type { DoorContext } from './doorContext.ts'
import { jsonError, SSE_CONTENT_TYPE, STATUS_CONFLICT, STATUS_NOT_FOUND } from './http.ts'
import { errMessage } from './records.ts'
import { isContainerSpec } from './specTypes.ts'
import { type Artifact, IMAGE_FIX_RE } from './types.ts'

/** Runs one shell command, reporting each output line; resolves with its exit code. Killed when `signal` aborts. */
export type ObtainRunner = (
  command: string,
  onLine: (stream: 'stdout' | 'stderr', line: string) => void,
  signal: AbortSignal,
) => Promise<number>

const LINE_BREAK_RE = /\r\n?|\n/
/** Under the door's idle timeout, so a step that prints nothing for minutes keeps its stream open. */
const KEEPALIVE_MS = 15_000
const KILL_GRACE_MS = 5000

async function pump(
  readable: ReadableStream<Uint8Array>,
  emit: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of readable) {
    pending += decoder.decode(chunk, { stream: true })
    // curl redraws its progress meter with \r, so splitting on \n alone shows nothing until the download ends.
    const lines = pending.split(LINE_BREAK_RE)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      emit(line)
    }
  }
  if (pending !== '') {
    emit(pending)
  }
}

/** Exported for its tests. Its own process group, so a disconnect kills the command's children too, not only sh. */
export const shellRunner: ObtainRunner = async (command, onLine, signal) => {
  const proc = Bun.spawn(['sh', '-c', command], { stdout: 'pipe', stderr: 'pipe', detached: true })
  const killGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-proc.pid, sig)
    } catch {
      // The group is already gone.
    }
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const abort = (): void => {
    killGroup('SIGTERM')
    killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
  }
  if (signal.aborted) {
    abort()
  } else {
    signal.addEventListener('abort', abort, { once: true })
  }
  try {
    await Promise.all([
      pump(proc.stdout, (line) => onLine('stdout', line)),
      pump(proc.stderr, (line) => onLine('stderr', line)),
    ])
    return await proc.exited
  } finally {
    signal.removeEventListener('abort', abort)
    clearTimeout(killTimer)
  }
}

const running = new WeakMap<DoorContext, Set<string>>()

/** What is still missing: an artifact with no host path to stat (a named volume) cannot be proven present, so it runs. */
export function missing(
  artifacts: readonly Artifact[],
  volumes: Parameters<typeof hostPathFor>[1],
): Artifact[] {
  return artifacts.filter((artifact) => {
    const host = hostPathFor(artifact, volumes)
    return host === null || !existsSync(host)
  })
}

export function handleObtain(
  ctx: DoorContext,
  req: Request,
  engineId: string,
  runner: ObtainRunner = shellRunner,
): Response {
  const spec = ctx.registry.specFor(engineId)
  if (spec === undefined) {
    return jsonError(STATUS_NOT_FOUND, `unknown engine "${engineId}"`)
  }
  if (!isContainerSpec(spec)) {
    return jsonError(STATUS_NOT_FOUND, `engine "${engineId}" declares no obtain`)
  }
  // A missing image's fix is the spec's own build or pull, never caller input; it runs before the weights.
  const fix = ctx.lifecycle.getStatus(engineId).fix
  const image: Artifact[] =
    fix !== undefined && IMAGE_FIX_RE.test(fix) ? [{ path: '', obtain: fix }] : []
  const todo = [...image, ...missing(spec.artifacts, spec.volumes)]
  if (todo.length === 0 && spec.artifacts.length === 0) {
    return jsonError(STATUS_NOT_FOUND, `engine "${engineId}" declares no obtain`)
  }
  const held = running.get(ctx) ?? new Set<string>()
  running.set(ctx, held)
  if (held.has(engineId)) {
    return jsonError(STATUS_CONFLICT, `an obtain is already running for engine "${engineId}"`)
  }
  held.add(engineId)
  return obtainStream(todo, spec.volumes, req.signal, {
    runner,
    done: () => held.delete(engineId),
  })
}

/** Runs each artifact's obtain in order as SSE, stopping at the first failure; `done` runs once it ends either way. */
export function obtainStream(
  todo: readonly Artifact[],
  volumes: Parameters<typeof hostPathFor>[1],
  signal: AbortSignal,
  { runner = shellRunner, done }: { runner?: ObtainRunner; done?: () => void } = {},
): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch {
          // The client went away; the abort signal is already killing the command.
        }
      }
      const keepalive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {
          // Closed; the finally below stops this timer.
        }
      }, KEEPALIVE_MS)
      let exitCode = 0
      try {
        for (const [step, artifact] of todo.entries()) {
          send('step', { step, command: artifact.obtain })
          // A fresh models folder does not exist yet, and a download cannot write into a missing one.
          const host = hostPathFor(artifact, volumes)
          if (host !== null) {
            mkdirSync(dirname(host), { recursive: true })
          }
          exitCode = await runner(
            artifact.obtain,
            (source, line) => send('line', { step, stream: source, line }),
            signal,
          )
          if (exitCode !== 0) {
            break
          }
        }
      } catch (err) {
        send('line', { stream: 'stderr', line: errMessage(err) })
        exitCode = 1
      } finally {
        clearInterval(keepalive)
        done?.()
      }
      send('exit', { exitCode, steps: todo.length })
      try {
        controller.close()
      } catch {
        // Closed by the client's disconnect.
      }
    },
  })
  return new Response(stream, {
    headers: { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-cache' },
  })
}
