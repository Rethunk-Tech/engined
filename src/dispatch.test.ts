import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { expandWildcardRoutes, resolveModel } from './dispatch.ts'
import { EngineRegistry } from './engines.ts'
import type { Exec as SecretExec } from './exec.ts'
import { Inventory } from './inventory.ts'
import { routeForHop } from './routeAddress.ts'
import {
  CONTENT_ENDPOINT_TRANSCRIPTIONS,
  CONTENT_ENDPOINT_TRANSLATIONS,
  routeServes,
} from './routeServes.ts'
import {
  BUNX,
  upstream as catalogUpstreamRow,
  config,
  ENGINES_ROOT,
  engine,
  makeTestRoot,
  route,
} from './test-support.ts'
import type { Config, EngineEntry, Role } from './types.ts'

const CHAT = '/openai/v1/chat/completions'
const SPEECH = '/openai/v1/audio/speech'
const TRANSCRIPTIONS = '/openai/v1/audio/transcriptions'
const EMBEDDINGS = '/openai/v1/embeddings'
const RERANK = '/openai/v1/rerank'

/**
 * A spec-less, model-bearing engine that serves chat. Stands in wherever a
 * test needs "some engine with a route on it" and does not care which kind
 * -- `openai-http` because, unlike `agentic-cli`, a spec-less engine of this
 * kind has a real built-in spec (an agentic-cli one has no built-in launch
 * to fall back to and refuses at registry construction).
 */
function remoteOpenaiHttp(id: string): EngineEntry {
  return engine({ id, kind: 'openai-http' })
}

function remoteTts(id: string): EngineEntry {
  return engine({ id, kind: 'tts' })
}

/** No engine in these fixtures is a container, so no docker exec is ever invoked. */
function registry(cfg: Config, enginesRoot = '/nonexistent'): EngineRegistry {
  return new EngineRegistry(cfg, { enginesRoot, bunx: BUNX })
}

describe('disabled engines', () => {
  // Config parse drops a disabled engine's routes and chain hops, so the
  // reachable route is a fully-qualified request naming it directly --
  // which resolves, and then must be refused as disabled rather than missing.
  test('a qualified request onto one is refused as disabled, not as nonexistent', () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('engineA'), { ...remoteOpenaiHttp('off'), disabled: true }],
      routes: [route({ engine: 'engineA', model: 'm' }), route({ engine: 'off', model: 'gone' })],
    })
    const result = resolveModel('@/off/gone', CHAT, { config: cfg, registry: registry(cfg) })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toContain('engine "off" is disabled')
  })

  test('its models are gone, so a qualified request must not read as a missing model', () => {
    const cfg = config({
      engines: [{ ...remoteOpenaiHttp('off'), disabled: true }],
    })
    const result = resolveModel('@/off/whatever', CHAT, { config: cfg, registry: registry(cfg) })
    expect(result.ok === false && result.error).toContain('engine "off" is disabled')
  })

  test('a disabled modelless engine is refused the same way', () => {
    const cfg = config({
      engines: [{ ...remoteTts('voice'), disabled: true }],
      routes: [route({ engine: 'voice', model: undefined, upstream: 'local' })],
    })
    const result = resolveModel('@/voice/local', SPEECH, { config: cfg, registry: registry(cfg) })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toContain('engine "voice" is disabled')
  })
})

function twoSharedEnginesConfig(): Config {
  return config({
    engines: [remoteOpenaiHttp('engineA'), remoteOpenaiHttp('engineB')],
    routes: [
      route({ engine: 'engineA', model: 'shared' }),
      route({ engine: 'engineB', model: 'shared' }),
    ],
  })
}

function comfyLocalConfig(): Config {
  return config({
    engines: [engine({ id: 'comfy' })],
    routes: [route({ engine: 'comfy', model: undefined, upstream: 'local' })],
  })
}

function resolveOpenrouter(name: string, inv: Inventory, cfg: Config) {
  const result = resolveModel(name, CHAT, {
    config: cfg,
    registry: registryWith(cfg, inv),
  })
  expect(result.ok).toBe(true)
  if (!result.ok || result.kind !== 'model') {
    return
  }
  return result
}

