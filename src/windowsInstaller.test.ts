import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The release builds the installer on Linux with makensis; where it is installed, a broken script fails here first.
const withMakensis = Bun.which('makensis') === null ? test.skip : test

withMakensis(
  'the Windows installer script compiles from a release-shaped folder',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'engined-nsis-'))
    try {
      const src = join(dir, 'engined-windows-amd64')
      mkdirSync(join(src, 'engines', 'llama'), { recursive: true })
      for (const f of [
        'engined.exe',
        'config.example.toml',
        'LICENSE',
        'engines/llama/spec.toml',
      ]) {
        writeFileSync(join(src, f), 'x')
      }
      const out = join(dir, 'engined-setup.exe')
      const run = Bun.spawnSync([
        join(import.meta.dir, '..', 'packaging', 'windows', 'build.sh'),
        '0.6.0-rc1',
        src,
        out,
      ])
      expect(run.stderr.toString()).toBe('')
      expect(run.exitCode).toBe(0)
      expect(statSync(out).size).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)
