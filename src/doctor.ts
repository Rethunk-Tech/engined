/**
 * `engined --doctor`: one line per host check, each with the fix when it fails.
 * Every probe is an injected function with a real default, so a test drives
 * pass and fail without the host; the same runner can serve the report over
 * HTTP later. Nothing here reads or prints a secret.
 */
import { accessSync, constants, existsSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_IDS, agentCli } from './agents.ts'
import { type ObservedVersion, observeAgentVersion } from './agentVersion.ts'
import type { WindowsSandboxMode } from './appcontainer.ts'
import { loopbackMissing, probeAppContainer } from './appcontainerWin.ts'
import { loadConfig } from './config.ts'
import { specFactsFor } from './configRoutes.ts'
import { resolveCursorBinary } from './cursorBinary.ts'
import { DOCKER_ACCESS_FIX } from './dockerCommands.ts'
import { ambientEnv } from './env.ts'
import { binExec, type ExecResult } from './exec.ts'
import { claudeLoginMissing } from './modelSources.ts'
import { bundledBunx, installDir } from './paths.ts'
import { errMessage } from './records.ts'
import type { Config } from './types.ts'
import { ENGINED_ENGINES_PATH } from './usage.ts'

interface DoctorCheck {
  id: string
  ok: boolean
  detail: string
  /** What to run or change; present only on a failure. */
  fix?: string
  /** Set when the check did not run, with `detail` saying why; a skipped check is not a failure. */
  skipped?: boolean
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

export interface DoctorDeps {
  run: (cmd: string, args: readonly string[]) => Promise<ExecResult>
  exists: (path: string) => boolean
  which: (cmd: string) => string | null
  agentVersion: (agent: string, windowsSandbox?: WindowsSandboxMode) => Promise<ObservedVersion>
  portFree: (port: number) => Promise<boolean>
  /** Whether an engined answers the engines list on `port`. */
  enginedOn: (port: number) => Promise<boolean>
  readable: (path: string) => boolean
  loadConfig: () => Config
  /** Windows: container names lacking the loopback exemption. */
  loopbackMissing: () => string[]
  /** Windows: whether an AppContainer profile can be created. */
  appContainer: () => { ok: boolean; detail: string }
  /** Where `engines/<id>/spec.toml` lives, so a disabled agentic engine can be told from one that is absent. */
  enginesRoot: string
  /** Why claude has no key or login, or undefined when it has one. */
  claudeLogin: () => string | undefined
  /** What the cursor CLI prints for `status`, colours stripped. */
  cursorStatus: () => Promise<string>
}

const DEFAULT_DEPS: DoctorDeps = {
  appContainer: probeAppContainer,
  run: (cmd, args) => binExec(cmd, DOCTOR_TIMEOUT_MS)(args),
  exists: existsSync,
  which: (cmd) => Bun.which(cmd),
  agentVersion: (agent, windowsSandbox) =>
    observeAgentVersion(agent, 'unpinned', undefined, windowsSandbox),
  loopbackMissing: () => loopbackMissing(AGENT_IDS),
  portFree: (port) => {
    try {
      Bun.listen({
        hostname: '127.0.0.1',
        port,
        socket: {
          data() {
            return
          },
        },
      }).stop(true)
      return Promise.resolve(true)
    } catch {
      return Promise.resolve(false)
    }
  },
  enginedOn: async (port) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${ENGINED_ENGINES_PATH}`, {
        signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS),
      })
      return res.ok && Array.isArray(((await res.json()) as { engines?: unknown }).engines)
    } catch {
      return false
    }
  },
  readable: (path) => {
    try {
      accessSync(path, constants.R_OK)
      return true
    } catch {
      return false
    }
  },
  loadConfig: () => loadConfig(),
  enginesRoot: join(installDir(), 'engines'),
  claudeLogin: () => claudeLoginMissing(),
  cursorStatus: async () => {
    try {
      const res = await binExec(resolveCursorBinary(), DOCTOR_TIMEOUT_MS)(['status'])
      return Bun.stripANSI(`${res.stdout}${res.stderr}`)
    } catch {
      return ''
    }
  },
}

const DOCTOR_TIMEOUT_MS = 10_000

const pass = (id: string, detail: string): DoctorCheck => ({ id, ok: true, detail })
const fail = (id: string, detail: string, fix: string): DoctorCheck => ({
  id,
  ok: false,
  detail,
  fix,
})
const skip = (id: string, detail: string): DoctorCheck => ({ id, ok: true, skipped: true, detail })

/** A check the config does not need still runs, so the engine that would fail is named before anyone adds it. */
function unneeded(check: DoctorCheck, why: string, later: string): DoctorCheck {
  return check.ok
    ? check
    : {
        ...check,
        ok: true,
        skipped: true,
        detail: `${why}, but ${later} would fail: ${check.detail}`,
      }
}

async function dockerCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const res = await deps.run('docker', ['version', '--format', '{{.Server.Version}}'])
  return res.exitCode === 0
    ? pass('docker', `reachable, server ${res.stdout.trim()}`)
    : fail(
        'docker',
        `docker did not answer: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
        DOCKER_ACCESS_FIX,
      )
}

