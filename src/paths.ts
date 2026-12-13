import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { envString } from './env.ts'

const EXE_SUFFIX = /\.exe$/i

/** All three XDG variables are normally unset, and naive interpolation resolves to `/engined/…` (the filesystem root). A relative value is ignored as the XDG spec requires; honoured, every state path (and the recursive preset removal) would follow the cwd. */
function xdg(name: string, fallback: string, windowsBase?: string): string {
  const v = envString(name)
  if (v !== undefined && isAbsolute(v)) {
    return v
  }
  const win = process.platform === 'win32' && windowsBase ? envString(windowsBase) : undefined
  return win !== undefined && isAbsolute(win) ? win : join(homedir(), fallback)
}

/** Exported for `scripts/install.sh`, which renders the systemd user unit under it. */
export function configHome(): string {
  return xdg('XDG_CONFIG_HOME', '.config', 'APPDATA')
}

export function dataHome(): string {
  return xdg('XDG_DATA_HOME', '.local/share', 'LOCALAPPDATA')
}

export function configPath(): string {
  return join(configHome(), 'engined', 'config.toml')
}

/** The install tree a compiled `engined` binary sits in, found from its real path: a release archive or Homebrew libexec keeps `engines/` beside it, a deb/rpm in `../lib/engined`. A bun running `main.js` is not a tree. */
export function bundledInstallDir(execPath: string = process.execPath): string | undefined {
  let real: string
  try {
    real = realpathSync(execPath)
  } catch {
    return undefined
  }
  if (basename(real).replace(EXE_SUFFIX, '') !== 'engined') {
    return undefined
  }
  const dir = dirname(real)
  return [dir, join(dir, '..', 'lib', 'engined')].find((d) => existsSync(join(d, 'engines')))
}

/** The `bunx` wrapper shipped in the install tree, when there is one. */
export function bundledBunx(execPath: string = process.execPath): string | undefined {
  const dir = bundledInstallDir(execPath)
  return dir !== undefined && existsSync(join(dir, 'bunx')) ? join(dir, 'bunx') : undefined
}

/** Where `main.js` and `engines/` live: `ENGINED_INSTALL_DIR` (relative ignored, as XDG), then the running binary's tree; `install.sh` syncs under the data home. */
export function installDir(): string {
  const v = envString('ENGINED_INSTALL_DIR')
  return v !== undefined && isAbsolute(v) ? v : (bundledInstallDir() ?? join(dataHome(), 'engined'))
}

/** The one writable path under `ProtectSystem=strict`. */
export function stateDir(): string {
  const state = envString('XDG_STATE_HOME')
  if (process.platform === 'win32' && !(state !== undefined && isAbsolute(state))) {
    return join(dataHome(), 'engined', 'state')
  }
  return join(xdg('XDG_STATE_HOME', '.local/state'), 'engined')
}

/** Cached provider `/models` lists, one directory per upstream id so catalogs never share a file. */
export function upstreamInventoryDir(upstreamId: string): string {
  return join(stateDir(), 'upstreams', inventoryDirName(upstreamId))
}

/** An upstream id as a directory name. Windows rejects `<>:"|?*` and a trailing dot or space, so there they are percent-encoded (with `%`, reversibly); elsewhere the id is used as is so existing directories are found. */
const WIN_RESERVED_RE = /[%<>:"|?*]/g
const WIN_TRAILING_RE = /[. ]$/

export function inventoryDirName(id: string, win32 = process.platform === 'win32'): string {
  if (!win32) {
    return id
  }
  const encode = (c: string): string =>
    `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  return id.replace(WIN_RESERVED_RE, encode).replace(WIN_TRAILING_RE, encode)
}

/** A bind-mount needs the absolute path, not the tilde. */
export function expandTilde(p: string): string {
  if (p === '~') {
    return homedir()
  }
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

/** Uploaded voice-clone references. The door names every file and hands the caller an opaque handle, so no caller string becomes a path a container reads. Mounted read-only into cloning TTS engines via `{state_dir}`. */
export function voicesDir(): string {
  return join(stateDir(), 'voices')
}

/** OpenAI image `response_format: "url"` renders. The door names every file. */
export function imagesDir(): string {
  return join(stateDir(), 'images')
}

/** The llama preset INI: written by `EngineRegistry`, mounted by `LlamaRouter`, read by llama-server once at start. Keyed by engine id so two local llama engines never share a file. Both take the path as an option, so a test can redirect the pair together. */
export function llamaPresetPath(engineId: string): string {
  return `${stateDir()}/llama/${engineId}/preset.ini`
}

/** True when `candidate` is `root` or a path under it. Used so a prune never follows a cache entry out of the directory it was given. */
export function isUnder(root: string, candidate: string): boolean {
  const base = resolve(root)
  const path = resolve(candidate)
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** Renamed into place, so a crash mid-write leaves the old file or none, never a truncated one that parses as empty state. */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  // Written and flushed before the rename: a rename that reaches disk before its bytes leaves a zero-length file that parses as empty state.
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}