describe('bare (unqualified) addressing is gone', () => {
  test('two engines serving the same model, bare, is 400 -- there is no bare form left', () => {
    const cfg = twoSharedEnginesConfig()
    const reg = registry(cfg)
    expect(resolveModel('shared', CHAT, { config: cfg, registry: reg }).ok).toBe(false)
  })

  test('the same string qualified with @/ succeeds', () => {
    const cfg = twoSharedEnginesConfig()
    const reg = registry(cfg)
    expect(resolveModel('@/engineA/shared', CHAT, { config: cfg, registry: reg })).toEqual(
      modelResolution('engineA', 'shared', 'local'),
    )
  })

  test('a lone match does not resolve bare -- only through @/ or the one-segment form', () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('solo')],
      routes: [route({ engine: 'solo', model: 'only' })],
    })
    const reg = registry(cfg)
    expect(resolveModel('only', CHAT, { config: cfg, registry: reg }).ok).toBe(false)
    expect(resolveModel('@/only', CHAT, { config: cfg, registry: reg })).toEqual(
      modelResolution('solo', 'only', 'local'),
    )
    expect(resolveModel('@/solo/only', CHAT, { config: cfg, registry: reg })).toEqual(
      modelResolution('solo', 'only', 'local'),
    )
  })
})

describe('absent, empty and unknown model', () => {
  const cfg = config({ engines: [remoteOpenaiHttp('claude')] })
  const reg = registry(cfg)

  test('absent is 400', () => {
    expect(resolveModel(undefined, CHAT, { config: cfg, registry: reg }).ok).toBe(false)
  })

  test('empty is 400', () => {
    expect(resolveModel('', CHAT, { config: cfg, registry: reg }).ok).toBe(false)
  })

  test('a bare unrecognised string is 400', () => {
    const result = resolveModel('nonexistent-thing', CHAT, { config: cfg, registry: reg })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('nonexistent-thing')
  })

  test('a bare engine id is 400: the door takes no unqualified engine selector', () => {
    expect(resolveModel('claude', CHAT, { config: cfg, registry: reg }).ok).toBe(false)
  })
})

describe('modelless engine addressing', () => {
  function modelless(id: string): Config {
    return config({
      engines: [remoteTts(id)],
      routes: [route({ engine: id, model: undefined, upstream: 'local' })],
    })
  }

  test('its two-segment engine+upstream form resolves', () => {
    const cfg = modelless('chatterbox-multi')
    expect(
      resolveModel('@/chatterbox-multi/local', SPEECH, { config: cfg, registry: registry(cfg) }),
    ).toEqual(modelResolution('chatterbox-multi', undefined, 'local'))
  })

  test('it has no one-segment form', () => {
    const cfg = modelless('chatterbox-multi')
    expect(
      resolveModel('chatterbox-multi', SPEECH, { config: cfg, registry: registry(cfg) }).ok,
    ).toBe(false)
    expect(
      resolveModel('@/chatterbox-multi', SPEECH, { config: cfg, registry: registry(cfg) }).ok,
    ).toBe(false)
  })

  test('a third segment is refused: there is no model to name', () => {
    const cfg = modelless('chatterbox-multi')
    const result = resolveModel('@/chatterbox-multi/local/x', SPEECH, {
      config: cfg,
      registry: registry(cfg),
    })
    expect(result.ok).toBe(false)
  })

  test("a model-bearing engine's bare id is 400: it cannot answer without a model", () => {
    const cfg = config({ engines: [remoteOpenaiHttp('gguf-host')] })
    expect(resolveModel('gguf-host', CHAT, { config: cfg, registry: registry(cfg) }).ok).toBe(false)
  })

  test("comfy's serves names no OpenAI endpoint: its route resolves but no content endpoint accepts it", () => {
    const cfg = comfyLocalConfig()
    const reg = registry(cfg, ENGINES_ROOT)
    // The route itself is found (a different failure than "no such route"
    // below would report), and only the endpoint gate refuses it -- comfy's
    // real `serves` is its own mediated proxy paths, none of them this
    // door's OpenAI-shaped chat endpoint.
    const result = resolveModel('@/comfy/local', CHAT, { config: cfg, registry: reg })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('does not serve')
  })

  test('@/comfy/local/x is refused: comfy has no model to name', () => {
    const cfg = comfyLocalConfig()
    const reg = registry(cfg, ENGINES_ROOT)
    const result = resolveModel('@/comfy/local/x', CHAT, { config: cfg, registry: reg })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).not.toContain('does not serve')
  })
})

