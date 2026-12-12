import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assignEnv, clearEnv, envString } from './env.ts'
import { bundledBunx, bundledInstallDir, configPath, inventoryDirName, stateDir } from './paths.ts'

function tree(layout: 'beside' | 'lib'): { exe: string; dir: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'engined-paths-'))
  const dir = layout === 'beside' ? root : join(root, 'usr', 'lib', 'engined')
  const exe = layout === 'beside' ? join(root, 'engined') : join(root, 'usr', 'bin', 'engined')
  mkdirSync(join(dir, 'engines'), { recursive: true })
  mkdirSync(join(exe, '..'), { recursive: true })
  writeFileSync(exe, '')
  chmodSync(exe, 0o755)
  writeFileSync(join(dir, 'bunx'), '')
  return { exe, dir, root }
}

test('a binary beside engines/ is its own install tree, through a symlink too', () => {
  const t = tree('beside')
  const link = join(mkdtempSync(join(tmpdir(), 'engined-link-')), 'engined')
  symlinkSync(t.exe, link)
  expect(bundledInstallDir(link)).toBe(t.dir)
  expect(bundledBunx(link)).toBe(join(t.dir, 'bunx'))
  rmSync(t.root, { recursive: true })
})

test('a deb/rpm binary finds ../lib/engined', () => {
  const t = tree('lib')
  expect(bundledInstallDir(t.exe)?.endsWith(join('usr', 'lib', 'engined'))).toBe(true)
  rmSync(t.root, { recursive: true })
})

test('a bun running main.js is not an install tree', () => {
  const t = tree('beside')
  const bun = join(t.root, 'bun')
  writeFileSync(bun, '')
  expect(bundledInstallDir(bun)).toBeUndefined()
  rmSync(t.root, { recursive: true })
})

test('Windows keeps config under %APPDATA% and state under %LOCALAPPDATA%', () => {
  const saved = [
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'XDG_DATA_HOME',
    'APPDATA',
    'LOCALAPPDATA',
  ].map((k) => [k, envString(k)] as const)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
  try {
    for (const k of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME']) {
      clearEnv(k)
    }
    assignEnv('APPDATA', join(tmpdir(), 'roam'))
    assignEnv('LOCALAPPDATA', join(tmpdir(), 'local'))
    Object.defineProperty(process, 'platform', { value: 'win32' })
    expect(configPath()).toBe(join(tmpdir(), 'roam', 'engined', 'config.toml'))
    expect(stateDir()).toBe(join(tmpdir(), 'local', 'engined', 'state'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
    for (const [k, v] of saved) {
      if (v === undefined) {
        clearEnv(k)
      } else {
        assignEnv(k, v)
      }
    }
  }
})

test('inventoryDirName encodes Windows-reserved characters reversibly and leaves POSIX ids alone', () => {
  expect(inventoryDirName('org/model:free-', true)).toBe('org/model%3Afree-')
  expect(inventoryDirName('a<b>"c|d?e*f%g', true)).toBe('a%3Cb%3E%22c%7Cd%3Fe%2Af%25g')
  expect(inventoryDirName('trail.', true)).toBe('trail%2E')
  expect(inventoryDirName('trail ', true)).toBe('trail%20')
  expect(inventoryDirName('org/model:free-', false)).toBe('org/model:free-')
})
