import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig } from './config.ts'
import { buildEntries } from './engineEntries.ts'
import { EngineRegistry } from './engines.ts'
import { FatalError } from './errors/fatal.ts'
import { ParseError } from './errors/parse.ts'
import { specForModel } from './modelResidency.ts'
import { llamaPresetPath } from './paths.ts'
import { mergeEnv } from './spec.ts'
import { isContainerSpec } from './specTypes.ts'
import { BUNX, ENGINES_ROOT, engine, makeTestRoot } from './test-support.ts'
import type { Config } from './types.ts'

const TEST_ROOT = makeTestRoot('engined-example-')

/**
 * config.example.toml is the only committed, always-parsing reference for configuring the
 * daemon; this test keeps it parsing. Its real GGUFs are tens of gigabytes, so llama's
 * models_dir is swapped for a temp dir of empty placeholders at the same relative paths
 * (as config.test.ts's `tempModelsDir`), so a fresh clone needs no weights.
 */
const LLAMA_MODELS_DIR_RE = /models_dir\s*=\s*"~\/\.local\/share\/engined-models\/llm"/

/** EVERY engine's model tree, not llama's alone: patching only llama left whisper's routes validated against whatever weights the machine had downloaded. */
const MODELS_DIR_RE = /models_dir\s*=\s*"~\/\.local\/share\/engined-models\/[a-z]+"/g
const WIRE_MISMATCH_RE = /wire "openai".*speaks "anthropic"/
/** The tilde form the committed file must keep saying, since that is what an operator copies. */
const WHISPER_MODELS_DIR_RE = /models_dir\s*=\s*"~\/\.local\/share\/engined-models\/whisper"/

// Already alphabetised so the assertion can sort actual output the same way. A disabled engine keeps its entry (GET /engined/v1/engines reports it as off), so this is every declared engine.
const EXPECTED_ENGINE_IDS = [
  'chatterbox-en',
  'chatterbox-multi',
  'claude',
  'comfy',
  'cursor',
  'elevenlabs',
  'kokoro',
  'llama',
  'openai',
  'openrouter',
  'piper',
  'whisper',
]

// Every off-box engine ships disabled and its routes are dropped: nothing here can be dispatched to.
const EXPECTED_DISABLED_IDS = ['claude', 'cursor', 'elevenlabs', 'openai']

// No [[model]] capability rows: every id comes from a route naming one, as the address segment ("model"), never "wire_model".
// "sonnet-5" appears twice (the ambient claude route and the one onto openrouter-anthropic); the catalog wildcard is the "*" row.
const EXPECTED_ROUTE_MODEL_IDS = [
  '*',
  'composer-2.5',
  'embed',
  'gpt-6-luna',
  'gpt-6.2-sol',
  'k3',
  'large-v3-turbo',
  'medium',
  'medium.en',
  'north-mini-code:free',
  'ocr',
  'ornith',
  'rerank',
  'scribe_v1',
  'small.en',
  'sonnet-5',
  'sonnet-5',
  'vision',
]

/**
 * Empty placeholders at the relative paths the example's GGUFs name, read out of the file
 * itself (a hand-kept list fails the suite the day a route is added). Deliberately matches
 * commented-out `filename` lines too: an extra placeholder costs nothing, and avoiding it
 * would need TOML comment parsing.
 */
const FILENAME_RE = /filename\s*=\s*"([^"]+)"/g

function placeExampleModels(raw: string, modelsDir: string): void {
  const rels = [...raw.matchAll(FILENAME_RE)]
    .map((m) => m[1])
    .filter((rel): rel is string => rel !== undefined)
  for (const rel of rels) {
    const full = join(modelsDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, '')
  }
}

/** `raw` with every real models_dir swapped for the one scratch dir, written to a fresh config.toml. One dir for all of them: no two engines here name the same file, and a per-engine split would need this test to know which engine owns which filename. */
function writePatchedExampleConfig(raw: string, modelsDir: string): string {
  const patched = raw.replace(MODELS_DIR_RE, `models_dir = '${modelsDir}'`)
  const configDir = mkdtempSync(join(TEST_ROOT, 'config-'))
  const configPath = join(configDir, 'config.toml')
  writeFileSync(configPath, patched)
  return configPath
}

function byName(a: string, b: string): number {
  return a.localeCompare(b)
}

/** `pick` may return `undefined` (a modelless route's `model`) -- those drop rather than sorting in as a literal "undefined". */
function sortedIds<T>(items: readonly T[], pick: (item: T) => string | undefined): string[] {
  return items
    .map(pick)
    .filter((v): v is string => v !== undefined)
    .sort(byName)
}

/** The example config through the real `loadConfig()`, with `append` tacked onto its end. `raw` is the unpatched file text. */
function loadExample(
  append = '',
  patch: (raw: string) => string = (raw) => raw,
): { raw: string; config: Config; modelsDir: string } {
  // A Windows checkout is CRLF, where a patch spanning lines would silently not apply.
  const raw = readFileSync(join(import.meta.dir, '..', 'config.example.toml'), 'utf8').replaceAll(
    '\r\n',
    '\n',
  )
  const modelsDir = mkdtempSync(join(TEST_ROOT, 'models-'))
  placeExampleModels(raw, modelsDir)
  const configPath = writePatchedExampleConfig(patch(raw) + append, modelsDir)
  return { raw, config: loadConfig(configPath, ENGINES_ROOT), modelsDir }
}