/** The successful `resolveModel` reading for a model route. */
function modelResolution(engineId: string, model: string | undefined, upstream: string) {
  const fields =
    model === undefined ? { engine: engineId, upstream } : { engine: engineId, model, upstream }
  return { ok: true as const, kind: 'model' as const, route: expect.objectContaining(fields) }
}

/** "ornith" served by both `engineA` and `engineB`, with no upstream to tell them apart. */
function ornithOnTwoEnginesConfig(): Config {
  return config({
    engines: [remoteOpenaiHttp('engineA'), remoteOpenaiHttp('engineB')],
    routes: [
      route({ engine: 'engineA', model: 'ornith' }),
      route({ engine: 'engineB', model: 'ornith' }),
    ],
  })
}

/** claude with an ambient sonnet route and a moonshot-routed k3 route. */
function claudeOnMoonshotConfig(): Config {
  return config({
    engines: [remoteOpenaiHttp('claude')],
    routes: [
      route({ engine: 'claude', model: 'sonnet-5', upstream: null }),
      route({ engine: 'claude', model: 'k3', upstream: 'moonshot' }),
    ],
  })
}

/** "ornith" on a remote-egress `far` and a no-egress `near`, so a one-segment address must pick `near`. */
function farAndNearConfig(near: EngineEntry): Config {
  return config({
    engines: [remoteOpenaiHttp('far'), near],
    upstreams: [
      { id: 'far-up', egress: 'remote' },
      { id: 'near-up', egress: 'none' },
    ],
    routes: [
      route({ engine: 'far', model: 'ornith', upstream: 'far-up' }),
      route({ engine: 'near', model: 'ornith', upstream: 'near-up' }),
    ],
  })
}

/** One engine, one model id, two remote upstreams: the two-segment form cannot pick. */
function cursorOnTwoUpstreamsConfig(): Config {
  return config({
    engines: [remoteOpenaiHttp('cursor')],
    upstreams: [
      { id: 'openrouter', egress: 'remote' },
      { id: 'anthropic', egress: 'remote' },
    ],
    routes: [
      route({ engine: 'cursor', model: 'sonnet-5', upstream: 'openrouter' }),
      route({ engine: 'cursor', model: 'sonnet-5', upstream: 'anthropic' }),
    ],
  })
}

