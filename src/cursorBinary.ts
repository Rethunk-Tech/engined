/** Where the Cursor CLI, or Grok, its rename, is installed: the binary the cursor engine launches. */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { ambientEnv, pathSearchPath } from './env.ts'

/** Where cursor's installer and self-updater keep every unpacked version (`YYYY.MM.DD-hash`, newest last once sorted). `$HOME` literally, not `dataHome()`: this is cursor's directory, and engined's XDG resolution would miss it when `XDG_DATA_HOME` is set (the opposite of `config.ts`'s `~/.local/share/`, which is engined's own data). */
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

/** Where the Cursor CLI and Grok rename put the binary: `cursor-agent` on PATH (never the bare `agent` both claim), then Grok's `agent-host`, then Cursor's versions directory, for a shell without `~/.local/bin` (a `--user` unit). An absent binary throws naming where it looked, rather than return a bare name a child's PATH might resolve to some other program. */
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
    // No installer directory either: versions stays empty and the throw below reports both lookups failed.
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
