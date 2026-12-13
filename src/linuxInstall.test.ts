import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecResult } from './exec.ts'
import { type LinuxInstallDeps, linuxInstallExit } from './linuxInstall.ts'
import { makeTestRoot } from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-linux-install-')

/** An unpacked archive's folder, shaped as packaging/deb-rpm/build.sh writes it. */
function archive(): { deps: LinuxInstallDeps; calls: string[][] } {
  const base = mkdtempSync(join(TEST_ROOT, 'arc-'))
  const dir = join(base, 'engined')
  mkdirSync(join(dir, 'systemd'), { recursive: true })
  writeFileSync(
    join(dir, 'systemd', 'engined.service'),
    '[Service]\nExecStart=/@ENGINED_LIBEXEC@/engined\n',
  )
  writeFileSync(join(dir, 'systemd', 'engined-probe.timer'), '[Timer]\nOnCalendar=daily\n')
  writeFileSync(join(dir, 'systemd', 'enable'), 'engined.service\nengined-probe.timer\n')
  const calls: string[][] = []
  const ok: ExecResult = { stdout: '', stderr: '', exitCode: 0 }
  return {
    calls,
    deps: {
      dir,
      unitDir: join(base, 'home', '.config', 'systemd', 'user'),
      systemctl: (args) => {
        calls.push([...args])
        return Promise.resolve(ok)
      },
      packageUnit: join(base, 'no-package', 'engined.service'),
    },
  }
}

const quiet = (): void => undefined

test('install writes the units pointing at the unpacked folder, enables and restarts them, and reruns as an update', async () => {
  const { deps, calls } = archive()
  expect(await linuxInstallExit('install', quiet, deps)).toBe(0)
  const unit = readFileSync(join(deps.unitDir, 'engined.service'), 'utf8')
  expect(unit).toContain(`ExecStart=${deps.dir}/engined`)
  expect(unit).not.toContain('@ENGINED_LIBEXEC@')
  expect(calls).toEqual([
    ['--user', 'daemon-reload'],
    ['--user', 'enable', 'engined.service', 'engined-probe.timer'],
    ['--user', 'restart', 'engined.service', 'engined-probe.timer'],
  ])
  // Its own files are overwritten, so unpacking a newer archive and installing again is the update.
  expect(await linuxInstallExit('install', quiet, deps)).toBe(0)

  expect(await linuxInstallExit('uninstall', quiet, deps)).toBe(0)
  expect(existsSync(join(deps.unitDir, 'engined.service'))).toBe(false)
  expect(calls.at(-2)).toEqual([
    '--user',
    'disable',
    '--now',
    'engined-probe.timer',
    'engined.service',
  ])
})

test("install refuses a unit it did not write, and a folder that is not an archive's", async () => {
  const { deps, calls } = archive()
  mkdirSync(deps.unitDir, { recursive: true })
  writeFileSync(join(deps.unitDir, 'engined.service'), '[Service]\nExecStart=/home/me/clone\n')
  expect(await linuxInstallExit('install', quiet, deps)).toBe(1)
  expect(readFileSync(join(deps.unitDir, 'engined.service'), 'utf8')).toContain('/home/me/clone')
  // Uninstall leaves a unit it did not write alone too.
  expect(await linuxInstallExit('uninstall', quiet, deps)).toBe(0)
  expect(existsSync(join(deps.unitDir, 'engined.service'))).toBe(true)
  expect(await linuxInstallExit('install', quiet, { ...deps, dir: TEST_ROOT })).toBe(1)
  expect(calls).toEqual([])
})

test('a failing systemctl fails install with its reason', async () => {
  const { deps } = archive()
  let err = ''
  const realErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((s: string | Uint8Array): boolean => {
    err += String(s)
    return true
  }) as typeof process.stderr.write
  try {
    const failing: LinuxInstallDeps = {
      ...deps,
      systemctl: () =>
        Promise.resolve({ stdout: '', stderr: 'Failed to connect to bus', exitCode: 1 }),
    }
    expect(await linuxInstallExit('install', quiet, failing)).toBe(1)
  } finally {
    process.stderr.write = realErr
  }
  expect(err).toContain('systemctl --user daemon-reload: Failed to connect to bus')
})