describe('segment count decides the reading', () => {
  test('a fully-explicit three-segment address resolves', () => {
    const cfg = claudeOnMoonshotConfig()
    expect(
      resolveModel('@/claude/moonshot/k3', CHAT, { config: cfg, registry: registry(cfg) }),
    ).toEqual(modelResolution('claude', 'k3', 'moonshot'))
  })

  test('the same model id on two engines resolves both ways', () => {
    const cfg = ornithOnTwoEnginesConfig()
    const reg = registry(cfg)
    const a = resolveModel('@/engineA/ornith', CHAT, { config: cfg, registry: reg })
    const b = resolveModel('@/engineB/ornith', CHAT, { config: cfg, registry: reg })
    expect(a.ok && a.kind === 'model' && a.route.engine).toBe('engineA')
    expect(b.ok && b.kind === 'model' && b.route.engine).toBe('engineB')
  })

  test('a one-segment address picks the lowest-egress route: local, then lan, then remote, then declaration order', () => {
    const cfg = farAndNearConfig(remoteOpenaiHttp('near'))
    expect(resolveModel('@/ornith', CHAT, { config: cfg, registry: registry(cfg) })).toEqual(
      modelResolution('near', 'ornith', 'near-up'),
    )
  })

  test('a one-segment address resolves to exactly one route and does not walk on failure', () => {
    // "near" is the lowest-egress candidate but does not serve chat -- the
    // resolver commits to it and reports the endpoint mismatch rather than
    // falling through to "far", which does serve it.
    const cfg = farAndNearConfig(remoteTts('near'))
    const result = resolveModel('@/ornith', CHAT, { config: cfg, registry: registry(cfg) })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('does not serve')
  })

  test('a two-segment address ambiguous across upstreams demands the three-segment form', () => {
    const cfg = cursorOnTwoUpstreamsConfig()
    const reg = registry(cfg)
    const ambiguous = resolveModel('@/cursor/sonnet-5', CHAT, { config: cfg, registry: reg })
    expect(ambiguous.ok).toBe(false)
    expect(!ambiguous.ok && ambiguous.error).toContain('ambiguous')
    expect(
      resolveModel('@/cursor/openrouter/sonnet-5', CHAT, { config: cfg, registry: reg }),
    ).toEqual(modelResolution('cursor', 'sonnet-5', 'openrouter'))
  })

  test('a hop naming a model that exists only on a different engine does not resolve', () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('engineA'), remoteOpenaiHttp('engineB')],
      routes: [route({ engine: 'engineA', model: 'ornith' })],
    })
    const result = resolveModel('@/engineB/ornith', CHAT, { config: cfg, registry: registry(cfg) })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('"ornith"')
  })
})

describe('endpoint mismatch', () => {
  test("a chat-only engine's model posted to a different endpoint is 400", () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('claude')],
      routes: [route({ engine: 'claude', model: 'sonnet' })],
    })
    const reg = registry(cfg)
    const result = resolveModel('@/claude/sonnet', SPEECH, { config: cfg, registry: reg })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('does not serve')
  })
})

describe('chains', () => {
  test('chain-<name> resolves its hops for chat', () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('claude')],
      chains: { 'chain-private': ['@/claude/sonnet'] },
    })
    const reg = registry(cfg)
    expect(resolveModel('chain-private', CHAT, { config: cfg, registry: reg })).toEqual({
      ok: true,
      kind: 'chain',
      chain: 'chain-private',
      hops: ['@/claude/sonnet'],
    })
  })

  test('a chain resolves for speech and transcription, the endpoints fallback means something on', () => {
    const cfg = config({ chains: { 'chain-private': ['@/claude/sonnet'] } })
    const reg = registry(cfg)
    expect(resolveModel('chain-private', SPEECH, { config: cfg, registry: reg }).ok).toBe(true)
    expect(resolveModel('chain-private', TRANSCRIPTIONS, { config: cfg, registry: reg }).ok).toBe(
      true,
    )
  })

  test("a chain posted to embeddings is 400: a second engine's vector is not the first's", () => {
    const cfg = config({ chains: { 'chain-private': ['@/claude/sonnet'] } })
    const reg = registry(cfg)
    expect(resolveModel('chain-private', EMBEDDINGS, { config: cfg, registry: reg }).ok).toBe(false)
  })

  test('a chain posted to rerank is 400: nothing sends this verb through a fallback list', () => {
    const cfg = config({ chains: { 'chain-private': ['@/claude/sonnet'] } })
    const reg = registry(cfg)
    expect(resolveModel('chain-private', RERANK, { config: cfg, registry: reg }).ok).toBe(false)
  })

  test('@/<chain-id> dispatches as the bare chain; a non-chain stays a route', () => {
    const hops = ['@/claude/sonnet']
    const cfg = config({
      engines: [remoteOpenaiHttp('claude')],
      routes: [
        route({ engine: 'claude', model: 'ornith' }),
        route({ engine: 'claude', model: 'chain-private' }),
      ],
      chains: { 'chain-private': hops },
    })
    const reg = registry(cfg)
    const ctx = { config: cfg, registry: reg }
    const chain = { ok: true as const, kind: 'chain' as const, chain: 'chain-private', hops }
    expect(resolveModel('@/chain-private', CHAT, ctx)).toEqual(chain)
    expect(resolveModel('chain-private', CHAT, ctx)).toEqual(chain)
    expect(resolveModel('@/ornith', CHAT, ctx)).toEqual(
      modelResolution('claude', 'ornith', 'local'),
    )
    const refused = resolveModel('chain-private', EMBEDDINGS, ctx)
    expect(resolveModel('@/chain-private', EMBEDDINGS, ctx)).toEqual(refused)
    expect(!refused.ok && refused.error).toContain('chain "chain-private" does not serve')
  })
})

