/**
 * `engined install` / `uninstall` on Linux, for the prebuilt archive: its `systemd/` holds the units with
 * `/@ENGINED_LIBEXEC@` where the unpacked folder goes, and `systemd/enable` lists what a fresh install starts.
 * Rerunning install after unpacking a newer archive over the old one is the update.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { binExec, type Exec } from './exec.ts'
import { configHome } from './paths.ts'

/** First line of every unit this writes; uninstall removes only files carrying it, and install overwrites only those. */
const MARKER = '# Written by engined install; engined uninstall removes it.'
const PLACEHOLDER = '/@ENGINED_LIBEXEC@'
const PACKAGE_UNIT = '/usr/lib/systemd/user/engined.service'
const WHITESPACE_RE = /\s/

export interface LinuxInstallDeps {
  /** The folder the archive was unpacked to: the running binary's own. */
  dir: string
  /** systemd's per-user unit folder. */
  unitDir: string
  systemctl: Exec
  packageUnit: string
}

const defaultDeps = (): LinuxInstallDeps => ({
  dir: dirname(process.execPath),
  unitDir: join(configHome(), 'systemd', 'user'),
  systemctl: binExec('systemctl'),
  packageUnit: PACKAGE_UNIT,
})

const ours = (path: string): boolean =>
  existsSync(path) && readFileSync(path, 'utf8').startsWith(MARKER)

async function systemctl(deps: LinuxInstallDeps, args: string[]): Promise<string | undefined> {
  const res = await deps.systemctl(['--user', ...args])
  return res.exitCode === 0
    ? undefined
    : `systemctl --user ${args.join(' ')}: ${res.stderr.trim() || `exit ${res.exitCode}`}`
}

/** The archive's units and the subset to enable, or the reason this binary has none. */
function archiveUnits(dir: string): { units: string[]; enable: string[] } | string {
  const source = join(dir, 'systemd')
  if (!existsSync(join(source, 'enable'))) {
    return `no ${join(source, 'enable')}: engined install sets up the prebuilt archive (engined-linux-*.tar.gz) from the folder it was unpacked to; a package, Homebrew or a clone's scripts/install.sh installs its own units`
  }
  const units = readdirSync(source)
    .filter((f) => f.endsWith('.service') || f.endsWith('.timer'))
    .sort()
  const enable = readFileSync(join(source, 'enable'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
  return { units, enable }
}

async function install(
  deps: LinuxInstallDeps,
  write: (line: string) => void,
): Promise<string | undefined> {
  const found = archiveUnits(deps.dir)
  if (typeof found === 'string') {
    return found
  }
  if (WHITESPACE_RE.test(deps.dir)) {
    return `${deps.dir} has whitespace in it, which a unit's ExecStart cannot carry; unpack the archive somewhere without spaces`
  }
  if (existsSync(deps.packageUnit)) {
    return `a package already installs engined (${deps.packageUnit}); enable that one instead of installing this archive over it`
  }
  for (const unit of found.units) {
    const target = join(deps.unitDir, unit)
    if (existsSync(target) && !ours(target)) {
      return `${target} exists and engined install did not write it (a clone's install.sh, Homebrew's link, or your own); remove it first`
    }
  }
  for (const unit of found.units) {
    const text = readFileSync(join(deps.dir, 'systemd', unit), 'utf8').replaceAll(
      PLACEHOLDER,
      deps.dir,
    )
    writeFileWithDir(join(deps.unitDir, unit), `${MARKER}\n${text}`)
  }
  // restart, not enable --now: after a newer archive is unpacked, a running unit would keep the old binary.
  const failed =
    (await systemctl(deps, ['daemon-reload'])) ??
    (await systemctl(deps, ['enable', ...found.enable])) ??
    (await systemctl(deps, ['restart', ...found.enable]))
  if (failed !== undefined) {
    return failed
  }
  write(
    `engined runs from ${deps.dir} as ${found.enable.join(', ')}; engined --configsvc-url prints the config UI's address`,
  )
  return undefined
}

async function uninstall(
  deps: LinuxInstallDeps,
  write: (line: string) => void,
): Promise<string | undefined> {
  const units = existsSync(deps.unitDir)
    ? readdirSync(deps.unitDir)
        .filter((f) => f.startsWith('engined') && ours(join(deps.unitDir, f)))
        .sort()
    : []
  if (units.length === 0) {
    write(`no unit written by engined install in ${deps.unitDir}; nothing to remove`)
    return undefined
  }
  const failed = await systemctl(deps, ['disable', '--now', ...units])
  if (failed !== undefined) {
    return failed
  }
  for (const unit of units) {
    rmSync(join(deps.unitDir, unit), { force: true })
  }
  const reload = await systemctl(deps, ['daemon-reload'])
  if (reload !== undefined) {
    return reload
  }
  write(`removed ${units.join(', ')}; ${deps.dir} and your config stay`)
  return undefined
}

/** A fresh account has no ~/.config/systemd/user yet. */
function writeFileWithDir(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

export async function linuxInstallExit(
  verb: 'install' | 'uninstall',
  write: (line: string) => void,
  deps: LinuxInstallDeps = defaultDeps(),
): Promise<number> {
  const failed = verb === 'install' ? await install(deps, write) : await uninstall(deps, write)
  if (failed === undefined) {
    return 0
  }
  process.stderr.write(`engined ${verb}: ${failed}\n`)
  return 1
}
