/**
 * Launches an agent CLI with writing structurally disabled. Nothing under that floor can write,
 * so there is no workdir allowlist, snapshot or undo: the agent returns content and the caller
 * decides whether to write it. `workdir` must be an existing directory where engined runs.
 *
 * Every agent runs under `sandbox.ts`'s mount table (no writes beyond its own state, no reads of
 * the operator's home); a missing `bwrap` refuses the call. claude and cursor also honour an argv
 * floor that `assertNoForbiddenFlags` protects. opencode has no such flag, and its config-level
 * floor is overridable from any ancestor of the workdir.
 *
 * Failure lives in what the agent printed, never its exit code: `claude -p --output-format json`
 * exited 0 with `"subtype": "success"` while carrying `is_error: true` ("Not logged in").
 * Only the agent's own parser decides success.
 */

import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import {
  argKeysAsFlags,
  argvFromArgs,
  assertNoForbiddenFlags,
  CLAUDE_JSON_SCHEMA_FLAG,
  FORBIDDEN_AGENTIC_FLAGS,
} from './agenticArgs.ts'
import { applyFloor, placeSystemPrompt } from './agenticFloor.ts'
import { claudeUserTurn, type ImageBlock } from './agenticRequest.ts'
import { SANDBOX_FIX, sharedInstallCache } from './agenticSandbox.ts'
import { launchFailure, STDERR_TAIL_CHARS, tailText, teeText } from './agenticStreams.ts'
import { pipedArgv, scopedArgv, scopeEnv } from './agentScope.ts'
import {
  type AgentCli,
  type AgenticOutcome,
  type AgentTarget,
  agentCli,
  agentDelta,
  agentRetains,
} from './agents.ts'
import type { WindowsSandboxMode } from './appcontainer.ts'
import { ambientEnv } from './env.ts'
import type { ExecResult } from './exec.ts'
import { STATUS_BAD_GATEWAY, STATUS_BAD_REQUEST, STATUS_OK, STATUS_UNAVAILABLE } from './http.ts'
import { stateDir } from './paths.ts'
import type { Usage } from './provenance.ts'
import { workdirForbidden } from './sandbox.ts'

/** Whitespace-collapsed last few hundred characters: enough to name the fault, bounded so a fix line stays a line. */
function stderrTail(stderr: string): string | undefined {
  const flat = stderr.replace(/\s+/g, ' ').trim()
  return flat === '' ? undefined : flat.slice(-STDERR_TAIL_CHARS)
}

/** `--strict-mcp-config` closes the MCP door only against a config that exists; one shared empty file serves every agent. */
function mcpEmptyConfigPath(): string {
  return `${stateDir()}/agentic-mcp-empty.json`
}

/** Rendered fresh before every launch so the flag always names a file that exists. */
export function renderEmptyMcpConfig(): string {
  const path = mcpEmptyConfigPath()
  mkdirSync(stateDir(), { recursive: true })
  writeFileSync(path, JSON.stringify({ mcpServers: {} }), 'utf8')
  return path
}

export type AgenticSpawnOptions = {
  cwd: string
  env: Record<string, string>
  input: string
  /**
   * `runOneHop`'s per-hop timeout, or a caller giving up early. Signals the whole process GROUP,
   * not the returned pid: `bunx` spawns the real binary as a child, and SIGKILL at the wrapper
   * alone orphans it. `detached: true` gives the child its own group so `-child.pid` is valid.
   */
  signal?: AbortSignal
  /** Each stdout chunk as it arrives, ahead of the buffered whole the promise resolves with. */
  onStdout?: (chunk: string) => void
  /** With `onStdout`, which complete stdout lines the resolved `stdout` keeps: only what the parser reads at exit (verdict and answer). */
  retain?: (line: string) => boolean
}

export type AgenticSpawn = (argv: string[], opts: AgenticSpawnOptions) => Promise<ExecResult>

/** Graceful-then-forceful: real work (writes, network calls) gets a chance to unwind before the group is SIGKILLed out from under it. */
const KILL_GRACE_MS = 3000

