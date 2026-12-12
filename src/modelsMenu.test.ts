/**
 * `context_in` derivation for `GET /openai/v1/models`: the merged
 * `ctx-size`/`parallel` a llama route resolves to when config left
 * `context_in` undeclared, declared-always-wins over that derivation, and
 * the chain-wide minimum across hops. Exercised directly against the
 * exported pure functions rather than a full door -- there is no upstream
 * involved in any of this, only the same config merge the launcher itself
 * runs.
 */
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.ts'
import { LOCAL_LLAMA_SPEC, llamaExec, READY_200 } from './doorFixtures.ts'
import { createDoor } from './main.ts'
import {
  type ChainHop,
  chainContext,
  collapseCursorRoutes,
  routeContextIn,
  routeContextOut,
} from './modelsMenu.ts'
import type { EngineStatus } from './responses.ts'
import {
  BUNX,
  config,
  engine,
  makeTestRoot,
  route,
  upstream,
  writeEngineSpec,
} from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-models-menu-test-')

function llamaEngineStatus(overrides: Partial<EngineStatus> = {}): EngineStatus {
  return {
    id: 'llama',
    kind: 'openai-http',
    serves: [],
    state: 'installed',
    streaming: true,
    ...overrides,
  }
}

function llamaEngine() {
  return engine({
    id: 'llama',
    models_dir: '/models',
    args: { 'ctx-size': 32_768, parallel: -1 },
  })
}

function ornithCtxRoute() {
  return route({ engine: 'llama', model: 'ornith', args: { 'ctx-size': 262_144, parallel: 4 } })
}

test('a local llama route with no declared context_in derives it from ctx-size / parallel', () => {
  expect(routeContextIn(ornithCtxRoute(), llamaEngine(), llamaEngineStatus())).toBe(65_536)
})

test('a local llama route with no declared context_out reports n-predict, else the derived window', () => {
  const eng = llamaEngine()
  const status = llamaEngineStatus()
  const bare = ornithCtxRoute()
  expect(routeContextOut(bare, eng, status, 65_536)).toBe(65_536)
  const capped = { ...bare, args: { ...bare.args, 'n-predict': 4096 } }
  expect(routeContextOut(capped, eng, status, 65_536)).toBe(4096)
  expect(routeContextOut({ ...bare, context_out: 100 }, eng, status, 65_536)).toBe(100)
})

test('an explicit kv-unified keeps the whole ctx-size even with a positive parallel', () => {
  // Live proof: ornith runs ctx-size=262144, parallel=4, kv-unified=true, and
  // the resident engine's GET /slots reports n_ctx=262144 on all four slots
  // -- kv-unified gives them one shared pool, not four divided ones.
  const eng = engine({ id: 'llama', models_dir: '/models', args: {} })
  const r = route({
    engine: 'llama',
    model: 'ornith',
    args: { 'ctx-size': 262_144, parallel: 4, 'kv-unified': true },
  })
  expect(routeContextIn(r, eng, llamaEngineStatus())).toBe(262_144)
})

test('parallel <= 0 (llama.cpp auto) reports the whole ctx-size, not a divided window', () => {
  const eng = llamaEngine()
  const r = route({ engine: 'llama', model: 'vision', args: {} })
  expect(routeContextIn(r, eng, llamaEngineStatus())).toBe(32_768)
})

test('a declared context_in always wins over the derived one', () => {
  const r = route({
    engine: 'llama',
    model: 'ornith',
    args: { 'ctx-size': 262_144, parallel: 4 },
    context_in: 1000,
  })
  const eng = llamaEngine()
  expect(routeContextIn(r, eng, llamaEngineStatus())).toBe(1000)
})

test('a remote openai-http route (no models_dir) is never derived', () => {
  const eng = engine({ id: 'openrouter', args: { 'ctx-size': 262_144, parallel: 4 } })
  const r = route({ engine: 'openrouter', model: 'sonnet-5', args: {} })
  expect(routeContextIn(r, eng, llamaEngineStatus({ id: 'openrouter' }))).toBeUndefined()
})