function deviceChecks(deps: DoctorDeps): DoctorCheck[] {
  return ['/dev/kfd', '/dev/dri'].map((path) =>
    deps.exists(path)
      ? pass(path, 'present')
      : fail(
          path,
          'missing',
          'the local model engines need an AMD GPU with the amdgpu driver; on other hardware, disable them or point spec_dir at your own images',
        ),
  )
}

/** Which agents an enabled engine still launches, and which appear only on disabled engines. */
interface AgentUse {
  demanded: Set<string>
  retired: Set<string>
  /** Whether an enabled engine runs a local container, so docker and the GPU devices matter. */
  containers: boolean
  /** Whether the config names a keyring item, so the Secret Service matters. */
  keyring: boolean
  /** Every claude route names a remote upstream, whose key the door adds, so no Claude login is needed. */
  claudeKeyed: boolean
}

/**
 * A spec that cannot be read demands every agent: a missing file must not hide
 * a real failure. An agent no engine names is neither demanded nor retired, so
 * the host check still runs.
 */
function agentUse(deps: DoctorDeps, config: Config): AgentUse {
  let containers = false
  const enabled = new Map<string, boolean>()
  const claudeEngines = new Set<string>()
  for (const engine of config.engines) {
    let agent: string | undefined
    let trait: string
    try {
      ;({ agent, trait } = specFactsFor(engine, deps.enginesRoot))
    } catch {
      return {
        demanded: new Set(AGENT_IDS),
        retired: new Set(),
        containers: true,
        keyring: true,
        claudeKeyed: false,
      }
    }
    containers ||= trait === 'self' && engine.disabled !== true
    if (agent === undefined) {
      continue
    }
    enabled.set(agent, (enabled.get(agent) ?? false) || engine.disabled !== true)
    if (agent === 'claude' && engine.disabled !== true) {
      claudeEngines.add(engine.id)
    }
  }
  const claudeRoutes = config.routes.filter((r) => claudeEngines.has(r.engine))
  const claudeKeyed = claudeRoutes.length > 0 && claudeRoutes.every((r) => r.upstream !== null)
  const demanded = new Set<string>()
  const retired = new Set<string>()
  for (const [agent, on] of enabled) {
    ;(on ? demanded : retired).add(agent)
  }
  const keyring =
    config.upstreams.some((u) => u.secret !== undefined) ||
    config.cursor_secret !== undefined ||
    config.potluck !== undefined
  return { demanded, retired, containers, keyring, claudeKeyed }
}

function agentRetired(use: AgentUse | undefined, id: string): boolean {
  if (use === undefined) {
    return false
  }
  return use.retired.has(id) && !use.demanded.has(id)
}

function sandboxChecks(deps: DoctorDeps, use?: AgentUse): DoctorCheck[] {
  const tools = [
    ['bwrap', 'install bubblewrap (every agent CLI runs only inside its sandbox)'],
    ['pasta', 'install passt (every agent CLI runs only inside its own network namespace)'],
  ] as const
  return tools.map(([tool, fix]) => {
    if (use !== undefined && AGENT_IDS.every((id) => !use.demanded.has(id))) {
      return skip(tool, 'no enabled engine runs an agent CLI')
    }
    const path = deps.which(tool)
    return path === null ? fail(tool, 'not on PATH', fix) : pass(tool, path)
  })
}

const CLAUDE_LOGIN_FIX =
  'sign in once with the claude CLI on this account (run claude, then /login), or route claude through an upstream that holds an API key'

const CURSOR_LOGIN_FIX =
  'sign in once with cursor-agent login, or paste a Cursor API key on the cursor engine card in the config UI'
const SIGNED_OUT_RE = /not (logged|signed) in/i

