/**
 * Fixtures shared by every suite under `src/*.test.ts`: scratch-dir helpers,
 * object builders, and the exec-fake constants a container-spec test needs.
 * Kept to constants and small builders only -- never a mock, never a
 * fixture framework standing in for the real dependency under test.
 */
import { afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { agenticVerifiedDir } from './agenticProbe.ts'
import { hostPathFor, PROXY_IMAGE, proxyName } from './dockerArgs.ts'
import { DEFAULT_IDLE_STOP_SECONDS, DEFAULT_READY_TIMEOUT_S } from './engineEntries.ts'
import type { Exec, ExecResult } from './exec.ts'
import type { HttpClient } from './http.ts'
import type { CallRecord } from './provenance.ts'
import { loadSpec } from './spec.ts'
import { isContainerSpec } from './specTypes.ts'
import type { Config, EngineEntry, ResolvedRoute, Upstream } from './types.ts'

/** The bunx path every test spec is built against; never resolved from a real PATH. */
export const BUNX = '/home/x/.bun/bin/bunx'

/** The repo's real `engines/` dir, usable as an `enginesRoot` for a shipped-spec test. */
export const ENGINES_ROOT = join(import.meta.dir, '..', 'engines')

/**
 * One mkdtemp root for every fixture a suite creates under it, removed once
 * in `afterAll` instead of each fixture leaking its own top-level temp dir.
 */
export function makeTestRoot(prefix: string): string {
  const root = mkdtempSync(join(homedir(), prefix))
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

export function engine(overrides: Partial<EngineEntry> = {}): EngineEntry {
  return {
    id: 'e',
    args: {},
    idle_stop_seconds: DEFAULT_IDLE_STOP_SECONDS,
    ready_timeout_s: DEFAULT_READY_TIMEOUT_S,
    ...overrides,
  }
}

/**
 * One `[[upstream]]`, resolved: where a route's bytes actually come from.
 * Egress is expressible only here (and on `route()`'s own `upstream` id,
 * which resolves against this) -- `loadConfig()` never produces an engine
 * carrying its own egress, so no fixture may either.
 */
export function upstream(overrides: Partial<Upstream> = {}): Upstream {
  return { id: 'local', egress: 'none', ...overrides }
}

/** One `[[route]]`, resolved: an engine paired with an upstream and, where one applies, a model. Defaults to the local llama shape most suites build against. */
export function route(overrides: Partial<ResolvedRoute> = {}): ResolvedRoute {
  return { engine: 'e', model: 'm', upstream: 'local', args: {}, ...overrides }
}

export function config(overrides: Partial<Config> = {}): Config {
  return {
    listen_port: 29_200,
    cursor_port: 29_201,
    chat_timeout_seconds: 600,
    agent_timeout_seconds: 3600,
    stream_stall_seconds: 60,
    agentic_concurrency: 4,
    sandbox_mask: ['/usr/local/src', '/mnt', '/media', '/srv'],
    windows_sandbox: 'off',
    allowed_hosts: [],
    configsvc: { enable: false, host: '127.0.0.1', port: 29_202 },
    engines: [],
    upstreams: [],
    routes: [],
    chains: {},
    ...overrides,
  }
}

/** A port nothing listens on: bind an ephemeral one and close it immediately. */
export function deadPort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') })
  const { port } = probe
  probe.stop(true)
  if (port === undefined) {
    throw new Error('Bun.serve did not report a port')
  }
  return port
}

/** A fresh `<root>/<id>/spec.toml` written with `content`; `root` stays usable as an `enginesRoot`. */
export function writeEngineSpec(root: string, id: string, content: string): void {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'spec.toml'), content)
}

/** `LlamaRouter`'s default preset path is the real state dir; every test that reaches `ensureStarted()` redirects it here instead. */
export function tempPresetPath(root: string): string {
  return join(mkdtempSync(join(root, 'engined-preset-')), 'preset.ini')
}

export function collectLines(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = []
  return { lines, write: (line: string) => lines.push(line) }
}

/**
 * The registry's proof gate persists to the real state directory, so a test
 * that proves an engine must clean up after itself the same way.
 */
