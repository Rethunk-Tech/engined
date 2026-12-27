/** The agent CLIs engined can launch and everything that differs between them (package, argv, stdout shape, login, argv floor), so nothing else needs to know which agent it talks to. */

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
import { stateDir } from './paths.ts'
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
}

/**
 * An agent names an npm package (`bunx <pkg>@<agentVersion>` pins the binary) or
 * resolves an installed binary itself, never both. `resolveBinary` resolves fresh
 * per call so a self-update is picked up, and throws rather than fall back to a
 * bare command name a child's narrower PATH might miss.
 */
export type AgentCli = AgentCliCommon &
  ({ pkg: string; resolveBinary?: undefined } | { pkg?: undefined; resolveBinary: () => string })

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

/** One NDJSON line as an event, or `null` for a blank or unparseable one -- neither of which counts as an event. */
function eventOf(line: string): Record<string, unknown> | null {
  return line.trim() === '' ? null : parseRecord(line)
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
    // request "into the standard OpenAI Chat Completions format". No route can
    // redirect cursor yet.
    wire: AGENT_WIRES.cursor,
    // cursor has no config-path flag of its own -- `mcpConfigPath` is part
    // of every agent's `launch` signature but unused here.
    launch: () => ['-p', ...CURSOR_OUTPUT_FORMAT, ...CURSOR_FLOOR],
    parse: parseCursorEvents,
    delta: cursorDelta,
    retains: isResultEvent,
    // Never redirected: `CURSOR_API_KEY` is format-checked client-side before any
    // network attempt, and no key on this box passes, so redirecting cursor
    // through the door would fail every launch, ambient ones included.
  },
}

export const AGENT_IDS = Object.keys(AGENTS)

/** `undefined` for a name no agent answers to, which the spec parser turns into a `ParseError`. */
export function agentCli(id: string): AgentCli | undefined {
  return AGENTS[id]
}
