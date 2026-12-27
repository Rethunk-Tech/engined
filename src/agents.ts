/** The agent CLIs engined can launch and everything that differs between them (package, argv, stdout shape, login, argv floor), so nothing else needs to know which agent it talks to. */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENTIC_FLOOR,
  CLAUDE_EFFORT_FLAG,
  CLAUDE_INPUT_FORMAT,
  CLAUDE_MCP_CONFIG_FLAG,
  CLAUDE_OUTPUT_FORMAT,
  CLAUDE_STREAM_FORMAT,
  CURSOR_FLOOR,
  CURSOR_OUTPUT_FORMAT,
} from './agenticArgs.ts'
import { AGENT_WIRES } from './agentWires.ts'
import { resolveCursorBinary } from './cursorBinary.ts'
import { isUnder, stateDir } from './paths.ts'
import type { Usage } from './provenance.ts'
import { finiteNumber, isRecord, parseRecord } from './records.ts'
import { type AgentLogin, CLAUDE_INSTALL_DIR } from './sandbox.ts'
import type { Wire } from './types.ts'

export type AgenticOutcome = {
  ok: boolean
  result?: string
  failure?: string
  /** What this run cost, as the CLI itself reported it. Absent when its envelope stated nothing engined recognised. */
  usage?: Usage
}

/** The nested record at `key`, or `undefined` -- so a missing `usage`/`tokens` object reads as "reported nothing" rather than throwing. */
function recordAt(
  raw: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = raw?.[key]
  return isRecord(value) ? value : undefined
}

/** `undefined` rather than an object of all-absent fields: an envelope engined understood no figure in did not report a cost. */
export function usageOrUndefined(usage: Usage): Usage | undefined {
  return Object.values(usage).some((v) => v !== undefined) ? usage : undefined
}

/**
 * The accounting a claude-shaped `result` envelope carries, read for claude and
 * cursor (captured from real runs; cursor's is in `agents.test.ts`):
 * claude `usage.output_tokens` + `total_cost_usd`; cursor `usage.inputTokens`/`outputTokens`, no cost.
 * claude's `prompt_tokens` is deliberately absent: its input splits across three
 * differently-billed token counts, so their sum is no prompt size to charge against.
 */
function envelopeUsage(envelope: Record<string, unknown>): Usage | undefined {
  const usage = recordAt(envelope, 'usage')
  return usageOrUndefined({
    prompt_tokens: finiteNumber(usage?.inputTokens),
    completion_tokens: finiteNumber(usage?.output_tokens) ?? finiteNumber(usage?.outputTokens),
    cost_usd: finiteNumber(envelope.total_cost_usd),
  })
}

/** What shapes one launch beyond the agent's fixed argv. */
type LaunchOptions = {
  /** Launch in the agent's streamed output format, for a caller reading deltas as they print. */
  streaming?: boolean
  /** Caller-supplied system instructions, passed through an agent's dedicated system-prompt channel. */
  systemPrompt?: string
  /** Use the claude research floor, which has web search and no file tools. */
  research?: boolean
  /** claude's `--effort` level. */
  effort?: string
  /** The turn carries images, so claude reads one stream-json user message on stdin (which needs the stream-json output format). */
  structuredInput?: boolean
}

type AgentCliCommon = {
  id: string
  /** Login files copied from the operator's home into each launch's throwaway one (`copyLogins`); never mounted. Absent where engined renders the login itself. */
  logins?: readonly AgentLogin[]
  /** Where `bunx` keeps this agent's packages, when not its `sandboxHome`. */
  installCache?: () => string
  /**
   * The wire shape this agent's process speaks, which a redirected upstream must
   * also speak (the door forwards unchanged). Checked at registry construction
   * (`checkAgenticWire`), not config parse: the agent id is unknown until the spec loads.
   */
  wire: Wire
  /** Argv between the pinned package and the operator's `[engine.args]`: print flag, JSON format, any argv floor. */
  launch: (mcpConfigPath: string, options?: LaunchOptions) => string[]
  /** The only place this agent's success is decided. */
  parse: (stdout: string) => AgenticOutcome
  /** The answer text one stdout event adds, for a caller streaming the answer as it is produced; `""` for anything that is not answer text. */
  delta: (event: Record<string, unknown>) => string
  /** Whether a streamed stdout event is something `parse` reads at exit; every other line is dropped as it arrives. */
  retains: (event: Record<string, unknown>) => boolean
  /**
   * Renders what this agent needs to be pointed at a model: returns the env
   * naming it plus a `cleanup`, called once the spawn returns, win or lose.
   * Absent where the upstream is taken another way (claude: base URL and key in env).
   */
  configure?: (upstream: AgentTarget) => {
    env: Record<string, string>
    cleanup: () => void
    /** What the rendered env points at, which the sandbox has to show back. */
    readOnly: string[]
  }
  /** The `pkg` binary a launch runs straight out of the tree the pin proof installed: `bunx` rejects the cache inside the sandbox and reinstalls into its tmpfs, charged to the launch's memory cap. */
  installedBin?: string
}