export function clearVerifiedVersion(id: string): void {
  rmSync(agenticVerifiedDir(id), { recursive: true, force: true })
}

/** A `docker image inspect` success payload exposing exactly one container port. */
export function inspectSinglePort(containerPort: number | string): ExecResult {
  return {
    stdout: `[{"Config":{"ExposedPorts":{"${containerPort}/tcp":{}}}}]`,
    stderr: '',
    exitCode: 0,
  }
}

/** A `docker port` success payload: the host port docker bound for the query. */
export function portResult(hostPort: number | string): ExecResult {
  return { stdout: `127.0.0.1:${hostPort}\n`, stderr: '', exitCode: 0 }
}

/**
 * `docker inspect -f '{{.State.Running}}'`: the liveness read every reconcile
 * makes before believing its own record. A fake that let `run` succeed is
 * modelling a container that is up, and must say so — an unanswered inspect
 * reads as empty stdout, which is indistinguishable from "gone". Tests about
 * a container dying underneath engined pass `false`.
 */
export function containerRunning(alive = true): ExecResult {
  return { stdout: `${alive}\n`, stderr: '', exitCode: 0 }
}

interface BuildExecOptions {
  missingImages?: Set<string>
  /** Exact `docker port` answer per engine container name (asked of its proxy) -- for a test distinguishing two engines. */
  portByContainer?: Record<string, number>
  /** One `docker port` answer for every container -- for a test with a single engine under test. */
  port?: number
  /** `docker port` answers `portSeed + 1`, then `+ 2`, ... regardless of container: for a test that only needs each lookup to differ, never the value itself. */
  portSeed?: number
  /**
   * Every `docker run` argv, detached start (`run -d`) and one-shot artifact
   * check (`run --rm --entrypoint sh`) alike. Logging only the detached ones
   * would let an unexpected container start slip past a length assertion; a
   * caller that needs to tell the two apart reads `-d` off the argv. The port
   * proxy every start pairs with its engine is left out: one start, one entry.
   */
  runLog?: string[][]
  stopLog?: string[][]
  /** Every `docker exec` argv. A test that asserts a file was (or was not) removed from a container reads this rather than reaching docker. */
  execLog?: string[][]
  /** The single port the image `EXPOSE`s, when a test's engine kind has a real one. Never asserted on: `docker port` answers from `port`/`portByContainer` regardless. */
  containerPort?: number
  /** Holds `run -d` pending this long before resolving -- a genuine tick for a start-lock race test to prove overlap against, not sequencing. A one-shot artifact check is never delayed: only the start is what such a test races. */
  runDelayMs?: number
}

/** Stands in wherever the test's engine kind has no meaningful exposed port of its own. */
const PLACEHOLDER_CONTAINER_PORT = 80

function execImageInspect(argv: string[], opts: BuildExecOptions): ExecResult {
  const [, , image] = argv
  if (image !== undefined && opts.missingImages?.has(image)) {
    return { stdout: '', stderr: '', exitCode: 1 }
  }
  return inspectSinglePort(opts.containerPort ?? PLACEHOLDER_CONTAINER_PORT)
}

/** `portState.next`, when set, wins over both `port` and `portByContainer` -- an incrementing seed answers every lookup regardless of container. */
function execPort(
  argv: string[],
  opts: BuildExecOptions,
  portState: { next: number | undefined },
): ExecResult {
  if (portState.next !== undefined) {
    portState.next += 1
    return portResult(portState.next)
  }
  if (opts.port !== undefined) {
    return portResult(opts.port)
  }
  const [, containerName] = argv
  const port =
    containerName === undefined
      ? undefined
      : Object.entries(opts.portByContainer ?? {}).find(
          ([name]) => proxyName(name) === containerName,
        )?.[1]
  return port === undefined ? { stdout: '', stderr: '', exitCode: 1 } : portResult(port)
}

async function execRun(argv: string[], opts: BuildExecOptions): Promise<ExecResult> {
  if (isEngineRun(argv)) {
    opts.runLog?.push(argv)
  }
  if (opts.runDelayMs && argv[1] === '-d') {
    await Bun.sleep(opts.runDelayMs)
  }
  return { stdout: '', stderr: '', exitCode: 0 }
}

