import { describe, expect, test } from 'bun:test'
import { createLlamaDoor, llamaDoorConfig } from './doorFixtures.ts'
import { isEngineVerbPath } from './engineVerbs.ts'
import { makeTestRoot } from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-verbs-')

test('release uses the llama router for a local llama engine', async () => {
  const { cfg, root } = llamaDoorConfig(TEST_ROOT)
  const door = createLlamaDoor(cfg, root)
  const res = await door.fetch(
    new Request('http://127.0.0.1/engined/v1/engines/local-llama/release', { method: 'POST' }),
  )
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ released: true, unloaded: [] })
})

describe('isEngineVerbPath', () => {
  test.each([
    ['/engined/v1/engines/llama/stop', true],
    ['/engined/v1/engines/llama/release', true],
    ['/engined/v1/engines/llama/hold', true],
    ['/engined/v1/engines/llama/unhold', true],
    ['/engined/v1/engines/llama/obtain', true],
    ['/engined/v1/upstreams/openrouter/refresh', true],
    ['/engined/v1/engines/llama/logs', false],
    ['/engined/v1/engines', false],
    ['/engined/v1/engines/llama/stop/extra', false],
    ['/openai/v1/chat/completions', false],
  ] as const)('%s', (path, want) => {
    expect(isEngineVerbPath(path)).toBe(want)
  })
})