export async function defaultAgenticSpawn(
  argv: string[],
  opts: AgenticSpawnOptions,
  /** Injectable so a test without the host user bus can run the rest of the plumbing; `null` skips the scope. */
  systemdRun: string | null = Bun.which('systemd-run'),
): Promise<ExecResult> {
  if (argv.length === 0) {
    throw new Error('agentic launch argv is empty')
  }
  const child = Bun.spawn(scopedArgv(pipedArgv(argv), systemdRun), {
    cwd: opts.cwd,
    // systemd-run finds the user manager through this; the child env is otherwise an allowlist.
    env: systemdRun === null ? opts.env : scopeEnv(opts.env),
    detached: true,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let killTimer: ReturnType<typeof setTimeout> | undefined

  function killGroup(sig: NodeJS.Signals): void {
    try {
      process.kill(-child.pid, sig)
    } catch {
      // Already gone -- nothing left to signal.
    }
  }

  function onAbort(): void {
    killGroup('SIGTERM')
    killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
  }

  if (opts.signal?.aborted) {
    onAbort()
  } else {
    opts.signal?.addEventListener('abort', onAbort)
  }
  child.stdin.write(opts.input)
  child.stdin.end()
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      teeText(child.stdout, opts.onStdout, opts.retain),
      tailText(child.stderr),
      child.exited,
    ])
    // Rejecting on our own abort (not resolving partial stdout) lets runOneHop's catch record "timeout" via `controller.signal.aborted`, as the openai-http path's aborted fetch() does.
    if (opts.signal?.aborted) {
      throw new Error('agentic launch aborted')
    }
    return { stdout, stderr, exitCode }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    clearTimeout(killTimer)
  }
}

type BuildArgvInput = {
  /** The absolute path the install script resolved — never a bare `bunx`, never a path this module guesses. */
  bunx: string
  /** Which agent CLI, from the spec. `agents.ts` supplies its package and its launch argv. */
  agent: string
  /** The configured pin, e.g. `"1.2.3"` — never `"latest"`. */
  agentVersion: string
  /** `[engine.args]`, rendered last so the operator can extend but never precede or replace what came before. */
  args: Record<string, unknown>
  /** The rendered empty MCP config claude's `--strict-mcp-config` must name — a bare flag closes nothing. Ignored by an agent that takes no such flag. */
  mcpConfigPath: string
  /** Launch in the agent's streamed output format, for a caller reading deltas as they print. */
  streaming?: boolean
  /** Caller-supplied system instructions, passed through an agent's dedicated system-prompt channel. */
  systemPrompt?: string
  /** Use the claude research floor, which has web search and no file tools. */
  research?: boolean
  /** The caller's `reasoning_effort`, already checked against the route's own list; only claude takes it. */
  effort?: string
  /** `response_format` json_schema as JSON text; claude only (`--json-schema`). */
  jsonSchema?: string
  /** The prompt is one stream-json user message (it carries images), not plain text. */
  structuredInput?: boolean
  /** Overrides the agent's own `resolveBinary` for a test, which cannot redirect `Bun.which` or `homedir()` in-process. Ignored for an npm-pinned agent. */
  resolveBinary?: () => string
  /** The install tree a passed pin proof filled; see `AgentCli.installedBin`. Unset for the proof itself, which is what fills it. */
  installCache?: string
}

/** The pinned binary under `bunx`'s per-uid tree in `cache`, when one is there. */
function installedBinary(cache: string, pkg: string, bin: string): string | undefined {
  const root = join(cache, 'install', 'cache')
  if (!existsSync(root)) {
    return undefined
  }
  return readdirSync(root)
    .filter((name) => name.startsWith('.bunx-'))
    .map((tree) => join(root, tree, pkg, 'node_modules', '.bin', bin))
    .find((path) => existsSync(path))
}

/**
 * Built fresh on every call; an agent's argv floor is prepended and no config or `spec_dir`
 * override can reach it. The pinned-package prefix applies only to an agent `bunx` fetches; one
 * with `resolveBinary` resolves its installed binary each call (so a self-update is picked up)
 * and throws rather than fall through to a bare name the child's PATH might lack.
 */
