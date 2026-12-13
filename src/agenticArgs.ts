import { ParseError } from './errors/parse.ts'

/** Prepended in code on every agentic launch and removable by no config or `spec_dir` override. `--safe-mode` alone is not enough: the tool allowlist and the MCP closure are each insufficient alone, so all three are the floor. */
export const AGENTIC_FLOOR = [
  '--safe-mode',
  '--tools',
  'Read,Grep,Glob',
  '--strict-mcp-config',
] as const

/** Not a safety floor, only so stdout is the JSON the parser expects; unconditional in code, so never put `output-format` in `[engine.args]`. */
export const CLAUDE_OUTPUT_FORMAT = ['--output-format', 'json'] as const

/** Names the empty config `--strict-mcp-config` holds claude to; prepended so no config can name a second file and open the MCP door. */
export const CLAUDE_MCP_CONFIG_FLAG = ['--mcp-config'] as const

/** A turn with images arrives as one stream-json user message on stdin. */
export const CLAUDE_INPUT_FORMAT = ['--input-format', 'stream-json'] as const

/** Carries the caller's `reasoning_effort`; prepended so `[engine.args]` cannot double it. */
export const CLAUDE_EFFORT_FLAG = ['--effort'] as const

/** Carries a caller's json_schema; prepended so `[engine.args]` cannot supply a second one. */
export const CLAUDE_JSON_SCHEMA_FLAG = ['--json-schema'] as const

/** The streamed form: `stream-json` needs `--verbose` in print mode, and partial messages are what make it a stream of deltas rather than one chunk per turn. */
export const CLAUDE_STREAM_FORMAT = [
  '--output-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
] as const

/** `--output-format text` emits an empty stream on a refused write; the tool calls and refusal show only in the `stream-json` log, so this is the floor's evidence. */
export const CURSOR_OUTPUT_FORMAT = ['--output-format', 'stream-json'] as const

/**
 * cursor's floor is a mode, not a tool allowlist (docs/security-model.md): `--mode ask` answers without edits. `--mode plan` is not a floor:
 * a write prompt SwitchMode'd to agent and created the file. `--trust` adds no write capability; without it the workspace-trust prompt refuses the launch before ask mode.
 */
export const CURSOR_FLOOR = ['--mode', 'ask', '--trust'] as const

/**
 * Everything engined prepends to an agentic launch, per agent (floor and output format alike, since a config re-supplying either reaches the child).
 * Per agent because the floor differs: claude's is argv, cursor's a mode, opencode's the bwrap mount table. `agents.ts` composes launches from these.
 */
export const AGENT_PREPENDED_ARGV: Record<string, readonly (readonly string[])[]> = {
  claude: [
    CLAUDE_OUTPUT_FORMAT,
    CLAUDE_STREAM_FORMAT,
    AGENTIC_FLOOR,
    CLAUDE_MCP_CONFIG_FLAG,
    CLAUDE_EFFORT_FLAG,
    CLAUDE_JSON_SCHEMA_FLAG,
    CLAUDE_INPUT_FORMAT,
  ],
  cursor: [CURSOR_OUTPUT_FORMAT, CURSOR_FLOOR],
}

/** Each dissolves the guarantee. Fatal at parse wherever they appear. */
export const FORBIDDEN_AGENTIC_FLAGS = [
  // opencode's "auto-approve permissions not explicitly denied": it cannot reach the sandbox floor but hands an agent shell and network without asking.
  '--auto',
  '--add-dir',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
  // cursor's two spellings of "run everything without asking" (`--yolo` aliases `--force`), refused by name before spawn.
  '--force',
  '--yolo',
  // cursor's escape hatch from its sandbox. Only `disabled` dissolves anything, but config sites validate a KEY (no values), so a value-conditional refusal cannot be made there; the key is the danger.
  '--sandbox',
] as const

/**
 * Derived from `AGENT_PREPENDED_ARGV`, not hand-copied: a config key rendering to `--tools` (or any prepended flag) would append a SECOND copy, and
 * last-wins parsing makes the config's value the real one. Deriving covers any flag later added. Format flags are included because re-supplying
 * `--output-format` to cursor silences the `stream-json` log that IS its floor's evidence (docs/security-model.md), while on claude it only fails the parser closed.
 * Flattened across agents because config sites know the engine, not the agent id that arrives later from its spec.
 */
const AGENT_PREPENDED_FLAG_NAMES = new Set<string>(
  Object.values(AGENT_PREPENDED_ARGV).flatMap((groups) =>
    groups.flatMap((tokens) => tokens.filter((token) => token.startsWith('--'))),
  ),
)

/**
 * Forbidden by name alone, as is any flag duplicating one the floor sets. Config sites pass `argKeysAsFlags` (keys, no values), so a rule reading
 * `argv[i + 1]` would read the next KEY and wave the flag through; a flag whose danger depends on its value cannot be judged here, so none is admitted.
 * Throws `ParseError` naming the flag and the file.
 */
export function assertNoForbiddenFlags(argv: readonly string[], file: string): void {
  for (const arg of argv) {
    const bare = arg.split('=', 1)[0] ?? arg
    if ((FORBIDDEN_AGENTIC_FLAGS as readonly string[]).includes(bare)) {
      throw new ParseError(`${bare} dissolves the read-only floor`, file)
    }
    if (AGENT_PREPENDED_FLAG_NAMES.has(bare)) {
      throw new ParseError(
        `${bare} duplicates a flag engined prepends on every agentic launch; it cannot be overridden, only engined's own value would apply`,
        file,
      )
    }
  }
}

/** The one way args become argv: `--key`, bare when `true`, the stringified value otherwise, nothing for `false`/`null`/`undefined` (never `--key false`). */
export function argvFromArgs(args: Record<string, unknown>): string[] {
  const argv: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (value === false || value === null || value === undefined) {
      continue
    }
    argv.push(`--${key}`)
    if (value !== true) {
      argv.push(String(value))
    }
  }
  return argv
}

/** Every key an args table declares, as a flag regardless of value: the floor is checked by KEY, so `= false` must still be seen. */
export function argKeysAsFlags(args: Record<string, unknown>): string[] {
  return Object.keys(args).map((key) => `--${key}`)
}