/**
 * A role that claims a door path answers it and nothing else, and every role
 * that claims none answers everything unclaimed. The pairs below are the
 * whole property: each claiming role refuses the other's path as well as
 * chat, which a two-way embedding-vs-everything split could not express.
 */
describe("a role's claimed endpoint", () => {
  const Claimed: readonly [Role, string][] = [
    ['embedding', EMBEDDINGS],
    ['rerank', RERANK],
  ]

  function withRole(role: Role): { cfg: Config; reg: EngineRegistry } {
    const cfg = config({
      engines: [remoteOpenaiHttp('e')],
      routes: [route({ engine: 'e', model: 'm', role })],
    })
    return { cfg, reg: registry(cfg) }
  }

  for (const [role, claimed] of Claimed) {
    test(`${role} serves ${claimed} and refuses every other path`, () => {
      const { cfg, reg } = withRole(role)
      expect(resolveModel('@/e/m', claimed, { config: cfg, registry: reg }).ok).toBe(true)
      for (const other of [CHAT, ...Claimed.map(([, p]) => p).filter((p) => p !== claimed)]) {
        expect(resolveModel('@/e/m', other, { config: cfg, registry: reg }).ok).toBe(false)
      }
    })
  }

  test('a chat route is refused on every claimed path, not only embeddings', () => {
    const { cfg, reg } = withRole('chat')
    expect(resolveModel('@/e/m', CHAT, { config: cfg, registry: reg }).ok).toBe(true)
    for (const [, claimed] of Claimed) {
      expect(resolveModel('@/e/m', claimed, { config: cfg, registry: reg }).ok).toBe(false)
    }
  })
})

/**
 * Translations is the one path a role cannot decide: whisper's own spec
 * offers it, and whether a given route may answer depends on an explicit
 * opt-in, not on the route merely existing. The default (key absent) does
 * not serve the path. `translate = true` serves it and is still not a claim
 * the English is right. Tested against `routeServes` directly because no
 * spec-less engine serves the path -- only whisper's shipped spec does, so a
 * fixture engine cannot express the question.
 */
describe("a route's translate declaration", () => {
  const WhisperServes = [CONTENT_ENDPOINT_TRANSCRIPTIONS, CONTENT_ENDPOINT_TRANSLATIONS]

  test('an undeclared route serves transcriptions and not translations', () => {
    expect(routeServes({}, WhisperServes)).toEqual([CONTENT_ENDPOINT_TRANSCRIPTIONS])
  })

  // `translate = false` is a declaration that this model cannot, and must read
  // the same as saying nothing -- not as "the key is present, so allow it".
  test('translate = false is refused exactly as an absent key is', () => {
    expect(routeServes({ translate: false }, WhisperServes)).toEqual([
      CONTENT_ENDPOINT_TRANSCRIPTIONS,
    ])
  })

  test('a declared route serves both, because one model answers both verbs', () => {
    expect(routeServes({ translate: true }, WhisperServes)).toEqual(WhisperServes)
  })

  // The gating is subtractive, so an engine that never offered the path is
  // not handed one by a route declaring the key.
  test("declaring it does not invent a path the engine's spec does not serve", () => {
    expect(routeServes({ translate: true }, [CONTENT_ENDPOINT_TRANSCRIPTIONS])).toEqual([
      CONTENT_ENDPOINT_TRANSCRIPTIONS,
    ])
  })
})

