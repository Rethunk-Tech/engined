/** A fresh install's first config: every agent CLI this machine already has, enabled, so it answers before anyone edits TOML. */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { observeAgentVersion } from './agentVersion.ts'
import { fragmentFiles } from './configSources.ts'
import { pathSearchPath } from './env.ts'
import { writeFileAtomic } from './paths.ts'

const VERSION_RE = /^\d+\.\d+\.\d+\S*/
const VERSION_TIMEOUT_MS = 30_000

export interface DetectedAgent {
  id: string
  version: string
}

/** claude's native installer writes ~/.local/bin, which a systemd user unit's PATH does not carry. */
export function claudeBinary(
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd, { PATH: pathSearchPath() }),
  home: string = homedir(),
): string | undefined {
  const local = join(home, '.local', 'bin', 'claude')
  return which('claude') ?? (existsSync(local) ? local : undefined)
}

/** The leading version of `claude --version`, which prints e.g. "2.1.346 (Claude Code)". */
export function parseClaudeVersion(stdout: string): string | undefined {
  return VERSION_RE.exec(stdout.trim())?.[0]
}

async function claudeVersion(): Promise<string | undefined> {
  const binary = claudeBinary()
  if (binary === undefined) {
    return undefined
  }
  const proc = Bun.spawn([binary, '--version'], {
    stdout: 'pipe',
    stderr: 'ignore',
    stdin: 'ignore',
    timeout: VERSION_TIMEOUT_MS,
  })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return code === 0 ? parseClaudeVersion(stdout) : undefined
}

async function cursorVersion(): Promise<string | undefined> {
  const seen = await observeAgentVersion('cursor', '')
  return seen.ok ? seen.version : undefined
}

export async function detectAgents(
  probes: Record<string, () => Promise<string | undefined>> = {
    claude: claudeVersion,
    cursor: cursorVersion,
  },
): Promise<DetectedAgent[]> {
  const found: DetectedAgent[] = []
  for (const [id, probe] of Object.entries(probes)) {
    const version = await probe().catch(() => undefined)
    if (version !== undefined) {
      found.push({ id, version })
    }
  }
  return found
}

/** No [[route]]: claude and cursor list their own models, so the engine alone serves every model the login can reach. */
export function starterConfigText(agents: readonly DetectedAgent[]): string {
  const engines = agents.map((a) => `[[engine]]\nid = "${a.id}"\nagent_version = "${a.version}"\n`)
  return [
    '# Written on first start from the agent CLIs found on this machine. Each one',
    "# runs under this user's own login and sends prompts to its vendor's cloud.",
    '# config.example.toml documents everything else this file can hold.',
    '',
    '[configsvc]',
    'enable = true',
    '',
    ...engines,
  ].join('\n')
}

/** Writes the starter only when there is no config at all and an agent was found; returns the agent ids it enabled. */
export async function writeStarterConfig(
  configFile: string,
  detect: () => Promise<DetectedAgent[]> = detectAgents,
): Promise<string[]> {
  if (existsSync(configFile) || fragmentFiles(configFile).length > 0) {
    return []
  }
  const agents = await detect()
  if (agents.length === 0) {
    return []
  }
  writeFileAtomic(configFile, starterConfigText(agents))
  return agents.map((a) => a.id)
}
