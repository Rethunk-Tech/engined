import { expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig } from './config.ts'
import { ENGINES_ROOT, makeTestRoot } from './test-support.ts'
import { addEntry, dependents, removeEntry, renameIdIn, setKey } from './tomlEdit.ts'

const TEST_ROOT = makeTestRoot('engined-tomledit-')
const EXAMPLE = readFileSync(join(import.meta.dir, '..', 'config.example.toml'), 'utf8').replaceAll(
  '\r\n',
  '\n',
)

const lines = (text: string) => text.split('\n')

test('setKey changes exactly one line, comments and all', () => {
  const out = setKey(EXAMPLE, ['listen_port'], 29_250)
  const before = lines(EXAMPLE)
  const after = lines(out)
  expect(after).toHaveLength(before.length)
  const changed = after.flatMap((line, i) => (line === before[i] ? [] : [line]))
  expect(changed).toEqual(['listen_port = 29250 # IANA-unassigned.'])
})

test('adding then removing a route leaves every other line byte-identical', () => {
  const routes = (Bun.TOML.parse(EXAMPLE) as { route: unknown[] }).route.length
  const added = addEntry(EXAMPLE, 'route', {
    engine: 'kokoro',
    upstream: 'local',
    args: { speed: 1 },
  })
  const beforeLines = lines(EXAMPLE)
  let cursor = 0
  for (const line of lines(added)) {
    if (line === beforeLines[cursor]) {
      cursor += 1
    }
  }
  expect(cursor).toBe(beforeLines.length)
  expect(removeEntry(added, 'route', routes)).toBe(EXAMPLE)
})

test('removeEntry drops contiguous comments immediately above the entry', () => {
  const src = `# keep above blank

# redundant with the next route
[[route]]
engine = "gone"
model = "x"

[[route]]
engine = "kept"
model = "y"
`
  const out = removeEntry(src, 'route', 0)
  expect(out).toContain('# keep above blank')
  expect(out).not.toContain('# redundant with the next route')
  expect(out).not.toContain('engine = "gone"')
  expect(out).toContain('engine = "kept"')
})

test('the first entry of a table the file lacks is appended, comments intact', () => {
  const src = '# keep\nlisten_port = 1 # port\n'
  const out = addEntry(src, 'upstream', { id: 'local', egress: 'none' })
  expect(out.startsWith(src)).toBe(true)
  expect(Bun.TOML.parse(out)).toEqual({
    listen_port: 1,
    upstream: [{ id: 'local', egress: 'none' }],
  })
  expect(Bun.TOML.parse(addEntry('', 'engine', { id: 'e' }))).toEqual({ engine: [{ id: 'e' }] })
})

/** The example with its models_dir swapped for a scratch dir of empty placeholders, written as a config. */
function loadable(text: string): string {
  const models = mkdtempSync(join(TEST_ROOT, 'models-'))
  for (const [, rel] of text.matchAll(/filename\s*=\s*"([^"]+)"/g)) {
    const full = join(models, rel as string)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, '')
  }
  const path = join(mkdtempSync(join(TEST_ROOT, 'config-')), 'config.toml')
  writeFileSync(
    path,
    text.replace(
      /models_dir\s*=\s*"~\/\.local\/share\/engined-models\/[a-z]+"/g,
      `models_dir = '${models}'`,
    ),
  )
  return path
}

test('renaming an engine rewrites every reference and the result still loads', () => {
  // A wire_model naming another engine's address is a reference too; the example declares none.
  const aliased = `${EXAMPLE}
[[route]]
engine = "claude"
upstream = "local"
model = "aliased"
wire_model = "@/llama/ornith"
`
  const refs = dependents(aliased, 'engine', 'llama')
  expect(refs).toEqual(expect.arrayContaining(['route[0].engine']))
  expect(refs.some((ref) => ref.startsWith('chain['))).toBe(true)
  expect(refs.some((ref) => ref.endsWith('wire_model'))).toBe(true)

  // An engine id names its spec directory, so a plain engine refuses; one with spec_dir renames freely.
  expect(() => renameIdIn(aliased, 'engine', 'llama', 'llama2')).toThrow(
    'takes its spec from engines/llama',
  )
  const engines = join(mkdtempSync(join(TEST_ROOT, 'engines-')), 'engines')
  cpSync(ENGINES_ROOT, engines, { recursive: true })
  const pinned = setKey(aliased, ['engine', 0, 'spec_dir'], join(engines, 'llama'))
  const out = renameIdIn(pinned, 'engine', 'llama', 'llama2')
  expect(dependents(out, 'engine', 'llama')).toEqual([])
  expect(dependents(out, 'engine', 'llama2')).toEqual(refs)

  const cfg = loadConfig(loadable(out), engines)
  expect(cfg.engines.map((e) => e.id)).toContain('llama2')
  expect(cfg.engines.map((e) => e.id)).not.toContain('llama')
  expect(() => renameIdIn(EXAMPLE, 'engine', 'llama', 'whisper')).toThrow('already exists')
})

test('setKey refuses prototype-reaching path segments', () => {
  for (const path of [
    ['__proto__', 'polluted'],
    ['constructor', 'prototype', 'x'],
    ['a', '__proto__'],
  ]) {
    expect(() => setKey(EXAMPLE, path, 1)).toThrow()
  }
  expect(({} as Record<string, unknown>).polluted).toBeUndefined()
})

test('renaming an upstream or a model rewrites its route, address and default_model references', () => {
  const src = `[[upstream]]
id = "local"

[[model]]
id = "m"

[[engine]]
id = "e"
default_model = "m"

[[engine]]
id = "plain"

[[route]]
engine = "e"
upstream = "local"
model = "m"
wire_model = "@/e/local/m"

[[route]]
engine = "plain"
upstream = "local"
vision_bridge = "@/plain/local"
`
  const sorted = (refs: string[]) => refs.sort((a, b) => a.localeCompare(b))
  expect(sorted(dependents(src, 'upstream', 'local'))).toEqual([
    'route[0].upstream',
    'route[0].wire_model',
    'route[1].upstream',
    'route[1].vision_bridge',
  ])
  expect(sorted(dependents(src, 'model', 'm'))).toEqual([
    'engine[0].default_model',
    'route[0].model',
    'route[0].wire_model',
  ])

  const upstreamRenamed = renameIdIn(src, 'upstream', 'local', 'box')
  expect(dependents(upstreamRenamed, 'upstream', 'local')).toEqual([])
  expect(upstreamRenamed).toContain('wire_model = "@/e/box/m"')
  expect(upstreamRenamed).toContain('vision_bridge = "@/plain/box"')

  const modelRenamed = renameIdIn(src, 'model', 'm', 'n')
  expect(dependents(modelRenamed, 'model', 'm')).toEqual([])
  expect(modelRenamed).toContain('default_model = "n"')
  expect(modelRenamed).toContain('wire_model = "@/e/local/n"')
})

test('a CRLF file keeps its line endings through every edit', () => {
  const crlf =
    '# c\r\nlisten_port = 29200 # x\r\n\r\n# r\r\n[[route]]\r\nengine = "a"\r\n\r\n[[route]]\r\nengine = "b"\r\n'
  expect(setKey(crlf, ['listen_port'], 1)).toBe(crlf.replace('29200', '1'))
  const added = addEntry(crlf, 'route', { engine: 'c' })
  expect(added.replaceAll('\r\n', '')).not.toContain('\n')
  expect(added).toContain('engine = "c"')
  const removed = removeEntry(crlf, 'route', 0)
  expect(removed.replaceAll('\r\n', '')).not.toContain('\n')
  expect(removed).not.toContain('engine = "a"')
})