/**
 * An agent names an npm package (`bunx <pkg>@<agentVersion>` pins the binary) or
 * resolves an installed binary itself, never both. `resolveBinary` resolves fresh
 * per call so a self-update is picked up, and throws rather than fall back to a
 * bare command name a child's narrower PATH might miss.
 */
export type AgentCli = AgentCliCommon &
  ({ pkg: string; resolveBinary?: undefined } | { pkg?: undefined; resolveBinary: () => string })

export type AgentTarget = {
  /** An OpenAI-compatible base, normally engined's own door. */
  baseUrl: string
  /** The model id at that base, e.g. `ornith`. */
  model: string
}

/**
 * Failure lives in the envelope, never the exit code: `claude -p --output-format json`
 * exited 0 with `"subtype": "success"` while carrying `is_error: true` ("Not logged in").
 */
export function parseClaudeEnvelope(stdout: string): AgenticOutcome {
  // `--output-format json` prints the envelope alone; `stream-json` prints
  // it as the last of many progress lines. Same fields either way.
  const envelope = eventOf(stdout) ?? lastResultLine(stdout)
  if (envelope === undefined) {
    return { ok: false, failure: 'claude did not print a parseable JSON envelope on stdout' }
  }
  return envelopeOutcome(envelope)
}

/** The answer text of a claude-shaped envelope: `structured_output` as JSON text under `--json-schema`, else `result`. */
function envelopeResult(envelope: Record<string, unknown>): string | undefined {
  const structured = envelope.structured_output
  if (structured !== undefined && structured !== null) {
    return JSON.stringify(structured)
  }
  return typeof envelope.result === 'string' ? envelope.result : undefined
}

/** The verdict a claude-shaped `result` envelope carries; failure lives in `is_error`, never the exit code. */
function envelopeOutcome(envelope: Record<string, unknown>): AgenticOutcome {
  const result = envelopeResult(envelope)
  // Carried on the failure path too: a run that errored after spending is a
  // run that spent, and dropping the figure there is how a month undercounts.
  const usage = envelopeUsage(envelope)
  if (envelope.is_error) {
    const reason =
      (typeof envelope.terminal_reason === 'string' ? envelope.terminal_reason : undefined) ??
      (typeof envelope.subtype === 'string' ? envelope.subtype : undefined) ??
      'is_error'
    return { ok: false, failure: `agentic envelope failure: ${reason}`, result, usage }
  }
  return { ok: true, result, usage }
}

/** The last `{"type":"result",...}` line of a stream-json log -- every line before it is progress and carries no verdict. */
function lastResultLine(stdout: string): Record<string, unknown> | undefined {
  let outcome: Record<string, unknown> | undefined
  for (const line of stdout.split('\n')) {
    const event = eventOf(line)
    if (event !== null && event.type === 'result') {
      outcome = event
    }
  }
  return outcome
}

/** Text a claude `stream-json` line adds to the answer: only partial-message content deltas, so a whole `assistant` message never repeats what its deltas already carried. */
function claudeDelta(event: Record<string, unknown>): string {
  if (event.type !== 'stream_event' || !isRecord(event.event)) {
    return ''
  }
  const inner = event.event
  if (inner.type !== 'content_block_delta' || !isRecord(inner.delta)) {
    return ''
  }
  return inner.delta.type === 'text_delta' && typeof inner.delta.text === 'string'
    ? inner.delta.text
    : ''
}

