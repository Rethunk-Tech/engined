import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../config.ts'
import { starterConfigText } from '../../firstRun.ts'
import { localFileForbiddenReason } from '../../routeAddress.ts'
import { applyOps } from '../../tomlEdit.ts'
import {
  addressBook,
  blockedChainHops,
  chainExpansion,
  closingCycle,
  expansionText,
  hopChoices,
  hopState,
} from './addresses.ts'
import { argIssue, argValueFromText, suggestArgKeys } from './argsRules.ts'
import { removalOps } from './guard.ts'
import {
  defaultUpstream,
  parseDoc,
  parseSpec,
  routeAddress,
  routesOf,
  upstreamChoices,
} from './model.ts'
import { resolveRoute } from './resolved.ts'
import { ctxWarning, keepResidentHolder, routePlan } from './routeRules.ts'
import { needsEnableDefault, revertTarget, verdict, waitForApply } from './saveflow.ts'
import { entryToToml, snippetEntries } from './snippet.ts'
import {
  blockers,
  engineOps,
  localFirst,
  modelIdFromFile,
  proposedByDefault,
  starterOps,
  untouchedFirstRun,
} from './starter.ts'
import { comfyChoices, modelSuggestions, trainedContext } from './suggest.ts'

const TEXT = `# keep me
[[engine]]
id = "llama"
models_dir = "/m"
[engine.args]
ctx-size = 8192

[[upstream]]
id = "local"
[[upstream]]
id = "claude-api"
wire = "anthropic"
[[upstream]]
id = "or"

[[route]]
engine = "llama"
model = "a"
role = "chat"
keep_resident = true
[[route]]
engine = "llama"
model = "a"
upstream = "or"
role = "chat"
`

test('routes, addresses and upstream choices follow the parser rules', () => {
  const doc = parseDoc(TEXT)
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  expect(routesOf(doc, 'llama').map((r) => r.index)).toEqual([0, 1])
  // two routes share (llama, a): the address needs its upstream segment
  expect(routeAddress(doc, doc.route[1] ?? {})).toBe('@/llama/or/a')
  expect(upstreamChoices('self', undefined, doc.upstream)).toEqual(
    ['local', 'claude-api'.slice(0, 0) || 'or'].filter(Boolean),
  )
  expect(upstreamChoices('optional', 'claude', doc.upstream)).toEqual(['claude-api'])
  expect(upstreamChoices('optional', 'opencode', doc.upstream)).toEqual(['local', 'or'])
  expect(defaultUpstream('self', []).value).toBe('local')
  expect(defaultUpstream('required', [{ upstream: 'or' }]).value).toBe('or')
  expect(defaultUpstream('required', []).value).toBeNull()
  expect(parseDoc('a = = 1')).toBeUndefined()
  expect(
    parseSpec('kind = "agentic-cli"\nupstream = "optional"\nagent = "claude"\n[[artifact]]\nx=1'),
  ).toEqual({
    kind: 'agentic-cli',
    upstream: 'optional',
    agent: 'claude',
    artifacts: true,
    args: {},
  })
})

test('the field plan hides what the kind, role, locality and wildcard forbid; keep_resident names its holder', () => {
  const doc = parseDoc(TEXT)
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const [engine] = doc.engine
  const [first, second] = doc.route
  if (engine === undefined || first === undefined || second === undefined) {
    throw new Error('fixture')
  }
  const local = routePlan({ kind: 'openai-http', engine, route: first, upstream: 'local' })
  expect(local.filename.disposition).toBe('required')
  expect(local.vision.disposition).toBe('forbidden')
  expect(local.vision_bridge.disposition).toBe('allowed')
  const proxied = routePlan({ kind: 'openai-http', engine, route: second, upstream: 'or' })
  expect(proxied.filename.disposition).toBe('forbidden')
  const wildcard = routePlan({
    kind: 'openai-http',
    engine,
    route: { engine: 'llama', model: '*' },
    upstream: 'or',
  })
  expect(wildcard.keep_resident.disposition).toBe('forbidden')
  expect(wildcard.args.disposition).toBe('forbidden')
  expect(keepResidentHolder(doc.route, { ...second, upstream: 'local' })).toBe(first)
  expect(ctxWarning(32_768, 8192)).toContain('trained context 8192')
  expect(ctxWarning(4096, 8192)).toBeUndefined()
})