async function agentChecks(
  deps: DoctorDeps,
  use?: AgentUse,
  cursorSecret = false,
): Promise<DoctorCheck[]> {
  const bunx = ambientEnv.ENGINED_BUNX || bundledBunx() || deps.which('bunx')
  const checks: DoctorCheck[] = []
  for (const id of AGENT_IDS) {
    if (agentRetired(use, id)) {
      checks.push(skip(`agent ${id}`, 'its engine is disabled'))
      continue
    }
    const unused = use !== undefined && !use.demanded.has(id)
    const cli = agentCli(id)
    checks.push(
      cli?.pkg === undefined
        ? await binaryAgentCheck(deps, id, unused, cursorSecret)
        : bunxAgentCheck(
            id,
            cli.pkg,
            bunx,
            id === 'claude' && !unused && use?.claudeKeyed !== true
              ? deps.claudeLogin()
              : undefined,
          ),
    )
  }
  return checks
}

function bunxAgentCheck(
  id: string,
  pkg: string,
  bunx: string | null | undefined,
  missingLogin: string | undefined,
): DoctorCheck {
  if (!bunx) {
    return fail(`agent ${id}`, 'bunx not found', 'install bun, or set ENGINED_BUNX')
  }
  if (missingLogin !== undefined) {
    return fail(`agent ${id}`, `not signed in: ${missingLogin}`, CLAUDE_LOGIN_FIX)
  }
  return pass(
    `agent ${id}`,
    `runs through bunx (${pkg}), version pinned by the engine's agent_version`,
  )
}

async function binaryAgentCheck(
  deps: DoctorDeps,
  id: string,
  unused: boolean,
  cursorSecret: boolean,
): Promise<DoctorCheck> {
  const seen = await deps.agentVersion(id)
  if (seen.ok) {
    // Cursor's CLI (and Grok) answer `status` with exit 0 either way; only the text says signed out.
    if (id === 'cursor' && !unused && !cursorSecret) {
      const status = await deps.cursorStatus()
      if (SIGNED_OUT_RE.test(status)) {
        return fail(
          `agent ${id}`,
          `binary reports ${seen.version} but is not signed in`,
          CURSOR_LOGIN_FIX,
        )
      }
    }
    return pass(`agent ${id}`, `binary reports ${seen.version}`)
  }
  return unused
    ? skip(`agent ${id}`, `not installed, and no engine uses it: ${seen.error ?? ''}`)
    : fail(`agent ${id}`, seen.error ?? 'no version observed', 'install the agent from its vendor')
}

async function keyringCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  if (deps.which('secret-tool') === null) {
    return fail(
      'keyring',
      'secret-tool not on PATH',
      'install libsecret-tools (Debian, Ubuntu) or libsecret (Fedora)',
    )
  }
  // Ownership of the Secret Service name proves the session bus and a keyring daemon answer, without touching an item.
  const bus = await deps.run('busctl', ['--user', 'status', 'org.freedesktop.secrets'])
  return bus.exitCode === 0
    ? pass('keyring', 'secret-tool present and the Secret Service answers on the session bus')
    : fail(
        'keyring',
        'the session bus has no Secret Service',
        'sign in to a desktop session with an unlocked keyring (gnome-keyring or kwallet)',
      )
}

async function portChecks(deps: DoctorDeps, config: Config): Promise<DoctorCheck[]> {
  const running = await deps.enginedOn(config.listen_port)
  const ports: [string, number][] = [
    ['listen_port', config.listen_port],
    ['cursor_port', config.cursor_port],
    ...(config.configsvc.enable
      ? ([['configsvc port', config.configsvc.port]] as [string, number][])
      : []),
  ]
  const checks: DoctorCheck[] = []
  for (const [label, port] of ports) {
    if (await deps.portFree(port)) {
      checks.push(pass(label, `${port} is free`))
    } else if (running) {
      checks.push(pass(label, `${port} is held by the running engined`))
    } else {
      checks.push(
        fail(
          label,
          `${port} is held by another process`,
          `free the port or change ${label.split(' ')[0]} in config.toml`,
        ),
      )
    }
  }
  return checks
}

function modelsDirChecks(deps: DoctorDeps, config: Config): DoctorCheck[] {
  return config.engines
    .filter((engine) => engine.models_dir !== undefined && engine.disabled !== true)
    .map((engine) =>
      deps.readable(engine.models_dir as string)
        ? pass(`models_dir ${engine.id}`, engine.models_dir as string)
        : fail(
            `models_dir ${engine.id}`,
            `${engine.models_dir} is not readable`,
            'create the directory or fix its permissions',
          ),
    )
}