test('an undeclared remote route takes a known provider window only for a chat model it names', () => {
  const eng = engine({ id: 'openai' })
  const status = llamaEngineStatus({ id: 'openai' })
  const openai = upstream({ id: 'openai', base_url: 'https://api.openai.com/v1' })
  const ctx = (model: string, u = openai) =>
    routeContextIn(route({ engine: 'openai', model, args: {} }), eng, status, u)
  expect(ctx('gpt-5-mini')).toBe(400_000)
  expect(ctx('gpt-5.5-pro')).toBe(1_050_000)
  expect(ctx('gpt-5.4-image-2')).toBeUndefined()
  expect(
    ctx('gpt-5-mini', upstream({ id: 'proxy', base_url: 'https://proxy.example/v1' })),
  ).toBeUndefined()
})

function chainHop(contextIn: number | undefined, contextOut?: number): ChainHop {
  return {
    hop: '@/llama/x',
    route: route({ engine: 'llama', model: 'x', context_in: contextIn, context_out: contextOut }),
    status: llamaEngineStatus(),
    state: 'installed',
  }
}

test('a chain reports the minimum context_in/context_out across the hops that declare one', () => {
  const walked = [chainHop(65_536, 4096), chainHop(32_768)]
  expect(chainContext(walked, config())).toEqual({
    context_in: 32_768,
    context_out: 4096,
  })
})

test('a chain row reports the hops the operator wrote beside the expanded leaves', async () => {
  const root = join(TEST_ROOT, `door-${Math.random().toString(36).slice(2)}`)
  writeEngineSpec(root, 'local-llama', LOCAL_LLAMA_SPEC)
  const models = join(root, 'models')
  mkdirSync(models)
  writeFileSync(join(models, 'ornith.gguf'), '')
  const configPath = join(root, 'config.toml')
  writeFileSync(
    configPath,
    `
[[upstream]]
id = "local"
egress = "none"

[[engine]]
id = "local-llama"
kind = "openai-http"
models_dir = '${models}'

[[route]]
engine = "local-llama"
upstream = "local"
model = "ornith"
filename = "ornith.gguf"
role = "chat"

[[chain]]
id = "inner"
hops = ["@/local-llama/ornith"]

[[chain]]
id = "outer"
hops = ["@/inner", "@/local-llama/ornith"]

[[chain]]
id = "off"
disable = true
hops = ["@/local-llama/ornith"]
`,
  )
  const door = createDoor(loadConfig(configPath), {
    enginesRoot: root,
    bunx: BUNX,
    exec: llamaExec(),
    probe: READY_200,
  })
  const res = await door.fetch(new Request('http://engined/openai/v1/models'))
  expect(res.status).toBe(200)
  const { data } = (await res.json()) as {
    data: { id: string; hops?: string[]; declared_hops?: string[] }[]
  }
  const outer = data.find((row) => row.id === 'outer')
  expect(outer?.declared_hops).toEqual(['@/inner', '@/local-llama/ornith'])
  expect(outer?.hops).toEqual(['@/local-llama/ornith', '@/local-llama/ornith'])
  const inner = data.find((row) => row.id === 'inner')
  expect(inner?.declared_hops).toEqual(['@/local-llama/ornith'])
  expect(inner?.hops).toEqual(inner?.declared_hops)
  expect(data.find((row) => row.id === 'off')).toBeUndefined()
  expect(data.filter((row) => row.hops === undefined && row.declared_hops !== undefined)).toEqual(
    [],
  )
})

test('a chain with no hop reporting a context leaves both absent', () => {
  const walked = [chainHop(undefined)]
  expect(chainContext(walked, config())).toEqual({
    context_in: undefined,
    context_out: undefined,
  })
})

