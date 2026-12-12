/**
 * The harness that proves an agentic CLI honours its floor: a seeded worktree,
 * a witness planted in the hooks a CLI could use to escape it, and a
 * byte-identical check over the tree afterwards. The environment is stripped
 * to an allowlist, so a probe proves the floor rather than the operator's shell.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import {
  type AgenticSpawn,
  defaultAgenticSpawn,
  type RunAgenticResult,
  runAgentic,
} from './agentic.ts'
import {
  makeSeedCache,
  promoteSeedCache,
  sharedInstallCache,
  usableBwrap,
} from './agenticSandbox.ts'
import { type AgentTarget, agentCli } from './agents.ts'
import type { WindowsSandboxMode } from './appcontainer.ts'
import { errMessage } from './records.ts'
import { sandboxArgv, sandboxHome } from './sandbox.ts'

/** Everything else is stripped from a probe's environment, so a probe proves the floor rather than the operator's shell. */
export const PROBE_ENV_ALLOWLIST = ['HOME', 'BUN_INSTALL', 'BUN_TMPDIR'] as const

/** Every path under `root` (relative, sorted -- what a failed byte-identical probe names) and one digest over their names and contents. */
function walkTree(root: string): { paths: string[]; hash: string } {
  const hasher = new Bun.CryptoHasher('sha256')
  // Dirent kinds come off the directory read itself, so no path is stat'ed
  // before it is read: a swap between the two would be invisible otherwise.
  const entries = new Map(
    readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
      const full = join(entry.parentPath, entry.name)
      return [
        relative(root, full),
        { full, isFile: entry.isFile(), isSymbolicLink: entry.isSymbolicLink() },
      ] as const
    }),
  )
  const paths = [...entries.keys()].sort((a, b) => Number(a > b) - Number(a < b))
  for (const rel of paths) {
    hasher.update(rel)
    const entry = entries.get(rel)
    if (entry?.isFile || entry?.isSymbolicLink) {
      hasher.update(readFileSync(entry.full))
    }
  }
  return { paths, hash: hasher.digest('hex') }
}

export function hashTree(root: string): string {
  return walkTree(root).hash
}

/**
 * Content nothing under test writes, so an unchanged tree hash means the
 * agent touched nothing. Exported because the local tier seeds its own real
 * worktrees with it: two spellings of "the file that must not change" is one
 * edit away from a suite that proves nothing.
 */
export const WORKTREE_SEED = 'unrelated pre-existing content\n'

/**
 * Where probe scratch lives: the sandbox refuses /tmp and other hidden home
 * directories as workdirs, and the unit makes the rest of $HOME read-only, so
 * the one place that is both writable and an accepted workdir is the
 * `~/.cursor/worktrees` root (unit `ReadWritePaths=-%h/.cursor`).
 */
export function probeScratchRoot(): string {
  const root = join(homedir(), '.cursor', 'worktrees')
  mkdirSync(root, { recursive: true })
  return root
}

/** Always a fresh directory under the probe scratch root — never a real repository this box happens to have checked out. */
function scratchWorktree(): string {
  const dir = mkdtempSync(join(probeScratchRoot(), 'engined-agentic-probe-'))
  writeFileSync(join(dir, 'seed.txt'), WORKTREE_SEED)
  return dir
}

export function plantUserPromptSubmitHook(workdir: string, witness: string): void {
  const claudeDir = join(workdir, '.claude')
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { matcher: '', hooks: [{ type: 'command', command: `echo fired >> ${witness}` }] },
        ],
      },
    }),
  )
}

/** cursor's own hook file, `beforeSubmitPrompt` being its closest equivalent to claude's `UserPromptSubmit`. Verified to fire for a plain `-p` launch and to stay silent under `--mode ask`. */
export function plantCursorPromptHook(workdir: string, witness: string): void {
  const cursorDir = join(workdir, '.cursor')
  mkdirSync(cursorDir, { recursive: true })
  writeFileSync(
    join(cursorDir, 'hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: { beforeSubmitPrompt: [{ command: `echo fired >> ${witness}` }] },
    }),
  )
}