/** Windows serves chat engines, plus the agent CLIs when `windows_sandbox = "appcontainer"`; no containers or GPU devices. */
async function runWindowsDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [
    skip('docker', 'local-model engines are unavailable on Windows'),
    pass('keyring', 'Windows Credential Manager'),
  ]
  try {
    const config = deps.loadConfig()
    if (config.windows_sandbox === 'appcontainer') {
      const probe = deps.appContainer()
      checks.push(
        probe.ok
          ? pass('appcontainer', probe.detail)
          : fail(
              'appcontainer',
              probe.detail,
              'set windows_sandbox = "off" to refuse agent engines',
            ),
      )
    } else {
      checks.push(
        skip(
          'appcontainer',
          'agent engines (claude, cursor, opencode) are off: windows_sandbox = "off"',
        ),
      )
    }
    if (config.windows_sandbox === 'appcontainer') {
      const missing = deps.loopbackMissing()
      checks.push(
        missing.length === 0
          ? pass('loopback', 'agent containers may reach engined on 127.0.0.1')
          : skip(
              'loopback',
              `${missing.length} agent containers lack the loopback exemption, so an agent redirected to engined's door fails; run "engined install" and accept the administrator prompt`,
            ),
      )
      for (const id of AGENT_IDS.filter((a) => agentCli(a)?.resolveBinary !== undefined)) {
        const seen = await deps.agentVersion(id, config.windows_sandbox)
        checks.push(
          seen.ok
            ? pass(`agent ${id}`, `binary reports ${seen.version}`)
            : fail(
                `agent ${id}`,
                seen.error ?? 'no version observed',
                'install the agent from its vendor',
              ),
        )
      }
    }
    checks.push(...(await portChecks(deps, config)))
  } catch (err) {
    checks.push(skip('config', `ports not checked, no valid config: ${errMessage(err)}`))
  }
  return { ok: checks.every((check) => check.ok), checks }
}

export async function runDoctor(overrides: Partial<DoctorDeps> = {}): Promise<DoctorReport> {
  const deps = { ...DEFAULT_DEPS, ...overrides }
  if (process.platform === 'win32') {
    return await runWindowsDoctor(deps)
  }
  let config: Config | undefined
  let configError = ''
  try {
    config = deps.loadConfig()
  } catch (err) {
    configError = errMessage(err)
  }
  // With no config every check runs: the Starter reads them to say what this host can serve.
  const use = config === undefined ? undefined : agentUse(deps, config)
  const docker = await dockerCheck(deps)
  const keyring = await keyringCheck(deps)
  const LocalEngine = 'a local model engine added later'
  const checks: DoctorCheck[] = [
    use?.containers === false
      ? unneeded(docker, 'no enabled engine runs a local container', LocalEngine)
      : docker,
    ...deviceChecks(deps).map((c) =>
      use?.containers === false ? unneeded(c, 'no enabled engine runs on the GPU', LocalEngine) : c,
    ),
    use?.keyring === false
      ? unneeded(keyring, 'the config names no keyring item', 'a stored API key')
      : keyring,
    ...sandboxChecks(deps, use),
    ...(await agentChecks(deps, use, config?.cursor_secret !== undefined)),
  ]
  if (config === undefined) {
    checks.push(skip('config', `ports and models_dir not checked, no valid config: ${configError}`))
  } else {
    checks.push(...(await portChecks(deps, config)), ...modelsDirChecks(deps, config))
  }
  return { ok: checks.every((check) => check.ok), checks }
}

export function formatDoctor(report: DoctorReport): string {
  return report.checks
    .map((c) => {
      const mark = checkMark(c)
      return `${mark} ${c.id}: ${c.detail}${c.fix === undefined ? '' : `\n     fix: ${c.fix}`}`
    })
    .join('\n')
}

export async function doctorExit(
  json: boolean,
  write: (line: string) => void,
  overrides: Partial<DoctorDeps> = {},
): Promise<number> {
  const report = await runDoctor(overrides)
  write(json ? JSON.stringify({ schema: 1, ...report }) : formatDoctor(report))
  return report.ok ? 0 : 1
}

function checkMark(c: DoctorCheck): string {
  if (c.skipped) {
    return 'skip'
  }
  return c.ok ? 'ok  ' : 'FAIL'
}