test('args are checked as typed: shape, INI limits and the agentic floor flags', () => {
  const route = { site: 'route', kind: 'openai-http' } as const
  expect(argIssue('ctx-size', 4096, route)).toBeUndefined()
  expect(argIssue('model', 'x', route)).toContain('"model"')
  expect(argIssue('a=b', 1, route)).toContain('INI')
  expect(argIssue('dangerously-skip-permissions', true, route)).toContain('read-only floor')
  expect(argIssue('output-format', 'json', route)).toContain('prepends')
  expect(argIssue('force', true, { site: 'engine', kind: 'openai-http' })).toBeUndefined()
  expect(argIssue('force', true, { site: 'engine', kind: 'agentic-cli' })).toContain('floor')
  expect(argValueFromText('true')).toBe(true)
  expect(argValueFromText('0.5')).toBe(0.5)
  expect(argValueFromText('q8_0')).toBe('q8_0')
  expect(
    suggestArgKeys({ args: { alpha: 1 } }, { route: [{ args: { jinja: true, alpha: 1 } }] }, [
      'jinja',
    ]),
  ).toEqual(['alpha'])
})

test('a resolved route layers capabilities and args, route over engine over spec', () => {
  const doc = parseDoc(
    '[[engine]]\nid = "e"\n[engine.args]\na = 1\nb = 1\n[[model]]\nid = "m"\ncontext_in = 100\ninput = ["text"]\n[[route]]\nengine = "e"\nmodel = "m"\nrole = "vision"\ninput = ["text", "image", "pdf"]\n[route.args]\nb = 2\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const info = parseSpec('upstream = "self"\n[args]\na = 0\nc = 0\n')
  const done = resolveRoute(doc, doc.route[0] ?? {}, doc.engine[0] ?? {}, info)
  expect(done.upstream).toMatchObject({ value: 'local', declared: false })
  expect(done.capabilities).toEqual({
    input: ['text', 'image', 'pdf'],
    output: ['text'],
    context_in: 100,
  })
  expect(done.args.map((r) => [r.key, r.value, r.source])).toEqual([
    ['a', 1, 'engine'],
    ['c', 0, 'spec'],
    ['b', 2, 'route'],
  ])
  const agent = resolveRoute(
    doc,
    {},
    { id: 'x' },
    parseSpec('agent = "claude"\nupstream = "optional"'),
  )
  expect(agent.floor).toContain('--output-format')
})

test('removal ops clear every reference: routes go, loose fields are unset, chains lose hops', () => {
  const doc = parseDoc(
    '[[engine]]\nid = "e"\ndefault_model = "m"\n[[route]]\nengine = "e"\nmodel = "m"\n[[route]]\nengine = "f"\nmodel = "m"\nvision_bridge = "@/e/m"\n[[route]]\nengine = "e"\nmodel = "n"\n[[chain]]\nid = "c"\nhops = ["@/e/m", "@/f/m"]\n[[chain]]\nid = "d"\nhops = ["@/e/m"]\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const ops = removalOps(doc, [
    'route[0].engine',
    'route[2].engine',
    'route[1].vision_bridge',
    'chain[0].hops[0]',
    'chain[1].hops[0]',
  ])
  expect(ops).toEqual([
    { op: 'setKey', path: ['route', 1, 'vision_bridge'], value: undefined },
    { op: 'setKey', path: ['chain', 0, 'hops'], value: ['@/f/m'] },
    { op: 'removeEntry', table: 'route', index: 2 },
    { op: 'removeEntry', table: 'route', index: 0 },
    { op: 'removeEntry', table: 'chain', index: 1 },
  ])
})