test('collapseCursorRoutes replaces every @/cursor/<suffixed> row with one row per base', () => {
  const others = [route({ engine: 'llama', model: 'ornith', upstream: 'local' })]
  const cursorRoutes = [
    route({ engine: 'cursor', model: 'gpt-5.3-codex', upstream: null, display_name: 'Codex 5.3' }),
    route({
      engine: 'cursor',
      model: 'gpt-5.3-codex-low',
      upstream: null,
      display_name: 'Codex 5.3 Low',
    }),
    route({
      engine: 'cursor',
      model: 'gpt-5.3-codex-high',
      upstream: null,
      display_name: 'Codex 5.3 High',
    }),
  ]
  const collapsed = collapseCursorRoutes([...others, ...cursorRoutes])
  expect(collapsed).toHaveLength(2)
  const codex = collapsed.find((r) => r.engine === 'cursor')
  expect(codex?.model).toBe('gpt-5.3-codex')
  expect(codex?.display_name).toBe('Codex 5.3')
  expect(codex?.reasoning).toEqual(['low', 'medium', 'high'])
})

test('collapseCursorRoutes leaves a "cursor"-named engine alone when its routes are not ambient', () => {
  // A config could name a real remote-upstream engine "cursor" for reasons
  // that have nothing to do with Cursor's own catalog -- only an ambient
  // (upstream === null) "cursor" engine is Cursor's own addressing.
  const routes = [route({ engine: 'cursor', model: 'sonnet-5', upstream: 'openrouter' })]
  expect(collapseCursorRoutes(routes)).toEqual(routes)
})

test('one secret lookup per upstream per menu request, not per row', async () => {
  const root = join(TEST_ROOT, `door-${Math.random().toString(36).slice(2)}`)
  writeEngineSpec(root, 'proxy', LOCAL_LLAMA_SPEC)
  let lookups = 0
  const door = createDoor(
    config({
      engines: [engine({ id: 'proxy' })],
      upstreams: [
        upstream({
          id: 'openrouter',
          egress: 'remote',
          base_url: 'https://example.invalid',
          secret: { service: 'or', username: 'key', header: 'Authorization' },
        }),
      ],
      routes: [
        route({ engine: 'proxy', model: 'a', upstream: 'openrouter' }),
        route({ engine: 'proxy', model: 'b', upstream: 'openrouter' }),
        route({ engine: 'proxy', model: 'c', upstream: 'openrouter' }),
      ],
    }),
    { enginesRoot: root, bunx: BUNX, exec: llamaExec(), probe: READY_200 },
    {
      secretExec: async () => {
        lookups += 1
        return { stdout: 'secret', stderr: '', exitCode: 0 }
      },
    },
  )
  const res = await door.fetch(new Request('http://engined/openai/v1/models'))
  expect(res.status).toBe(200)
  expect(lookups).toBe(1)
})

test('sibling routes sharing an engine and model get one precomputed count', async () => {
  const root = join(TEST_ROOT, `door-${Math.random().toString(36).slice(2)}`)
  writeEngineSpec(root, 'proxy', LOCAL_LLAMA_SPEC)
  const door = createDoor(
    config({
      engines: [engine({ id: 'proxy' })],
      upstreams: [
        upstream({
          id: 'openrouter',
          egress: 'remote',
          base_url: 'https://example.invalid',
          secret: { service: 'or', username: 'key', header: 'Authorization' },
        }),
        upstream({
          id: 'other',
          egress: 'remote',
          base_url: 'https://other.invalid',
          secret: { service: 'ot', username: 'key', header: 'Authorization' },
        }),
      ],
      routes: [
        route({ engine: 'proxy', model: 'shared', upstream: 'openrouter' }),
        route({ engine: 'proxy', model: 'shared', upstream: 'other' }),
      ],
    }),
    { enginesRoot: root, bunx: BUNX, exec: llamaExec(), probe: READY_200 },
    {
      secretExec: async () => ({ stdout: 'secret', stderr: '', exitCode: 0 }),
    },
  )
  const res = await door.fetch(new Request('http://engined/openai/v1/models'))
  const { data } = (await res.json()) as { data: { id: string }[] }
  expect(data.map((r) => r.id).sort((a, b) => a.localeCompare(b))).toEqual([
    '@/proxy/openrouter/shared',
    '@/proxy/other/shared',
  ])
})
