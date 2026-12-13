/** The argv gate in front of every CLI mode: which spellings are usage errors, and which fall through to the daemon. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extraModeExit, HELP } from './extraModes.ts'

const USAGE = 129

let out: string[] = []
let err: string[] = []
const realOut = process.stdout.write.bind(process.stdout)
const realErr = process.stderr.write.bind(process.stderr)

beforeEach(() => {
  out = []
  err = []
  process.stdout.write = ((s: string | Uint8Array): boolean => {
    out.push(String(s))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((s: string | Uint8Array): boolean => {
    err.push(String(s))
    return true
  }) as typeof process.stderr.write
})

afterEach(() => {
  process.stdout.write = realOut
  process.stderr.write = realErr
})

const argv = (...rest: string[]) => ['bun', 'src/main.ts', ...rest]

test.each([
  [['--bogus'], 'unknown flag --bogus'],
  [['--probe', 'extra'], 'unexpected argument extra'],
  [['--out', '/x'], '--out needs --prune-config'],
  [['--prune-config'], '--prune-config needs a path'],
  [['--prune-config', '--json'], '--prune-config needs a path'],
  [['--caddyfile', 't'], '--caddyfile needs TEMPLATE and OUT'],
  [['--engines', '--probe', '--json'], '--engines and --probe are mutually exclusive'],
  [['--json'], '--json requires --engines, --probe, or --doctor'],
  [['--engines'], '--engines requires --json'],
])('%j is a usage error naming the mistake', async (args, message) => {
  expect(await extraModeExit(argv(...args))).toBe(USAGE)
  expect(err.join('')).toStartWith(`engined: ${message}`)
  expect(err.join('')).toContain('usage: engined')
  expect(out.join('')).toBe('')
})

test('help and version answer on stdout and exit 0', async () => {
  expect(await extraModeExit(argv('-h'))).toBe(0)
  expect(out.join('')).toContain(HELP)
  out = []
  expect(await extraModeExit(argv('--version'))).toBe(0)
  expect(out.join('')).toMatch(/^engined \d/)
})

test('no mode flag falls through to the daemon, with or without a script argument', async () => {
  expect(await extraModeExit(argv())).toBeUndefined()
  expect(await extraModeExit(['engined'])).toBeUndefined()
})

test('--help documents that no command binds the door, which is what no arguments does', () => {
  // Completions and the man page are generated from HELP, so a usage line that
  // names only extra modes leaves the default undocumented everywhere.
  expect(HELP).toContain('with no command, bind the door')
  expect(HELP.split('\n')[0]).toBe('usage: engined [flags] [command]')
})

test('a compiled binary has no script argument, so its first argument is the mode', async () => {
  expect(await extraModeExit(['engined', '--bogus'])).toBe(USAGE)
})

test('completion and man are routed before flag parsing', async () => {
  expect(await extraModeExit(argv('man'))).toBe(0)
  expect(out.join('')).toContain('.TH ENGINED 1')
  out = []
  expect(await extraModeExit(argv('completion', 'bash'))).toBe(0)
  expect(out.join('')).toContain('complete')
  expect(await extraModeExit(argv('completion'))).toBe(USAGE)
})

test('a caddyfile with no template arguments is refused before any file is touched', async () => {
  expect(await extraModeExit(argv('--caddyfile'))).toBe(USAGE)
  expect(err.join('')).toContain('--caddyfile needs TEMPLATE and OUT')
})

// A compiled binary's argv[1] is a virtual path with no .ts or .js on it; read as a command, every subcommand fell
// through to starting the door.
test('a compiled binary runs its subcommands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engined-compiled-'))
  try {
    const exe = join(dir, 'engined')
    const build = Bun.spawnSync([
      process.execPath,
      'build',
      join(import.meta.dir, 'main.ts'),
      '--compile',
      '--outfile',
      exe,
    ])
    expect(build.exitCode).toBe(0)
    const run = Bun.spawnSync([exe, 'completion', 'bash'], { timeout: 20_000 })
    expect(run.stdout.toString()).toContain('_engined()')
    expect(run.exitCode).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
