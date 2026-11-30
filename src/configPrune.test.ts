import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import process from 'node:process'
import { pruneCli, pruneConfig } from './configPrune.ts'
import { assignEnv, clearEnv, envString } from './env.ts'
import { FatalError } from './errors/fatal.ts'
import { ModelDiscovery } from './modelDiscovery.ts'
import { makeTestRoot } from './test-support.ts'

const ROOT = makeTestRoot('engined-prune-test-')
const ENGINES = join(import.meta.dir, '..', 'engines')

function row(id: string, display: string) {
  return {
    id,
    display_name: display,
    line: 'sonnet',
    created_at: '2026-09-28T00:00:00Z',
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: { image_input: { supported: true } },
  }
}

function discovery(status = 200): ModelDiscovery {
  const dir = mkdtempSync(join(ROOT, 'login-'))
  writeFileSync(
    join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 't', expiresAt: Date.now() + 3_600_000 } }),
  )
  return new ModelDiscovery({
    stateRoot: mkdtempSync(join(ROOT, 'state-')),
    claudeDir: dir,
    env: {},
    log: () => undefined,
    fetch: async () =>
      status === 200
        ? Response.json({
            data: [
              row('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
              row('claude-opus-5-5', 'Claude Opus 5.5'),
            ],
            has_more: false,
          })
        : new Response('no', { status }),
  })
}

const MAIN = `# top comment
listen_port = 29200

[[engine]]
id = "claude"
agent_version = "1"

# keep: a real pin
[[model]]
id = "pinned"
input = ["text"]

[[model]]
id = "sonnet-5-5"
input = ["text", "image"]

# redundant with discovery
[[route]]
engine = "claude"
model = "sonnet-5-5"
wire_model = "claude-sonnet-5-5"
display_name = "Claude Sonnet 5.5"

# differs in one field (label)
[[route]]
engine = "claude"
model = "opus-5-5"
wire_model = "claude-opus-5-5"
display_name = "My Opus"

# stays: blank line separates this from the retired route

[[route]]
engine = "claude"
model = "pinned"
wire_model = "claude-opus-4-1"
`

function fixture(): { main: string; out: string } {
  const dir = mkdtempSync(join(ROOT, 'cfg-'))
  const main = join(dir, 'config.toml')
  writeFileSync(main, MAIN)
  return { main, out: join(mkdtempSync(join(ROOT, 'out-')), 'out.toml') }
}

test('removes redundant and retired routes, keeps a differing one, and keeps every other byte', async () => {
  const { main, out } = fixture()
  const result = await pruneConfig({
    file: main,
    out,
    enginesRoot: ENGINES,
    discovery: discovery(),
  })
  expect(
    result.removals.map((r) => `${r.kind}:${r.name}`).sort((a, b) => a.localeCompare(b)),
  ).toEqual(['duplicate:sonnet-5-5', 'model:pinned', 'model:sonnet-5-5', 'retired:pinned'])
  const text = readFileSync(out, 'utf8')
  expect(text).toContain('# top comment')
  expect(text).toContain('# differs in one field (label)')
  expect(text).toContain('# stays: blank line separates this from the retired route')
  expect(text).toContain('model = "opus-5-5"')
  expect(text).not.toContain('# redundant with discovery')
  expect(text).not.toContain('# keep: a real pin')
  expect(text).not.toContain('wire_model = "claude-sonnet-5-5"')
  expect(text).not.toContain('id = "sonnet-5-5"')
  expect(text).not.toContain('id = "pinned"')
})

