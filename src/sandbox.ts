/**
 * The kernel floor every agentic launch runs under: the agent cannot write outside its own state directory or read the operator's home.
 *
 * An agent's own configuration is not a floor: `opencode` has only a config file, discovered by walking UP from the workdir, so any ancestor
 * can hand `edit`/`bash`/`write` back; `claude` and `cursor` honour argv floors (`agenticArgs.ts`), but a tool allowed to read can read what the uid
 * can (`~/.ssh`, `/proc/self/environ`). The door takes prompts from LAN hosts, so the read boundary must be one the agent cannot argue with.
 *
 * `bwrap` binds the filesystem read-only, masks the home, `/run` and `/var/tmp` with empty tmpfs (live sockets: docker, user bus, Chromium
 * SingletonSocket), and binds back only the binary's directory, a worktree's git dir, Bun's cache, the agent's state dir and, last, the workdir.
 * A write into the workdir fails with EROFS whatever a config inside it claims. Unprivileged user namespaces make this work without root.
 *
 * NOT closed: outbound network and the agent's own environment. Under `pasta` only the door's loopback ports forward, so abstract sockets and
 * host loopback services are out, but an agent can still fetch URLs and reach non-loopback host services (docker bridge, br-*, tailscale IP);
 * without `pasta` it reaches both. The child's env (a keyed upstream's provider key) stays readable via `/proc/self/environ`, as do paths outside
 * the home (`/etc`, `/opt`). An agent given a private repository is trusted with its contents.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_SANDBOX_MASK } from './configKeys.ts'
import { envString, pathSearchPath } from './env.ts'
import { configHome, isUnder, stateDir } from './paths.ts'

/** State-dir segment that holds every agentic HOME. Cache prune names the same segment. */
export const AGENTIC_HOME_DIR = 'agentic-home'

/** Writable bun install tree inside an agentic HOME. Cache prune names the same segment. */
export const SANDBOX_BUN_DIR = 'bun'

/** claude's install cache under the state dir: the tree the unit's BUN_INSTALL names. Cache prune names the same segment. */
export const CLAUDE_INSTALL_DIR = 'bun-install'

/** The directory the sandbox masks: the real home of this process, symlinks resolved, read once. */
const OPERATOR_HOME = realpathSync(homedir())

/** Writable, engined-owned, outside any repository: sessions and downloaded provider packages survive launches while the workdir stays read-only (a tmpfs would re-download per call). */
export function sandboxHome(agentId: string): string {
  const home = join(stateDir(), AGENTIC_HOME_DIR, agentId)
  mkdirSync(home, { recursive: true })
  return home
}

/** A launch gets no persistent XDG state: only Bun's already-proved install cache is shared. */
export function sandboxLaunchHome(agentId: string): string {
  const parent = sandboxHome(agentId)
  return mkdtempSync(join(parent, 'launch-'))
}

/** A login file an agent keeps under the operator's home, and where the same agent looks for it under a launch home. */
export interface AgentLogin {
  /** Relative to the operator's home. */
  from: string
  /** Relative to the launch home, already accounting for the XDG paths `sandboxEnv` sets. */
  to: string
}

/** Copied, never bound, so nothing the agent does can rewrite the file the operator's own sessions use. An absent source means no login; the agent reports "not logged in". */
export function copyLogins(
  launchHome: string,
  logins: readonly AgentLogin[],
  operatorHome: string = OPERATOR_HOME,
): void {
  for (const login of logins) {
    const source = resolve(operatorHome, login.from)
    if (!isUnder(operatorHome, source) || source === resolve(operatorHome)) {
      throw new Error(`login ${login.from} is outside the operator home`)
    }
    try {
      if (!isUnder(operatorHome, realpathSync(dirname(source)))) {
        throw new Error(`login ${login.from} is outside the operator home`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue
      }
      throw err
    }
    let fd: number
    try {
      fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        continue
      }
      if (code === 'ELOOP') {
        throw new Error(`login ${login.from} is a symlink, not a regular file`, { cause: err })
      }
      throw err
    }
    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error(`login ${login.from} is not a regular file`)
      }
      const target = resolve(launchHome, login.to)
      if (!isUnder(launchHome, target) || target === resolve(launchHome)) {
        throw new Error(`login ${login.to} is outside the launch home`)
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, readFileSync(fd), { mode: 0o600 })
    } finally {
      closeSync(fd)
    }
  }
}

const GITDIR_POINTER = /^gitdir:\s*(.+)$/m

const WORKTREE_HOME_REL = [join('.cursor', 'worktrees'), join('.claude', 'worktrees')] as const

function resolvedPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** The workdir bind lands after every mask, so a workdir here would re-expose live sockets, host procfs and tmux/X sockets. */
const RUNTIME_ROOTS = ['/proc', '/sys', '/dev', '/run', '/tmp', '/var/tmp'] as const