test('whisper requires only the weights its routes name, and a bare start loads one of them', () => {
  const { config } = loadExample()
  const routes = config.routes
    .filter((r) => r.engine !== 'whisper' || r.model === 'small.en')
    .map((r) => (r.engine === 'whisper' ? { ...r, filename: 'ggml-small.en-q5_1.bin' } : r))
  const whisper = buildEntries(
    { ...config, routes },
    { enginesRoot: ENGINES_ROOT, bunx: BUNX },
    llamaPresetPath,
  ).find((e) => e.engine.id === 'whisper')?.spec.spec
  if (whisper === undefined || !isContainerSpec(whisper)) {
    throw new Error('the example config carries a whisper container engine')
  }
  expect(whisper.artifacts.map((a) => a.path)).toEqual([
    '/models/ggml-small.en-q5_1.bin',
    '/models/ggml-silero-v6.2.0.bin',
  ])
  expect(specForModel(whisper, routes, 'whisper', undefined).command).toContain(
    '/models/ggml-small.en-q5_1.bin',
  )
})

test("an engine's devices and group_add replace the spec's, llama's builder included", () => {
  const { config } = loadExample()
  const engines = config.engines.map((e) =>
    e.id === 'kokoro' || e.id === 'llama' ? { ...e, devices: [], group_add: ['render'] } : e,
  )
  const entries = buildEntries(
    { ...config, engines },
    { enginesRoot: ENGINES_ROOT, bunx: BUNX },
    llamaPresetPath,
  )
  for (const id of ['kokoro', 'llama']) {
    const spec = entries.find((e) => e.engine.id === id)?.spec.spec
    expect(spec !== undefined && isContainerSpec(spec) && spec.devices).toEqual([])
    expect(spec !== undefined && isContainerSpec(spec) && spec.group_add).toEqual(['render'])
  }
  const remote = engine({ id: 'hosted', kind: 'stt', devices: [] })
  expect(() =>
    buildEntries(
      { ...config, engines: [remote] },
      { enginesRoot: ENGINES_ROOT, bunx: BUNX },
      llamaPresetPath,
    ),
  ).toThrow(ParseError)
})

test("an engine's env replaces the spec entry of the same name and appends the rest", () => {
  expect(mergeEnv(['A=1', 'B=2'], { B: '3', C: '4' })).toEqual(['A=1', 'B=3', 'C=4'])
})

test('config.example.toml parses through the real loadConfig()', () => {
  const { raw, config, modelsDir } = loadExample()
  expect(raw).toMatch(LLAMA_MODELS_DIR_RE)

  expect(sortedIds(config.engines, (e) => e.id)).toEqual(EXPECTED_ENGINE_IDS)
  // Capabilities are read off the route (what `/openai/v1/models` reports), never a [[model]] row; the one row is folded into both routes naming it.
  expect(
    sortedIds(
      config.routes.filter((r) => r.input !== undefined),
      (r) => r.model,
    ),
  ).toEqual(['ocr', 'ornith', 'sonnet-5', 'sonnet-5', 'vision'])
  expect(config.routes.find((r) => r.model === 'sonnet-5')?.context_in).toBe(200_000)
  expect(sortedIds(config.routes, (r) => r.model)).toEqual(EXPECTED_ROUTE_MODEL_IDS)
  expect(
    sortedIds(
      config.engines.filter((e) => e.disabled),
      (e) => e.id,
    ),
  ).toEqual(EXPECTED_DISABLED_IDS)

  expect(config.chains['chain-private']).toEqual(['@/llama/ornith'])
  // Three remote/agentic hops follow the local one; claude and openai are disabled, so only the local hop survives parse.
  expect(config.chains['chain-public']).toEqual(['@/llama/ornith'])

  // whisper's spec needs models_dir on the wire (its bind mount and artifact-fetch commands use it).
  const whisper = config.engines.find((e) => e.id === 'whisper')
  expect(whisper?.models_dir).toBe(modelsDir)
  // The committed file must keep the tilde form operators copy; its XDG_DATA_HOME-aware resolution is proven in config.test.ts, not here (this load patches the line away).
  expect(raw).toMatch(WHISPER_MODELS_DIR_RE)
  expect(config.routes.find((r) => r.engine === 'llama' && r.model === 'embed')?.log).toBe(
    'summary',
  )
})

// The [[model]] row's capabilities reach its route, and inserting it ahead of llama's routes must not migrate [route.args] onto the wrong one: TOML attaches a bare [route.args] to the most recent [[route]].
test("a [[model]] row reaches the route naming it without stealing a neighbour's [route.args]", () => {
  const { config } = loadExample()
  const sonnet5 = config.routes.find((r) => r.engine === 'claude' && r.model === 'sonnet-5')
  expect(sonnet5?.context_in).toBe(200_000)
  expect(sonnet5?.reasoning).toEqual(['none', 'low', 'high'])
  const ornith = config.routes.find((r) => r.engine === 'llama' && r.model === 'ornith')
  expect(ornith?.args['spec-type']).toBe('draft-mtp')
})