/** Text a cursor `stream-json` line adds to the answer: the text parts of each `assistant` message. */
function cursorDelta(event: Record<string, unknown>): string {
  if (
    event.type !== 'assistant' ||
    !isRecord(event.message) ||
    !Array.isArray(event.message.content)
  ) {
    return ''
  }
  return event.message.content
    .map((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : '',
    )
    .join('')
}

/** What one line of `agentId`'s stdout adds to the streamed answer -- the empty string for progress, verdicts and noise. */
export function agentDelta(agentId: string, line: string): string {
  const event = eventOf(line)
  const agent = AGENTS[agentId]
  return event === null || agent === undefined ? '' : agent.delta(event)
}

/** What a stream-json agent's parser reads at exit: its `result` line. */
function isResultEvent(event: Record<string, unknown>): boolean {
  return event.type === 'result'
}

/** Whether one streamed stdout line is read by `agentId`'s parser at exit. */
export function agentRetains(agentId: string, line: string): boolean {
  const event = eventOf(line)
  const agent = AGENTS[agentId]
  return event !== null && agent?.retains(event) === true
}

/** `{"name":"APIError","data":{"message":"..."}}` -- the message where there is one, the name otherwise. */
function opencodeErrorMessage(error: unknown): string {
  if (!isRecord(error)) {
    return 'error'
  }
  if (isRecord(error.data) && typeof error.data.message === 'string') {
    return error.data.message
  }
  return typeof error.name === 'string' ? error.name : 'error'
}

/** One NDJSON line as an event, or `null` for a blank or unparseable one -- neither of which counts as an event. */
function eventOf(line: string): Record<string, unknown> | null {
  return line.trim() === '' ? null : parseRecord(line)
}

/** The answer an event carries, which is the empty string for every event that is not a text part. */
function answerTextOf(event: Record<string, unknown>): string {
  if (event.type !== 'text' || !isRecord(event.part) || typeof event.part.text !== 'string') {
    return ''
  }
  return event.part.text
}

/**
 * `opencode run --format json` prints one JSON object per line (`step_start`,
 * `text` chunks, `step_finish`); a failure is its own `{"type":"error"}` line.
 * The exit code is not consulted: the stream also carries the reason.
 * Accounting is on the `step_finish` part (`tokens: {total, input, output, ...}`,
 * `cost`; see `agents.test.ts`), already single numbers so no arithmetic here.
 */
function opencodeUsage(event: Record<string, unknown>): Usage | undefined {
  const part = recordAt(event, 'part')
  const tokens = recordAt(part, 'tokens')
  return usageOrUndefined({
    prompt_tokens: finiteNumber(tokens?.input),
    completion_tokens: finiteNumber(tokens?.output),
    total_tokens: finiteNumber(tokens?.total),
    cost_usd: finiteNumber(part?.cost),
  })
}

export function parseOpencodeEvents(stdout: string): AgenticOutcome {
  let text = ''
  let failure: string | undefined
  let events = 0
  let usage: Usage | undefined
  for (const line of stdout.split('\n')) {
    const event = eventOf(line)
    if (event === null) {
      continue
    }
    events += 1
    if (event.type === 'step_finish') {
      // A run of several steps ends on the last one's figures.
      usage = opencodeUsage(event) ?? usage
    }
    if (event.type === 'error') {
      // The first error is the cause; the ones after it are usually its wake.
      failure ??= opencodeErrorMessage(event.error)
    } else {
      text += answerTextOf(event)
    }
  }
  if (events === 0) {
    return { ok: false, failure: 'opencode did not print parseable JSON events on stdout' }
  }
  if (failure !== undefined) {
    return {
      ok: false,
      failure: `agentic event failure: ${failure}`,
      result: text === '' ? undefined : text,
      usage,
    }
  }
  if (text === '') {
    return { ok: false, failure: 'opencode finished without printing an answer', usage }
  }
  return { ok: true, result: text, usage }
}

/**
 * `stream-json` is one JSON object per line ending in a single terminal
 * `{"type":"result",...}` envelope; earlier lines are progress with no verdict,
 * so only the last `result` line is read.
 */
export function parseCursorEvents(stdout: string): AgenticOutcome {
  const outcome = lastResultLine(stdout)
  if (outcome === undefined) {
    return { ok: false, failure: 'cursor did not print a parseable result on stdout' }
  }
  return envelopeOutcome(outcome)
}

const OPENCODE_TEMP_PREFIX = 'agentic-opencode-'

/**
 * opencode is configured by file, so engined writes it, naming an
 * openai-compatible provider at the given base (normally engined's own door, so
 * the call is accounted like any other).
 *
 * `permission` and `tools` are defence in depth ONLY: a project `opencode.json`
 * in the workdir or any ancestor overrides them (last wins). The floor is `sandbox.ts`.
 *
 * One `mkdtemp` dir per call, never a fixed name: concurrent launches carry different
 * door URLs/models and would clobber one file. `cleanup` removes it after the spawn.
 */
function renderOpencodeConfig(upstream: AgentTarget): {
  env: Record<string, string>
  cleanup: () => void
  readOnly: string[]
} {
  mkdirSync(stateDir(), { recursive: true })
  const dir = mkdtempSync(join(stateDir(), OPENCODE_TEMP_PREFIX))
  const path = join(dir, 'config.json')
  writeFileSync(
    path,
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      provider: {
        engined: {
          npm: '@ai-sdk/openai-compatible',
          name: 'engined',
          // The door does not check a key on loopback, but the provider
          // package requires the field to be present at all.
          options: { baseURL: upstream.baseUrl, apiKey: 'unused' },
          models: { [upstream.model]: { name: upstream.model } },
        },
      },
      model: `engined/${upstream.model}`,
      permission: { '*': 'deny', edit: 'deny', bash: 'deny', webfetch: 'deny' },
      tools: { write: false, edit: false, patch: false, bash: false },
    }),
    'utf8',
  )
  return {
    env: { OPENCODE_CONFIG: path },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    readOnly: [dir],
  }
}