/** A workdir that is, contains or sits inside the home or a credential path would re-expose it through the workdir bind; non-sensitive children of the home (checkouts) stay allowed. */
export function workdirForbidden(
  workdir: string,
  operatorHome: string = OPERATOR_HOME,
  masks: readonly string[] = DEFAULT_SANDBOX_MASK,
): string | undefined {
  const real = resolvedPath(workdir)
  for (const path of RUNTIME_ROOTS) {
    const root = resolvedPath(path)
    if (isUnder(root, real) || isUnder(real, root)) {
      return `workdir ${workdir} is or sits in a runtime directory (${path})`
    }
  }
  if (isUnder(real, operatorHome)) {
    return `workdir ${workdir} covers the operator home`
  }
  // The workdir bind lands after the mask tmpfs, so a workdir holding a mask root shows every sibling it hides.
  const coveredMask = masks.find((mask) => isUnder(real, resolvedPath(mask)))
  if (coveredMask !== undefined) {
    return `workdir ${workdir} covers the sandbox mask ${coveredMask}`
  }
  // Linked worktrees of the operator's checkouts live here; their parents hold credentials.
  const worktreeRoots = WORKTREE_HOME_REL.map((rel) => resolvedPath(join(operatorHome, rel)))
  if (worktreeRoots.some((root) => real !== root && isUnder(root, real))) {
    return undefined
  }
  // Every dot-directory of the home holds credentials or sessions (gh, docker, kube, browsers); checkouts do not live there.
  const [top = ''] = relative(operatorHome, real).split(sep)
  if (top.startsWith('.') && top !== '..') {
    return `workdir ${workdir} sits in a hidden home directory`
  }
  for (const path of [stateDir(), join(configHome(), 'engined')]) {
    const root = resolvedPath(path)
    if (isUnder(root, real) || isUnder(real, root)) {
      return `workdir ${workdir} covers a sensitive path`
    }
  }
  return undefined
}

function gitdirPointsAtWorkdir(gitDir: string, workdir: string): boolean {
  let named: string
  try {
    named = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()
  } catch {
    return false
  }
  return named !== '' && resolvedPath(named) === resolvedPath(join(workdir, '.git'))
}

/**
 * Git dirs a launch at `root` needs bound, or `undefined` when `root` has no `.git` so a caller can keep walking.
 * A crafted pointer is ignored unless git's `gitdir` backlink names this root's `.git`. Paths are symlink-resolved, so the path checked is the path bound.
 */
function gitDirsAt(
  root: string,
  operatorHome: string,
  allowGitDirectory: boolean,
): string[] | undefined {
  const gitPath = join(root, '.git')
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(gitPath)
  } catch {
    return undefined
  }
  if (st.isDirectory()) {
    if (!allowGitDirectory) {
      return []
    }
    const real = resolvedPath(gitPath)
    return existsSync(real) && workdirForbidden(real, operatorHome) === undefined ? [real] : []
  }
  let pointer: string
  try {
    pointer = readFileSync(gitPath, 'utf8')
  } catch {
    return []
  }
  const named = GITDIR_POINTER.exec(pointer)?.[1]?.trim()
  if (named === undefined) {
    return []
  }
  const gitDir = resolvedPath(resolve(root, named))
  if (!gitdirPointsAtWorkdir(gitDir, root)) {
    return []
  }
  let commonDir: string | undefined
  try {
    commonDir = resolvedPath(
      resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()),
    )
  } catch {
    // A worktree git dir without commondir is still bound on its own.
  }
  // git writes the git dir as <common>/worktrees/<name>; any other commondir is a forged pointer at a path to expose.
  if (commonDir !== undefined && gitDir !== join(commonDir, 'worktrees', basename(gitDir))) {
    return []
  }
  // A stale pointer would fail bwrap's bind and the whole launch; "not a git repository" is the honest failure.
  return [commonDir, gitDir].filter(
    (dir): dir is string =>
      dir !== undefined && existsSync(dir) && workdirForbidden(dir, operatorHome) === undefined,
  )
}

/** A linked worktree's git dir (and `commondir`) usually sits outside the workdir, under the masked home; walk ancestors so `git` still finds the repo. */
export function workdirGitDirs(workdir: string, operatorHome: string = OPERATOR_HOME): string[] {
  const here = gitDirsAt(resolvedPath(workdir), operatorHome, false)
  if (here !== undefined) {
    return here
  }
  let dir = resolvedPath(workdir)
  for (let parent = dirname(dir); parent !== dir; parent = dirname(dir)) {
    dir = parent
    const found = gitDirsAt(dir, operatorHome, true)
    if (found !== undefined) {
      return found
    }
  }
  return []
}