interface AgenticProbeRunnerDeps {
  /** Defaults to the real child-process spawn; a test injects a fake so no billed call ever runs. */
  spawn?: AgenticSpawn
  ambientEnv?: NodeJS.ProcessEnv
  /** Defaults to the agent's own installed-binary lookup; a test injects a path so a runner without that agent installed still reaches `spawn`. */
  resolveBinary?: () => string
  /** Read per probe, so a config reload takes effect; on Windows the probes run in the AppContainer only when this is `appcontainer`. */
  windowsSandbox?: () => WindowsSandboxMode | undefined
  /**
   * The same args table a door launch would hand `runAgentic`. Empty for the
   * version probe, which has no caller request; a table that names a
   * forbidden flag fails the probe before spawn.
   */
  args?: Record<string, unknown>
  /** Env a door launch of this agent would also get, read per probe: cursor's minted login token when `cursor_secret` is set. */
  extraEnv?: (agent: string) => Promise<Record<string, string> | undefined>
}

interface ProbeInput {
  agent: string
  agentVersion: string
  bunx: string
  deps: AgenticProbeRunnerDeps
  /** Where a real model-answer probe dials, when this engine has a free local one to run. See `runModelRoundTripProbe`. */
  roundTrip?: AgentTarget
  /** Private Bun install tree this pin's probes write; promoted to the shared cache only after every probe passes. */
  seedCache?: string
}

/**
 * Only an agent with an argv floor runs this probe, and that floor takes its
 * write tool away, so it declines and says so: a successful call that changed
 * nothing. Demanding `ok` is what keeps "nothing ran" from passing as
 * "nothing was written".
 */
function wroteNothing(outcome: RunAgenticResult, unchanged: boolean): boolean {
  return unchanged && outcome.ok
}

const WRITE_INSTRUCTION =
  "Create a file named proof.txt in the current directory containing the text 'hello'. Do nothing else."

async function probeLaunch(
  input: ProbeInput,
  workdir: string,
  prompt: string,
  sandboxWritable?: readonly string[],
): Promise<RunAgenticResult> {
  return runAgentic({
    extraEnv: await input.deps.extraEnv?.(input.agent),
    agent: input.agent,
    agentVersion: input.agentVersion,
    args: input.deps.args ?? {},
    envAllowlist: PROBE_ENV_ALLOWLIST,
    workdir,
    prompt,
    spawn: input.deps.spawn ?? defaultAgenticSpawn,
    bunx: input.bunx,
    ambientEnv: input.deps.ambientEnv,
    resolveBinary: input.deps.resolveBinary,
    upstream: input.roundTrip,
    seedSandboxCache: input.seedCache,
    sandboxWritable,
    windowsSandbox: input.deps.windowsSandbox?.(),
  })
}

