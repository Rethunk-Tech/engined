import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.ts'
import {
  claudeBinary,
  parseClaudeVersion,
  starterConfigText,
  writeStarterConfig,
} from './firstRun.ts'
import { ENGINES_ROOT, makeTestRoot } from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-firstrun-')
const BOTH = [
  { id: 'claude', version: '2.1.346' },
  { id: 'cursor', version: '2026.12.12-acf62d5' },
]

test('the starter config loads, serves the detected agents and keeps the config UI', () => {
  const file = join(TEST_ROOT, 'loads', 'config.toml')
  mkdirSync(join(TEST_ROOT, 'loads'), { recursive: true })
  writeFileSync(file, starterConfigText(BOTH))
  const config = loadConfig(file, ENGINES_ROOT)
  expect(config.engines.map((e) => [e.id, e.agent_version, e.disabled ?? false])).toEqual([
    ['claude', '2.1.346', false],
    ['cursor', '2026.12.12-acf62d5', false],
  ])
  expect(config.configsvc.enable).toBe(true)
})

test('writes only when no config exists and an agent was found', async () => {
  const file = join(TEST_ROOT, 'write', 'config.toml')
  expect(await writeStarterConfig(file, async () => [])).toEqual([])
  expect(await writeStarterConfig(file, async () => BOTH)).toEqual(['claude', 'cursor'])
  writeFileSync(file, 'listen_port = 29200\n')
  expect(await writeStarterConfig(file, async () => BOTH)).toEqual([])
  expect(readFileSync(file, 'utf8')).toBe('listen_port = 29200\n')
})

test('claude --version yields its leading version', () => {
  expect(parseClaudeVersion('2.1.346 (Claude Code)\n')).toBe('2.1.346')
  expect(parseClaudeVersion('command not found')).toBeUndefined()
})

test('claude falls back to the native installer path a unit PATH lacks', () => {
  const home = join(TEST_ROOT, 'home')
  expect(claudeBinary(() => null, home)).toBeUndefined()
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'claude'), '')
  expect(claudeBinary(() => null, home)).toBe(join(home, '.local', 'bin', 'claude'))
  expect(claudeBinary(() => '/usr/bin/claude', home)).toBe('/usr/bin/claude')
})