/** The launch binary's directory and its real one if symlinked (`bunx` runs `bun` beside it). A masked root or workdir ancestor would undo the tmpfs, so those bind the files instead. */
function binaryShown(binary: string, reexposes: (path: string) => boolean): string[] {
  let real = binary
  try {
    real = realpathSync(binary)
  } catch {
    // A binary that does not exist fails the spawn on its own, naming itself.
  }
  const files = [...new Set([binary, real])]
  return [
    ...new Set(
      [...new Set([dirname(binary), dirname(real)])].flatMap((dir) =>
        reexposes(dir) ? files : [dir],
      ),
    ),
  ]
}

interface SandboxInput {
  /** Absolute `bwrap` path, resolved by the install script the way `bunx` is. */
  bwrap: string
  /** The agent's writable state directory, from `sandboxLaunchHome`. */
  home: string
  /** Bun's persistent install tree, behind a throwaway overlay once its proof seeded it. */
  cache?: string
  /** Only the version-proof launch may seed Bun's install cache. */
  cacheWritable?: boolean
  /** Bound read-only over itself: the one directory the agent was pointed at. */
  workdir: string
  /** tmpfs'd before the workdir bind so siblings of the workdir stay hidden. */
  sandboxMask?: readonly string[]
  /** The launch the sandbox wraps, its binary first. */
  argv: readonly string[]
  /** Files the launch is handed by path (an MCP config, a rendered agent config), bound back read-only. */
  readOnly?: readonly string[]
  /** Further writable binds; only a probe's witness directory, so a hook that fires is seen outside. */
  writable?: readonly string[]
  /** Overrides `OPERATOR_HOME` for a test. */
  operatorHome?: string
  /** Runs the sandbox in a private network namespace; only these loopback ports reach the host. */
  netns?: { pasta: string; ports: readonly number[] }
}

/** `/run` is masked (docker socket, user bus), but on systemd-resolved `/etc/resolv.conf` points into it, so only the resolver's directory comes back. */
function resolverDirs(): string[] {
  try {
    const target = realpathSync('/etc/resolv.conf')
    return isUnder('/run', target) ? [dirname(target)] : []
  } catch {
    return []
  }
}

function binds(flag: '--bind' | '--ro-bind', paths: readonly string[]): string[] {
  return paths.flatMap((path) => [flag, path, path])
}

function maskMounts(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try {
      return statSync(path).isDirectory() ? ['--tmpfs', path] : []
    } catch {
      return []
    }
  })
}

/**
 * bunx insists on writing a temp file beside a read-only install cache. The overlay lands those writes in a tmpfs that dies with the launch;
 * only the version proof binds the cache through, to seed it.
 */
function cacheMount(cache: string | undefined, writable: boolean): string[] {
  if (cache === undefined) {
    return []
  }
  return writable ? ['--bind', cache, cache] : ['--overlay-src', cache, '--tmp-overlay', cache]
}

/**
 * pasta gives a private network namespace with outbound NAT, so abstract unix sockets (X11, dbus) and loopback-only services are out of reach.
 * `-T` forwards only the door's ports; `--map-host-loopback none` closes the default gateway-to-loopback mapping, and every other
 * forward (default `auto`) is set to `none` so none reaches host loopback or publishes the sandbox's listeners.
 */
function netnsPrefix(netns: SandboxInput['netns']): string[] {
  if (netns === undefined) {
    return []
  }
  const forward = netns.ports.length === 0 ? 'none' : netns.ports.join(',')
  return [
    netns.pasta,
    '-q',
    '--config-net',
    '--map-host-loopback',
    'none',
    '-t',
    'none',
    '-u',
    'none',
    '-U',
    'none',
    '-T',
    forward,
    '--',
  ]
}

/** `pasta` for the sandbox's network namespace, or `null` when the box has none. */
export function resolvePasta(): string | null {
  return Bun.which('pasta', { PATH: pathSearchPath() })
}

/** Loopback ports named by the URLs in `values`: what the sandbox's own namespace has to forward to the host. */
export function loopbackPorts(values: readonly (string | undefined)[]): number[] {
  const ports = new Set<number>()
  for (const value of values) {
    try {
      const url = new URL(value ?? '')
      if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        ports.add(Number(url.port || (url.protocol === 'https:' ? 443 : 80)))
      }
    } catch {
      // Not a URL: most env values are not.
    }
  }
  return [...ports]
}

/**
 * Mount order is the mechanism, since a later mount wins: `--ro-bind / /`, a tmpfs over the home, then one bind per path shown back.
 * The workdir is re-bound read-only last, explicitly, because it is the path this floor protects and may sit under the home or an earlier bind.
 * `/tmp` is a tmpfs, not read-only: an agent that cannot write a temp file fails in ways that look like an agent bug.
 */