describe('routeForHop', () => {
  const AmbientOff = { ...route({ engine: 'e', model: 'm', upstream: null }), disabled: true }
  const LocalOn = route({ engine: 'e', model: 'm', upstream: 'local' })

  test('a disabled route is never the resolved hop', () => {
    const routes = [AmbientOff, LocalOn]
    // Ambient outranks local among served routes -- but this ambient one is
    // not served, so local is the whole served set.
    expect(routeForHop(routes, 'e', 'm')?.upstream).toBe('local')
    expect(routeForHop(routes, 'e', 'm', 'local')?.upstream).toBe('local')
  })

  test('a hop whose only route is disabled resolves to nothing', () => {
    expect(routeForHop([AmbientOff], 'e', 'm')).toBeUndefined()
  })
})

const DISPATCH_ROOT = makeTestRoot('engined-dispatch-wild-')
const foundSecret: SecretExec = async () => ({
  stdout: 'sk-test\n',
  stderr: '',
  exitCode: 0,
})

async function catalogInventory(
  ids: string[],
  exclude?: string[],
): Promise<{
  inv: Inventory
  cfg: Config
}> {
  const catalog = catalogUpstreamRow({
    id: 'openrouter',
    base_url: 'https://example.invalid/v1',
    secret: { service: 's', username: 'u', header: 'authorization', scheme: 'Bearer' },
    egress: 'remote',
    inventory_max_age_seconds: 86_400,
    exclude_models: exclude,
  })
  const inv = new Inventory({
    secretExec: foundSecret,
    stateRoot: join(
      DISPATCH_ROOT,
      `inv-${ids.join(',') || 'empty'}-${exclude?.join(',') ?? ''}`.replace(/[^\w.,-]/g, '_'),
    ),
    fetch: async () =>
      Response.json({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }),
  })
  await inv.refresh(catalog)
  const cfg = config({
    engines: [remoteOpenaiHttp('openrouter')],
    upstreams: [catalog],
    routes: [
      route({
        engine: 'openrouter',
        model: '*',
        upstream: 'openrouter',
      }),
      route({
        engine: 'openrouter',
        model: 'north-mini-code:free',
        wire_model: 'cohere/north-mini-code:free',
        upstream: 'openrouter',
      }),
    ],
  })
  return { inv, cfg }
}

function registryWith(cfg: Config, inv: Inventory): EngineRegistry {
  return new EngineRegistry(cfg, { enginesRoot: '/nonexistent', bunx: BUNX, inventory: inv })
}