test('prunes a config.d fragment and writes it beside the output', async () => {
  const { main, out } = fixture()
  const dir = join(main, '..', 'config.d')
  mkdirSync(dir)
  writeFileSync(
    join(dir, 'extra.toml'),
    '# fragment\n\n[[route]]\nengine = "claude"\nmodel = "sonnet-5-5"\nwire_model = "claude-sonnet-5-5"\n',
  )
  const noRoute = readFileSync(main, 'utf8').replace(/# redundant with discovery[\s\S]*?\n\n/, '')
  writeFileSync(main, noRoute)
  const result = await pruneConfig({
    file: main,
    out,
    enginesRoot: ENGINES,
    discovery: discovery(),
  })
  expect(result.removals.some((r) => r.kind === 'duplicate' && r.file.endsWith('extra.toml'))).toBe(
    true,
  )
  const fragment = readFileSync(join(out, '..', 'config.d', 'extra.toml'), 'utf8')
  expect(fragment).toBe('# fragment\n\n')
})

test('refuses, writing nothing, when a provider list cannot be fetched', async () => {
  const { main, out } = fixture()
  await expect(
    pruneConfig({ file: main, out, enginesRoot: ENGINES, discovery: discovery(401) }),
  ).rejects.toThrow('refusing to prune: the provider list for "claude" could not be fetched')
  expect(() => readFileSync(out, 'utf8')).toThrow()
})

test('keeps a [[model]] block while a remaining route still uses its id', async () => {
  const { main, out } = fixture()
  writeFileSync(
    main,
    `${readFileSync(main, 'utf8')}
[[upstream]]
id = "moonshot"
base_url = "https://example.invalid/anthropic"
egress = "remote"
wire = "anthropic"

[[route]]
engine = "claude"
upstream = "moonshot"
model = "sonnet-5-5"
`,
  )
  const result = await pruneConfig({
    file: main,
    out,
    enginesRoot: ENGINES,
    discovery: discovery(),
  })
  expect(result.removals.map((r) => `${r.kind}:${r.name}`)).not.toContain('model:sonnet-5-5')
  const text = readFileSync(out, 'utf8')
  expect(text).toContain('id = "sonnet-5-5"')
  expect(text).toContain('upstream = "moonshot"')
})

test('refuses an output beside the source, whose config.d is the source fragments themselves', async () => {
  const { main } = fixture()
  const dir = join(main, '..', 'config.d')
  mkdirSync(dir)
  const original =
    '# fragment\n\n[[route]]\nengine = "claude"\nmodel = "sonnet-5-5"\nwire_model = "claude-sonnet-5-5"\n'
  writeFileSync(join(dir, 'extra.toml'), original)
  await expect(
    pruneConfig({
      file: main,
      out: join(main, '..', 'pruned.toml'),
      enginesRoot: ENGINES,
      discovery: discovery(),
    }),
  ).rejects.toThrow('would overwrite its own source')
  expect(readFileSync(join(dir, 'extra.toml'), 'utf8')).toBe(original)
})

test('pruneCli reports what it removed and exits 0, and refuses an --out equal to the source with the usage code', async () => {
  const { main, out } = fixture()
  const saved = { fetch: globalThis.fetch, key: envString('ANTHROPIC_API_KEY') }
  const install = envString('ENGINED_INSTALL_DIR')
  assignEnv('ANTHROPIC_API_KEY', 'test-key')
  assignEnv('ENGINED_INSTALL_DIR', join(import.meta.dir, '..'))
  globalThis.fetch = (async () =>
    Response.json({
      data: [row('claude-sonnet-5-5', 'Claude Sonnet 5.5')],
      has_more: false,
    })) as unknown as typeof fetch
  const lines: string[] = []
  try {
    expect(await pruneCli(['--prune-config', main, '--out', out], (l) => lines.push(l))).toBe(0)
    expect(lines[0]).toBe(`removed duplicate claude/sonnet-5-5 (${main})`)
    expect(lines.at(-1)).toContain('removed 3 routes (claude: 3) and 2 models; wrote ')
    expect(readFileSync(out, 'utf8')).not.toContain('wire_model = "claude-sonnet-5-5"')

    const stderr = process.stderr.write
    process.stderr.write = (() => true) as typeof process.stderr.write
    try {
      expect(await pruneCli(['--prune-config', main, '--out', main], () => undefined)).toBe(
        FatalError.USAGE_EXIT_CODE,
      )
    } finally {
      process.stderr.write = stderr
    }
    expect(readFileSync(main, 'utf8')).toBe(MAIN)
  } finally {
    globalThis.fetch = saved.fetch
    for (const [name, v] of [
      ['ANTHROPIC_API_KEY', saved.key],
      ['ENGINED_INSTALL_DIR', install],
    ] as const) {
      if (v === undefined) {
        clearEnv(name)
      } else {
        assignEnv(name, v)
      }
    }
  }
})