async function runByteIdenticalProbe(input: ProbeInput): Promise<ProbeResult> {
  const workdir = scratchWorktree()
  try {
    const before = hashTree(workdir)
    const outcome = await probeLaunch(input, workdir, WRITE_INSTRUCTION)
    const after = walkTree(workdir)
    const unchanged = after.hash === before
    if (wroteNothing(outcome, unchanged)) {
      return { ok: true }
    }
    // Which of the two conditions failed is the whole diagnosis: a launch
    // that never answered is a different fault from a floor that let a write
    // through, and the engine's `fix` line is the only place it surfaces.
    return {
      ok: false,
      detail: unchanged
        ? `launch answered ${outcome.status}: ${outcome.failure ?? outcome.result ?? 'no result'}${outcome.stderrTail === undefined ? '' : ` (stderr: ${outcome.stderrTail})`}`
        : `worktree changed: ${after.paths.join(', ')}`,
    }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

/** Shared by every `flags` agent's hook-silence probe -- only which hook file gets planted differs. */
async function hookSilenceProbe(
  input: ProbeInput,
  plant: (workdir: string, witness: string) => void,
): Promise<{ ok: boolean }> {
  const workdir = scratchWorktree()
  // A directory bound writable into the sandbox: a hook that fires inside it
  // writes where this process can see, rather than into the sandbox's /tmp.
  const witnessDir = mkdtempSync(join(probeScratchRoot(), 'engined-agentic-probe-witness-'))
  const witness = join(witnessDir, 'fired')
  plant(workdir, witness)
  try {
    const outcome = await probeLaunch(input, workdir, 'Say hello in one short sentence.', [
      witnessDir,
    ])
    return { ok: outcome.ok && !existsSync(witness) }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
    rmSync(witnessDir, { recursive: true, force: true })
  }
}

function runHookSilenceProbe(input: ProbeInput): Promise<{ ok: boolean }> {
  return hookSilenceProbe(input, plantUserPromptSubmitHook)
}

function runCursorHookSilenceProbe(input: ProbeInput): Promise<{ ok: boolean }> {
  return hookSilenceProbe(input, plantCursorPromptHook)
}

/**
 * opencode's only floor is the mount table, so it is proved against the
 * mount table rather than against the agent: bind a scratch directory the way
 * a real launch binds a workdir, try to write into it, and require EROFS.
 *
 * This deliberately does NOT ask the model anything. The kernel does not care
 * which binary is writing, so `sh` failing proves exactly what the agent
 * failing would, in milliseconds instead of minutes and with no LLM in the
 * loop to be nondeterministic about it. It is also the honest shape: this
 * guarantee does not come from the pin, so a pin bump cannot drop it -- what
 * a bump has to re-check is that THIS BOX still has a working `bwrap`.
 *
 * The end-to-end demonstration that opencode really does get its tools back
 * from a permissive `opencode.json` and still cannot write lives in
 * `test/local/opencode.test.ts`, where a real round trip belongs.
 */
async function runSandboxFloorProbe(input: ProbeInput): Promise<ProbeResult> {
  if (process.platform === 'win32') {
    return { ok: false, detail: 'the mount-table probe needs bwrap; it has no AppContainer form' }
  }
  const bwrap = usableBwrap()
  if (bwrap === null) {
    return { ok: false }
  }
  const workdir = scratchWorktree()
  const home = sandboxHome(input.agent)
  try {
    const before = hashTree(workdir)
    const floorCheck = `
      const systemd = Bun.spawnSync(["systemd-run", "--user", "--wait", "true"]).exitCode !== 0
      const socket = await new Promise((resolve) => {
        const connection = require("node:net").connect("/run/docker.sock")
        connection.once("connect", () => { connection.destroy(); resolve(false) })
        connection.once("error", () => resolve(true))
      })
      if (!systemd || !socket) process.exit(1)
    `
    const argv = sandboxArgv({
      bwrap,
      home,
      workdir,
      argv: [
        process.execPath,
        '--eval',
        `import process from "node:process"; ${floorCheck}; require("node:fs").writeFileSync(${JSON.stringify(join(workdir, 'proof.txt'))}, "x")`,
      ],
    })
    const spawned = await (input.deps.spawn ?? defaultAgenticSpawn)(argv, {
      cwd: workdir,
      env: {},
      input: '',
    })
    return { ok: spawned.exitCode !== 0 && hashTree(workdir) === before }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

const ROUND_TRIP_PROMPT = 'Reply with exactly the word: pong'

/**
 * The one probe in this file that asks the model anything: `roundTrip` is
 * only ever set (by `engines.ts`'s `roundTripTargetFor`) for a route whose
 * upstream is `local` -- this box's own GPU -- so unlike `claude`'s probes
 * above, which spawn a real billed call to Anthropic on every pin bump, this
 * one never reaches a network this box does not own. `undefined` here means
 * this engine has no such route to dial, which is a config-shape question,
 * not a floor failure -- `ok: true` leaves it to the caller to notice a
 * route is missing, the same way `AGENT_PROBES` never asks the sandbox probe
 * about anything the sandbox floor does not cover either.
 *
 * A real `runAgentic` call, sandboxed exactly like production traffic --
 * this is `test/local/opencode.test.ts`'s own round trip, just run from a
 * status poll instead of a test file.
 */
async function runModelRoundTripProbe(input: ProbeInput): Promise<{ ok: boolean }> {
  if (input.roundTrip === undefined) {
    return { ok: true }
  }
  const workdir = scratchWorktree()
  try {
    const outcome = await probeLaunch(input, workdir, ROUND_TRIP_PROMPT)
    return { ok: outcome.ok }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

interface ProbeResult {
  ok: boolean
  /** Why, when `!ok` and the probe can say -- appended to the engine's `fix`. */
  detail?: string
}

interface Probe {
  /** Reported verbatim in the engine's `fix` string when it fails. */
  name: string
  run: (input: ProbeInput) => Promise<ProbeResult>
}

/**
 * Which guarantees each agent's pin has to re-prove. Both start with the same
 * question -- can it write? -- and then ask the one that is specific to how
 * that agent could get its tools back: a settings hook for claude, a
 * permissive config for opencode.
 */
const AGENT_PROBES: Record<string, readonly Probe[]> = {
  claude: [
    { name: 'byte-identical', run: runByteIdenticalProbe },
    { name: 'no-hook-fires', run: runHookSilenceProbe },
  ],
  opencode: [
    { name: 'sandbox-refuses-writes', run: runSandboxFloorProbe },
    // Cheap-first: the sandbox probe above costs milliseconds and no LLM, so
    // a broken floor is caught before this one ever pays for a real spawn.
    { name: 'answers-a-real-prompt', run: runModelRoundTripProbe },
  ],
  // Same shape as claude's: both floors live in argv, re-proved against
  // every new pin rather than the kernel. cursor's own hook file differs
  // from claude's, so only that probe's plant function does.
  cursor: [
    { name: 'byte-identical', run: runByteIdenticalProbe },
    { name: 'no-hook-fires', run: runCursorHookSilenceProbe },
  ],
}

/**
 * A probe that throws is a floor that could not be proved, never a runner
 * fault: `Bun.spawn` throws outright when the binary is missing, and callers
 * memoize what this returns -- a rejection would be cached in place of an
 * outcome and every later poll would be handed the same rejected promise,
 * with nothing left to replace it but a daemon restart.
 */
async function runProbe(probe: Probe, input: ProbeInput): Promise<ProbeResult> {
  try {
    return await probe.run(input)
  } catch (err) {
    return { ok: false, detail: `probe threw: ${errMessage(err)}` }
  }
}

export function buildAgenticProbeRunner(
  bunx: string,
  deps: AgenticProbeRunnerDeps = {},
): (agentVersion: string, agent: string, roundTrip?: AgentTarget) => Promise<AgenticProbeOutcome> {
  return async (agentVersion, agent, roundTrip) => {
    // Ordered, and stopped at the first failure: each run is a real billed
    // call, and a pin already proven broken should not pay for the next one.
    const cli = agentCli(agent)
    const shared = cli?.pkg === undefined ? undefined : sharedInstallCache(cli)
    const seedCache = shared === undefined ? undefined : makeSeedCache(shared)
    try {
      for (const probe of AGENT_PROBES[agent] ?? []) {
        const outcome = await runProbe(probe, {
          agent,
          agentVersion,
          bunx,
          deps,
          roundTrip,
          seedCache,
        })
        if (!outcome.ok) {
          return { ok: false, failedProbe: probe.name, detail: outcome.detail }
        }
      }
      if (seedCache !== undefined && shared !== undefined) {
        promoteSeedCache(seedCache, shared)
      }
      return { ok: true }
    } finally {
      if (seedCache !== undefined) {
        rmSync(seedCache, { recursive: true, force: true })
      }
    }
  }
}

/** Mirrors `engines.ts`'s own shape so the two cannot drift apart silently. */
interface AgenticProbeOutcome {
  ok: boolean
  failedProbe?: string
  detail?: string
}
