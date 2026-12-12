/** Where the Cursor CLI, or Grok, its rename, is installed: the binary the cursor engine launches. */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { ambientEnv, pathSearchPath } from './env.ts'

/**
 * Where cursor's own installer and self-updater keep every version it has
 * ever unpacked, newest last once sorted by name: `YYYY.MM.DD-hash`.
 *
 * `$HOME` literally, not `dataHome()`. This is cursor's directory, so the
 * base is whatever cursor's installer picked; routing it through engined's
 * own XDG resolution would point the lookup at engined's data root the
 * moment `XDG_DATA_HOME` is set and find nothing there. The opposite rule
 * from `config.ts`'s `~/.local/share/` prefix, which IS engined's own data.
 */
export function cursorInstallFor(
  platform: NodeJS.Platform,
  home: string,
  localAppData: string | undefined,
): { versionsDir: string; exe: string } {
  if (platform === 'win32') {
    // https://cursor.com/install?win32=true: `%LOCALAPPDATA%\cursor-agent\versions\<version>\cursor-agent.exe`
    return {
      versionsDir: win32.join(
        localAppData ?? win32.join(home, 'AppData', 'Local'),
        'cursor-agent',
        'versions',
      ),
      exe: 'cursor-agent.exe',
    }
  }
  return {
    versionsDir: posix.join(home, '.local/share/cursor-agent/versions'),
    exe: 'cursor-agent',
  }
}

const cursorInstall = (): { versionsDir: string; exe: string } =>
  cursorInstallFor(process.platform, homedir(), ambientEnv.LOCALAPPDATA)

/** Grok is the renamed Cursor CLI: x.ai/cli/unified/install.sh keeps it at `$GROK_HOME/bin/agent-host` and it answers to cursor-agent. */
export function grokAgentHost(
  home: string = homedir(),
  grokHome: string | undefined = ambientEnv.GROK_HOME,
): string | undefined {
  return process.platform === 'win32'
    ? undefined
    : posix.join(grokHome || posix.join(home, '.grok'), 'bin', 'agent-host')
}

/**
 * Where the Cursor CLI and its Grok rename put the binary -- `cursor-agent`
 * on PATH (the installers' own link; never the bare `agent` both also claim,
 * which may be either), then Grok's `agent-host`, then Cursor's versions
 * directory, the last two for a shell whose PATH does not carry
 * `~/.local/bin` (a `--user` systemd unit, say). An absent binary throws,
 * naming where this looked, rather than returning a bare name a spawned
 * child's own PATH might resolve to nothing, or to some other program.
 */
export function resolveCursorBinary(
  // `Bun.which` alone searches the PATH the process started with, not the one it has now.
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd, { PATH: pathSearchPath() }),
  { versionsDir, exe }: { versionsDir: string; exe: string } = cursorInstall(),
  grokHost: string | undefined = grokAgentHost(),
): string {
  const onPath = which('cursor-agent')
  if (onPath !== null) {
    return onPath
  }
  if (grokHost !== undefined && existsSync(grokHost)) {
    return grokHost
  }
  let versions: string[] = []
  try {
    versions = readdirSync(versionsDir).sort()
  } catch {
    // No installer directory either -- versions stays empty, and the
    // throw below reports both lookups failed.
  }
  const newest = versions.at(-1)
  const binary = newest === undefined ? undefined : join(versionsDir, newest, exe)
  if (binary !== undefined && existsSync(binary)) {
    return binary
  }
  throw new Error(
    `cursor's "cursor-agent" binary was not found on PATH, at ${grokHost ?? 'a Grok agent-host'} or under ${versionsDir} -- install it with ${process.platform === 'win32' ? '"irm \'https://cursor.com/install?win32=true\' | iex"' : '"curl https://cursor.com/install | bash"'}`,
  )
}