// A positive `parallel` turns off llama.cpp's kv_unified and divides `ctx-size` across slots, so a route stating one without the ctx-size silently serves a fraction of the engine floor. `capacityFor` caps an auto role anyway; consumers copy this file, so the trap is pinned here.
test('no llama route splits an inherited ctx-size by stating parallel without its own ctx-size', () => {
  const { config } = loadExample()
  const llamaRoutes = config.routes.filter((r) => r.engine === 'llama')
  expect(llamaRoutes.length).toBeGreaterThan(0)
  // Compared as a model list so a failure names every shrunk role.
  const split = llamaRoutes.filter(
    (r) =>
      typeof r.args.parallel === 'number' &&
      r.args.parallel > 0 &&
      r.args['ctx-size'] === undefined,
  )
  expect(split.map((r) => r.model)).toEqual([])
})

// The remote STT engine spans an engine, an upstream and a route with no spec directory: a lost `kind` makes an engine of no kind, a lost route "model" sends the engine id upstream as a model, a lost secret leaves it unauthenticated.
test('the spec-less remote STT engine keeps its kind, route model and secret header', () => {
  const { config } = loadExample()
  const elevenlabs = config.engines.find((e) => e.id === 'elevenlabs')
  expect(elevenlabs?.kind).toBe('stt')
  const elevenlabsRoute = config.routes.find((r) => r.engine === 'elevenlabs')
  expect(elevenlabsRoute?.model).toBe('scribe_v1')
  const elevenlabsUpstream = config.upstreams.find((u) => u.id === 'elevenlabs')
  expect(elevenlabsUpstream?.egress).toBe('remote')
  expect(elevenlabsUpstream?.secret?.header).toBe('xi-api-key')
})

// One provider, two wires, two upstreams (OpenAI-shaped on, Anthropic gateway off); the engine keeps a named alias plus a catalog wildcard on the OpenAI-shaped one.
test("openrouter's openai wire is on and its anthropic wire is off, each with its own upstream", () => {
  const { config } = loadExample()
  const orOpenai = config.upstreams.find((u) => u.id === 'openrouter')
  const orAnthropic = config.upstreams.find((u) => u.id === 'openrouter-anthropic')
  expect(orOpenai?.disabled).toBeUndefined()
  expect(orOpenai?.wire).toBe('openai')
  expect(orOpenai?.base_url).toBe('https://openrouter.ai/api/v1')
  expect(orOpenai?.inventory_max_age_seconds).toBe(86_400)
  expect(orOpenai?.inventory_refresh_seconds).toBe(3600)
  expect(orAnthropic?.disabled).toBe(true)
  expect(orAnthropic?.wire).toBe('anthropic')
  expect(orAnthropic?.base_url).toBe('https://openrouter.ai/api')
  const orEngine = config.engines.find((e) => e.id === 'openrouter')
  expect(orEngine?.kind).toBe('openai-http')
  expect(orEngine?.disabled).toBeUndefined()
  const orDirectRoute = config.routes.find(
    (r) => r.engine === 'openrouter' && r.model === 'north-mini-code:free',
  )
  // The address segment is slash-free; the real OpenRouter id is sent as wire_model.
  expect(orDirectRoute?.model).toBe('north-mini-code:free')
  expect(orDirectRoute?.wire_model).toBe('cohere/north-mini-code:free')
  expect(orDirectRoute?.disabled).toBeUndefined()
  const orWildcard = config.routes.find((r) => r.engine === 'openrouter' && r.model === '*')
  expect(orWildcard?.upstream).toBe('openrouter')
  expect(orWildcard?.wire_model).toBeUndefined()
  // "claude" is disabled (EXPECTED_DISABLED_IDS), so every route on it is disabled regardless of its upstream's flag.
  const orClaudeRoute = config.routes.find(
    (r) => r.engine === 'claude' && r.upstream === 'openrouter-anthropic',
  )
  expect(orClaudeRoute?.disabled).toBe(true)
})

/**
 * The pairing the example deliberately does NOT declare: "claude" speaks anthropic wire and
 * forwards it unchanged, so pointed at "openrouter" no request could survive.
 * Caught at registry construction (engines.ts's checkAgenticWire), not at parse, since the
 * agent's wire comes from its spec. Asked of an ENABLED engine: a disabled one is not held to
 * checks no request can reach.
 */
test('claude routed at an openai-wire upstream is refused at registry construction', () => {
  const { config } = loadExample(
    `
[[route]]
engine   = "claude"
upstream = "openrouter"
model    = "openrouter-mismatch"
`,
    (raw) => raw.replace('id = "claude"\ndisable = true', 'id = "claude"\ndisable = false'),
  )

  const build = () => new EngineRegistry(config, { enginesRoot: ENGINES_ROOT, bunx: BUNX })
  expect(build).toThrow(FatalError)
  expect(build).toThrow(WIRE_MISMATCH_RE)
})