function execStop(argv: string[], opts: BuildExecOptions): ExecResult {
  opts.stopLog?.push(argv)
  return { stdout: '', stderr: '', exitCode: 0 }
}

/** One `Exec` shared by every container-spec engine in a test: dispatches on the image tag and the container name. */
export function buildExec(opts: BuildExecOptions): Exec {
  // Seeded here, not in `execPort`: the seed advances once per call and must
  // survive across calls, which a stateless helper can't hold.
  const portState = { next: opts.portSeed }
  return (args): Promise<ExecResult> => {
    const argv = [...args]
    if (argv[0] === 'image' && argv[1] === 'inspect') {
      return Promise.resolve(execImageInspect(argv, opts))
    }
    if (argv[0] === 'start') {
      return Promise.resolve({ stdout: '', stderr: '', exitCode: 1 })
    }
    if (argv[0] === 'run') {
      return execRun(argv, opts)
    }
    if (argv[0] === 'stop') {
      return Promise.resolve(execStop(argv, opts))
    }
    if (argv[0] === 'port') {
      return Promise.resolve(execPort(argv, opts, portState))
    }
    if (argv[0] === 'inspect') {
      return Promise.resolve(containerRunning())
    }
    if (argv[0] === 'exec') {
      opts.execLog?.push(argv)
    }
    return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 })
  }
}

/** The one provenance line a call emits, parsed. Fails loudly rather than yielding an empty object, so a missing line reads as a missing line. */
export function soleProvenanceRecord(lines: string[]): CallRecord {
  const [only, ...rest] = lines
  // Thrown, not `expect`ed: this runs inside a helper rather than a test
  // body, and a throw fails the calling test just as loudly while naming the
  // lines it actually got.
  if (only === undefined || rest.length > 0) {
    throw new Error(
      `expected exactly one provenance line, got ${lines.length}: ${lines.join(' | ')}`,
    )
  }
  return JSON.parse(only)
}

/**
 * llama-server's control surface as router mode actually implements it:
 * `/models/load` accepts, `GET /v1/models` then reports that id as "loaded"
 * (the signal `loadAndWait` polls for -- an already-resident model's 400
 * "already running" fires before the child can serve, so it is not trusted),
 * and `/models/unload` acks.
 *
 * Returns undefined for every other path, which is the caller's own upstream
 * to answer. Each call gets its own closure, so two fakes never share
 * residency state.
 */
export function llamaControlPlane(): (url: string, init?: RequestInit) => Response | undefined {
  let lastLoadedModel: string | undefined
  return (url, init) => {
    if (url.endsWith('/models/load')) {
      if (typeof init?.body === 'string') {
        lastLoadedModel = (JSON.parse(init.body) as { model?: string }).model
      }
      return Response.json({ success: true })
    }
    if (url.endsWith('/models/unload')) {
      return Response.json({ status: 'ok' })
    }
    if (url.endsWith('/v1/models')) {
      return Response.json({
        data:
          lastLoadedModel === undefined
            ? []
            : [{ id: lastLoadedModel, status: { value: 'loaded' } }],
      })
    }
    return
  }
}

/**
 * Wraps a fallback `HttpClient` with a fresh `llamaControlPlane()`, so every
 * fake that mixes real chat/completions traffic with load/unload/models
 * calls answers the control-plane URLs the same way without repeating the
 * dispatch shape at each call site.
 */
export function withLlamaControl(fallback: HttpClient): HttpClient {
  const control = llamaControlPlane()
  return (url, init) => {
    const controlled = control(url, init)
    if (controlled) {
      return Promise.resolve(controlled)
    }
    return fallback(url, init)
  }
}

/**
 * A minimal, on-disk GGUF file carrying only the metadata key/value section
 * -- no tensors -- for `ggufMetadata.ts`'s reader to run against without a
 * real (multi-gigabyte) model file. String and string-array values are the
 * only two shapes `bpeVocab.ts` reads, so they are the only two this writes.
 */