test('suggestions merge model rows, discovery and inventory; GGUF context and comfy files resolve', () => {
  const doc = parseDoc('[[model]]\nid = "m1"\n')
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const found = {
    providers: { claude: { models: [{ segment: 'sonnet-5', wire: 'x', capabilities: {} }] } },
    inventories: { or: { ids: ['a/b', 'plain'] } },
  }
  expect(modelSuggestions(doc, 'claude', 'or', found)).toEqual(['m1', 'plain', 'sonnet-5'])
  const files = [
    { path: 'q/x.gguf', bytes: 1, gguf: { context_length: 8192, has_chat_template: true } },
    { path: 'vae/ae.safetensors', bytes: 2 },
    { path: 'unet/u.safetensors', bytes: 3 },
  ]
  expect(trainedContext(files, 'x.gguf')).toBe(8192)
  expect(comfyChoices(files, 'vae')).toEqual(['ae.safetensors'])
  expect(comfyChoices(files, 'unet')).toEqual(['u.safetensors'])
})

test('a wildcard route offers its cached catalog as hops, which resolve through it', () => {
  const doc = parseDoc(
    '[[engine]]\nid = "e"\n[[upstream]]\nid = "or"\n[[route]]\nengine = "e"\nupstream = "or"\nmodel = "*"\n[[route]]\nengine = "e"\nupstream = "or"\nmodel = "m"\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const up = (r: { upstream?: unknown }) => String(r.upstream)
  expect(hopChoices(doc, up, { or: { ids: ['m', 'org/x:free', '*'] } })).toEqual([
    '@/e/m',
    '@/e/or/org%2Fx:free',
  ])
  expect(hopState(doc, '@/e/or/org%2Fx:free', up)).toBe('ok')
  expect(hopState(doc, '@/e/elsewhere/x', up)).toBe('unresolved')
})

test('a chain hop lists the leaf addresses it inserts, walking nested hops', () => {
  const doc = parseDoc(
    '[[engine]]\nid = "e"\n[[route]]\nengine = "e"\nmodel = "m"\n[[route]]\nengine = "e"\nmodel = "n"\ndisable = true\n[[chain]]\nid = "inner"\nhops = ["@/e/m", "@/e/n"]\n[[chain]]\nid = "mid"\nhops = ["@/inner", "@/e/m"]\n[[chain]]\nid = "off"\ndisable = true\nhops = ["@/e/m"]\n[[chain]]\nid = "outer"\nhops = ["@/mid", "@/off"]\n[[chain]]\nid = "loop"\nhops = ["@/e/m", "@/loop"]\n[[chain]]\nid = "a"\nhops = ["@/b"]\n[[chain]]\nid = "b"\nhops = ["@/a"]\n[[chain]]\nid = "empty"\nhops = ["@/e/n"]\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const up = () => 'local'
  const inner = chainExpansion(doc, '@/inner', up)
  expect(inner).toEqual({ kind: 'leaves', addresses: ['@/e/m'] })
  // The Add wizard has no chain id yet; the same hop still shows the leaves it inserts.
  expect(inner === undefined ? undefined : expansionText(inner)).toBe('inserts @/e/m')
  expect(chainExpansion(doc, '@/mid', up)).toEqual({
    kind: 'leaves',
    addresses: ['@/e/m', '@/e/m'],
  })
  expect(chainExpansion(doc, '@/outer', up)).toEqual({
    kind: 'leaves',
    addresses: ['@/e/m', '@/e/m'],
  })
  expect(chainExpansion(doc, '@/off', up)).toBeUndefined()
  expect(chainExpansion(doc, '@/missing', up)).toBeUndefined()
  expect(chainExpansion(doc, '@/e/m', up)).toBeUndefined()
  expect(chainExpansion(doc, '@/empty', up)).toEqual({ kind: 'leaves', addresses: [] })
  expect(chainExpansion(doc, '@/loop', up)).toEqual({
    kind: 'cycle',
    text: 'chain "loop" includes itself (loop -> loop)',
  })
  expect(chainExpansion(doc, '@/a', up)).toEqual({
    kind: 'cycle',
    text: 'chain "a" includes itself (a -> b -> a)',
  })
})

test('a chain hop that would close a cycle back to the one being edited is named, not hidden', () => {
  const doc = parseDoc(
    '[[chain]]\nid = "a"\nhops = ["@/b"]\n[[chain]]\nid = "b"\nhops = ["@/c"]\n[[chain]]\nid = "c"\nhops = ["@/a"]\n[[chain]]\nid = "off"\ndisable = true\nhops = ["@/a"]\n[[chain]]\nid = "side"\nhops = ["@/loop"]\n[[chain]]\nid = "loop"\nhops = ["@/side", "@/missing"]\n[[chain]]\nid = "leaf"\nhops = ["@/e/m"]\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const up = () => 'local'
  // b reaches a through c. off is disabled, so parse never walks it. side loops with loop
  // and never returns to a. leaf is a route hop.
  expect(closingCycle(doc, 'a', 'b')).toBe('a -> b -> c -> a')
  expect(closingCycle(doc, 'a', 'c')).toBe('a -> c -> a')
  expect(closingCycle(doc, 'a', 'off')).toBeUndefined()
  expect(closingCycle(doc, 'a', 'side')).toBeUndefined()
  expect(closingCycle(doc, 'a', 'leaf')).toBeUndefined()
  expect(closingCycle(doc, 'a', 'gone')).toBeUndefined()
  expect(blockedChainHops(doc, 'a').get('@/b')).toBe('a -> b -> c -> a')
  expect(hopChoices(doc, up, {}, 'a')).toContain('@/b')
  expect(hopChoices(doc, up, {}, 'a')).not.toContain('@/a')
})

test('hops resolve or are flagged dropped; the address book lists routes and chains; snippets round-trip', () => {
  const doc = parseDoc(
    '[[engine]]\nid = "e"\n[[engine]]\nid = "off"\ndisable = true\n[[upstream]]\nid = "local"\n[[route]]\nengine = "e"\nmodel = "m"\n[[route]]\nengine = "off"\nmodel = "n"\n[[chain]]\nid = "c"\nhops = ["@/e/m"]\n[[chain]]\nid = "gone"\ndisable = true\nhops = ["@/e/m"]\n',
  )
  if (doc === undefined) {
    throw new Error('fixture must parse')
  }
  const up = () => 'local'
  expect(hopState(doc, '@/e/m', up)).toBe('ok')
  expect(hopState(doc, '@/c', up)).toBe('ok')
  expect(hopState(doc, '@/missing', up)).toBe('unresolved')
  expect(hopChoices(doc, up, {})).toEqual(['@/c', '@/e/m', '@/off/n'])
  expect(hopChoices(doc, up, {}, 'c')).toEqual(['@/e/m', '@/off/n'])
  expect(hopState(doc, '@/gone', up)).toBe('dropped')
  expect(hopState(doc, '@/off/n', up)).toBe('dropped')
  expect(hopState(doc, '@/e/local/m', up)).toBe('ok')
  expect(hopState(doc, '@/e/zzz', up)).toBe('unresolved')
  expect(addressBook(doc, up).map((r) => [r.address, r.kind, r.disabled])).toEqual([
    ['@/c', 'chain', false],
    ['@/e/m', 'route', false],
    ['@/gone', 'chain', true],
    ['@/off/n', 'route', true],
  ])
  const text = entryToToml('route', { engine: 'e', model: 'm', args: { 'ctx-size': 4096 } })
  expect(snippetEntries(text, 'route')).toEqual({
    entries: [{ engine: 'e', model: 'm', args: { 'ctx-size': 4096 } }],
  })
  expect(snippetEntries(text, 'engine')).toHaveProperty('error')
  expect(snippetEntries('x = = 1', 'route')).toHaveProperty('error')
})

test('safe apply waits for the saved hash, reports faults, and defaults configsvc.enable', async () => {
  const sha = 'a'.repeat(64)
  let calls = 0
  const seen = await waitForApply(
    async () => {
      calls += 1
      return calls < 3 ? { config_sha256: 'old' } : { config_sha256: sha }
    },
    sha,
    async () => undefined,
  )
  expect(calls).toBe(3)
  expect(verdict({ savedSha: sha, running: seen })).toEqual({ ok: true })
  const stuck = await waitForApply(
    async () => ({ config_sha256: 'old' }),
    sha,
    async () => undefined,
    1000,
  )
  expect(verdict({ savedSha: sha, running: stuck })).toEqual({
    ok: false,
    problem: 'engined is still running an older config',
  })
  expect(
    verdict({
      savedSha: sha,
      running: { config_error: 'bad', config_error_sha256: sha, config_sha256: 'old' },
    }),
  ).toEqual({
    ok: false,
    problem: 'engined reports config_error: bad',
  })
  // A first run's "cannot read config" predates the save: the wait goes on until the reload lands.
  calls = 0
  const firstRun = await waitForApply(
    async () => {
      calls += 1
      return calls < 3 ? { config_error: 'cannot read config' } : { config_sha256: sha }
    },
    sha,
    async () => undefined,
  )
  expect(verdict({ savedSha: sha, running: firstRun })).toEqual({ ok: true })
  expect(
    verdict({
      savedSha: sha,
      running: { config_sha256: sha },
      routeTest: { status: 502, error: 'down' },
    }).ok,
  ).toBe(false)
  expect(revertTarget([{ name: 'new' }, { name: 'old' }])).toBe('new')
  expect(needsEnableDefault(parseDoc('a = 1\n') as never)).toBe(true)
  expect(needsEnableDefault(parseDoc('[configsvc]\nenable = false\n') as never)).toBe(false)
})

test('the starter proposes only what the host can run and writes routes for chosen files', () => {
  const llama = {
    id: 'llama',
    kind: 'openai-http',
    upstream: 'self',
    artifacts: false,
    downloads: [],
    support_files: [],
    devices: ['/dev/dri'],
    models_dir: '~/m/llm',
    files: [],
  }
  const claude = {
    id: 'claude',
    kind: 'agentic-cli',
    upstream: 'optional',
    agent: 'claude',
    agent_version: '2.1.346',
    artifacts: false,
    downloads: [],
    support_files: [],
    devices: [],
    files: [],
  }
  expect(engineOps(claude)[0]).toMatchObject({ entry: { id: 'claude', agent_version: '2.1.346' } })
  const checks = [
    { id: 'docker', ok: false, detail: 'down', fix: 'start docker' },
    { id: '/dev/dri', ok: true, detail: 'present' },
    { id: 'agent claude', ok: true, detail: 'ok' },
  ]
  expect(blockers(llama, checks).map((c) => c.id)).toEqual(['docker'])
  const noPasta = [
    ...checks,
    { id: 'pasta', ok: false, detail: 'not on PATH', fix: 'install passt' },
  ]
  expect(blockers(claude, noPasta).map((c) => c.id)).toEqual(['pasta'])
  // A first-start config needs no docker, but the Starter still has to say llama cannot run without it.
  const unneededDocker = [
    { id: 'docker', ok: true, skipped: true, wouldFail: true, detail: 'down' },
  ]
  expect(blockers(llama, unneededDocker).map((c) => c.id)).toEqual(['docker'])
  expect(proposedByDefault(claude, blockers(claude, checks))).toBe(true)
  const { agent_version: _, ...undetected } = claude
  expect(proposedByDefault(undetected, blockers(undetected, checks))).toBe(false)
  expect(proposedByDefault(llama, blockers(llama, checks))).toBe(false)
  expect(modelIdFromFile('Qwen/Qwen3 8B Q4_K_M.gguf')).toBe('Qwen3-8B-Q4_K_M')
  const ops = starterOps([
    { engine: llama, files: [{ path: 'q/m.gguf', role: 'chat' }] },
    { engine: claude, files: [] },
  ])
  expect(ops.map((o) => (o.op === 'addEntry' ? `${o.table}` : o.op))).toEqual([
    'setKey',
    'upstream',
    'engine',
    'route',
    'engine',
    'route',
  ])
  expect(ops[2]).toMatchObject({ entry: { id: llama.id, models_max: 1 } })
  expect(ops[3]).toMatchObject({
    entry: { model: 'm', filename: 'q/m.gguf', role: 'chat', upstream: 'local' },
  })
  // An engine that only serves named weights is no use with none picked, and would not validate.
  expect(
    starterOps([{ engine: llama, files: [] }]).map((o) => o.op === 'addEntry' && o.table),
  ).toEqual([false, 'upstream'])
  // Dispatch refuses an agent CLI with no version, so one not found on this account is never written.
  expect(starterOps([{ engine: undetected, files: [] }])).toHaveLength(2)
  // Windows refuses agent CLIs without its sandbox, so ticking it writes the switch, and only beside an agent.
  const onWindows = applyOps('', starterOps([{ engine: claude, files: [] }], true))
  // A top-level key written below a table would belong to that table instead.
  expect((Bun.TOML.parse(onWindows) as Record<string, unknown>).windows_sandbox).toBe(
    'appcontainer',
  )
  expect(starterOps([{ engine: llama, files: [{ path: 'q/m.gguf' }] }], true)).not.toContainEqual(
    expect.objectContaining({ path: ['windows_sandbox'] }),
  )
})

test("the Starter's proposal loads, keeps the config UI on, and gives a voice one route", () => {
  const piper = {
    id: 'piper',
    kind: 'tts',
    upstream: 'self',
    artifacts: true,
    downloads: [],
    support_files: [],
    devices: [],
    files: [],
  }
  const dir = mkdtempSync(join(tmpdir(), 'engined-starter-'))
  try {
    writeFileSync(join(dir, 'v.onnx'), '')
    const file = join(dir, 'config.toml')
    writeFileSync(
      file,
      applyOps(
        '',
        starterOps([{ engine: { ...piper, models_dir: dir }, files: [{ path: 'v.onnx' }] }]),
      ),
    )
    const config = loadConfig(file, join(import.meta.dir, '../../../engines'))
    expect(config.configsvc.enable).toBe(true)
    expect(config.routes.map((r) => r.filename)).toEqual(['v.onnx'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the UI and the parser give one reason for a local file on an engine with no model store', () => {
  const route = { engine: 'e', model: 'm' }
  const plan = routePlan({ kind: 'openai-http', engine: { id: 'e' }, route, upstream: 'local' })
  const reason = localFileForbiddenReason('m', 'local', { id: 'e' })
  expect(reason).toBe('engine "e" has no local model store to host it')
  expect(plan.filename).toEqual({ disposition: 'forbidden', reason })
})

test('the Starter may replace the first-start config only while nobody has edited it', () => {
  const written = starterConfigText([
    { id: 'claude', version: '2.1.346' },
    { id: 'cursor', version: '2026.12.12-acf62d5' },
  ])
  expect(untouchedFirstRun(written)).toBe(true)
  expect(untouchedFirstRun(`${written}\n[[upstream]]\nid = "local"\negress = "none"\n`)).toBe(false)
  expect(untouchedFirstRun('[configsvc]\nenable = true\n')).toBe(false)
  expect(untouchedFirstRun(`${written}\n[[engine]]\nid = "whisper"\n`)).toBe(false)
  expect(
    localFirst([
      { id: 'claude', kind: 'agentic-cli' },
      { id: 'whisper', kind: 'stt' },
      { id: 'cursor', kind: 'agentic-cli' },
      { id: 'piper', kind: 'tts' },
    ]).map((e) => e.id),
  ).toEqual(['whisper', 'piper', 'claude', 'cursor'])
})