export function buildArgv(input: BuildArgvInput): string[] {
  const agent = agentCli(input.agent)
  if (agent === undefined) {
    throw new Error(`unknown agent "${input.agent}"`)
  }
  const pinned = `${agent.pkg}@${input.agentVersion}`
  const installed =
    agent.installedBin === undefined || input.installCache === undefined
      ? undefined
      : installedBinary(input.installCache, pinned, agent.installedBin)
  const fetched = installed === undefined ? [input.bunx, pinned] : [installed]
  const command =
    agent.resolveBinary === undefined ? fetched : [(input.resolveBinary ?? agent.resolveBinary)()]
  return [
    ...command,
    ...agent.launch(input.mcpConfigPath, {
      streaming: input.streaming === true,
      systemPrompt: input.systemPrompt,
      research: input.research === true,
      effort: input.effort,
      structuredInput: input.structuredInput === true,
    }),
    ...(input.jsonSchema === undefined ? [] : [...CLAUDE_JSON_SCHEMA_FLAG, input.jsonSchema]),
    ...argvFromArgs(input.args),
  ]
}

/** Spawned processes get an allowlist, never the ambient environment — a `--user` unit hands every child the manager's environment otherwise, secrets included. */
export function buildChildEnv(
  allowlist: readonly string[],
  ambient: NodeJS.ProcessEnv = ambientEnv,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of allowlist) {
    const value = ambient[key]
    if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

type RunAgenticInput = {
  /** Which agent CLI the spec declared. Decides the argv, the parser and the login carried into the sandbox. */
  agent: string
  agentVersion: string
  args: Record<string, unknown>
  envAllowlist: readonly string[]
  /** Where the process starts, and the one place under the operator's home it may read. Absent or empty is a 400 that never advances a chain. */
  workdir: string | undefined
  prompt: string
  systemPrompt?: string
  research?: boolean
  effort?: string
  jsonSchema?: string
  /** Base64 images for the turn; with any, `prompt` plus these go to claude as one stream-json user message. */
  images?: readonly ImageBlock[]
  spawn: AgenticSpawn
  /** The absolute path `resolveBunx` produced, which refuses to be empty. */
  bunx: string
  /** Overrides `resolveBwrap` for a test. */
  bwrap?: string | null
  /** Overrides `resolvePasta()`; only ever set by a test. */
  pasta?: string | null
  /** Where this agent's own model lives. Required by an agent with a `configure`; ignored by one without. */
  upstream?: AgentTarget
  ambientEnv?: NodeJS.ProcessEnv
  /**
   * Set on the child unconditionally, after the allowlist: values the caller chose for this launch
   * (such as a redirected upstream's base URL and key), unlike `envAllowlist`, which governs what
   * leaks in from this process. Wins on a name collision.
   */
  extraEnv?: Record<string, string>
  /** Forwarded to `spawn` verbatim; see `AgenticSpawnOptions.signal`. Absent for a probe run, which has no chain hop or timeout above it. */
  signal?: AbortSignal
  /** Answer text as the CLI prints it. Presence switches the launch to the agent's streamed output format; the verdict still comes from `parse` over the whole stdout. */
  onDelta?: (text: string) => void
  /** See `BuildArgvInput.resolveBinary`. */
  resolveBinary?: () => string
  /** The pin proof alone writes a Bun install tree, and only this private one: normal launches see the shared cache through a throwaway overlay. */
  seedSandboxCache?: string
  /** Further writable paths inside the sandbox: only a probe's witness directory, so a hook that fires is seen outside it. */
  sandboxWritable?: readonly string[]
  /** tmpfs'd before the workdir bind; omitted uses the config default. */
  sandboxMask?: readonly string[]
  /** Windows only; see `Config.windows_sandbox`. */
  windowsSandbox?: WindowsSandboxMode
}

export type RunAgenticResult = {
  status: number
  ok: boolean
  result?: string
  failure?: string
  /** True only when the envelope itself carried `is_error` or failed to parse, never for the 400 workdir rejection; `chain.ts` uses it to keep an envelope failure from advancing a chain like a 5xx. */
  envelopeFailure: boolean
  /** The tail of what the CLI wrote to stderr when its envelope could not be read -- the only place a launch that never answered explains itself. */
  stderrTail?: string
  /** The pin actually embedded in the launched argv. Absent when no process was spawned (the workdir-required 400). */
  version?: string
  /** What the CLI said the run cost, off its own envelope. Absent for a launch that never produced one. */
  usage?: Usage
}

/** `agent.configure`'s env merged into `env` in place plus its `cleanup`, or a 400 when it needs an `upstream` and has none. `cleanup` is `undefined` for claude and cursor: nothing was written. */
function configureUpstream(
  agent: AgentCli,
  upstream: AgentTarget | undefined,
  env: Record<string, string>,
): { cleanup?: () => void; readOnly?: string[]; error?: RunAgenticResult } {
  if (agent.configure === undefined) {
    return {}
  }
  if (upstream === undefined) {
    return {
      error: {
        status: STATUS_BAD_REQUEST,
        ok: false,
        failure: `agent "${agent.id}" has to be pointed at a model; dispatch through a route that names one`,
        envelopeFailure: false,
      },
    }
  }
  const configured = agent.configure(upstream)
  Object.assign(env, configured.env)
  return { cleanup: configured.cleanup, readOnly: configured.readOnly }
}

type LaunchInput = {
  argv: string[]
  env: Record<string, string>
  workdir: string
}

/** The actual launch, once every gate above has cleared: spawn `argv`, then hand the raw stdout to this agent's own envelope parser -- the one place a run's success is decided. */
async function spawnAndParse(
  agent: AgentCli,
  launch: LaunchInput,
  input: RunAgenticInput,
): Promise<RunAgenticResult> {
  const { onDelta } = input
  let pending = ''
  const onStdout =
    onDelta === undefined
      ? undefined
      : (chunk: string): void => {
          pending += chunk
          const lines = pending.split('\n')
          pending = lines.pop() ?? ''
          for (const line of lines) {
            const text = agentDelta(agent.id, line)
            if (text !== '') {
              onDelta(text)
            }
          }
        }
  const spawned = await input.spawn(launch.argv, {
    cwd: launch.workdir,
    env: launch.env,
    input:
      input.images !== undefined && input.images.length > 0
        ? claudeUserTurn(input.prompt, input.images)
        : input.prompt,
    signal: input.signal,
    onStdout,
    retain: (line) => agentRetains(agent.id, line),
  })
  if (onDelta !== undefined) {
    const text = agentDelta(agent.id, pending)
    if (text !== '') {
      onDelta(text)
    }
  }
  const outcome: AgenticOutcome = agent.parse(spawned.stdout)
  return {
    status: outcome.ok ? STATUS_OK : STATUS_BAD_GATEWAY,
    ok: outcome.ok,
    result: outcome.result,
    failure: outcome.ok ? outcome.failure : launchFailure(outcome.failure, spawned.stderr),
    envelopeFailure: !outcome.ok,
    version: input.agentVersion,
    // Carried even when the run failed: a run that errored after spending still spent.
    usage: outcome.usage,
    stderrTail: outcome.ok ? undefined : stderrTail(spawned.stderr),
  }
}

/** A flag that dissolves the floor is a request-shape error and the child is never spawned. Duplicates of flags engined prepends stay the config parser's refusal. */
function refusedArgs(args: Record<string, unknown>): RunAgenticResult | undefined {
  const dissolving = argKeysAsFlags(args).filter((arg) => {
    const bare = arg.split('=', 1)[0] ?? arg
    return (FORBIDDEN_AGENTIC_FLAGS as readonly string[]).includes(bare)
  })
  const [first] = dissolving
  if (first === undefined) {
    return undefined
  }
  // Same sentence config parse throws, so a launch and a probe name the flag alike.
  let failure = `request: ${first} dissolves the read-only floor`
  try {
    assertNoForbiddenFlags([first], 'request')
  } catch (err) {
    if (err instanceof Error) {
      failure = err.message
    }
  }
  return {
    status: STATUS_BAD_REQUEST,
    ok: false,
    failure,
    envelopeFailure: false,
  }
}

export async function runAgentic(input: RunAgenticInput): Promise<RunAgenticResult> {
  const refused = refusedArgs(input.args)
  if (refused !== undefined) {
    return refused
  }
  if (input.workdir === undefined || input.workdir === '') {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure:
        'workdir is required for an agentic attempt: add "workdir": "<a directory under your home>" to the request body, beside "model"',
      envelopeFailure: false,
    }
  }
  // Resolved once: the check, the bwrap bind and the child's cwd all take this exact string, so a symlink flipped after the check cannot change what gets bound.
  let workdir: string
  try {
    workdir = realpathSync(input.workdir)
    if (!statSync(workdir).isDirectory()) {
      throw new Error('not a directory')
    }
  } catch {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure: `workdir ${input.workdir} does not exist for engined (the service runs with PrivateTmp, so /var/tmp is private to it; use a directory under the user's home or /tmp)`,
      envelopeFailure: false,
    }
  }
  const sensitive = workdirForbidden(workdir, undefined, input.sandboxMask)
  if (sensitive !== undefined) {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure: sensitive,
      envelopeFailure: false,
    }
  }
  if (input.systemPrompt?.includes('\0') === true) {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure: 'system prompt must not contain a NUL byte',
      envelopeFailure: false,
    }
  }
  const agent = agentCli(input.agent)
  if (agent === undefined) {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure: `unknown agent "${input.agent}"`,
      envelopeFailure: false,
    }
  }
  if (input.research === true && agent.id !== 'claude') {
    return {
      status: STATUS_BAD_REQUEST,
      ok: false,
      failure: `agent "${agent.id}" does not support research mode`,
      envelopeFailure: false,
    }
  }
  const mcpConfigPath = renderEmptyMcpConfig()
  let argv: string[] = buildArgv({
    bunx: input.bunx,
    agent: agent.id,
    agentVersion: input.agentVersion,
    args: input.args,
    mcpConfigPath,
    streaming: input.onDelta !== undefined,
    systemPrompt: input.systemPrompt,
    research: input.research,
    effort: input.effort,
    jsonSchema: input.jsonSchema,
    structuredInput: input.images !== undefined && input.images.length > 0,
    resolveBinary: input.resolveBinary,
    installCache: input.seedSandboxCache === undefined ? sharedInstallCache(agent) : undefined,
  })
  const env: Record<string, string> = {
    ...buildChildEnv(input.envAllowlist, input.ambientEnv ?? ambientEnv),
  }
  // `configure`'s per-launch file outlives this call only until the spawn returns; the `try` below also covers the bwrap-missing and spawn-throws paths.
  const configured = configureUpstream(agent, input.upstream, env)
  if (configured.error) {
    return configured.error
  }
  let sandboxCleanup: (() => void) | undefined
  try {
    const sandboxed = applyFloor(
      agent,
      {
        workdir,
        argv,
        env,
        bwrapOverride: input.bwrap,
        seedCache: input.seedSandboxCache,
        readOnly: [mcpConfigPath, ...(configured.readOnly ?? [])],
        writable: input.sandboxWritable,
        sandboxMask: input.sandboxMask,
        upstreamUrl: input.upstream?.baseUrl,
        extraEnv: input.extraEnv,
        pasta: input.pasta,
      },
      input.windowsSandbox,
    )
    if ('missing' in sandboxed) {
      // Never a fallback to a weaker launch: without bwrap the agent writes and reads as the
      // operator, and without pasta it reaches the host's loopback services and X11 socket.
      return {
        status: STATUS_UNAVAILABLE,
        ok: false,
        failure: `agent "${agent.id}" needs ${sandboxed.missing} for its sandbox and none was found; ${SANDBOX_FIX[sandboxed.missing]}`,
        envelopeFailure: false,
      }
    }
    sandboxCleanup = sandboxed.cleanup
    ;({ argv } = sandboxed)
    if (input.systemPrompt !== undefined) {
      placeSystemPrompt(argv, sandboxed.home, input.systemPrompt)
    }
    Object.assign(env, input.extraEnv)
    return await spawnAndParse(
      agent,
      { argv, env, workdir },
      sandboxed.spawn === undefined ? input : { ...input, spawn: sandboxed.spawn },
    )
  } finally {
    sandboxCleanup?.()
    configured.cleanup?.()
  }
}
