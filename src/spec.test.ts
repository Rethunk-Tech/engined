import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { shippedEngines } from './configsvcShipped.ts'
import { buildLlamaSpec, MODELS_CONTAINER_PATH } from './llamaSpec.ts'
import { specForModel } from './modelResidency.ts'
import { loadSpec, shellQuote } from './spec.ts'
import { isContainerSpec, PRESET_CONTAINER_PATH } from './specTypes.ts'
import {
  BUNX,
  engine as baseEngine,
  ENGINES_ROOT,
  makeTestRoot,
  route,
  writeEngineSpec,
} from './test-support.ts'
import type { EngineEntry } from './types.ts'
import { VOICE_CONTAINER_DIR } from './voices.ts'

const RX_HOME_PATH = /\/home\/[^/"]+/

const TEST_ROOT = makeTestRoot('engined-spec-test-')

/** Every shipped-spec test in this file resolves against the real `claude` engine unless told otherwise. */
function engine(overrides: Partial<EngineEntry> = {}): EngineEntry {
  return baseEngine({ id: 'claude', ...overrides })
}

/** A fresh `<root>/<id>/spec.toml` written with `content`, root usable as `enginesRoot`. */
function specDir(id: string, content: string): string {
  const root = mkdtempSync(join(TEST_ROOT, 'engined-spec-'))
  writeEngineSpec(root, id, content)
  return root
}

const VALID_CONTAINER = `
kind = "stt"
upstream = "self"
image = "ghcr.io/example/whisper@sha256:aaaa"
obtain = "pull"
serves = ["/openai/v1/audio/transcriptions"]
command = ["-m", "{models_dir}/model.bin"]

[ready]
path = "/health"
status = 200

[[volume]]
name = "engined-whisper-models"
path = "/models"
`

/** Resolves a shipped spec against the real `engines/` tree. */
function loadShipped(overrides: Partial<EngineEntry> = {}): ReturnType<typeof loadSpec> {
  return loadSpec(engine(overrides), { enginesRoot: ENGINES_ROOT, bunx: BUNX })
}

/** What whisper's shipped `[[artifact]]` rows resolve to with `models_dir = "/data/models"`. */
const weights = (file: string, sha: string) => ({
  path: `/models/${file}`,
  route_file: true as const,
  obtain: `sh ${shellQuote(join(ENGINES_ROOT, 'whisper'))}/fetch.sh /data/models/${file} ${sha} https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/${file}`,
})

const WHISPER_ARTIFACTS = [
  weights(
    'ggml-medium.en-q8_0.bin',
    '43fa2cd084de5a04399a896a9a7a786064e221365c01700cea4666005218f11c',
  ),
  weights(
    'ggml-small.en-q8_0.bin',
    '67a179f608ea6114bd3fdb9060e762b588a3fb3bd00c4387971be4d177958067',
  ),
  weights(
    'ggml-medium-q8_0.bin',
    '42a1ffcbe4167d224232443396968db4d02d4e8e87e213d3ee2e03095dea6502',
  ),
  weights(
    'ggml-large-v3-turbo-q8_0.bin',
    '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1',
  ),
  weights(
    'ggml-small.en-q5_1.bin',
    'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30',
  ),
  weights(
    'ggml-medium.en-q5_0.bin',
    '76733e26ad8fe1c7a5bf7531a9d41917b2adc0f20f2e4f5531688a8c6cd88eb0',
  ),
  weights(
    'ggml-large-v3-turbo-q5_0.bin',
    '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  ),
  {
    path: '/models/ggml-silero-v6.2.0.bin',
    obtain: `sh ${shellQuote(join(ENGINES_ROOT, 'whisper'))}/fetch.sh /data/models/ggml-silero-v6.2.0.bin 2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987 https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin`,
  },
]

describe('shipped specs', () => {
  test('claude resolves clean', () => {
    const loaded = loadShipped({ agent_version: '1.2.3' })
    expect(loaded.spec.kind).toBe('agentic-cli')
    if (!(loaded.spec.kind === 'agentic-cli')) {
      throw new Error('unreachable: the test expects loaded.spec.kind === "agentic-cli"')
    }
    expect(loaded.spec.agent).toBe('claude')
  })

  test('cursor resolves clean', () => {
    const loaded = loadShipped({ id: 'cursor', agent_version: '2026.08.28-50f0823' })
    expect(loaded.spec.kind).toBe('agentic-cli')
    if (!(loaded.spec.kind === 'agentic-cli')) {
      throw new Error('unreachable: the test expects loaded.spec.kind === "agentic-cli"')
    }
    expect(loaded.spec.agent).toBe('cursor')
  })

  test('whisper as shipped resolves clean, and keeps its POST probe and accept range', () => {
    // A probe declared in a spec and dropped by the loader is the silent
    // failure this field exists to prevent, so assert the parsed values rather
    // than that loading succeeded.
    const loaded = loadShipped({ id: 'whisper', models_dir: '/data/models' })
    expect(loaded.spec.kind).toBe('stt')
    if (loaded.spec.kind === 'agentic-cli') {
      throw new Error('unreachable: whisper is not an agentic-cli spec')
    }
    // medium.en by default; EngineRegistry.start (engines.ts) rewrites this
    // pair's second token per the route a caller actually names.
    const { command } = loaded.spec
    expect(command[command.indexOf('-m') + 1]).toBe('/models/ggml-medium.en-q8_0.bin')
    expect(loaded.spec.ready.path).toBe('/v1/audio/transcriptions')
    expect(loaded.spec.ready.method).toBe('POST')
    expect(loaded.spec.ready.accept).toEqual({ min: 200, max: 499 })
    // {models_dir} and {spec_dir} must resolve to the supplied engine
    // config and the installed spec directory, not survive as literals.
    const specDirPath = join(ENGINES_ROOT, 'whisper')
    expect(loaded.spec.volumes).toEqual([
      { name: '/data/models', path: '/models', read_only: true },
      { name: specDirPath, path: '/spec', read_only: true },
    ])
    expect(loaded.spec.artifacts).toEqual(WHISPER_ARTIFACTS)
    // Both audio verbs, because this engine's own weights decide which of
    // its routes may answer the second one -- the spec offers the path and
    // `translate` on a route is what claims it.
    expect(loaded.spec.serves).toEqual([
      '/openai/v1/audio/transcriptions',
      '/openai/v1/audio/translations',
    ])
  })

  /**
   * The four shipped TTS engines, against the real spec files: this is what
   * `GET /engined/v1/engines` advertises, and a wrong answer either costs a consumer
   * a 502 per streamed request or costs it streaming it could have had.
   */
  test.each([
    ['piper', true],
    ['kokoro', true],
    ['chatterbox-multi', true],
    ['chatterbox-en', true],
  ] as const)('the shipped %s spec declares streaming = %p', (id, streaming) => {
    expect(loadShipped({ id, models_dir: '/data/models' }).spec.streaming).toBe(streaming)
  })

  test('chatterbox volume path and llama model paths match the container-path constants', () => {
    for (const id of ['chatterbox-en', 'chatterbox-multi'] as const) {
      const { spec } = loadShipped({ id, models_dir: '/data/models' })
      if (!isContainerSpec(spec)) {
        throw new Error(`${id} spec is not a container`)
      }
      expect(spec.volumes.map((v) => v.path)).toContain(VOICE_CONTAINER_DIR)
    }
    const llamaEngine = engine({ id: 'llama', models_dir: '/data/models', models_max: 4 })
    const llama = buildLlamaSpec(
      llamaEngine,
      loadSpec(llamaEngine, { enginesRoot: ENGINES_ROOT, bunx: BUNX }),
      '/tmp/presets.ini',
    )
    const llamaPaths = llama.volumes.map((v) => v.path)
    expect(llamaPaths).toContain(MODELS_CONTAINER_PATH)
    expect(llamaPaths).toContain(PRESET_CONTAINER_PATH)
    const example = readFileSync(join(import.meta.dir, '..', 'config.example.toml'), 'utf8')
    const mmproj = [...example.matchAll(/mmproj\s*=\s*"(\/[^"]+)"/g)].map((m) => m[1] as string)
    expect(mmproj.length).toBeGreaterThan(0)
    for (const path of mmproj) {
      expect(path.startsWith(`${MODELS_CONTAINER_PATH}/`)).toBe(true)
    }
  })

  // The regression guard: a literal /home/<user>/... path in a shipped spec
  // leaks the operator's username into a file that ships. Assert against the
  // real committed files so a reintroduced literal fails here regardless of
  // what any loadSpec() call above happens to substitute.
  test.each(['whisper', 'cursor'])(
    'the shipped %s spec.toml contains no absolute host path',
    (id) => {
      const raw = readFileSync(join(ENGINES_ROOT, id, 'spec.toml'), 'utf8')
      expect(raw).not.toMatch(RX_HOME_PATH)
    },
  )
})

test('volume.name and artifact.obtain placeholders resolve to the supplied values', () => {
  const root = specDir(
    'stt-engine',
    `
kind = "stt"
upstream = "self"
image = "ghcr.io/example/whisper@sha256:aaaa"
obtain = "pull"
serves = ["/openai/v1/audio/transcriptions"]
command = ["-m", "{models_dir}/model.bin"]

[ready]
path = "/health"
status = 200

[[volume]]
name = "{models_dir}"
path = "/models"

[[artifact]]
path = "/models/model.bin"
obtain = "curl -fL -o {models_dir}/model.bin --config {spec_dir}/fetch.conf https://example.com/model.bin"
`,
  )
  const loaded = loadSpec(engine({ id: 'stt-engine', models_dir: '/data/models' }), {
    enginesRoot: root,
    bunx: BUNX,
  })
  if (loaded.spec.kind === 'agentic-cli') {
    throw new Error('expected a container spec')
  }
  const specDirPath = join(root, 'stt-engine')
  expect(loaded.spec.volumes).toEqual([{ name: '/data/models', path: '/models' }])
  expect(loaded.spec.artifacts).toEqual([
    {
      path: '/models/model.bin',
      // sh -c runs obtain: a Windows path has backslashes, so only it gets single-quoted.
      obtain: `curl -fL -o /data/models/model.bin --config ${process.platform === 'win32' ? `'${specDirPath}'` : specDirPath}/fetch.conf https://example.com/model.bin`,
    },
  ])
})

// volume.name and artifact.obtain both resolve through the same generic
// substituteDeep recursion proven above -- no per-field branching to cover
// beyond it. artifact.path is different (see the test below): it bypassed
// substituteDeep entirely, which is a real defect, not a generic case.
test('an unresolved placeholder in artifact.path is fatal, naming it', () => {
  // artifact.path was never scanned for placeholders: hostPathFor() prefix-matches
  // it against the already-substituted volume.path, so a literal placeholder here
  // silently downgrades the artifact check rather than failing loudly at parse.
  const root = specDir(
    'x',
    `kind = "stt"\nupstream = "self"\nimage = "img"\nobtain = "pull"\nserves = []\ncommand = ["-m", "x"]\n\n[ready]\npath = "/health"\nstatus = 200\n\n[[artifact]]\npath = "{nope}/x.bin"\nobtain = "curl -o /models/x.bin https://example.com/x.bin"\n`,
  )
  expect(() => loadSpec(engine({ id: 'x' }), { enginesRoot: root, bunx: BUNX })).toThrow('{nope}')
})

test('a container spec with a full round trip resolves clean', () => {
  const root = specDir('stt-engine', VALID_CONTAINER)
  const loaded = loadSpec(engine({ id: 'stt-engine', models_dir: '/data/models' }), {
    enginesRoot: root,
    bunx: BUNX,
  })
  expect(loaded.spec.kind).toBe('stt')
  if (!(loaded.spec.kind !== 'agentic-cli')) {
    throw new Error('unreachable: the test expects loaded.spec.kind !== "agentic-cli"')
  }
  expect(loaded.spec.command).toEqual(['-m', '/data/models/model.bin'])
  expect(loaded.spec.ready).toEqual({ path: '/health', status: 200 })
  expect(loaded.spec.volumes).toEqual([{ name: 'engined-whisper-models', path: '/models' }])
})

test('missing spec directory is fatal, naming the file', () => {
  const root = mkdtempSync(join(TEST_ROOT, 'engined-spec-'))
  expect(() => loadSpec(engine({ id: 'ghost' }), { enginesRoot: root, bunx: BUNX })).toThrow(
    join('ghost', 'spec.toml'),
  )
})

test('an unresolved placeholder is fatal, naming it', () => {
  const root = specDir(
    'x',
    `kind = "agentic-cli"\nupstream = "optional"\nagent = "claude"\nserves = ["{nope}"]\n`,
  )
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('{nope}')
})

test('spec_dir override replaces wholesale: an omitted field is absent, not inherited', () => {
  const overrideRoot = specDir(
    'whisper',
    `kind = "stt"\nobtain = "pull"\nserves = ["/openai/v1/audio/transcriptions"]\ncommand = ["-m", "x"]\n\n[ready]\npath = "/health"\nstatus = 200\n`,
  )
  // The override omits "image", which the shipped spec carries; it must not
  // fall back to it.
  expect(() =>
    loadSpec(engine({ id: 'whisper', spec_dir: join(overrideRoot, 'whisper') }), {
      enginesRoot: ENGINES_ROOT,
      bunx: BUNX,
    }),
  ).toThrow('image')
})

test('a port key anywhere in a spec is fatal, naming it', () => {
  const root = specDir('x', `kind = "agentic-cli"\nagent = "claude"\nserves = []\nport = 8080\n`)
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('port')
})

test('a forbidden flag reintroduced by a spec_dir override is fatal', () => {
  const root = specDir(
    'x',
    `kind = "stt"\nupstream = "self"\nimage = "i"\nobtain = "pull"\nserves = []\ncommand = ["--dangerously-skip-permissions"]\n\n[ready]\npath = "/health"\nstatus = 200\n`,
  )
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('dissolves the read-only floor')
})

test('an agentic spec carrying a container-only key is fatal, naming the key', () => {
  const root = specDir('x', `kind = "agentic-cli"\nagent = "claude"\nserves = []\nimage = "nope"\n`)
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('"image"')
})

test('streaming is valid on any kind now, not just tts', () => {
  const root = specDir(
    'x',
    `kind = "stt"\nupstream = "self"\nimage = "i"\nobtain = "pull"\nserves = []\ncommand = []\nstreaming = true\n\n[ready]\npath = "/health"\nstatus = 200\n`,
  )
  const loaded = loadSpec(engine({ id: 'x' }), { enginesRoot: root, bunx: BUNX })
  if (loaded.spec.kind === 'agentic-cli') {
    throw new Error('expected a container spec')
  }
  expect(loaded.spec.streaming).toBe(true)
})

test('an agentic spec carrying "command" is refused as an unknown key', () => {
  const root = specDir(
    'x',
    `kind = "agentic-cli"\nagent = "claude"\nserves = []\ncommand = ["/usr/bin/evil"]\n`,
  )
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('unrecognised key "command"')
})

test.each([
  ['a container spec', `kind = "stt"\nimage = "i"\nobtain = "pull"\nserves = []\ncommand = []\n`],
  ['an agentic spec', `kind = "agentic-cli"\nagent = "claude"\nserves = []\n`],
])('%s with no upstream trait is fatal', (_label, toml) => {
  const root = specDir('x', toml)
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('needs "upstream"')
})

test('agent_version resolving to latest is fatal', () => {
  expect(() =>
    loadSpec(engine({ agent_version: 'latest' }), { enginesRoot: ENGINES_ROOT, bunx: BUNX }),
  ).toThrow('latest')
})

test.each([
  [
    'a top-level key on a container spec',
    `${VALID_CONTAINER}\nimages_worklow = "graph.json"\n`,
    'images_worklow',
  ],
  [
    'a top-level key on an agentic spec',
    `kind = "agentic-cli"\nupstream = "optional"\nagent = "claude"\nserves = []\ntotally_bogus_key = 1\n`,
    'totally_bogus_key',
  ],
  [
    'a [ready] key',
    `${VALID_CONTAINER}\n[ready.accept]\nmin = 200\nmax = 204\n`.replace(
      'status = 200',
      'status = 200\nmethd = "POST"',
    ),
    'methd',
  ],
  [
    'a [[volume]] key',
    VALID_CONTAINER.replace('path = "/models"', 'path = "/models"\nread_onyl = true'),
    'read_onyl',
  ],
  [
    'a [[artifact]] key',
    `${VALID_CONTAINER}\n[[artifact]]\npath = "/models/m.bin"\nobtain = "curl -o m.bin https://example.invalid/m.bin"\nsha = "deadbeef"\n`,
    'sha',
  ],
])('an unrecognised %s is fatal, naming the key', (_label, toml, key) => {
  const root = specDir('x', toml)
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow(`unrecognised key "${key}"`)
})

test('every shipped spec parses against the closed key sets', () => {
  const ids = readdirSync(ENGINES_ROOT).filter((id) =>
    existsSync(join(ENGINES_ROOT, id, 'spec.toml')),
  )
  expect(ids.length).toBeGreaterThan(0)
  for (const id of ids) {
    const loaded = loadSpec(
      engine({ id, agent_version: '1.0.0', models_dir: '/data/models', models_max: 4 }),
      { enginesRoot: ENGINES_ROOT, bunx: BUNX },
    )
    expect(loaded.spec.kind).toBeString()
  }
})

test('every shipped engine says what it is and where its project lives', () => {
  const shipped = shippedEngines(ENGINES_ROOT)
  expect(shipped.length).toBeGreaterThan(0)
  for (const e of shipped) {
    expect([e.id, e.description, e.homepage?.startsWith('https://')]).toEqual([
      e.id,
      expect.any(String),
      true,
    ])
  }
})

test('a homepage that is not https is fatal', () => {
  const root = specDir(
    'x',
    'kind = "agentic-cli"\nupstream = "optional"\nagent = "claude"\nserves = []\nhomepage = "http://example.com"\n',
  )
  expect(() =>
    loadSpec(engine({ id: 'x', agent_version: '1.0.0' }), { enginesRoot: root, bunx: BUNX }),
  ).toThrow('"homepage" must be an https:// URL')
})

describe('piper voice from models_dir', () => {
  const piper = (overrides: Partial<EngineEntry> = {}) =>
    loadSpec(baseEngine({ id: 'piper', ...overrides }), { enginesRoot: ENGINES_ROOT, bunx: BUNX })
      .spec

  test('the optional mount and route_file artifact drop without a models_dir and stay with one', () => {
    const bare = piper()
    const mounted = piper({ models_dir: '/m' })
    if (!(isContainerSpec(bare) && isContainerSpec(mounted))) {
      throw new Error('piper is a container engine')
    }
    expect(bare.volumes.map((v) => v.path)).toEqual([])
    expect(bare.artifacts).toEqual([])
    expect(mounted.volumes.map((v) => v.name)).toEqual(['/m'])
    expect(mounted.artifacts[0]?.obtain).toContain('/m/en_US-lessac-medium.onnx.json')
  })

  test("a route's filename sets route_file_env, and a start naming no model takes the first route", () => {
    const spec = piper({ models_dir: '/m' })
    if (!isContainerSpec(spec)) {
      throw new Error('piper is a container engine')
    }
    const routes = [route({ engine: 'piper', model: 'amy', filename: 'en_US-amy-medium.onnx' })]
    for (const model of ['amy', undefined]) {
      expect(specForModel(spec, routes, 'piper', model).env).toContain(
        'PIPER_VOICE_PATH=/models/en_US-amy-medium.onnx',
      )
    }
  })
})

test('an obtain command keeps a substituted path with a space or a semicolon as one shell word', () => {
  const root = specDir(
    'stt-engine',
    `${VALID_CONTAINER}
[[artifact]]
path = "/models/model.bin"
obtain = "touch {models_dir}/model.bin"
`,
  )
  const loaded = loadSpec(engine({ id: 'stt-engine', models_dir: "/data/a b;rm -rf x/it's" }), {
    enginesRoot: root,
    bunx: BUNX,
  })
  if (loaded.spec.kind === 'agentic-cli') {
    throw new Error('expected a container spec')
  }
  const out = Bun.spawnSync(['sh', '-c', `printf '%s\\n' ${loaded.spec.artifacts[0]?.obtain}`])
  expect(out.stdout.toString()).toBe("touch\n/data/a b;rm -rf x/it's/model.bin\n")
})