export function sandboxArgv(input: SandboxInput): string[] {
  const operatorHome = input.operatorHome ?? OPERATOR_HOME
  const [binary = ''] = input.argv
  const masks = input.sandboxMask ?? DEFAULT_SANDBOX_MASK
  // Anything outside the home and the masks is visible through the root bind already, and
  // re-binding it can only fail, on a path like `/bin` that is a symlink.
  const hidden = (path: string): boolean =>
    [operatorHome, ...masks].some((mask) => isUnder(mask, path))
  const maskedRoots = [operatorHome, ...masks].map(resolvedPath)
  const isMaskedRoot = (path: string): boolean => maskedRoots.includes(resolvedPath(path))
  const workdir = resolvedPath(input.workdir)
  const allGitDirs = workdirGitDirs(workdir, operatorHome)
  const gitDirs = allGitDirs.filter(hidden)
  const gitDir = allGitDirs.at(-1)
  const reexposesMasked = (path: string): boolean =>
    isMaskedRoot(path) || (isUnder(path, workdir) && resolvedPath(path) !== workdir)
  const shownBack = [...binaryShown(binary, reexposesMasked), ...(input.readOnly ?? [])].filter(
    (path) => hidden(path) && !reexposesMasked(path),
  )
  return [
    ...netnsPrefix(input.netns),
    ...pinDirs([workdir, ...gitDirs]),
    input.bwrap,
    '--ro-bind',
    '/',
    '/',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
    '--tmpfs',
    '/var/tmp',
    ...binds('--ro-bind', resolverDirs()),
    '--unshare-ipc',
    '--unshare-pid',
    '--unshare-uts',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--tmpfs',
    operatorHome,
    ...maskMounts(masks),
    ...binds('--ro-bind', shownBack),
    ...gitDirs.flatMap((dir, i) => ['--ro-bind-fd', String(PIN_FD_BASE + 1 + i), dir]),
    ...cacheMount(input.cache, input.cacheWritable === true),
    '--bind',
    input.home,
    input.home,
    ...binds('--bind', input.writable ?? []),
    '--ro-bind-fd',
    String(PIN_FD_BASE),
    workdir,
    // The workdir bind is its own mount, so git stops there instead of walking into an ancestor `.git`.
    ...(gitDir === undefined ? [] : ['--setenv', 'GIT_DIR', gitDir]),
    '--chdir',
    workdir,
    // Backstop to the process-group kill: if engined dies without signalling, the sandbox still goes.
    '--die-with-parent',
    '--',
    ...input.argv,
  ]
}

const PIN_FD_BASE = 9

/**
 * bwrap resolves a bind source by path, so a parent swapped for a symlink after the realpath check would bind another tree.
 * Each directory is opened once and refused unless the fd still names the checked path; bwrap binds the fd (`--ro-bind-fd`).
 * Done in the process that runs bwrap because pasta closes every inherited fd.
 */
const PIN_DIRS_SCRIPT = `n=${PIN_FD_BASE}
while [ "$1" != -- ]; do
  eval "exec $n<\\"\\$1\\"" || exit 125
  [ "$(readlink "/proc/self/fd/$n")" = "$1" ] || { echo "engined: $1 changed while launching" >&2; exit 125; }
  n=$((n+1)); shift
done
shift
exec "$@"`

function pinDirs(dirs: readonly string[]): string[] {
  return ['/bin/bash', '-c', PIN_DIRS_SCRIPT, '_', ...dirs, '--']
}

/**
 * Resolved at launch, not startup: a box with no agentic engine needs no `bwrap`. `null` is refused by the caller;
 * there is no unsandboxed fallback, which would leave an agent loose in the operator's repository and home.
 */
export function resolveBwrap(): string | null {
  // bwrap is Linux kernel namespaces; Windows has no equivalent boundary here, so agents are refused.
  if (process.platform === 'win32') {
    return null
  }
  const configured = envString('ENGINED_BWRAP')
  if (configured !== undefined && configured !== '') {
    return configured
  }
  return Bun.which('bwrap', { PATH: pathSearchPath() })
}

/** Points everything the agent writes into its own directory: the masked operator HOME would fail on its own state file, which reads like an agent bug. */
export function sandboxEnv(
  home: string,
  cache: string = join(home, SANDBOX_BUN_DIR),
): Record<string, string> {
  return {
    HOME: home,
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
    // The child env is an allowlist: without TMPDIR `bunx` refuses to run, with an error that never mentions the sandbox.
    TMPDIR: '/tmp',
    BUN_TMPDIR: '/tmp',
    // Inside the writable home, so a fetched agent package survives to the next launch.
    BUN_INSTALL: cache,
  }
}