describe('wildcard catalog dispatch', () => {
  test('@/engine/* is not a served address', async () => {
    const { inv, cfg } = await catalogInventory(['org/model:free'])
    const result = resolveModel('@/openrouter/*', CHAT, {
      config: cfg,
      registry: registryWith(cfg, inv),
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/wildcard sentinel/)
  })

  test('empty inventory 400s an undeclared catalog id', async () => {
    const { inv, cfg } = await catalogInventory([])
    const result = resolveModel('@/openrouter/org%2Fmodel:free', CHAT, {
      config: cfg,
      registry: registryWith(cfg, inv),
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/does not exist/)
  })

  test('an inventoried slash-bearing id resolves to a synthesized route with wire_model', async () => {
    const { inv, cfg } = await catalogInventory(['org/model:free'])
    const result = resolveOpenrouter('@/openrouter/org%2Fmodel:free', inv, cfg)
    if (result === undefined) {
      return
    }
    expect(result.route.model).toBe('org%2Fmodel:free')
    expect(result.route.wire_model).toBe('org/model:free')
    expect(result.route.engine).toBe('openrouter')
  })

  test('the declared alias still wins over the same wire id', async () => {
    const { inv, cfg } = await catalogInventory(['cohere/north-mini-code:free', 'org/model:free'])
    const result = resolveOpenrouter('@/openrouter/north-mini-code:free', inv, cfg)
    if (result === undefined) {
      return
    }
    expect(result.route.wire_model).toBe('cohere/north-mini-code:free')
    const expanded = expandWildcardRoutes(cfg, inv).map((r) => r.wire_model)
    expect(expanded).toEqual(['org/model:free'])
  })

  test('an excluded catalog id is absent from expansion and resolves as unknown', async () => {
    const { inv, cfg } = await catalogInventory(
      ['openai/gpt', 'org/model:free', 'plain'],
      ['openai/*', '/:free$/'],
    )
    expect(expandWildcardRoutes(cfg, inv).map((r) => r.wire_model)).toEqual(['plain'])
    const result = resolveModel('@/openrouter/openai%2Fgpt', CHAT, {
      config: cfg,
      registry: registryWith(cfg, inv),
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toMatch(/does not exist/)
  })

  test('a three-segment hop onto an inventoried id also resolves', async () => {
    const { inv, cfg } = await catalogInventory(['org/model:free'])
    const result = resolveOpenrouter('@/openrouter/openrouter/org%2Fmodel:free', inv, cfg)
    if (result === undefined) {
      return
    }
    expect(result.route.wire_model).toBe('org/model:free')
  })
})

function cursorAmbientConfig(): Config {
  return config({
    engines: [remoteOpenaiHttp('cursor')],
    routes: [
      route({ engine: 'cursor', model: 'gpt-5.3-codex', upstream: null }),
      route({ engine: 'cursor', model: 'gpt-5.3-codex-low', upstream: null }),
      route({ engine: 'cursor', model: 'gpt-5.3-codex-high', upstream: null }),
      route({ engine: 'cursor', model: 'gpt-5.3-codex-fast', upstream: null }),
    ],
  })
}

describe('cursor reasoning_effort/service_tier addressing', () => {
  test('reasoning_effort picks the matching suffixed route, overriding the bare default', () => {
    const cfg = cursorAmbientConfig()
    const result = resolveModel('@/cursor/gpt-5.3-codex', CHAT, {
      config: cfg,
      registry: registry(cfg),
      body: {
        reasoning_effort: 'low',
      },
    })
    expect(result.ok && result.kind === 'model' && result.route.model).toBe('gpt-5.3-codex-low')
  })

  test('absent reasoning_effort resolves to the bare/default variant', () => {
    const cfg = cursorAmbientConfig()
    const result = resolveModel('@/cursor/gpt-5.3-codex', CHAT, {
      config: cfg,
      registry: registry(cfg),
    })
    expect(result.ok && result.kind === 'model' && result.route.model).toBe('gpt-5.3-codex')
  })

  test('service_tier "priority" selects the -fast sibling', () => {
    const cfg = cursorAmbientConfig()
    const result = resolveModel('@/cursor/gpt-5.3-codex', CHAT, {
      config: cfg,
      registry: registry(cfg),
      body: {
        service_tier: 'priority',
      },
    })
    expect(result.ok && result.kind === 'model' && result.route.model).toBe('gpt-5.3-codex-fast')
  })
})

describe('chain ids are not Object.prototype names', () => {
  test('constructor, __proto__ and toString are unknown models, not inherited methods', () => {
    const cfg = config({ engines: [remoteOpenaiHttp('claude')] })
    const reg = registry(cfg)
    for (const name of ['constructor', '__proto__', 'toString'] as const) {
      const result = resolveModel(name, CHAT, { config: cfg, registry: reg })
      expect(result.ok).toBe(false)
      expect(!result.ok && result.error).toContain(`unknown model "${name}"`)
    }
  })

  test('a declared chain whose id is a prototype name still resolves', () => {
    const cfg = config({
      engines: [remoteOpenaiHttp('claude')],
      routes: [route({ engine: 'claude', model: 'sonnet', upstream: null })],
      chains: Object.assign(Object.create(null), { toString: ['@/claude/sonnet'] }),
    })
    const result = resolveModel('toString', CHAT, { config: cfg, registry: registry(cfg) })
    expect(result.ok).toBe(true)
    expect(result.ok && result.kind === 'chain' && result.chain).toBe('toString')
  })
})