export function writeGgufFixture(
  path: string,
  kv: Record<string, string | string[] | number>,
): void {
  mkdirSync(dirname(path), { recursive: true })
  const chunks: Buffer[] = []
  const ggufUint32Bytes = 4
  const ggufUint64Bytes = 8
  const u32 = (n: number) => {
    const b = Buffer.alloc(ggufUint32Bytes)
    b.writeUInt32LE(n)
    chunks.push(b)
  }
  const u64 = (n: number) => {
    const b = Buffer.alloc(ggufUint64Bytes)
    b.writeBigUInt64LE(BigInt(n))
    chunks.push(b)
  }
  const str = (s: string) => {
    const bytes = Buffer.from(s, 'utf8')
    u64(bytes.length)
    chunks.push(bytes)
  }
  const ggufTypeUint32 = 4
  const ggufTypeString = 8
  const ggufTypeArray = 9
  const GgufFixtureVersion = 3

  chunks.push(Buffer.from('GGUF', 'ascii'))
  u32(GgufFixtureVersion)
  u64(0) // tensor_count
  const entries = Object.entries(kv)
  u64(entries.length)
  for (const [key, value] of entries) {
    str(key)
    if (Array.isArray(value)) {
      u32(ggufTypeArray)
      u32(ggufTypeString)
      u64(value.length)
      for (const s of value) {
        str(s)
      }
    } else if (typeof value === 'number') {
      u32(ggufTypeUint32)
      u32(value)
    } else {
      u32(ggufTypeString)
      str(value)
    }
  }
  writeFileSync(path, Buffer.concat(chunks))
}

/**
 * A real `Bun.serve` on an ephemeral port, for a suite that needs an upstream
 * to actually be reached rather than substituted. `base` always carries its
 * scheme and `port` is the number, so no caller has to take one apart to get
 * the other; `requestLog` records each pathname, which is what proves an
 * engine was -- or was never -- reached.
 */
export function startFakeUpstream(fetchImpl: (req: Request) => Response | Promise<Response>): {
  base: string
  port: number
  requestLog: string[]
  stop: () => void
} {
  const requestLog: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requestLog.push(new URL(req.url).pathname)
      return fetchImpl(req)
    },
  })
  // `port` is optional on Bun's Server (a unix-socket server has none); a
  // port: 0 listener always has one.
  const port = server.port ?? 0
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    requestLog,
    stop: () => {
      server.stop(true)
    },
  }
}

/** A `docker run` of an engine itself, not of the port proxy every start pairs with it. */
export function isEngineRun(argv: readonly string[]): boolean {
  return argv[0] === 'run' && !argv.includes(PROXY_IMAGE)
}

/**
 * A scratch models_dir holding an empty file at every `[[artifact]]` host path
 * the shipped `id` spec declares, so a suite driving that engine against a fake
 * passes the artifact check without fetching gigabytes of real weights.
 */
export function stockedModelsDir(root: string, id: string): string {
  const dir = mkdtempSync(join(root, `models-${id}-`))
  const { spec } = loadSpec(engine({ id, models_dir: dir }), {
    enginesRoot: ENGINES_ROOT,
    bunx: BUNX,
  })
  if (!isContainerSpec(spec)) {
    throw new Error(`${id} is not a container spec`)
  }
  for (const artifact of spec.artifacts) {
    const host = hostPathFor(artifact, spec.volumes)
    if (host !== null) {
      mkdirSync(dirname(host), { recursive: true })
      writeFileSync(host, '')
    }
  }
  return dir
}

/** Idle-stop countdowns that fire when a test says so, not when a clock runs out. */
export function manualTimers() {
  const pending = new Map<object, () => void>()
  return {
    pending,
    set: (fn: () => void): object => {
      const handle = {}
      pending.set(handle, fn)
      return handle
    },
    clear: (handle: object) => {
      pending.delete(handle)
    },
    /** Fires every armed countdown, then waits for what it triggers to be seen. */
    async fire(done: () => boolean): Promise<void> {
      for (const [handle, fn] of [...pending]) {
        pending.delete(handle)
        fn()
      }
      for (let i = 0; i < 200 && !done(); i++) {
        await Bun.sleep(0)
      }
    },
  }
}