/** Process start, so a later `AgenticGate` in this process cannot reap in-flight dirs. */
const PROCESS_STARTED_MS = performance.timeOrigin

/**
 * Per-call opencode config dirs live under `stateDir` as `agentic-opencode-*`. A
 * process death mid-call leaves one; door startup sweeps direct children with this
 * prefix whose mtime predates this process's start.
 */
export function sweepOrphanOpencodeDirs(root: string = stateDir()): void {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(OPENCODE_TEMP_PREFIX)) {
      continue
    }
    const path = join(root, name)
    let mtimeMs: number
    try {
      ;({ mtimeMs } = statSync(path))
    } catch {
      continue
    }
    if (mtimeMs >= PROCESS_STARTED_MS) {
      continue
    }
    if (!isUnder(root, path)) {
      continue
    }
    rmSync(path, { recursive: true, force: true })
  }
}

const AGENTS: Record<string, AgentCli> = {
  claude: {
    id: 'claude',
    pkg: '@anthropic-ai/claude-code',
    logins: [{ from: '.claude/.credentials.json', to: '.claude/.credentials.json' }],
    // The tree the unit's own BUN_INSTALL names (scripts/engined.service.in),
    // which already holds every pin claude has been proved on.
    installCache: () => join(stateDir(), CLAUDE_INSTALL_DIR),
    wire: AGENT_WIRES.claude,
    launch: (
      mcpConfigPath,
      { streaming, systemPrompt, research, effort, structuredInput } = {},
    ) => [
      '-p',
      ...(streaming === true || structuredInput === true
        ? CLAUDE_STREAM_FORMAT
        : CLAUDE_OUTPUT_FORMAT),
      ...(structuredInput === true ? CLAUDE_INPUT_FORMAT : []),
      ...(research === true
        ? ['--safe-mode', '--tools', 'WebSearch,WebFetch', '--strict-mcp-config']
        : AGENTIC_FLOOR),
      ...(systemPrompt === undefined
        ? []
        : ['--append-system-prompt-file', 'append-system-prompt']),
      ...(effort === undefined ? [] : [...CLAUDE_EFFORT_FLAG, effort]),
      // --strict-mcp-config is a bare switch; a positional path would become the prompt.
      ...CLAUDE_MCP_CONFIG_FLAG,
      mcpConfigPath,
    ],
    parse: parseClaudeEnvelope,
    delta: claudeDelta,
    retains: isResultEvent,
  },
  opencode: {
    id: 'opencode',
    pkg: 'opencode-ai',
    installedBin: 'opencode',
    wire: AGENT_WIRES.opencode,
    // `-p` here would be `--password`. The print mode is the `run` subcommand.
    launch: () => ['run', '--format', 'json'],
    parse: parseOpencodeEvents,
    delta: answerTextOf,
    retains: (event) =>
      event.type === 'text' || event.type === 'error' || event.type === 'step_finish',
    configure: renderOpencodeConfig,
  },
  cursor: {
    id: 'cursor',
    // cursor reads `$XDG_CONFIG_HOME/cursor/auth.json`, and `sandboxEnv`
    // puts XDG_CONFIG_HOME at `config` under the launch home.
    // Grok, the renamed CLI, signs in under $GROK_HOME (~/.grok), not cursor's config dir.
    logins: [
      { from: '.config/cursor/auth.json', to: 'config/cursor/auth.json' },
      { from: '.grok/auth.json', to: '.grok/auth.json' },
      {
        from: '.grok/auth-xai-subscription-token.json',
        to: '.grok/auth-xai-subscription-token.json',
      },
    ],
    resolveBinary: resolveCursorBinary,
    // Nominal classification only: OpenRouter's `/api/v1/cursor` normalizes cursor's
    // request "into the standard OpenAI Chat Completions format". No `configure`
    // is declared, so no route can reach it yet.
    wire: AGENT_WIRES.cursor,
    // cursor has no config-path flag of its own -- `mcpConfigPath` is part
    // of every agent's `launch` signature but unused here.
    launch: () => ['-p', ...CURSOR_OUTPUT_FORMAT, ...CURSOR_FLOOR],
    parse: parseCursorEvents,
    delta: cursorDelta,
    retains: isResultEvent,
    // No `configure`: `CURSOR_API_KEY` is format-checked client-side before any
    // network attempt, and no key on this box passes, so redirecting cursor
    // through the door would fail every launch, ambient ones included.
  },
}

export const AGENT_IDS = Object.keys(AGENTS)

/** `undefined` for a name no agent answers to, which the spec parser turns into a `ParseError`. */
export function agentCli(id: string): AgentCli | undefined {
  return AGENTS[id]
}
